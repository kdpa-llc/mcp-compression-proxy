import { testProcessEnv } from '../helpers/test-process-env.js';
/**
 * The proxy in backendMode "daemon": several MCP clients, each with its own
 * proxy process, served by one daemon that runs each backend once. Runs the
 * built proxy, daemon and CLI as real processes.
 */

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFile } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { pipeRequests } from '../helpers/pipe-requests.js';

const repoRoot = process.cwd();
const proxyPath = join(repoRoot, 'dist/index.js');
const cliPath = join(repoRoot, 'dist/cli/index.js');
const mockServer = join(repoRoot, 'tests/__mocks__/multi-tool-server.js');

function textOf(result: unknown): string {
  return ((result as CallToolResult).content ?? [])
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('');
}

function writeConfig(home: string, config: Record<string, unknown>): void {
  mkdirSync(join(home, '.mcp-compression-proxy'), { recursive: true });
  writeFileSync(join(home, '.mcp-compression-proxy', 'servers.json'), JSON.stringify(config));
}

function runCli(env: NodeJS.ProcessEnv, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [cliPath, ...args], { env, timeout: 30_000 }, (error, stdout) =>
      resolve({ code: error ? 1 : 0, stdout })
    );
    child.stdin?.end();
  });
}

async function connect(env: NodeJS.ProcessEnv): Promise<Client> {
  const client = new Client({ name: 'shared-daemon-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [proxyPath], env: env as Record<string, string> }));
  return client;
}

const pidOf = async (client: Client) =>
  textOf(await client.callTool({ name: 'mock__tool_000', arguments: { input: '@pid' } }));

describe('proxy in backendMode "daemon"', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  const clients: Client[] = [];

  beforeAll(() => {
    // Short: Unix socket paths are capped near 107 bytes.
    home = mkdtempSync(join(tmpdir(), 'mcpsd-'));
    writeConfig(home, {
      backendMode: 'daemon',
      mcpServers: [{ name: 'mock', command: process.execPath, args: [mockServer] }],
    });
    // Every client below gets exactly this environment, so they share backends.
    env = { ...testProcessEnv(home), LOG_LEVEL: 'error' };
  });

  afterAll(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    if (existsSync(join(home, '.mcp-compression-proxy', 'daemon.pid'))) {
      await runCli(env, ['daemon', 'stop']);
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('starts one daemon for two clients, which share one backend process', async () => {
    clients.push(await connect(env), await connect(env));
    const [a, b] = clients;

    expect((await a.listTools()).tools.map((tool) => tool.name)).toContain('mock__tool_002');
    const pid = await pidOf(a);
    expect(pid).toMatch(/^\d+$/);
    expect(await pidOf(b)).toBe(pid);

    const daemonPid = readFileSync(join(home, '.mcp-compression-proxy', 'daemon.pid'), 'utf-8').trim();
    expect(pid).not.toBe(daemonPid);
  }, 60_000);

  it('serves mcp-cli from the same pool, and reports the attached sessions', async () => {
    const called = await runCli(env, ['call', 'mock/tool_000', '{"input":"@pid"}']);
    expect(called.stdout.trim()).toBe(await pidOf(clients[0]));

    const status = await runCli(env, ['daemon', 'status']);
    expect(status.stdout).toContain('Servers: 1 connected');
    expect(status.stdout).toContain('2 MCP session(s) attached');
  }, 60_000);

  it('detaches a client that goes away', async () => {
    await clients.shift()?.close();
    let status = '';
    for (let attempt = 0; attempt < 50; attempt++) {
      status = (await runCli(env, ['daemon', 'status'])).stdout;
      if (status.includes('1 MCP session(s) attached')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(status).toContain('1 MCP session(s) attached');
    expect(await pidOf(clients[0])).toMatch(/^\d+$/);
  }, 60_000);

  it('answers a script that closes its side at once, all it has asked', async () => {
    const call = (input: string) => ({ method: 'tools/call', params: { name: 'mock__tool_000', arguments: { input } } });
    const answers = await pipeRequests(env, home, [call('@wait:300'), call('["done"]')]);
    expect(answers.map(({ id }) => id).sort()).toEqual([0, 1, 2]);
    expect(JSON.stringify(answers)).toContain('tool_000 executed successfully');
  }, 60_000);
});

describe('proxy in backendMode "daemon" without a usable daemon', () => {
  let home: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'mcpsl-'));
    writeConfig(home, {
      backendMode: 'daemon',
      mcpServers: [{ name: 'mock', command: process.execPath, args: [mockServer] }],
    });
    // The managed router owns the socket here, so the proxy must not start a
    // daemon over it; with none answering, it runs its backends itself.
    writeFileSync(join(home, '.mcp-compression-proxy', 'active-release.json'), '{}');
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('falls back to running its backends itself', async () => {
    const client = await connect({ ...testProcessEnv(home), LOG_LEVEL: 'error' });
    try {
      expect(textOf(await client.callTool({ name: 'mock__tool_000', arguments: {} }))).toBe(
        'tool_000 executed successfully'
      );
      expect(existsSync(join(home, '.mcp-compression-proxy', 'daemon.pid'))).toBe(false);
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe('isolated profiles via --config and --daemon-dir', () => {
  let root: string;
  let stateA: string;
  let stateB: string;
  let configA: string;
  let configB: string;
  let projectDir: string;
  let baseEnv: NodeJS.ProcessEnv;
  const clients: Client[] = [];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'mcpp-'));
    stateA = join(root, 'st-a');
    stateB = join(root, 'st-b');
    projectDir = join(root, 'proj');
    mkdirSync(projectDir, { recursive: true });
    configA = join(root, 'a.json');
    configB = join(root, 'b.json');

    writeFileSync(
      configA,
      JSON.stringify({
        backendMode: 'daemon',
        mcpServers: [{ name: 'alpha', command: process.execPath, args: [mockServer] }],
      })
    );
    writeFileSync(
      configB,
      JSON.stringify({
        backendMode: 'daemon',
        mcpServers: [{ name: 'beta', command: process.execPath, args: [mockServer] }],
      })
    );
    writeFileSync(
      join(projectDir, 'servers.json'),
      JSON.stringify({
        mcpServers: [{ name: 'proj', command: process.execPath, args: [mockServer] }],
      })
    );
    baseEnv = { ...testProcessEnv(root), LOG_LEVEL: 'error' };
  });

  afterAll(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    for (const dir of [stateA, stateB]) {
      if (existsSync(join(dir, 'daemon.pid'))) {
        await runCli(baseEnv, ['--daemon-dir', dir, 'daemon', 'stop']);
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('isolates profile daemons while merging project servers.json and supporting mcp-cli --daemon-dir', async () => {
    const clientA = new Client({ name: 'profile-a', version: '1.0.0' }, { capabilities: {} });
    await clientA.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [proxyPath, '--config', configA, '--daemon-dir', stateA],
        cwd: projectDir,
        env: baseEnv as Record<string, string>,
      })
    );
    clients.push(clientA);

    const clientB = new Client({ name: 'profile-b', version: '1.0.0' }, { capabilities: {} });
    await clientB.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [proxyPath, '--config', configB, '--daemon-dir', stateB],
        cwd: projectDir,
        env: baseEnv as Record<string, string>,
      })
    );
    clients.push(clientB);

    const toolsA = (await clientA.listTools()).tools.map((t) => t.name);
    const toolsB = (await clientB.listTools()).tools.map((t) => t.name);

    expect(toolsA).toContain('alpha__tool_000');
    expect(toolsA).toContain('proj__tool_000');
    expect(toolsA).not.toContain('beta__tool_000');

    expect(toolsB).toContain('beta__tool_000');
    expect(toolsB).toContain('proj__tool_000');
    expect(toolsB).not.toContain('alpha__tool_000');

    expect(existsSync(join(stateA, 'daemon.sock'))).toBe(true);
    expect(existsSync(join(stateB, 'daemon.sock'))).toBe(true);
    expect(existsSync(join(root, '.mcp-compression-proxy', 'daemon.sock'))).toBe(false);

    const statusA = await runCli(baseEnv, ['--daemon-dir', stateA, 'daemon', 'status']);
    expect(statusA.code).toBe(0);
    expect(statusA.stdout).toContain('1 MCP session(s) attached');

    const doctorA = await runCli(baseEnv, [
      '--daemon-dir',
      stateA,
      '--config',
      configA,
      'doctor',
    ]);
    expect(doctorA.code).toBe(0);
    expect(doctorA.stdout).toContain('Loaded 1 server(s)');
  }, 60_000);
});
