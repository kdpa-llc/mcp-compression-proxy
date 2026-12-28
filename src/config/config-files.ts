import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { configHomeDirectory } from './home-directory.js';
import type { ServerConfigJSON } from './schema.js';

/**
 * Whose configuration to read. Each field defaults to this process's own;
 * a daemon passes each client's, so a client started in another project, or
 * with other variables exported, gets the configuration it would have read
 * itself. The user-level file is always this user's: a daemon only serves
 * clients of the user it runs as.
 */
export interface ConfigContext {
  /** Directory holding the project-level servers.json. */
  cwd?: string;
  /** Variables `${VAR}` references expand from. */
  env?: NodeJS.ProcessEnv;
  /** Explicit user-level servers.json path (overrides MCP_PROXY_CONFIG and default). */
  configPath?: string;
  /** Receives what loading has to report; stderr by default. */
  log?: (line: string) => void;
}

function userConfigFile(context: ConfigContext): string {
  // A client that names no file means its default one, whatever this process was started with.
  const explicit = context.configPath?.trim() || (context.env ?? process.env).MCP_PROXY_CONFIG?.trim();
  if (explicit) {
    return resolve(context.cwd ?? process.cwd(), explicit);
  }
  return join(configHomeDirectory.get(), '.mcp-compression-proxy', 'servers.json');
}

/**
 * The files a configuration is read from, whether or not they exist.
 * User-level: context.configPath, MCP_PROXY_CONFIG, or ~/.mcp-compression-proxy/servers.json
 * Project-level: ./servers.json
 */
export function configFiles(context: ConfigContext): { user: string; project: string } {
  return {
    user: userConfigFile(context),
    project: join(context.cwd ?? process.cwd(), 'servers.json'),
  };
}

/**
 * One setting as the files have it, the project's before the user's, with
 * nothing else checked. The loader and its validator take more time and memory
 * than all else that a program needs which leaves the servers to the daemon.
 */
export function peekSetting<T>(
  setting: (config: ServerConfigJSON) => T | undefined,
  context: ConfigContext = {}
): T | undefined {
  const { user, project } = configFiles(context);
  for (const file of [project, user]) {
    try {
      const value = setting(JSON.parse(readFileSync(file, 'utf-8')) as ServerConfigJSON);
      if (value !== undefined) return value;
    } catch {
      // There is none, or the loader is going to say what is wrong with it.
    }
  }
  return undefined;
}
