import { createHash } from 'crypto';
import { existsSync, realpathSync } from 'fs';
import { configFiles, type ConfigContext } from './loader.js';

/**
 * Set for every spawned server: which config files the proxies above it read.
 * It is how a proxy can tell that it was started from its own servers.json.
 */
export const CONFIG_CHAIN_ENV = 'MCP_PROXY_CONFIG_CHAIN';

function chain(env: NodeJS.ProcessEnv = process.env): string[] {
  return env[CONFIG_CHAIN_ENV]?.split(',') ?? [];
}

/** The files a configuration really comes from. */
export function existingConfigFiles(context: ConfigContext): string[] {
  const files = Object.values(configFiles(context)).filter(existsSync);
  return [...new Set(files.map((file) => realpathSync(file)))];
}

/** Those files as a digest: a path may tell more than a server should know. */
function configDigest(context: ConfigContext): string {
  return createHash('sha256').update(existingConfigFiles(context).join('\n')).digest('hex').slice(0, 16);
}

/** The value a server started from this configuration gets. */
export function extendedConfigChain(context: ConfigContext): string {
  return [...new Set([...chain(context.env), configDigest(context)])].join(',');
}

/** Whether a proxy above this one read the same files. */
export function isInConfigChain(context: ConfigContext): boolean {
  return chain(context.env).includes(configDigest(context));
}
