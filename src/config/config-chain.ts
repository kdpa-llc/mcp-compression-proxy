import { createHash } from 'crypto';
import { existsSync, realpathSync } from 'fs';
import { configFiles, type ConfigContext } from './config-files.js';

/**
 * Set for every spawned server: which config files the proxies above it read.
 * It is how a proxy can tell that it was started from its own servers.json.
 *
 * One item per proxy, outermost first: the digests of its files, joined by
 * `+`. An OTHER_CLIENT item stands where a program that is no proxy, such as
 * an agent, came in between.
 */
export const CONFIG_CHAIN_ENV = 'MCP_PROXY_CONFIG_CHAIN';
const OTHER_CLIENT = '-';

/** An agent may start another with the same servers, but not without end. */
const MOST_REPEATS = 3;

/** Whose configuration, and the environment that says what is above. */
export type ChainContext = ConfigContext & { env: NodeJS.ProcessEnv };

function chain(env: NodeJS.ProcessEnv): string[] {
  return env[CONFIG_CHAIN_ENV]?.split(',').filter(Boolean) ?? [];
}

/** Whether this process runs somewhere below a proxy. */
export function isBelowProxy(env: NodeJS.ProcessEnv): boolean {
  return chain(env).length > 0;
}

/** The proxies above, up to the nearest program that is none; undefined without any. */
export function proxiesDirectlyAbove(env: NodeJS.ProcessEnv): string | undefined {
  const items = chain(env);
  return items.slice(items.lastIndexOf(OTHER_CLIENT) + 1).join(',') || undefined;
}

/** The environment of a program that is no proxy itself, for what is started for it. */
export function withOtherClient(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const above = proxiesDirectlyAbove(env);
  return above ? { ...env, [CONFIG_CHAIN_ENV]: `${env[CONFIG_CHAIN_ENV]},${OTHER_CLIENT}` } : env;
}

/** The files a configuration really comes from. */
export function existingConfigFiles(context: ConfigContext): string[] {
  const files = Object.values(configFiles(context)).filter(existsSync);
  return [...new Set(files.map((file) => realpathSync(file)))];
}

/** Those files as digests: a path may tell more than a server should know. */
function fileDigests(context: ConfigContext): string[] {
  return existingConfigFiles(context).map((file) =>
    createHash('sha256').update(file).digest('hex').slice(0, 16)
  );
}

/** The value a server started from this configuration gets. */
export function extendedConfigChain(context: ChainContext): string {
  return [...chain(context.env), fileDigests(context).join('+')].filter(Boolean).join(',');
}

/**
 * Why serving this configuration would never end; undefined when it is fine.
 *
 * `own`: the client is a proxy, and proxies directly above it have read every
 * file this one reads, so their servers are running already, this one among
 * them. `repeated`: other programs came in between, but it keeps happening.
 */
export function endlessStart(context: ChainContext, clientIsProxy: boolean): 'own' | 'repeated' | undefined {
  const files = fileDigests(context);
  if (files.length === 0) return undefined;
  const above = proxiesDirectlyAbove(context.env)?.split(/[,+]/) ?? [];
  if (clientIsProxy && files.every((file) => above.includes(file))) return 'own';
  const repeats = chain(context.env).filter((item) => {
    const read = item.split('+');
    return files.every((file) => read.includes(file));
  });
  return repeats.length >= MOST_REPEATS ? 'repeated' : undefined;
}
