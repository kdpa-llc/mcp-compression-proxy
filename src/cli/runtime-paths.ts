import { homedir as osHomedir } from 'os';
import { join, resolve } from 'path';

export interface DaemonRuntimePaths {
  baseDir: string;
  socketPath: string;
  pidFile: string;
  readyFile: string;
  logFile: string;
  payloadDir: string;
  releaseId: string;
}

export interface ParsedRuntimeFlags {
  configPath?: string;
  daemonDir?: string;
  rest: string[];
}

function requireFlagValue(flag: string, value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(`Missing value for ${flag}`);
  }
  return trimmed;
}

/**
 * Extract global `--config <path>` and `--daemon-dir <path>` flags from argv.
 */
export function parseRuntimeFlags(
  args: string[],
  cwd = process.cwd()
): ParsedRuntimeFlags {
  const rest: string[] = [];
  let configPath: string | undefined;
  let daemonDir: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--config') {
      configPath = resolve(cwd, requireFlagValue('--config', args[index + 1]));
      index++;
    } else if (arg.startsWith('--config=')) {
      configPath = resolve(cwd, requireFlagValue('--config', arg.slice('--config='.length)));
    } else if (arg === '--daemon-dir') {
      daemonDir = resolve(cwd, requireFlagValue('--daemon-dir', args[index + 1]));
      index++;
    } else if (arg.startsWith('--daemon-dir=')) {
      daemonDir = resolve(cwd, requireFlagValue('--daemon-dir', arg.slice('--daemon-dir='.length)));
    } else {
      rest.push(arg);
    }
  }

  return { configPath, daemonDir, rest };
}

/**
 * Parse `--config` and `--daemon-dir`, apply them to `env`, and return remaining args.
 */
export function applyRuntimeFlags(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd()
): string[] {
  const parsed = parseRuntimeFlags(args, cwd);
  if (parsed.configPath) {
    env.MCP_PROXY_CONFIG = parsed.configPath;
  }
  if (parsed.daemonDir) {
    env.MCP_DAEMON_BASE_DIR = parsed.daemonDir;
    delete env.MCP_DAEMON_SOCKET_PATH;
    delete env.MCP_DAEMON_PID_FILE;
    delete env.MCP_DAEMON_READY_FILE;
    delete env.MCP_DAEMON_LOG_FILE;
    delete env.MCP_PAYLOAD_DIR;
  }
  return parsed.rest;
}

/**
 * Resolve daemon paths from environment variables so multiple release
 * generations can run beside each other while sharing durable payload files.
 */
export function getDaemonRuntimePaths(
  env: NodeJS.ProcessEnv = process.env,
  home = osHomedir()
): DaemonRuntimePaths {
  const baseDir =
    env.MCP_DAEMON_BASE_DIR ||
    join(home, '.mcp-compression-proxy');

  return {
    baseDir,
    socketPath:
      env.MCP_DAEMON_SOCKET_PATH ||
      join(baseDir, 'daemon.sock'),
    pidFile:
      env.MCP_DAEMON_PID_FILE ||
      join(baseDir, 'daemon.pid'),
    readyFile:
      env.MCP_DAEMON_READY_FILE ||
      join(baseDir, 'daemon.ready'),
    logFile:
      env.MCP_DAEMON_LOG_FILE ||
      join(baseDir, 'daemon.log'),
    payloadDir:
      env.MCP_PAYLOAD_DIR ||
      join(baseDir, 'payloads'),
    releaseId:
      env.MCP_DAEMON_RELEASE_ID?.trim() ||
      'legacy',
  };
}
