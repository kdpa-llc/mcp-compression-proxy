import { describe, it, expect, jest, afterEach, beforeEach } from '@jest/globals';
import childProcess, { type ChildProcess, type SpawnOptions } from 'child_process';
import { EventEmitter } from 'events';
import net from 'net';
import { PassThrough } from 'stream';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createInterface } from 'readline';
import { text } from 'stream/consumers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { attachToDaemon } from '../../src/daemon/bridge.js';
import { connectToDaemon } from '../../src/daemon/connect.js';
import { claimPidFile, launchDaemon, removeDaemonFiles } from '../../src/daemon/launcher.js';
import { ATTACH_PROTOCOL, isAttachRequest, readLine, stringEnv, type Resume } from '../../src/daemon/protocol.js';
import { Relay } from '../../src/daemon/relay.js';
import { SessionHost } from '../../src/daemon/session-host.js';
import { ProxySession } from '../../src/proxy/session.js';
import { StreamClientTransport } from '../helpers/stream-transport.js';
import { daemonFixture } from '../helpers/daemon-fixture.js';
import { processTree } from '../helpers/process-tree.js';

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'mcpd-')));
}

/** A fake daemon that answers each connection with `reply(firstLine, socket)`. */
async function fakeDaemon(socketPath: string, reply: (line: string, socket: net.Socket) => void) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    readLine(socket).then(
      ({ line }) => reply(line, socket),
      () => undefined
    );
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

describe('attach protocol', () => {
  it('recognises an attach request', () => {
    const request = { type: 'attach', protocol: 1, version: '1', cwd: '/', env: {} };
    expect(isAttachRequest(request)).toBe(true);
    expect(isAttachRequest({ ...request, env: undefined })).toBe(false);
    expect(isAttachRequest({ ...request, type: 'call' })).toBe(false);
    expect(isAttachRequest({ id: '1', method: 'tools' })).toBe(false);
    expect(isAttachRequest(null)).toBe(false);
    expect(isAttachRequest('attach')).toBe(false);
  });

  it('keeps only string variables', () => {
    expect(stringEnv({ A: 'a', B: undefined })).toEqual({ A: 'a' });
  });

  describe('readLine', () => {
    it('returns the first line and what followed it, then stops reading', async () => {
      const stream = new PassThrough();
      const pending = readLine(stream);
      stream.write('{"a":');
      stream.write('1}\nrest');
      const { line, rest } = await pending;
      expect(line).toBe('{"a":1}');
      expect(rest.toString()).toBe('rest');
      expect(stream.isPaused()).toBe(true);
    });

    it('accepts string chunks', async () => {
      const stream = new PassThrough({ encoding: 'utf-8' });
      const pending = readLine(stream);
      stream.write('hello\n');
      expect((await pending).line).toBe('hello');
    });

    it('fails on an overlong line, an early end, an error or a timeout', async () => {
      const long = new PassThrough();
      const tooLong = readLine(long, { maxBytes: 4 });
      long.write('12345');
      await expect(tooLong).rejects.toThrow('exceeds 4 bytes');

      const ended = new PassThrough();
      const early = readLine(ended);
      ended.end('partial');
      await expect(early).rejects.toThrow('closed before a complete line');

      const broken = new PassThrough();
      const failed = readLine(broken);
      broken.destroy(new Error('reset'));
      await expect(failed).rejects.toThrow('reset');

      const dropped = new PassThrough();
      const lost = readLine(dropped);
      dropped.destroy();
      await expect(lost).rejects.toThrow('closed before a complete line');

      await expect(readLine(new PassThrough(), { timeoutMs: 10 })).rejects.toThrow('No reply within 10ms');
    });
  });
});

describe('attachToDaemon', () => {
  const dirs: string[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const at = (socketPath: string, timeoutMs?: number) => ({
    socketPath,
    version: '1.0.0',
    cwd: '/work',
    env: { A: 'b' },
    timeoutMs,
  });

  async function daemonAt(reply: (line: string, socket: net.Socket) => void) {
    const dir = tempDir();
    dirs.push(dir);
    const socketPath = join(dir, 'd.sock');
    servers.push(await fakeDaemon(socketPath, reply));
    return socketPath;
  }

  it('reports a missing daemon', async () => {
    const dir = tempDir();
    dirs.push(dir);
    const result = await attachToDaemon(at(join(dir, 'none.sock')));
    expect(result).toMatchObject({ attached: false, reason: expect.stringContaining('ENOENT') });
  });

  it('sends the attach request and hands over the connection once attached', async () => {
    let received: unknown;
    const socketPath = await daemonAt((line, socket) => {
      received = JSON.parse(line);
      socket.write('{"type":"attached","session":"s1"}\nearly');
      socket.once('data', (data) => socket.end(`echo:${data}`));
      socket.resume();
    });
    const result = await attachToDaemon({ ...at(socketPath), resume: { shown: { mock: 'digest' } } });
    if (!result.attached) throw new Error(result.reason);
    expect(result.session).toBe('s1');
    expect(received).toEqual({
      type: 'attach',
      protocol: ATTACH_PROTOCOL,
      version: '1.0.0',
      cwd: '/work',
      env: { A: 'b' },
      resume: { shown: { mock: 'digest' } },
    });
    expect(result.rest.toString()).toBe('early');
    result.stream.write('ping');
    expect(await text(result.stream)).toBe('echo:ping');
  });

  it('passes on a refusal, and rejects an unreadable reply or none in time', async () => {
    const refusing = await daemonAt((_line, socket) =>
      socket.end('{"type":"refused","code":"version-mismatch","message":"old","daemonVersion":"0.9","stopping":true}\n')
    );
    expect(await attachToDaemon(at(refusing))).toEqual({
      attached: false,
      reason: 'old',
      code: 'version-mismatch',
      stopping: true,
    });

    const garbled = await daemonAt((_line, socket) => socket.write('not json\n'));
    expect(await attachToDaemon(at(garbled))).toMatchObject({
      attached: false,
      reason: 'The daemon sent an unreadable reply',
    });

    const silent = await daemonAt(() => undefined);
    expect(await attachToDaemon(at(silent, 20))).toMatchObject({
      attached: false,
      reason: 'No reply within 20ms',
    });
  });
});

describe('connectToDaemon', () => {
  const dirs: string[] = [];
  const servers: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function setup() {
    const dir = tempDir();
    dirs.push(dir);
    const socketPath = join(dir, 'd.sock');
    const accept = async () =>
      servers.push(
        await fakeDaemon(socketPath, (_line, socket) => socket.write('{"type":"attached","session":"s"}\n'))
      );
    const options = { socketPath, version: '1', cwd: '/', env: {} };
    return { socketPath, accept, options };
  }

  it('uses a running daemon without starting another', async () => {
    const { accept, options } = setup();
    await accept();
    const launch = jest.fn(async () => true);
    expect(await connectToDaemon({ ...options, launch })).toMatchObject({ attached: true });
    expect(launch).not.toHaveBeenCalled();
  });

  it('starts a daemon when none answers, and reports one that will not start', async () => {
    const { accept, options } = setup();
    const launch = jest.fn(async () => {
      await accept();
      return true;
    });
    expect(await connectToDaemon({ ...options, launch })).toMatchObject({ attached: true });
    expect(launch).toHaveBeenCalledTimes(1);

    const other = setup();
    expect(await connectToDaemon({ ...other.options, launch: async () => false })).toEqual({
      attached: false,
      reason: 'The daemon did not start; see its log',
    });
    const failing = async () => Promise.reject(new Error('spawn EAGAIN'));
    expect(await connectToDaemon({ ...other.options, launch: failing })).toEqual({
      attached: false,
      reason: 'The daemon did not start; spawn EAGAIN',
    });
    expect(await connectToDaemon(other.options)).toMatchObject({ attached: false });
  });

  it('waits for a daemon making way for this version, then starts one', async () => {
    const { socketPath, options } = setup();
    let exiting: { close: () => Promise<void> } | undefined = await fakeDaemon(socketPath, (_line, socket) =>
      socket.end('{"type":"refused","code":"version-mismatch","message":"old","daemonVersion":"0","stopping":true}\n')
    );
    const running = jest.fn(async () => {
      await exiting?.close();
      exiting = undefined;
      return false;
    });
    const launch = jest.fn(async () => {
      servers.push(
        await fakeDaemon(socketPath, (_line, socket) => socket.write('{"type":"attached","session":"new"}\n'))
      );
      return true;
    });
    expect(await connectToDaemon({ ...options, launch, isRunning: running })).toMatchObject({
      attached: true,
      session: 'new',
    });
    expect(running).toHaveBeenCalled();
  });

  it('gives up on a daemon of another version that is still serving', async () => {
    const { socketPath, options } = setup();
    servers.push(
      await fakeDaemon(socketPath, (_line, socket) =>
        socket.end('{"type":"refused","code":"version-mismatch","message":"busy","daemonVersion":"0","stopping":false}\n')
      )
    );
    const launch = jest.fn(async () => true);
    expect(await connectToDaemon({ ...options, launch })).toMatchObject({ attached: false, reason: 'busy' });
    expect(launch).not.toHaveBeenCalled();
  });

  it('checks for itself that a daemon making way has exited', async () => {
    const { socketPath, options } = setup();
    const exiting = await fakeDaemon(socketPath, (_line, socket) => {
      socket.end('{"type":"refused","code":"version-mismatch","message":"old","daemonVersion":"0","stopping":true}\n');
      void exiting.close();
    });
    const launch = jest.fn(async () => false);
    expect(await connectToDaemon({ ...options, launch })).toMatchObject({ attached: false });
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('waits no longer than it was told for a daemon to exit', async () => {
    const { socketPath, options } = setup();
    servers.push(
      await fakeDaemon(socketPath, (_line, socket) =>
        socket.end('{"type":"refused","code":"version-mismatch","message":"old","daemonVersion":"0","stopping":true}\n')
      )
    );
    const started = Date.now();
    const result = await connectToDaemon({
      ...options,
      launch: async () => false,
      isRunning: async () => true,
      stopWaitMs: 150,
    });
    expect(result.attached).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });
});

const DAEMON = 'node /package/dist/cli/daemon.js';

/** Have the system tell what each process runs, the way macOS does; undefined where it does not say. */
function commandsAre(command: (pid: number) => string | undefined) {
  const read = fs.readFileSync;
  jest.spyOn(fs, 'readFileSync').mockImplementation(((path: string, encoding: 'utf-8') => {
    if (path.startsWith('/proc/')) throw new Error('ENOENT');
    return read(path, encoding);
  }) as typeof read);
  return jest.spyOn(childProcess, 'execFileSync').mockImplementation((_ps, args) => {
    const said = command(Number((args as string[]).at(-1)));
    if (said === undefined) throw new Error('ps: not found');
    return `${said}\n`;
  });
}

describe('the PID file', () => {
  let dir: string;
  let pidFile: string;
  beforeEach(() => {
    dir = tempDir();
    pidFile = join(dir, 'daemon.pid');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  const named = () => readFileSync(pidFile, 'utf-8');
  /** Every process but these daemons is gone. */
  const onlyAlive = (...pids: number[]) => {
    commandsAre(() => DAEMON);
    jest.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pids.includes(pid as number)) return true;
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });
  };

  it('is claimed once, and taken over from a dead daemon, which it names', async () => {
    onlyAlive(41, 42);
    expect(await claimPidFile(pidFile, 41)).toEqual({ claimed: true });
    expect(named()).toBe('41');
    expect(await claimPidFile(pidFile, 42)).toEqual({ claimed: false });

    writeFileSync(pidFile, '40');
    expect(await claimPidFile(pidFile, 42)).toEqual({ claimed: true, died: 40 });
    // Numbers come back, in a container at every start.
    expect(await claimPidFile(pidFile, 42)).toEqual({ claimed: true, died: 42 });
    writeFileSync(pidFile, 'garbage');
    expect(await claimPidFile(pidFile, 43)).toEqual({ claimed: true });
    expect(named()).toBe('43');
    expect(readdirSync(dir)).toEqual(['daemon.pid']);
  });

  it('goes to one of all the daemons that find the same dead one', async () => {
    const daemons = [51, 52, 53, 54, 55];
    onlyAlive(...daemons);
    writeFileSync(pidFile, '50');
    const claims = await Promise.all(daemons.map((pid) => claimPidFile(pidFile, pid)));
    const winner = claims.findIndex(({ claimed }) => claimed);
    expect(claims[winner].died).toBe(50);
    expect(claims.filter(({ claimed }) => claimed)).toHaveLength(1);
    expect(named()).toBe(String(daemons[winner]));
  });

  it('is looked at by one process at a time, and a lock whose owner died is ignored', async () => {
    onlyAlive(61);
    writeFileSync(pidFile, '60');
    const lock = `${pidFile}.lock`;
    writeFileSync(lock, '');
    const claiming = claimPidFile(pidFile, 61);
    expect(named()).toBe('60');
    rmSync(lock);
    expect(await claiming).toMatchObject({ claimed: true });

    // Gone by the time it is looked at.
    writeFileSync(lock, '');
    jest.spyOn(fs, 'statSync').mockImplementationOnce(() => {
      rmSync(lock);
      return undefined;
    });
    expect(await claimPidFile(pidFile, 61)).toMatchObject({ claimed: true });

    for (const left of [Date.now() - 60_000, Date.now() + 60_000]) {
      writeFileSync(lock, '');
      utimesSync(lock, new Date(left), new Date(left));
      expect(await claimPidFile(pidFile, 61)).toMatchObject({ claimed: true });
    }
    expect(readdirSync(dir)).toEqual(['daemon.pid']);
  });

  it('counts as taken by a process that may not be signalled, unless it is another program', async () => {
    writeFileSync(pidFile, '777');
    jest.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    let command: string | undefined;
    const ps = commandsAre(() => command);
    // Not known, and so it may be one.
    expect(await claimPidFile(pidFile, 1)).toEqual({ claimed: false });
    command = DAEMON;
    expect(await claimPidFile(pidFile, 1)).toEqual({ claimed: false });
    command = 'vim /notes/daemon.json';
    expect(await claimPidFile(pidFile, 1)).toEqual({ claimed: true, died: 777 });
    expect(ps).toHaveBeenLastCalledWith('ps', ['-ww', '-o', 'command=', '-p', '777'], expect.anything());
  });

  it('is judged on Linux by what /proc says: a dead process that nobody has collected holds nothing', async () => {
    const read = fs.readFileSync;
    const proc = { stat: '778 (node (x)) S 1 778 778 0', cmdline: 'node\0/package/dist/cli/daemon.js\0' };
    jest.spyOn(process, 'kill').mockReturnValue(true);
    jest.spyOn(fs, 'readFileSync').mockImplementation(((path: string, encoding: 'utf-8') =>
      proc[/^\/proc\/778\/(stat|cmdline)$/.exec(path)?.[1] as keyof typeof proc] ?? read(path, encoding)) as typeof read);
    const ps = jest.spyOn(childProcess, 'execFileSync');
    const claim = () => {
      writeFileSync(pidFile, '778');
      return claimPidFile(pidFile, 1);
    };
    expect(await claim()).toEqual({ claimed: false });
    // The second is what a part of the kernel shows.
    for (const cmdline of ['vim\0notes\0', '']) {
      proc.cmdline = cmdline;
      expect(await claim()).toEqual({ claimed: true, died: 778 });
    }
    Object.assign(proc, { stat: '778 (node (x)) Z 1 778 778 0', cmdline: '' });
    expect(await claim()).toEqual({ claimed: true, died: 778 });
    expect(ps).not.toHaveBeenCalled();
  });

  it('is not claimed where it cannot be written, and the reason is passed on', async () => {
    await expect(claimPidFile(join(dir, 'missing', 'daemon.pid'))).rejects.toThrow('ENOENT');
    mkdirSync(pidFile);
    await expect(claimPidFile(pidFile, 5)).rejects.toThrow();
    expect(existsSync(`${pidFile}.lock`)).toBe(false);
  });

  it("is removed with a daemon's other files, but not once another daemon has it", async () => {
    const files = { pidFile, socketPath: join(dir, 'daemon.sock'), readyFile: join(dir, 'daemon.ready') };
    const write = (pid: string) => Object.values(files).forEach((file) => writeFileSync(file, pid));
    write('72');
    await removeDaemonFiles(71, files);
    expect(readdirSync(dir)).toHaveLength(3);
    await removeDaemonFiles(72, files);
    expect(readdirSync(dir)).toEqual([]);
    write('not-a-number');
    await removeDaemonFiles(undefined, files);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('daemon launcher', () => {
  let dir: string;
  let options: { daemonScript: string; socketPath: string; pidFile: string; timeoutMs: number };
  let server: { close: () => Promise<void> } | undefined;
  beforeEach(() => {
    dir = tempDir();
    options = { daemonScript: 'daemon.js', socketPath: join(dir, 'd.sock'), pidFile: join(dir, 'd.pid'), timeoutMs: 5000 };
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await server?.close();
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A spawn whose child reports `event` a moment later. */
  const spawning = (event: 'exit' | 'error', then: (command: string) => void) =>
    jest.fn((command: string, _args: string[], _options: SpawnOptions) => {
      const child = Object.assign(new EventEmitter(), { unref: jest.fn() });
      setImmediate(() => child.emit(event, new Error('ENOENT')));
      then(command);
      return child as unknown as ChildProcess;
    });
  const answer = async () => {
    server = await fakeDaemon(options.socketPath, (line, socket) =>
      socket.write(JSON.stringify({ id: JSON.parse(line).id, result: { running: true } }) + '\n')
    );
  };
  /** The PID file's holder is there for so many looks, and then gone. */
  const holderGoneAfter = (looks: number) => {
    const kill = jest.spyOn(process, 'kill').mockImplementation(() => {
      if (kill.mock.calls.length <= looks) return true;
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });
    return kill;
  };

  it('has a shell start the daemon, detached, and waits until it answers', async () => {
    const spawnFn = spawning('exit', () => void answer());
    expect(await launchDaemon({ ...options, spawnFn, env: { X: '1' }, platform: 'linux' })).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    // Constant: no path is part of it.
    expect(spawnFn).toHaveBeenCalledWith('/bin/sh', ['-c', expect.not.stringContaining('daemon.js')], {
      detached: true,
      stdio: 'ignore',
      env: { X: '1', MCP_DAEMON_NODE: process.execPath, MCP_DAEMON_SCRIPT: 'daemon.js' },
    });
    expect((spawnFn.mock.results[0].value as ChildProcess).unref).toHaveBeenCalled();
  });

  it.each([
    ['without a shell', 'linux' as const, 2],
    ['on Windows', 'win32' as const, 1],
  ])('starts the daemon itself %s', async (_where, platform, spawns) => {
    const spawnFn = spawning('error', (command) => command === process.execPath && void answer());
    expect(await launchDaemon({ ...options, spawnFn, platform })).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(spawns);
    expect(spawnFn).toHaveBeenLastCalledWith(
      process.execPath,
      ['daemon.js'],
      expect.objectContaining({ detached: true })
    );
  });

  it('starts none while a living one holds the PID file, and one when it is gone', async () => {
    writeFileSync(options.pidFile, '4242');
    const ps = commandsAre(() => DAEMON);
    const looks = holderGoneAfter(3);
    let looked = 0;
    const spawnFn = spawning('exit', () => {
      looked = looks.mock.calls.length;
      void answer();
    });
    expect(await launchDaemon({ ...options, spawnFn })).toBe(true);
    expect(looked).toBe(4);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(ps).toHaveBeenCalledTimes(1);
  });

  it('starts one at once when a killed daemon has left a PID that is another program by now', async () => {
    writeFileSync(options.pidFile, '4242');
    const ps = commandsAre(() => 'node /elsewhere/server.js');
    const looks = holderGoneAfter(Infinity);
    let looked = 0;
    const spawnFn = spawning('exit', () => {
      looked = looks.mock.calls.length;
      setTimeout(() => void answer(), 120);
    });
    expect(await launchDaemon({ ...options, spawnFn })).toBe(true);
    expect(looked).toBe(1);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(ps).toHaveBeenCalledTimes(1);
  });

  it('only waits, without a script, for a daemon that others start', async () => {
    const spawnFn = spawning('exit', () => undefined);
    const waiting = launchDaemon({ ...options, daemonScript: undefined, spawnFn });
    await answer();
    expect(await waiting).toBe(true);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('gives up on a daemon that never answers, and at once on one that is gone again', async () => {
    expect(await launchDaemon({ ...options, spawnFn: spawning('exit', () => undefined), timeoutMs: 200 })).toBe(false);

    commandsAre(() => DAEMON);
    holderGoneAfter(2);
    const spawnFn = spawning('exit', () => writeFileSync(options.pidFile, '4242'));
    // Far longer than this test may take.
    expect(await launchDaemon({ ...options, spawnFn, timeoutMs: 600_000 })).toBe(false);
    expect(spawnFn).toHaveBeenCalledTimes(1);
  });
});

describe('daemon launcher, spawning for real', () => {
  it('leaves the daemon running as no descendant of whoever started it, with the environment meant for it', async () => {
    const dir = tempDir();
    const socketPath = join(dir, 'd.sock');
    const pidFile = join(dir, 'd.pid');
    const envFile = join(dir, 'env.json');
    const daemonScript = join(dir, "it's a $HOME `daemon.js"); // a name the shell must not take apart
    writeFileSync(
      daemonScript,
      `require('fs').writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));
      require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setTimeout(() => process.exit(0), 20000);
      require('net').createServer((socket) => {
        socket.once('data', (data) => {
          const { id } = JSON.parse(String(data).split('\\n')[0]);
          socket.end(JSON.stringify({ id, result: { running: true } }) + '\\n');
        });
      }).listen(${JSON.stringify(socketPath)});`
    );
    try {
      const env = { PATH: process.env.PATH, MINE: '$HOME "a" b' };
      expect(await launchDaemon({ daemonScript, socketPath, pidFile, env })).toBe(true);
      const { PATH, MINE, ...others } = JSON.parse(readFileSync(envFile, 'utf-8'));
      expect({ PATH, MINE }).toEqual(env);
      // Shells and systems add a few of their own.
      expect(Object.keys(others).filter((name) => name.startsWith('MCP_'))).toEqual([]);
      const daemon = Number(readFileSync(pidFile, 'utf-8'));
      const ours = processTree(process.pid).map(({ pid }) => pid);
      expect(ours).toContain(process.pid);
      expect(ours).not.toContain(daemon);
      process.kill(daemon, 'SIGKILL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});

describe('SessionHost', () => {
  type Fixture = ReturnType<typeof daemonFixture>;
  let fixture: Fixture | undefined;
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await fixture?.cleanup();
    fixture = undefined;
  });

  async function hostOn(onRetire = jest.fn(), maxMessageBytes?: number) {
    fixture = daemonFixture();
    const current = fixture;
    const host = new SessionHost({
      version: '1.0.0',
      pool: current.pool,
      models: current.models,
      services: current.services,
      maxMessageBytes,
      onRetire,
    });
    const server = net.createServer((socket) => {
      readLine(socket).then(({ line, rest }) => host.attach(socket, JSON.parse(line), rest));
    });
    await new Promise<void>((resolve) => server.listen(current.socketPath, resolve));
    closers.push(async () => {
      await host.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return { host, fixture: current, onRetire };
  }

  async function connect(fixture: Fixture, version = '1.0.0', resume?: Resume) {
    const toDaemon = new PassThrough();
    const fromDaemon = new PassThrough();
    const { socketPath, project: cwd, env } = fixture;
    const result = await attachToDaemon({ socketPath, version, cwd, env, resume });
    if (!result.attached) return { result };
    const relay = new Relay(toDaemon, fromDaemon);
    void relay.use(result.stream, result.rest);
    const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
    const told = new Promise<void>((resolve) =>
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve())
    );
    await client.connect(new StreamClientTransport(fromDaemon, toDaemon));
    closers.push(() => client.close());
    /** `told` resolves when the client is asked to list its tools again. */
    return { result, relay, client, told };
  }

  const pidOf = async (client: Client) =>
    ((await client.callTool({ name: 'mock__tool_000', arguments: { input: '@pid' } })) as CallToolResult).content
      .map((item) => (item.type === 'text' ? item.text : ''))
      .join('');

  it("serves each attached client from its project's config, sharing one backend process", async () => {
    const { host, fixture } = await hostOn();
    const a = await connect(fixture);
    const b = await connect(fixture);
    expect(a.result).toMatchObject({ attached: true });

    const tools = await a.client?.listTools();
    expect(tools?.tools.map((tool) => tool.name)).toContain('mock__tool_002');
    expect(await pidOf(a.client as Client)).toBe(await pidOf(b.client as Client));
    expect(host.size).toBe(2);
    expect(host.status()).toEqual([
      expect.objectContaining({ cwd: fixture.project }),
      expect.objectContaining({ cwd: fixture.project }),
    ]);
    expect(fixture.pool.statuses()).toEqual([expect.objectContaining({ holders: 2 })]);

    await a.client?.close();
    await tick(50);
    expect(host.size).toBe(1);
    expect(fixture.pool.statuses()).toEqual([expect.objectContaining({ holders: 1 })]);
  }, 20000);

  it('makes way for another version once its sessions end', async () => {
    const { host, fixture, onRetire } = await hostOn();
    const current = await connect(fixture);

    const newer = await connect(fixture, '2.0.0');
    expect(newer.result).toMatchObject({ attached: false, code: 'version-mismatch', stopping: false });
    const late = await connect(fixture);
    expect(late.result).toMatchObject({ attached: false, code: 'retiring' });
    expect(onRetire).not.toHaveBeenCalled();

    await current.client?.close();
    await tick(50);
    expect(host.size).toBe(0);
    expect(onRetire).toHaveBeenCalledTimes(1);
  }, 20000);

  it('exits at once for another version when no one is attached', async () => {
    const { fixture, onRetire } = await hostOn();
    const newer = await connect(fixture, '2.0.0');
    expect(newer.result).toMatchObject({ attached: false, stopping: true });
    expect(onRetire).toHaveBeenCalledTimes(1);
  });

  it('goes on with a client of another release that has lost its daemon, and stays for its own', async () => {
    const { host, fixture, onRetire } = await hostOn();
    const older = await connect(fixture, '0.9.0', {});
    expect((await older.client?.listTools())?.tools).not.toEqual([]);
    expect((await connect(fixture)).result.attached).toBe(true);
    expect(host.size).toBe(2);
    expect(onRetire).not.toHaveBeenCalled();
  }, 20000);

  /**
   * What a client of 1.7.0 writes, by hand: one that has run for weeks goes on
   * with the daemons of later releases. If this has to change, so has the
   * number of ATTACH_PROTOCOL.
   */
  async function clientOf170({ socketPath, project: cwd, env }: Fixture, protocol = 1) {
    const socket = net.createConnection({ path: socketPath });
    closers.push(() => void socket.destroy());
    const heard: Array<Record<string, unknown>> = [];
    const lines = createInterface({ input: socket }).on('line', (line) => heard.push(JSON.parse(line)));
    const send = (message: object) => socket.write(`${JSON.stringify(message)}\n`);
    send({ type: 'attach', protocol, version: '1.7.0', cwd, env, resume: { shown: { '': 'full x', mock: 'y' } } });
    return { send, heard, closed: new Promise((resolve) => lines.once('close', resolve)) };
  }

  it('understands what clients of earlier releases say, and says what they understand', async () => {
    const { fixture } = await hostOn();
    const { send, heard, closed } = await clientOf170(fixture);
    const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } };
    send({ jsonrpc: '2.0', id: 'mcp-compression-proxy/1', method: 'initialize', params });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mock__tool_000', arguments: { input: 'x' } } });
    send({ jsonrpc: '2.0', method: 'notifications/mcp-compression-proxy/input_ended' });
    await closed;

    expect(heard[0]).toEqual({ type: 'attached', session: expect.any(String) });
    const answered = heard.filter(({ result }) => result).map(({ id }) => id);
    expect(answered.sort()).toEqual([1, 2, 'mcp-compression-proxy/1']);
    expect(heard).toContainEqual({
      jsonrpc: '2.0',
      method: 'notifications/mcp-compression-proxy/tools_shown',
      params: { shown: { '': expect.stringMatching(/^full /), mock: expect.any(String) } },
    });
  }, 20000);

  it('refuses one that speaks another protocol, and stays', async () => {
    const { fixture, onRetire } = await hostOn();
    const { heard, closed } = await clientOf170(fixture, ATTACH_PROTOCOL + 1);
    await closed;
    expect(heard).toEqual([
      { type: 'refused', code: 'version-mismatch', message: expect.any(String), daemonVersion: '1.0.0', stopping: false },
    ]);
    expect(onRetire).not.toHaveBeenCalled();
    expect((await connect(fixture)).result.attached).toBe(true);
  }, 20000);

  it('takes on a client with what its last session had shown it', async () => {
    const { fixture } = await hostOn();
    const { client, relay } = await connect(fixture);
    await client?.listTools();
    const { shown } = relay?.resume as Resume;
    expect(Object.keys(shown ?? {}).sort()).toEqual(['', 'mock']);

    const announced = () =>
      jest.mocked(fixture.logger.debug).mock.calls.filter(([message]) => String(message).startsWith('The tools changed'));
    const same = await connect(fixture, '1.0.0', { shown });
    await same.client?.listTools();
    expect(announced()).toEqual([]);
    const other = await connect(fixture, '1.0.0', { shown: { ...shown, mock: 'other tools' } });
    await other.told;
    expect(announced()).toHaveLength(1);

    jest.spyOn(ProxySession.prototype, 'resume').mockRejectedValueOnce(new Error('no tools'));
    const failing = await connect(fixture, '1.0.0', { shown });
    expect(fixture.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: new Error('no tools') }),
      'Could not look for changed tools'
    );
    expect((await failing.client?.listTools())?.tools).not.toEqual([]);
  }, 20000);

  it('has one entry to say for a client that comes and one for a client that goes', async () => {
    const { host, fixture } = await hostOn();
    const first = await connect(fixture);
    await first.client?.listTools();
    await first.client?.close();
    const second = await connect(fixture, '1.0.0', {});
    await second.client?.close();
    await host.closeAll();

    // The pool, which the daemon gives a quieter logger, is not part of this.
    const entries = jest.mocked(fixture.logger.info).mock.calls.filter(([about]) => 'session' in (about as object));
    const cwd = fixture.project;
    const [one, other] = [first, second].map(({ result }) => (result.attached ? result.session : ''));
    expect(entries).toEqual(
      expect.arrayContaining([
        [{ session: one, cwd, resumed: undefined }, 'MCP session attached'],
        [{ session: one, cwd }, 'MCP session detached'],
        [{ session: other, cwd, resumed: true }, 'MCP session attached'],
        [{ session: other, cwd }, 'MCP session detached'],
      ])
    );
    expect(entries).toHaveLength(4);
  }, 20000);

  it('serves a message sent right behind the attach request', async () => {
    const { fixture } = await hostOn();
    const socket = net.createConnection({ path: fixture.socketPath });
    closers.push(() => void socket.destroy());
    let received = '';
    const answered = new Promise<void>((resolve) =>
      socket.on('data', (data) => {
        received += String(data);
        if (received.includes('"id":7')) resolve();
      })
    );
    const attach = { type: 'attach', protocol: ATTACH_PROTOCOL, version: '1.0.0', cwd: fixture.project, env: fixture.env };
    socket.write(JSON.stringify(attach) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }) + '\n');
    await answered;

    const [reply, response] = received.trim().split('\n').map((line) => JSON.parse(line));
    expect(reply).toMatchObject({ type: 'attached' });
    expect(response).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
  }, 20000);

  /** An attached client that writes its own messages. */
  async function script(fixture: Fixture) {
    const input = new PassThrough();
    const output = new PassThrough();
    let received = '';
    output.on('data', (chunk) => (received += String(chunk)));
    const { socketPath, project: cwd, env } = fixture;
    const attached = await attachToDaemon({ socketPath, version: '1.0.0', cwd, env });
    if (!attached.attached) throw new Error(attached.reason);
    const closed = new Relay(input, output).use(attached.stream, attached.rest);
    const clientInfo = { name: 'script', version: '1' };
    const line = (message: Record<string, unknown>) => JSON.stringify({ jsonrpc: '2.0', ...message });
    const call = (id: number, wait: number) =>
      line({ id, method: 'tools/call', params: { name: 'mock__tool_000', arguments: { input: `@wait:${wait}` } } });
    input.write(
      `${line({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo } })}\n` +
        `${line({ method: 'notifications/initialized' })}\n`
    );
    const answers = () => received.trim().split('\n').map((text) => JSON.parse(text) as { id: number });
    return { input, closed, call, answers };
  }

  it('answers all that a client asked before it closed its input, then lets it go', async () => {
    const { host, fixture } = await hostOn();
    const { input, closed, call, answers } = await script(fixture);
    // The last one without a newline, which ends with the input as well.
    input.end(`${call(2, 200)}\n${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/other' })}\n${call(3, 0)}`);
    await closed;
    expect(answers().map(({ id }) => id)).toEqual([1, 3, 2]);
    await tick(50);
    expect(host.size).toBe(0);
  }, 20000);

  it('lets go at once of a client that is gone, with a call still running', async () => {
    const { host, fixture } = await hostOn();
    const socket = net.createConnection({ path: fixture.socketPath });
    const attach = { type: 'attach', protocol: ATTACH_PROTOCOL, version: '1.0.0', cwd: fixture.project, env: fixture.env };
    const params = { name: 'mock__tool_000', arguments: { input: '@wait:5000' } };
    socket.write(`${JSON.stringify(attach)}\n${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })}\n`);
    await new Promise((resolve) => socket.once('data', resolve));
    await tick(200);
    expect(host.size).toBe(1);
    socket.destroy();
    await tick(100);
    expect(host.size).toBe(0);
  }, 20000);

  it('hangs up on a message longer than it reads, instead of never answering again', async () => {
    const { host, fixture } = await hostOn(undefined, 100_000);
    const { input, closed } = await script(fixture);
    input.write(`${'x'.repeat(200_000)}\n`);
    await closed;
    await tick(50);
    expect(host.size).toBe(0);
  }, 20000);

  it('lets go of the backends of a client that leaves while they connect', async () => {
    fixture = daemonFixture();
    const host = new SessionHost({
      version: '1.0.0',
      pool: fixture.pool,
      models: fixture.models,
      services: fixture.services,
    });
    const socket = new PassThrough();
    const attaching = host.attach(socket, {
      type: 'attach',
      protocol: ATTACH_PROTOCOL,
      version: '1.0.0',
      cwd: fixture.project,
      env: fixture.env,
    });
    socket.destroy();
    await attaching;
    // Destroying a socket tells its listeners a moment later.
    await new Promise((resolve) => setImmediate(resolve));
    expect(host.size).toBe(0);
    expect(fixture.pool.statuses().every((status) => status.holders === 0)).toBe(true);
  }, 20000);
});
