import { describe, it, expect, afterEach, beforeEach } from '@jest/globals';
import { execFile } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CONFIG_CHAIN_ENV, extendedConfigChain } from '../../src/config/config-chain.js';
import { pipeRequests } from '../helpers/pipe-requests.js';
import { testProcessEnv } from '../helpers/test-process-env.js';

/**
 * A client's config copied into servers.json names the proxy as well. Each
 * proxy would then start the next, without end.
 */
describe('a servers.json that lists the proxy itself', () => {
  let home: string;
  let env: Record<string, string>;
  const starts = () => readFileSync(join(home, 'starts'), 'utf-8').split('\n').length - 1;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mcpo-'));
    mkdirSync(join(home, '.mcp-compression-proxy'));
    env = testProcessEnv(home) as Record<string, string>;
    const mocks = join(process.cwd(), 'tests/__mocks__');
    const servers = {
      proxy: { command: process.execPath, args: [join(mocks, 'nested-proxy.js'), join(home, 'starts')] },
      mock: { command: process.execPath, args: [join(mocks, 'multi-tool-server.js')] },
    };
    writeFileSync(join(home, '.mcp-compression-proxy', 'servers.json'), JSON.stringify({ mcpServers: servers }));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  async function listTools(clientName: string, extraEnv: Record<string, string> = {}) {
    const client = new Client({ name: clientName, version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(process.cwd(), 'dist/index.js')],
        cwd: home,
        env: { ...env, ...extraEnv },
        stderr: 'ignore',
      })
    );
    try {
      return (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await client.close();
    }
  }

  it('starts it once, not again and again, and serves the others', async () => {
    const tools = await listTools('some-client');
    expect(tools).toContain('mock__tool_000');
    expect(tools.filter((name) => name.startsWith('proxy__'))).toEqual([]);
    // Listing the tools gave it a second chance.
    expect(starts()).toBeLessThanOrEqual(2);
  }, 30000);

  it('still serves an agent that one of its servers started', async () => {
    const chain = extendedConfigChain({ cwd: home, env, configPath: join(home, '.mcp-compression-proxy/servers.json') });
    expect(await listTools('some-agent', { [CONFIG_CHAIN_ENV]: chain })).toContain('mock__tool_000');
    // The chain is the right one: the proxy itself is turned away with it.
    await expect(listTools('mcp-compression-proxy', { [CONFIG_CHAIN_ENV]: chain })).rejects.toThrow(
      'This entry starts the proxy itself'
    );
  }, 30000);

  it('answers a script below it that closes its side at once', async () => {
    const below = { ...env, [CONFIG_CHAIN_ENV]: '0123456789abcdef' };
    const call = { method: 'tools/call', params: { name: 'mock__tool_000', arguments: {} } };
    const answers = await pipeRequests(below, home, [{ method: 'ping' }, call]);
    expect(answers.map(({ id }) => id).sort()).toEqual([0, 1, 2]);
    expect(JSON.stringify(answers)).toContain('tool_000 executed successfully');
  }, 30000);

  it('is named by doctor, with the file to correct', async () => {
    const cli = (...args: string[]) =>
      new Promise<string>((resolve) => {
        const command = [join(process.cwd(), 'dist/cli/index.js'), ...args];
        execFile(process.execPath, command, { cwd: home, env }, (_error, stdout) => resolve(stdout));
      });
    try {
      const shown = await cli('doctor');
      expect(shown).toMatch(/✗ proxy: .*This entry starts the proxy itself.*servers\.json/);
      expect(shown).toContain('✓ mock');
    } finally {
      await cli('daemon', 'stop');
    }
  }, 30000);
});
