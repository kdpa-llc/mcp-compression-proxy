import { spawn } from 'child_process';
import { once } from 'events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createInterface } from 'readline';
import { settledWithin } from '../../src/utils/settled-within.js';
import { testProcessEnv } from '../helpers/test-process-env.js';

const initialize = {
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gone', version: '1' } },
};

describe('a client that goes away without a word', () => {
  function start(mock = 'multi-tool-server.js', ...mode: string[]) {
    const home = mkdtempSync(join(tmpdir(), 'mcp-client-gone-'));
    const configPath = join(home, 'servers.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: [
          {
            name: 'multi',
            command: process.execPath,
            args: [join(process.cwd(), 'tests/__mocks__', mock), join(home, 'pid'), ...mode],
          },
        ],
      })
    );
    const proxy = spawn(process.execPath, [join(process.cwd(), 'dist/index.js'), '--config', configPath], {
      cwd: home,
      env: { ...testProcessEnv(home), LOG_LEVEL: 'info' },
    });
    const stop = () => {
      proxy.kill('SIGKILL');
      rmSync(home, { recursive: true, force: true });
    };
    const backend = () => Number(readFileSync(join(home, 'pid'), 'utf-8'));
    return { proxy, exited: once(proxy, 'exit'), stop, backend };
  }

  /** Whether a process ended; one that did not is stopped, so as not to stay behind. */
  function ended(pid: number): boolean {
    try {
      process.kill(pid, 'SIGKILL');
      return false;
    } catch {
      return true;
    }
  }

  /** A proxy that is waiting for its backend to answer a call. */
  async function busy(...mode: string[]) {
    const started = start('stubborn-server.js', ...mode);
    const { proxy } = started;
    proxy.stderr.resume();
    const send = (message: Record<string, unknown>) =>
      proxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const answer = once(createInterface({ input: proxy.stdout }), 'line');
    send(initialize);
    await answer;
    const listed = once(proxy.stdout, 'data');
    send({ id: 2, method: 'tools/list' });
    await listed;
    send({ id: 3, method: 'tools/call', params: { name: 'multi__wait', arguments: {} } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    return started;
  }

  // As the MCP SDK's client stops a server: it closes the input, sends SIGTERM
  // when that is not enough, and kills the server two seconds later.
  it.each([
    ['one that stops when told to', []],
    ['one that has to be killed', ['deaf']],
  ])('leaves no backend behind when it is stopped in the middle of a call: %s', async (_label, mode) => {
    const { proxy, exited, stop, backend } = await busy(...mode);
    const pid = backend();
    try {
      proxy.stdin.end();
      await new Promise((resolve) => setTimeout(resolve, 100));
      proxy.kill('SIGTERM');
      expect(await settledWithin(exited, 1900)).toBe(true);
      expect(proxy.exitCode).toBe(0);
    } finally {
      stop();
    }
    expect(ended(pid)).toBe(true);
  }, 20000);

  it('leaves no backend behind when the client crashes in the middle of a call', async () => {
    const { proxy, exited, stop, backend } = await busy();
    const pid = backend();
    try {
      proxy.stdin.destroy();
      proxy.stdout.destroy();
      expect(await settledWithin(exited, 10_000)).toBe(true);
      expect(proxy.exitCode).toBe(0);
    } finally {
      stop();
    }
    expect(ended(pid)).toBe(true);
  }, 20000);

  it('takes the proxy and its backends with it', async () => {
    const { proxy, exited, stop } = start();
    let log = '';
    proxy.stderr.on('data', (chunk: Buffer) => {
      log += chunk.toString();
    });
    try {
      const answers = createInterface({ input: proxy.stdout });
      const ask = async (message: Record<string, unknown>) => {
        const answer = once(answers, 'line');
        proxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
        return JSON.parse((await answer)[0] as string);
      };
      await ask(initialize);
      // A listing, so that the backend is known to be running.
      const { result } = await ask({ id: 2, method: 'tools/list' });
      expect(JSON.stringify(result)).toContain('multi__tool_000');

      // A client that crashes closes its end of the pipe and sends no signal.
      proxy.stdin.end();
      // Limited here, so that a proxy that stays is killed below.
      expect(await settledWithin(exited, 10_000)).toBe(true);
      expect(proxy.exitCode).toBe(0);
      expect(log).toContain('All MCP servers disconnected');
    } finally {
      stop();
    }
  }, 20000);

  // As a script does that pipes its requests in; 2>&- closes the log.
  it.each([
    ['reads the log', false],
    ['has closed the log', true],
  ])('still gets the answers to what it asked, when it %s', async (_label, closed) => {
    const { proxy, exited, stop } = start();
    let output = '';
    proxy.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    if (closed) proxy.stderr.destroy();
    else proxy.stderr.resume();
    try {
      const requests = [
        initialize,
        { method: 'notifications/initialized' },
        { id: 2, method: 'tools/call', params: { name: 'multi__tool_000', arguments: {} } },
      ];
      proxy.stdin.end(requests.map((request) => `${JSON.stringify({ jsonrpc: '2.0', ...request })}\n`).join(''));
      expect(await settledWithin(exited, 15_000)).toBe(true);
      const answers = output.trim().split('\n').map((line) => JSON.parse(line));
      expect(answers.map(({ id }) => id)).toEqual([1, 2]);
      expect(answers[1].result.isError).not.toBe(true);
    } finally {
      stop();
    }
  }, 20000);
});
