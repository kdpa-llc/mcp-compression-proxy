/**
 * What becomes of the shared daemon when a client goes, and of the clients
 * when the daemon goes. Runs the built proxy, daemon and CLI as real processes.
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawn } from 'child_process';
import { once } from 'events';
import { existsSync } from 'fs';
import { join } from 'path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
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
