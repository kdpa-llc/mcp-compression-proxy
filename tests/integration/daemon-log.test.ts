/**
 * The daemon's log, as the built daemon writes it and mcp-cli shows it.
 */

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawn } from 'child_process';
import { once } from 'events';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { MAX_LOG_BYTES } from '../../src/daemon/log-file.js';
import { isAlive } from '../../src/daemon/launcher.js';
import { daemonProfile, until, type DaemonProfile } from '../helpers/daemon-profile.js';

let profile: DaemonProfile;
beforeEach(() => {
  profile = daemonProfile();
});
afterEach(() => profile.cleanup(), 30_000);

/** Every entry of a log as its level and message; all but its details must begin with a date. */
const entries = (log: string) =>
  log
    .split('\n')
    .filter((line) => /^[^ }\]]/.test(line))
    .map((line) => /^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\] (\w+ \(mcp-cli-daemon\): .*)$/.exec(line)?.[1] ?? `undated: ${line}`)
    .map((entry) => entry.replace(' (mcp-cli-daemon)', ''));

describe('the daemon log', () => {
  it('has one entry for each client that comes and one for each that goes', async () => {
    // Each with a backend of its own, which starts and stops with it.
    profile.configure({ mcpServers: [profile.mock('mock', undefined, { share: 'session' })] });
    for (let client = 0; client < 2; client++) {
      const connected = await profile.connect();
      await connected.listTools();
      await connected.callTool({ name: 'mock__tool_000', arguments: {} });
      await connected.close();
    }
    expect(await profile.run('tools')).toContain('tool_000');
    await profile.run('daemon', 'stop');

    // Sorted: one client may come while the daemon still lets go of the other.
    const expected = [
      'INFO: Daemon starting',
      'INFO: Loaded compression cache into memory',
      'INFO: Daemon listening',
      'INFO: MCP session attached',
      'INFO: MCP session attached',
      'INFO: MCP session detached',
      'INFO: MCP session detached',
      'INFO: Daemon shutting down',
      'INFO: Daemon stopped',
    ];
    expect(entries(profile.log()).sort()).toEqual(expected.sort());
  }, 60_000);

  it('warns once of a daemon that never shut down', async () => {
    await profile.run('daemon', 'start');
    const killed = profile.daemonPid();
    process.kill(killed, 'SIGKILL');
    await until(() => !isAlive(killed), 'the daemon to be gone');

    expect(await profile.run('daemon', 'restart')).toMatch(`PID ${killed}) never shut down`);
    await profile.run('daemon', 'restart');
    const warnings = entries(profile.log()).filter((entry) => !entry.startsWith('INFO'));
    expect(warnings).toEqual(['WARN: The daemon before this one was killed or crashed: it never shut down']);
    expect(profile.log().split(warnings[0].slice(5))[1]).toMatch(new RegExp(`^\\n +daemon: ${killed}\\n`));
  }, 60_000);

  it('says why a daemon could not start', async () => {
    const state = join(profile.root, '.mcp-compression-proxy');
    mkdirSync(join(state, 'daemon.pid'), { recursive: true });
    const daemon = spawn(process.execPath, [join(process.cwd(), 'dist/cli/daemon.js'), profile.root], {
      env: profile.env,
      stdio: 'ignore',
    });
    expect((await once(daemon, 'exit'))[0]).toBe(1);
    const log = readFileSync(join(state, 'daemon.log'), 'utf-8');
    expect(entries(log)).toEqual(['FATAL: The daemon crashed']);
    expect(log).toContain('daemon.pid');
  }, 60_000);

  it('stays small and private, and mcp-cli shows and follows it all the same', async () => {
    const line = 'an entry of long ago\n';
    mkdirSync(join(profile.root, 'st'));
    writeFileSync(profile.logFile, line.repeat(MAX_LOG_BYTES / line.length), { mode: 0o644 });
    await profile.run('daemon', 'start');
    const files = [profile.logFile, `${profile.logFile}.1`].map((file) => statSync(file));
    expect(files.map(({ mode }) => mode & 0o777)).toEqual([0o600, 0o600]);
    expect(files.reduce((sum, { size }) => sum + size, 0)).toBeLessThan(MAX_LOG_BYTES * 2);

    const shown = (await profile.run('daemon', 'logs', '-n', '20')).split('\n');
    expect(shown).toHaveLength(21);
    expect([shown[0], shown.some((text) => text.includes('Daemon listening'))]).toEqual([line.trim(), true]);

    const following = profile.cli('daemon', 'logs', '-f');
    let output = '';
    following.stdout?.on('data', (chunk: string) => (output += chunk));
    try {
      await until(() => output.includes('Daemon listening'), 'the end of the log');
      await profile.connect();
      await until(() => output.includes('MCP session attached'), 'the entry of a client');
      expect(following.exitCode).toBeNull();
    } finally {
      following.kill();
    }
  }, 60_000);
});
