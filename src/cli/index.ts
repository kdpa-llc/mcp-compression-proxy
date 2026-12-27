#!/usr/bin/env node

import { spawn } from 'child_process';
import {
  existsSync,
  readFileSync,
  unlinkSync,
  statSync,
  openSync,
  readSync,
  closeSync,
} from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { isDaemonRunning } from './ipc-client.js';
import { isManagedRouterConfigured, managedRouterUnavailableMessage } from './runtime-mode.js';
import {
  applyRuntimeFlags,
  getDaemonRuntimePaths,
  type DaemonRuntimePaths,
} from './runtime-paths.js';
import { asksForHelp, asksForVersion } from '../proxy/command-line.js';
import { VERSION } from '../version.js';
import {
  handleTools,
  unknownCommand,
  commandHelp,
  handleSearch,
  handleSearchQuality,
  takeLimit,
  handleInfo,
  handleCall,
  handleSuggest,
  handleAudit,
  handleCompress,
  handleDescribe,
  installSkill,
  takeOption,
  handlePayloadShape,
  takeShapeOptions,
  takeTimeout,
  mayStartDaemon,
  handlePayloadRead,
  handlePayloadFind,
  handleScript,
  handleStats,
  handleDaemonStatus,
  handleDoctor,
  tailLines,
} from './commands.js';

const USAGE = `
mcp-cli — Progressive MCP tool discovery for LLMs

Usage:
  mcp-cli tools [server]               List all tools, or those of one server
  mcp-cli search <query> [--limit N]   Find tools by what they do or return, best first
  mcp-cli search-quality               How often search ranked the used tool first
  mcp-cli info <server>/<tool>         Get full schema for a tool
  mcp-cli call <server>/<tool> <json> [--want <shape>] [--where <text>] [--limit N]
                                      [--timeout SECONDS]
                                        Execute a tool; optionally return only
                                        the fields/items asked for
  mcp-cli suggest <request> [--run] [--limit N]
                                        Propose a tool call for a plain request;
                                        --limit sets how many candidates (default 5)
  mcp-cli output read <id> [offset] [length|all]
                                        Read cached large output
  mcp-cli output find <id> <query>      Find text in cached large output
  mcp-cli output shape <id> [--want <shape>] [--where <text>]
                                        Shape a cached output
  mcp-cli script <json> [--timeout SECONDS]
                                        Run a declarative MCP call chain
  mcp-cli stats                        Show compression statistics
  mcp-cli compress [--limit N]         Compress descriptions with the configured compressor
  mcp-cli audit [--requeue]            Check compressions; list duplicate tools
  mcp-cli describe next [--mode rewrite|compress] [--limit N] [--server S] [--tool s/t] [--all]
                                        Tools whose descriptions need work, as JSON
  mcp-cli describe review <file|->     Show before/after and checks; saves nothing
  mcp-cli describe apply <file|->      Save the proposals that pass the checks
  mcp-cli describe revert <s/t>|--all  Back to the server's original descriptions
  mcp-cli install-skill [--project] [--path DIR] [--force]
                                        Install the mcp-cli skill for your agent
  mcp-cli doctor                       Check config and backend health
  mcp-cli daemon start                 Start the background daemon
  mcp-cli daemon stop                  Stop the daemon
  mcp-cli daemon restart               Restart the daemon
  mcp-cli daemon status                Show daemon status
  mcp-cli daemon logs [-n N] [-f]      Show daemon logs (default: last 50)
  mcp-cli help [command]               Show this help, or that of one command
  mcp-cli version                      Show the version

Options:
  --config <path>      Path to user servers.json (env: MCP_PROXY_CONFIG)
  --daemon-dir <path>  Daemon state directory (env: MCP_DAEMON_BASE_DIR)
  --no-auto-start      Don't auto-start daemon
`.trim();

/**
 * Start the daemon as a background process.
 * Spawns the daemon.ts module with detached: true.
 */
async function startDaemon(runtimePaths: DaemonRuntimePaths): Promise<boolean> {
  if (isManagedRouterConfigured(runtimePaths.baseDir)) {
    console.error(
      'Error: This installation uses the managed MCP router. Refusing to start a legacy daemon on the stable socket.'
    );
    return false;
  }
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const daemonScript = join(__dirname, 'daemon.js');

  if (!existsSync(daemonScript)) {
    console.error(`Error: Daemon script not found at ${daemonScript}`);
    console.error('Run "npm run build" first.');
    return false;
  }

  // Clean up stale ready file
  if (existsSync(runtimePaths.readyFile)) {
    unlinkSync(runtimePaths.readyFile);
  }

  // spawn, not fork: fork opens an IPC channel to the child, and that channel
  // keeps this process's event loop alive even after child.unref(), so
  // `mcp-cli daemon start` printed its success message and then hung forever.
  // The daemon never uses process.send(), so the channel was pure overhead.
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });

  child.unref();

  // Wait for the daemon to be ready (socket available)
  const maxWaitMs = 15000;
  const pollIntervalMs = 200;
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    if (existsSync(runtimePaths.readyFile)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  // Fallback: check if socket is reachable
  return isDaemonRunning(runtimePaths.socketPath);
}

/** Remove the socket, PID and ready markers left behind by a dead daemon. */
function cleanupDaemonFiles(runtimePaths: DaemonRuntimePaths): void {
  for (const file of [runtimePaths.pidFile, runtimePaths.socketPath, runtimePaths.readyFile]) {
    try {
      unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Stop the daemon by sending SIGTERM and waiting for it to actually exit.
 */
async function stopDaemon(runtimePaths: DaemonRuntimePaths): Promise<boolean> {
  if (!existsSync(runtimePaths.pidFile)) {
    console.log('Daemon is not running (no PID file).');
    return false;
  }

  const pid = Number.parseInt(readFileSync(runtimePaths.pidFile, 'utf-8').trim(), 10);

  // A truncated or corrupt PID file yields NaN, and process.kill(NaN) throws
  // ERR_INVALID_ARG_TYPE rather than ESRCH - which would escape the handler
  // below and surface as a stack trace instead of a stale-file message.
  if (!Number.isInteger(pid) || pid <= 0) {
    cleanupDaemonFiles(runtimePaths);
    console.log('Daemon is not running (corrupt PID file cleaned up).');
    return false;
  }

  // A PID alone is not proof this is our daemon: if it died without cleaning
  // up, the OS may have recycled the number for an unrelated process, and
  // signalling that would kill something we do not own. Only trust the PID
  // when the daemon also answers on its socket.
  if (!(await isDaemonRunning(runtimePaths.socketPath))) {
    cleanupDaemonFiles(runtimePaths);
    console.log('Daemon was not running (stale PID file cleaned up).');
    return false;
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      cleanupDaemonFiles(runtimePaths);
      console.log('Daemon was not running (stale PID file cleaned up).');
      return false;
    }
    throw error;
  }

  // Shutdown disconnects every backend server first, so the process does not
  // exit immediately. Reporting success too early lets a follow-up `daemon
  // start` race the old daemon, which still owns the socket.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      cleanupDaemonFiles(runtimePaths);
      console.log(`Daemon stopped (PID ${pid}).`);
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  console.error(`Daemon (PID ${pid}) did not exit within 10s; it may still be shutting down.`);
  return false;
}

/**
 * Print the tail of the daemon log, optionally following it.
 *
 * Polls rather than shelling out to `tail`: spawning it drags in platform
 * differences (BSD vs GNU flags) for something this file can do itself, and a
 * dependency for it would be worse still.
 */
async function showLogs(runtimePaths: DaemonRuntimePaths, args: string[]): Promise<void> {
  const follow = args.includes('-f') || args.includes('--follow');

  const countIndex = args.findIndex((arg) => arg === '-n' || arg === '--lines');
  const requested = countIndex === -1 ? NaN : Number.parseInt(args[countIndex + 1] ?? '', 10);
  const count = Number.isInteger(requested) && requested > 0 ? requested : 50;

  if (!existsSync(runtimePaths.logFile)) {
    console.error(`No daemon log at ${runtimePaths.logFile}.`);
    console.error('The daemon writes it on first start: mcp-cli daemon start');
    process.exit(1);
  }

  console.log(tailLines(readFileSync(runtimePaths.logFile, 'utf-8'), count));

  if (!follow) return;

  // Track the offset rather than re-reading the file: a long-running daemon's
  // log is appended to constantly.
  let offset = statSync(runtimePaths.logFile).size;

  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      let size: number;
      try {
        size = statSync(runtimePaths.logFile).size;
      } catch {
        return; // rotated out from under us; pick it up on the next tick
      }

      // Truncation or rotation resets the file, so start over rather than
      // seeking past the end and printing nothing forever.
      if (size < offset) {
        offset = 0;
      }
      if (size === offset) return;

      const handle = openSync(runtimePaths.logFile, 'r');
      try {
        const buffer = Buffer.alloc(size - offset);
        readSync(handle, buffer, 0, buffer.length, offset);
        process.stdout.write(buffer.toString('utf-8'));
        offset = size;
      } finally {
        closeSync(handle);
      }
    }, 500);

    // Housekeeping must never be the reason this process cannot exit.
    timer.unref?.();

    const stop = () => {
      clearInterval(timer);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };

    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

/**
 * Ensure daemon is running, auto-starting if needed.
 */
async function ensureDaemon(runtimePaths: DaemonRuntimePaths, noAutoStart: boolean): Promise<void> {
  const running = await isDaemonRunning(runtimePaths.socketPath);
  if (running) return;

  if (isManagedRouterConfigured(runtimePaths.baseDir)) {
    console.error(`Error: ${managedRouterUnavailableMessage()}`);
    process.exit(1);
  }

  if (noAutoStart || !mayStartDaemon()) {
    console.error('Error: Daemon is not running. Start it with: mcp-cli daemon start');
    process.exit(1);
  }

  console.error('Daemon not running. Starting...');
  const started = await startDaemon(runtimePaths);
  if (!started) {
    console.error('Error: Failed to start daemon. Try manually: mcp-cli daemon start');
    process.exit(1);
  }
  console.error('Daemon started.');
}

/**
 * Read JSON payload from stdin if available.
 */
async function readStdin(): Promise<string | null> {
  if (process.stdin.isTTY) return null;

  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf-8');

    // Give up after 1s rather than hanging on a pipe that never closes. The
    // timer is unref'd and cleared so it cannot keep the CLI alive after
    // stdin has already ended.
    const timer = setTimeout(() => resolve(data.trim() || null), 1000);
    timer.unref?.();

    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data.trim() || null);
    });
  });
}

async function main(): Promise<void> {
  const args = applyRuntimeFlags(process.argv.slice(2));
  const runtimePaths = getDaemonRuntimePaths();
  const socketPath = runtimePaths.socketPath;
  const noAutoStart = args.includes('--no-auto-start');
  const filteredArgs = args.filter((a) => a !== '--no-auto-start');

  const command = filteredArgs[0];

  if (!command || command === 'help' || asksForHelp(command)) {
    console.log(commandHelp(filteredArgs[1], USAGE) ?? USAGE);
    return;
  }
  if (command === 'version' || asksForVersion(command)) {
    console.log(VERSION);
    return;
  }
  if (asksForHelp(filteredArgs[1])) {
    console.log(commandHelp(command, USAGE) ?? USAGE);
    return;
  }

  // Daemon management commands don't need a running daemon
  if (command === 'daemon') {
    const action = filteredArgs[1];

    switch (action) {
      case 'start': {
        const running = await isDaemonRunning(socketPath);
        if (running) {
          console.log('Daemon is already running.');
          return;
        }
        const started = await startDaemon(runtimePaths);
        if (started) {
          // Get connection info
          const response = await (
            await import('./ipc-client.js')
          ).sendRequest(socketPath, 'daemon-status');
          if (!response.error) {
            const status = response.result as {
              pid: number;
              connectedServers: number;
              totalServers: number;
            };
            console.log(
              `Daemon started (PID ${status.pid}). Connected to ${status.connectedServers}/${status.totalServers} servers.`
            );
          } else {
            console.log('Daemon started.');
          }
        } else {
          console.error('Failed to start daemon.');
          process.exit(1);
        }
        return;
      }

      case 'stop':
        await stopDaemon(runtimePaths);
        return;

      case 'restart': {
        // stopDaemon() returning false just means nothing was running, which
        // is a fine state to start from.
        await stopDaemon(runtimePaths);

        const started = await startDaemon(runtimePaths);
        if (!started) {
          console.error('Failed to start daemon.');
          process.exit(1);
        }
        console.log('Daemon restarted.');
        return;
      }

      case 'status':
        await handleDaemonStatus(socketPath);
        return;

      case 'logs':
        await showLogs(runtimePaths, filteredArgs.slice(2));
        return;

      default:
        console.error('Usage: mcp-cli daemon <start|stop|restart|status|logs>');
        process.exit(1);
    }
  }

  if (command === 'install-skill') {
    const { rest, value: path } = takeOption(filteredArgs.slice(1), 'path');
    const skillsRoot = path
      ? path
      : rest.includes('--project')
        ? join(process.cwd(), '.claude', 'skills')
        : join(homedir(), '.claude', 'skills');
    // dist/cli/index.js -> <package>/skills/mcp-cli
    const source = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'mcp-cli');
    try {
      const { target, status } = installSkill(source, join(skillsRoot, 'mcp-cli'), {
        force: rest.includes('--force'),
      });
      console.log(
        status === 'unchanged'
          ? `The mcp-cli skill at ${target} is already up to date.`
          : `${status === 'installed' ? 'Installed' : 'Updated'} the mcp-cli skill at ${target}.`
      );
    } catch (error) {
      console.error(`Error: ${error instanceof Error ? error.message : error}`);
      process.exit(1);
    }
    return;
  }

  // Before anything is started for it.
  const unknown = unknownCommand(command, USAGE);
  if (unknown) {
    console.error(unknown);
    process.exit(1);
  }

  // All other commands require a running daemon
  await ensureDaemon(runtimePaths, noAutoStart);

  switch (command) {
    case 'tools':
      await handleTools(socketPath, filteredArgs[1]);
      break;

    case 'search': {
      const { rest, limit } = takeLimit(filteredArgs.slice(1));
      await handleSearch(socketPath, rest.join(' '), { limit });
      break;
    }

    case 'search-quality':
      await handleSearchQuality(socketPath);
      break;

    case 'info':
      if (!filteredArgs[1]) {
        console.error('Usage: mcp-cli info <server>/<tool>');
        process.exit(1);
      }
      await handleInfo(socketPath, filteredArgs[1]);
      break;

    case 'call': {
      const { rest: callArgs, timeout } = takeTimeout(filteredArgs.slice(1));
      const { rest, shape } = takeShapeOptions(callArgs);
      if (!rest[0]) {
        console.error("Usage: mcp-cli call <server>/<tool> '<json_payload>'");
        process.exit(1);
      }
      // Payload from args or stdin
      let payload = rest[1] || '';
      if (!payload) {
        const stdinData = await readStdin();
        if (stdinData) payload = stdinData;
      }
      if (!payload) payload = '{}';
      await handleCall(socketPath, rest[0], payload, { ...shape, timeout });
      break;
    }

    case 'suggest': {
      const run = filteredArgs.includes('--run');
      const { rest, limit } = takeLimit(filteredArgs.slice(1).filter((arg) => arg !== '--run'));
      await handleSuggest(socketPath, rest.join(' '), { run, candidates: limit });
      break;
    }

    case 'audit':
      await handleAudit(socketPath, { requeue: filteredArgs.includes('--requeue') });
      break;

    case 'describe': {
      const action = filteredArgs[1] ?? '';
      let args = filteredArgs.slice(2);
      const mode = takeOption(args, 'mode');
      args = mode.rest;
      const server = takeOption(args, 'server');
      args = server.rest;
      const tool = takeOption(args, 'tool');
      args = tool.rest;
      const { rest, limit } = takeLimit(args);
      const all = rest.includes('--all');
      const positional = rest.filter((arg) => arg !== '--all');

      let proposals: string | undefined;
      if (action === 'review' || action === 'apply') {
        const source = positional[0];
        if (source === '-' || source === undefined) {
          proposals = (await readStdin()) ?? undefined;
        } else {
          try {
            proposals = readFileSync(source, 'utf-8');
          } catch {
            console.error(`Error: cannot read ${source}`);
            process.exit(1);
          }
        }
      }

      await handleDescribe(socketPath, action, {
        mode: mode.value,
        limit,
        server: server.value,
        tool: tool.value ?? (action === 'revert' ? positional[0] : undefined),
        all,
        proposals,
      });
      break;
    }

    case 'compress':
      await handleCompress(socketPath, { limit: takeLimit(filteredArgs.slice(1)).limit });
      break;

    case 'output': {
      const action = filteredArgs[1];
      const id = filteredArgs[2];
      if (!id || (action !== 'read' && action !== 'find' && action !== 'shape')) {
        console.error('Usage: mcp-cli output <read|find|shape> <payload-id> ...');
        process.exit(1);
      }

      if (action === 'shape') {
        await handlePayloadShape(socketPath, id, takeShapeOptions(filteredArgs.slice(3)).shape);
        break;
      }

      if (action === 'find') {
        const query = filteredArgs.slice(3).join(' ');
        if (!query) {
          console.error('Usage: mcp-cli output find <payload-id> <query>');
          process.exit(1);
        }
        await handlePayloadFind(socketPath, id, query);
        break;
      }

      const offset =
        filteredArgs[3] === undefined ? undefined : Number.parseInt(filteredArgs[3], 10);
      const lengthArg = filteredArgs[4];
      const all = lengthArg === 'all';
      const length = lengthArg && !all ? Number.parseInt(lengthArg, 10) : undefined;
      await handlePayloadRead(socketPath, id, {
        offset: Number.isFinite(offset) ? offset : undefined,
        length: Number.isFinite(length) ? length : undefined,
        all,
      });
      break;
    }

    case 'script': {
      const { rest, timeout } = takeTimeout(filteredArgs.slice(1));
      let payload = rest[0] || '';
      if (!payload) {
        const stdinData = await readStdin();
        if (stdinData) payload = stdinData;
      }
      if (!payload) {
        console.error('Usage: mcp-cli script <json> [--timeout SECONDS]');
        process.exit(1);
      }
      await handleScript(socketPath, payload, { timeout });
      break;
    }

    case 'stats':
      await handleStats(socketPath);
      break;

    case 'doctor':
      await handleDoctor(socketPath);
      break;
  }
}

main().catch((error) => {
  console.error(`Error: ${error.message || error}`);
  process.exit(1);
});
