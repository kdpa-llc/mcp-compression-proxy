import { execFile } from 'child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { testProcessEnv } from './test-process-env.js';

const dist = (file: string) => join(process.cwd(), 'dist', file);

export const mockPath = (file: string) => join(process.cwd(), 'tests/__mocks__', file);

export function textOf(result: unknown): string {
  return (result as CallToolResult).content.map((item) => (item.type === 'text' ? item.text : '')).join('');
}

/** Wait for something that announces itself in no other way. */
export async function until(happened: () => boolean | Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  for (const deadline = Date.now() + ms; !(await happened()); ) {
    if (Date.now() > deadline) throw new Error(`Still waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * The built proxy and mcp-cli with a home, a configuration and a daemon of
 * their own. Everything started here names `root` on its command line, so a
 * test can tell its own processes from anyone else's before it kills one.
 */
export function daemonProfile(config: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
  // Short: Unix socket paths are capped near 104 bytes.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mcpx-')));
  const state = join(root, 'st');
  const configFile = join(root, 'servers.json');
  const flags = ['--config', configFile, '--daemon-dir', state];
  const full = { ...testProcessEnv(root), LOG_LEVEL: 'info', ...env } as Record<string, string>;
  const clients: Client[] = [];
  const logs: string[] = [];

  const profile = {
    root,
    env: full,
    /** What runs the proxy: a command and its arguments. */
    proxy: [process.execPath, dist('index.js'), ...flags],
    logFile: join(state, 'daemon.log'),
    log: () => readFileSync(join(state, 'daemon.log'), 'utf-8'),
    mock: (name: string, file = 'multi-tool-server.js', extra: Record<string, unknown> = {}) => ({
      name,
      command: process.execPath,
      args: [mockPath(file), root],
      ...extra,
    }),
    configure: (next: Record<string, unknown>) =>
      writeFileSync(configFile, JSON.stringify({ backendMode: 'daemon', ...next })),
    daemonPid: (): number => Number(readFileSync(join(state, 'daemon.pid'), 'utf-8')),
    async connect(client = new Client({ name: 'profile-test', version: '1.0.0' })): Promise<Client> {
      const [command, ...args] = profile.proxy;
      const transport = new StdioClientTransport({ command, args, env: full, stderr: 'pipe' });
      const number = clients.push(client) - 1;
      logs[number] = '';
      transport.stderr?.on('data', (chunk: Buffer) => (logs[number] += chunk.toString()));
      await client.connect(transport);
      return client;
    },
    /** How often the proxy of each client has noticed that its daemon was gone. */
    losses: () => logs.map((log) => log.split('Daemon connection closed').length - 1),
    cli: (...args: string[]) => execFile(process.execPath, [dist('cli/index.js'), ...flags, ...args], { env: full }),
    /** Run an mcp-cli command to its end and return what it printed. */
    run: (...args: string[]) =>
      new Promise<string>((resolve) => {
        execFile(process.execPath, [dist('cli/index.js'), ...flags, ...args], { env: full }, (_error, stdout, stderr) =>
          resolve(stdout + stderr)
        ).stdin?.end();
      }),
    async cleanup(): Promise<void> {
      await Promise.allSettled(clients.map((client) => client.close()));
      await profile.run('daemon', 'stop');
      rmSync(root, { recursive: true, force: true });
    },
  };
  profile.configure({ mcpServers: [profile.mock('mock')], ...config });
  return profile;
}

export type DaemonProfile = ReturnType<typeof daemonProfile>;
