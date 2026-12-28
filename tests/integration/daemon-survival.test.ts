/**
 * What becomes of the shared daemon when a client goes, and of the clients
 * when the daemon goes. Runs the built proxy, daemon and CLI as real processes.
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawn } from 'child_process';
import { once } from 'events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { createInterface } from 'readline';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { isAlive } from '../../src/daemon/launcher.js';
import { settledWithin } from '../../src/utils/settled-within.js';
import { daemonProfile, mockPath, textOf, until, type DaemonProfile } from '../helpers/daemon-profile.js';
import { processTree } from '../helpers/process-tree.js';

let profile: DaemonProfile;
beforeEach(() => {
  profile = daemonProfile();
});
afterEach(() => profile.cleanup(), 30_000);

const call = async (client: Client, input: string) =>
  textOf(await client.callTool({ name: 'mock__tool_000', arguments: { input } }));

/** Kill a process and all below it, as a host cleaning up after a client does. */
function killTree(root: number): number[] {
  const tree = processTree(root);
  const daemon = profile.daemonPid();
  // Before anything is killed: every process must be one of this test.
  expect(tree.filter(({ pid, args }) => !args.includes(profile.root) && pid !== daemon)).toEqual([]);
  const pids = tree.map(({ pid }) => pid);
  for (const pid of pids) process.kill(pid, 'SIGKILL');
  return pids;
}

describe('the daemon, when what started it is killed with all its processes', () => {
  it('goes on serving the clients that attached later', async () => {
    const first = spawn(process.execPath, [mockPath('own-client.js'), ...profile.proxy], {
      env: profile.env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await once(first.stdout, 'data');
    const second = await profile.connect();
    const daemon = profile.daemonPid();
    const backend = await call(second, '@pid');

    const gone = once(first, 'exit');
    const killed = killTree(first.pid as number);
    await gone;
    // The client and its proxy; neither the daemon nor its backend.
    expect(killed).toHaveLength(2);
    expect(await call(second, '@pid')).toBe(backend);
    expect(profile.daemonPid()).toBe(daemon);
  }, 60_000);

  it('goes on after an mcp-cli command that is killed in the middle of a call', async () => {
    const arrived = join(profile.root, 'arrived');
    const command = profile.cli('call', 'mock/tool_000', JSON.stringify({ input: `@wait:60000:${arrived}` }));
    command.stdin?.end();
    const gone = once(command, 'exit');
    await until(() => existsSync(arrived), 'the call to reach its backend');
    const daemon = profile.daemonPid();

    expect(killTree(command.pid as number)).toEqual([command.pid]);
    await gone;
    expect(await profile.run('daemon', 'status')).toContain(`Daemon running (PID ${daemon},`);
  }, 60_000);
});

describe('the PID that a killed daemon has left behind', () => {
  it('is no obstacle once it belongs to another program, which is left alone', async () => {
    const other = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)', profile.root], { stdio: 'ignore' });
    const pidFile = join(profile.root, 'st/daemon.pid');
    try {
      mkdirSync(dirname(pidFile));
      writeFileSync(pidFile, String(other.pid));
      expect(await profile.run('daemon', 'stop')).toContain(`The last one (PID ${other.pid}) never shut down`);
      expect(await profile.run('tools')).toContain('mock/tool_000');
      expect(profile.daemonPid()).not.toBe(other.pid);
      expect(isAlive(other.pid as number)).toBe(true);
    } finally {
      other.kill('SIGKILL');
    }
  }, 60_000);
});

describe('the clients of a daemon that goes away', () => {
  /** Kill the daemon; resolves to its process id once its clients have noticed. */
  async function killDaemon(): Promise<number> {
    const daemon = profile.daemonPid();
    const before = profile.losses();
    process.kill(daemon, 'SIGKILL');
    await until(() => !isAlive(daemon), 'the daemon to be gone');
    // Linux says so while its last threads still hold the sockets. What a client
    // sends then goes down with it, and nobody can tell whether it has run.
    await until(() => profile.losses().every((times, client) => times > before[client]), 'its clients to notice');
    return daemon;
  }

  it('get an error for the call that was running, which is not run again, and go on', async () => {
    const [a, b] = [await profile.connect(), await profile.connect()];
    const backend = Number(await call(a, '@pid'));
    const arrived = join(profile.root, 'arrived');
    const running = expect(call(a, `@wait:60000:${arrived}`)).rejects.toThrow('may or may not have run');
    await until(() => existsSync(arrived), 'the call to reach its backend');
    const killed = await killDaemon();
    await running;

    const [next, other] = await Promise.all([call(a, '@pid'), call(b, '@pid')]);
    expect(other).toBe(next);
    expect(Number(next)).not.toBe(backend);
    expect(profile.daemonPid()).not.toBe(killed);
    expect(await profile.run('daemon', 'status')).toContain('2 MCP session(s) attached');
    // A call sent again would have arrived before those.
    expect(readFileSync(arrived, 'utf-8')).toBe('.');
    process.kill(backend, 'SIGKILL'); // it is still busy with that call
  }, 60_000);

  it('start it again after `daemon stop` when they need it, and follow a restart by themselves', async () => {
    const client = await profile.connect();
    await client.listTools();
    let told = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => void told++);

    const first = profile.daemonPid();
    expect(await profile.run('daemon', 'stop')).toContain(`Daemon stopped (PID ${first})`);
    expect(existsSync(join(profile.root, 'st/daemon.pid'))).toBe(false);
    expect(await call(client, '@pid')).toMatch(/^\d+$/);
    const second = profile.daemonPid();
    expect(second).not.toBe(first);

    // Its tools are the same as before, which is no news.
    expect(told).toBe(0);
    profile.configure({ mcpServers: [profile.mock('mock'), profile.mock('more')] });
    expect(await profile.run('daemon', 'restart')).toContain('Daemon restarted');
    await until(() => told > 0, 'the client to hear of the new tools');
    expect(profile.daemonPid()).not.toBe(second);
    expect((await client.listTools()).tools.map(({ name }) => name)).toContain('more__tool_000');
  }, 60_000);

  it('are served without a daemon when it keeps dying, and take those backends with them', async () => {
    const client = await profile.connect();
    const connector = (client.transport as unknown as { pid: number }).pid;
    const daemons = new Set<number>();
    for (let time = 0; time < 3; time++) {
      expect(await call(client, '@pid')).toMatch(/^\d+$/);
      daemons.add(await killDaemon());
    }
    expect(daemons.size).toBe(3);
    const backend = Number(await call(client, '@pid'));
    expect(processTree(connector).map(({ pid }) => pid)).toEqual([connector, backend]);

    await client.close();
    expect(isAlive(connector)).toBe(false);
    await until(() => !isAlive(backend), 'the backend to stop');
  }, 60_000);

  it.each([
    ['closes its input', (proxy: ReturnType<typeof spawn>) => proxy.stdin?.end()],
    ['sends SIGTERM', (proxy: ReturnType<typeof spawn>) => proxy.kill('SIGTERM')],
  ])('end in time when the client %s while they wait for the next daemon', async (_how, leave) => {
    const [command, ...args] = profile.proxy;
    const proxy = spawn(command, args, { env: profile.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = once(proxy, 'exit');
    const silent = join(profile.root, 'daemon.js');
    writeFileSync(silent, 'setInterval(() => undefined, 1000);');
    const another = spawn(process.execPath, [silent], { stdio: 'ignore' });
    let log = '';
    proxy.stderr.on('data', (chunk: Buffer) => (log += chunk.toString()));
    try {
      const ask = (id: number, method: string) =>
        proxy.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: { name: 'mock__tool_000' } })}\n`);
      const answers = createInterface({ input: proxy.stdout });
      const answered = async () => JSON.parse(((await once(answers, 'line')) as string[])[0]).id;
      ask(1, 'tools/call');
      expect(await answered()).toBe(1);
      await killDaemon();
      await until(() => log.includes('Daemon connection closed'), 'the proxy to notice');
      // As long as a daemon that is there holds the PID file, no other one starts.
      writeFileSync(join(profile.root, 'st/daemon.pid'), String(another.pid));
      ask(2, 'tools/call');
      // The proxy answers this one itself, while the call before it waits.
      ask(3, 'ping');
      expect(await answered()).toBe(3);

      leave(proxy);
      expect(await settledWithin(exited, 4000)).toBe(true);
      expect(proxy.exitCode).toBe(0);
    } finally {
      proxy.kill('SIGKILL');
      another.kill('SIGKILL');
      writeFileSync(join(profile.root, 'st/daemon.pid'), '');
    }
  }, 60_000);
});
