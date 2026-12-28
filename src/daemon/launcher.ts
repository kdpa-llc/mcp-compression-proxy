import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { isDaemonRunning } from '../cli/ipc-client.js';
import { settledWithin } from '../utils/settled-within.js';

type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** Whether a process is still running. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: it exists but belongs to someone else, which still means taken.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  try {
    // A dead process takes signals until its parent has collected it, and in a
    // container without an init nobody collects a daemon.
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf-8'));
  } catch {
    return true; // not Linux
  }
}

/**
 * What a running process was started with: nothing for a part of the Linux
 * kernel, and undefined where the system does not say.
 */
function commandOf(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
  } catch {
    // Not Linux.
  }
  try {
    // -ww: all of it, however long.
    return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1000,
    });
  } catch {
    return undefined;
  }
}

/**
 * Whether a running process is a daemon, as far as can be told. One that was
 * killed leaves its PID behind, and the number goes to another program in time:
 * after a restart, and in a container whenever it starts anew. Taken for the
 * daemon, that program would keep every new one from starting.
 */
function runsDaemon(pid: number): boolean {
  const command = commandOf(pid);
  return command === undefined || /daemon\.[jt]s\b/.test(command);
}

/** Whether a PID is that of a daemon which is still there. */
export function isDaemon(pid: number): boolean {
  return isAlive(pid) && runsDaemon(pid);
}

/** The process a PID file names; undefined when there is none to read. */
function holderOf(pidFile: string): number | undefined {
  try {
    const pid = Number.parseInt(readFileSync(pidFile, 'utf-8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Tells, each time it is asked, whether a daemon that is still there holds the
 * PID file. What a process runs takes a program to find out, so that is looked
 * up once.
 */
function holderWatch(pidFile: string): () => boolean {
  let known: { pid: number; daemon: boolean } | undefined;
  return () => {
    const pid = holderOf(pidFile);
    if (pid === undefined || !isAlive(pid)) return false;
    if (known?.pid !== pid) known = { pid, daemon: runsDaemon(pid) };
    return known.daemon;
  };
}

/** Far longer than the lock is ever needed: whoever left it was killed holding it. */
const STALE_LOCK_MS = 5000;

/**
 * Look at the PID file and change it with no other process doing the same.
 *
 * Clients that lose their daemon all start one at the same moment. Of two that
 * find the same dead PID, the slower would remove the file that the faster has
 * just written, and both daemons would run, one of them out of reach.
 */
async function exclusively<T>(pidFile: string, change: () => T): Promise<T> {
  const lock = `${pidFile}.lock`;
  for (;;) {
    try {
      writeFileSync(lock, '', { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    // Either way: the clock may have been set back since.
    if (Math.abs(Date.now() - since) > STALE_LOCK_MS) rmSync(lock, { force: true });
    else await new Promise((resolve) => setTimeout(resolve, 10));
  }
  try {
    return change();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Take the daemon's PID file, or report that another live daemon holds it.
 *
 * Of two daemons starting at once only one gets it; without this the second
 * would unlink the first one's socket and listen in its place, leaving the
 * first running with no way to reach it. A file left by a daemon that `died`
 * is taken over; one that shuts down removes it.
 */
export function claimPidFile(
  pidFile: string,
  pid = process.pid
): Promise<{ claimed: boolean; died?: number }> {
  return exclusively(pidFile, () => {
    const holder = holderOf(pidFile);
    if (holder !== undefined && holder !== pid && isDaemon(holder)) return { claimed: false };
    rmSync(pidFile, { force: true });
    writeFileSync(pidFile, String(pid), { flag: 'wx', mode: 0o600 });
    return { claimed: true, died: holder };
  });
}

/**
 * Remove the files of a daemon that is gone or going, unless another one has
 * taken its place. `pid` is undefined for a PID file that names no process.
 */
export function removeDaemonFiles(
  pid: number | undefined,
  { pidFile, socketPath, readyFile }: { pidFile: string; socketPath: string; readyFile: string }
): Promise<void> {
  return exclusively(pidFile, () => {
    if (holderOf(pidFile) !== pid) return;
    for (const file of [socketPath, readyFile, pidFile]) rmSync(file, { force: true });
  });
}

/**
 * Starts node with a script, and exits. Both paths come in variables, which the
 * script does not get to see, so that no path is ever part of a shell command.
 */
const LEAVE_BEHIND =
  'set -- "$MCP_DAEMON_NODE" "$MCP_DAEMON_SCRIPT"; unset MCP_DAEMON_NODE MCP_DAEMON_SCRIPT; "$@" &';

/**
 * Run a script as nobody's child, in its own session and process group.
 *
 * `detached` alone leaves it the child of whoever started it, and what cleans
 * up after an MCP client finds processes by walking from parent to child: the
 * daemon went with the client that happened to start it, and with the daemon
 * every other client's tools. So a shell starts it and exits, which leaves it
 * to init. That costs about 5 ms; another node in between costs 75.
 */
async function startOrphan(
  script: string,
  options: { env: NodeJS.ProcessEnv; spawnFn: SpawnFn; platform: NodeJS.Platform; waitMs: number }
): Promise<void> {
  // spawn, not fork: fork opens an IPC channel that keeps this process alive.
  const apart = { detached: true, stdio: 'ignore' } as const;
  // Windows has no such shell, and no init to take the daemon over.
  if (options.platform !== 'win32') {
    const paths = { MCP_DAEMON_NODE: process.execPath, MCP_DAEMON_SCRIPT: script };
    const shell = options.spawnFn('/bin/sh', ['-c', LEAVE_BEHIND], { ...apart, env: { ...options.env, ...paths } });
    shell.unref();
    let failed = false;
    const over = new Promise<void>((resolve) => {
      shell.once('exit', () => resolve());
      shell.once('error', () => {
        failed = true;
        resolve();
      });
    });
    await settledWithin(over, options.waitMs);
    if (!failed) return;
  }
  const daemon = options.spawnFn(process.execPath, [script], { ...apart, env: options.env });
  daemon.unref();
  // Not found is reported as an event, which would end this process unheard.
  daemon.once('error', () => undefined);
}

/**
 * Start a daemon in the background and wait until it answers on its socket.
 * Resolves false if it gives up, or does not answer within the timeout. Safe
 * to race: if another daemon wins the PID file, this one exits and the other
 * answers instead. Without a script it only waits for one that others start.
 */
export async function launchDaemon(options: {
  daemonScript?: string;
  socketPath: string;
  pidFile: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawnFn?: SpawnFn;
  platform?: NodeJS.Platform;
}): Promise<boolean> {
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  const held = holderWatch(options.pidFile);
  let started = false;
  let claimed = false;
  while (Date.now() < deadline) {
    if (await isDaemonRunning(options.socketPath)) return true;
    if (held()) {
      // It is starting, or on its way out. Before it is gone, one more daemon
      // would only find the file taken and exit.
      claimed = started;
    } else if (claimed) {
      return false; // it gave up, and its log says why
    } else if (options.daemonScript && !started) {
      started = true;
      await startOrphan(options.daemonScript, {
        env: options.env ?? process.env,
        spawnFn: options.spawnFn ?? spawn,
        platform: options.platform ?? process.platform,
        waitMs: deadline - Date.now(),
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}
