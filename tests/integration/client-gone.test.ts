import { spawn } from 'child_process';
import { once } from 'events';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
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
  function start() {
    const home = mkdtempSync(join(tmpdir(), 'mcp-client-gone-'));
    const configPath = join(home, 'servers.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: [
          { name: 'multi', command: process.execPath, args: [join(process.cwd(), 'tests/__mocks__/multi-tool-server.js')] },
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
    return { proxy, exited: once(proxy, 'exit'), stop };
  }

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

  it('still gets the answers to what it asked, as a script piping its requests does', async () => {
    const { proxy, exited, stop } = start();
    let output = '';
    proxy.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    proxy.stderr.resume();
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
