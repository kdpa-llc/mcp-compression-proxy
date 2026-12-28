import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter, once } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import net from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough, type Duplex } from 'stream';
import { Connector, type OwnBackends } from '../../src/daemon/connector.js';
import { INPUT_ENDED, readLine, TOOLS_SHOWN, type AttachRequest } from '../../src/daemon/protocol.js';
import { LineSplitter } from '../../src/utils/line-splitter.js';
import { makeLogger } from '../helpers/daemon-fixture.js';

type Message = { id?: number; method?: string; result?: string; error?: { message: string } };

const line = (message: object) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;

/** Stands in for a session host: answers each request with its own name, and ends as one does. */
function hosting(name: string) {
  const sessions: Array<{ stream: Duplex; request: AttachRequest }> = [];
  const attach = async (stream: Duplex, request: AttachRequest, rest: Buffer = Buffer.alloc(0)) => {
    sessions.push({ stream, request });
    stream.on('error', () => undefined);
    stream.write(`${JSON.stringify({ type: 'attached', session: name })}\n`);
    const lines = new LineSplitter();
    const take = (chunk: Buffer) => {
      for (const { id, method } of lines.push(chunk).map((text) => JSON.parse(text) as Message)) {
        if (method === INPUT_ENDED) stream.end();
        else if (id !== undefined && method !== 'hang') stream.write(line({ id, result: name }));
      }
    };
    stream.on('data', take);
    stream.resume();
    take(rest);
  };
  return { sessions, attach };
}

describe('Connector', () => {
  let dir: string;
  let socketPath: string;
  let input: PassThrough;
  let output: PassThrough;
  let lastId: number;
  let log: EventEmitter;
  const answers = new Map<number, (answer: Message) => void>();
  const running = new Set<{ kill(): Promise<void> }>();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcpd-'));
    socketPath = join(dir, 'd.sock');
    input = new PassThrough();
    output = new PassThrough();
    lastId = 0;
    log = new EventEmitter();
    const lines = new LineSplitter();
    output.on('data', (chunk: Buffer) => {
      for (const answer of lines.push(chunk).map((text) => JSON.parse(text) as Message)) {
        answers.get(answer.id as number)?.(answer);
      }
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    input.destroy(); // or a connector would go on looking for a daemon
    for (const daemon of running) await daemon.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A daemon that can be killed; it takes its socket and every session along. */
  async function daemon(name: string) {
    const host = hosting(name);
    const server = net.createServer((socket) => {
      readLine(socket).then(({ line, rest }) => host.attach(socket, JSON.parse(line), rest), () => undefined);
    });
    server.listen(socketPath);
    await once(server, 'listening');
    const started = {
      sessions: host.sessions,
      attached: once(server, 'connection'),
      async kill() {
        running.delete(started);
        const closed = once(server, 'close');
        server.close();
        for (const { stream } of host.sessions) stream.destroy();
        await closed;
      },
    };
    running.add(started);
    return started;
  }

  /** Kill a daemon and wait until the connector knows. */
  async function lose(daemon: { kill(): Promise<void> }) {
    const noticed = once(log, 'Daemon connection closed');
    await daemon.kill();
    await noticed;
  }

  function own(host = hosting('own')) {
    const backends = { host, hurry: jest.fn(), close: jest.fn(async () => undefined) };
    return { ...backends, run: jest.fn(async (): Promise<OwnBackends> => backends) };
  }

  function connecting(relaunch = jest.fn(async () => false), backends = own()) {
    let end: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    const onEnd = jest.fn(() => end());
    const logger = makeLogger();
    logger.info = jest.fn((...args: unknown[]) => void log.emit(args[args.length - 1] as string));
    const connector = new Connector({
      socketPath,
      version: '1',
      cwd: '/',
      env: {},
      input,
      output,
      logger,
      relaunch,
      runBackends: backends.run,
      onEnd,
    });
    return { connector, relaunch, backends, onEnd, ended };
  }

  /** Send a request; resolves to its answer. */
  const ask = (method: string) =>
    new Promise<Message>((resolve) => {
      answers.set(++lastId, resolve);
      input.write(line({ id: lastId, method }));
    });

  it('says why it cannot attach, with nothing read from the client', async () => {
    const { connector } = connecting();
    input.write('unread');
    expect(await connector.start()).toMatchObject({ attached: false, reason: expect.stringContaining('ENOENT') });
    expect(input.read().toString()).toBe('unread');
  });

  it('gets a client that waits a session in the next daemon, which is told what the last one knew', async () => {
    const first = await daemon('first');
    let second = first;
    const relaunch = jest.fn(async () => {
      second = await daemon('second');
      return true;
    });
    const { connector, backends, onEnd, ended } = connecting(relaunch);
    await connector.start();
    first.sessions[0].stream.write(line({ method: TOOLS_SHOWN, params: { shown: { mock: 'digest' } } }));
    expect(await ask('tools/list')).toMatchObject({ result: 'first' });
    expect(first.sessions[0].request.resume).toBeUndefined();

    const lost = ask('hang');
    await ask('ping'); // so the daemon has the one before as well
    await lose(first);
    expect((await lost).error?.message).toContain('may or may not have run');
    expect(await ask('tools/list')).toMatchObject({ result: 'second' });
    expect(second.sessions[0].request.resume).toEqual({ shown: { mock: 'digest' } });
    expect(relaunch).toHaveBeenCalledTimes(1);

    await connector.stop();
    await ended;
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(backends.run).not.toHaveBeenCalled();
  });

  it('starts no daemon for a client that waits for nothing, and joins one that comes up', async () => {
    const first = await daemon('first');
    const { connector, relaunch } = connecting();
    await connector.start();
    await lose(first);
    const second = await daemon('second');
    await second.attached;
    expect(await ask('tools/list')).toMatchObject({ result: 'second' });
    expect(relaunch).not.toHaveBeenCalled();
    await connector.stop();
  });

  it('pauses, longer each time, while a daemon takes a client only to drop it', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    const asked: number[] = [];
    const server = net.createServer((socket) => {
      readLine(socket).then(
        () => {
          asked.push(Date.now());
          socket.end('{"type":"attached","session":"dropped"}\n');
        },
        () => undefined
      );
    });
    running.add({ kill: async () => void server.close() });
    server.listen(socketPath);
    await once(server, 'listening');
    const { connector, relaunch, backends } = connecting();
    await connector.start();
    while (asked.length < 5) await new Promise((resolve) => setTimeout(resolve, 10));
    // Losing two within a minute is no reason yet. A timer may be a little early.
    expect(asked[3] - asked[2]).toBeGreaterThanOrEqual(95);
    expect(asked[4] - asked[3]).toBeGreaterThanOrEqual(195);
    expect(relaunch).not.toHaveBeenCalled();
    expect(backends.run).not.toHaveBeenCalled();
    await connector.stop();
  });

  it('serves the client itself after losing one daemon after the other', async () => {
    let current = await daemon('1');
    const relaunch = jest.fn(async () => {
      current = await daemon(String(relaunch.mock.calls.length + 1));
      return true;
    });
    const { connector, backends, onEnd, ended } = connecting(relaunch);
    await connector.start();
    const clock = Date.now;
    for (const name of ['1', '2', '3', '4']) {
      expect(await ask('tools/list')).toMatchObject({ result: name });
      await lose(current);
      // The first one does not count: that was more than a minute before.
      if (name === '1') jest.spyOn(Date, 'now').mockImplementation(() => clock() + 61_000);
    }
    expect(await ask('tools/list')).toMatchObject({ result: 'own' });
    expect(relaunch).toHaveBeenCalledTimes(3);

    input.end();
    await ended;
    expect(backends.close).toHaveBeenCalledTimes(1);
    expect(backends.hurry).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('serves the client itself when no daemon starts, and stops its backends with it', async () => {
    const first = await daemon('first');
    const { connector, relaunch, backends, onEnd } = connecting();
    await connector.start();
    await lose(first);
    expect(await ask('tools/list')).toMatchObject({ result: 'own' });
    expect(relaunch).toHaveBeenCalledTimes(1);
    await Promise.all([connector.stop(), connector.stop()]);
    expect(backends.hurry).toHaveBeenCalled();
    expect(backends.close).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (backends: ReturnType<typeof own>) => void]>([
    ['are refused', ({ host }) => (host.attach = async (stream) => void stream.write('{"type":"refused"}\n'))],
    ['fail', ({ host }) => (host.attach = async () => Promise.reject(new Error('broken')))],
    ['do not start', ({ run }) => void run.mockRejectedValue(new Error('no space left'))],
  ])('ends when its own backends %s as well', async (_what, spoil) => {
    const first = await daemon('first');
    const backends = own();
    spoil(backends);
    const { connector, ended } = connecting(undefined, backends);
    await connector.start();
    await lose(first);
    expect((await ask('tools/list')).error?.message).toContain('before this request could run');
    await ended;
  });

  it('forgets about a client that no longer waits, while it looks for a daemon', async () => {
    const first = await daemon('first');
    let looked: () => void;
    const looking = new Promise<void>((resolve) => (looked = resolve));
    const relaunch = jest.fn(async () => {
      input.write(line({ method: 'notifications/cancelled', params: { requestId: 1 } }));
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
      looked();
      return false;
    });
    const { connector, backends } = connecting(relaunch);
    await connector.start();
    await lose(first);
    void ask('tools/list');
    await looking;
    const second = await daemon('second');
    await second.attached;
    expect(await ask('tools/list')).toMatchObject({ result: 'second' });
    expect(backends.run).not.toHaveBeenCalled();
    await connector.stop();
  });

  describe('when the client hangs up and there is no session', () => {
    it('ends at once if nothing is left to answer', async () => {
      const first = await daemon('first');
      const { connector, relaunch, ended } = connecting();
      await connector.start();
      await lose(first);
      input.end();
      await ended;
      expect(relaunch).not.toHaveBeenCalled();
    });

    it('still answers what a script asked before it closed its input', async () => {
      const first = await daemon('first');
      const relaunch = jest.fn(async () => {
        await daemon('second');
        return true;
      });
      const { connector, ended } = connecting(relaunch);
      await connector.start();
      await lose(first);
      const answer = ask('tools/call');
      input.end();
      expect(await answer).toMatchObject({ result: 'second' });
      await ended;
    });

    it('ends within the time a client gives it, and lets go of a session that comes too late', async () => {
      const first = await daemon('first');
      let launched: (started: boolean) => void = () => undefined;
      const { connector, backends, ended } = connecting(
        jest.fn(() => new Promise<boolean>((resolve) => (launched = resolve)))
      );
      await connector.start();
      await lose(first);
      const answer = ask('tools/call');
      const since = Date.now();
      input.end();
      expect((await answer).error?.message).toContain('before this request could run');
      await ended;
      expect(Date.now() - since).toBeLessThan(4000);

      const late = await daemon('late');
      launched(true);
      const [socket] = await late.attached;
      await once(socket as net.Socket, 'close');
      expect(backends.run).not.toHaveBeenCalled();
    }, 20_000);
  });
});
