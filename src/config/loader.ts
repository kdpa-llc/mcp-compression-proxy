import { readFileSync, existsSync, statSync, realpathSync } from 'fs';
import { join, resolve } from 'path';
import { configHomeDirectory } from './home-directory.js';
import { describeJsonError } from './json-error.js';
import { didYouMean } from '../search/nearest.js';
import type { MCPServerConfig } from '../types/index.js';
import { connectionSecrets, redactError } from '../utils/redact.js';
import {
  serverConfigSchema,
  type ServerConfigJSON,
  type InheritEnv,
  type CompressionFallbackBehavior,
  type ToolExposure,
  type BackendMode,
  type SearchConfig,
  type ModelConfig,
  type CompressorConfig,
} from './schema.js';
import Ajv, { type ErrorObject } from 'ajv';

// verbose: errors carry the value they are about; see describeInvalid.
const ajv = new Ajv({ allErrors: true, verbose: true });
const validate = ajv.compile(serverConfigSchema);

/**
 * Get home directory (testable)
 */
function homedir(): string {
  return configHomeDirectory.get();
}

/**
 * Expands environment variables in a string.
 *
 * Supported syntax:
 * - `${VAR}`           - substitutes the variable, or '' when it is not set
 * - `${VAR:-fallback}` - substitutes the variable, or `fallback` when unset/empty
 * - `$${VAR}`          - escape hatch, produces the literal text `${VAR}`
 *
 * Names of `${VAR}` references that could not be resolved are collected into
 * `unresolved` so the caller can warn instead of silently injecting an empty
 * string (a common cause of confusing downstream 401s).
 */
function expandEnvVars(value: string, unresolved: Set<string>, env: NodeJS.ProcessEnv): string {
  return value.replace(
    /(\$?)\$\{([^}]+)\}/g,
    (match, escape: string, expression: string) => {
      // `$${VAR}` is an escape for a literal `${VAR}`
      if (escape) {
        return match.slice(1);
      }

      const separatorIndex = expression.indexOf(':-');
      const varName =
        separatorIndex === -1 ? expression : expression.slice(0, separatorIndex);
      const defaultValue =
        separatorIndex === -1 ? undefined : expression.slice(separatorIndex + 2);

      const resolved = env[varName];
      if (resolved) {
        return resolved;
      }

      if (defaultValue !== undefined) {
        return defaultValue;
      }

      unresolved.add(varName);
      return '';
    }
  );
}

/**
 * Recursively expands environment variables in an object.
 *
 * Generic rather than `any`: expansion only ever rewrites string leaves, so
 * the shape is preserved. Returning `any` here silently erased
 * ServerConfigJSON at the one call site that needs it most - the value that
 * has just been schema-validated.
 */
function expandEnvVarsInObject<T>(obj: T, unresolved: Set<string>, env: NodeJS.ProcessEnv): T {
  if (typeof obj === 'string') {
    return expandEnvVars(obj, unresolved, env) as T;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => expandEnvVarsInObject(item, unresolved, env)) as T;
  }
  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = expandEnvVarsInObject(value, unresolved, env);
    }
    return result as T;
  }
  return obj;
}

/** Fields that only configure a process we spawn ourselves. */
const STDIO_ONLY_FIELDS = ['args', 'env', 'inheritEnv', 'cwd'] as const;

type Log = (line: string) => void;

/**
 * What an invalid value looks like, without its secrets: these messages reach
 * the terminal, the daemon log and agents, and a server entry may hold tokens.
 * An object is described by its keys, which is also what shows a misspelling.
 */
function describeInvalid(path: string, data: unknown): string {
  if (Array.isArray(data)) return `a list of ${data.length}`;
  if (typeof data === 'object' && data !== null) {
    const { name } = data as { name?: unknown };
    const keys = Object.keys(data).join(', ') || 'no fields';
    return typeof name === 'string' ? `"${name}" with ${keys}` : `an object with ${keys}`;
  }
  return /\/(env|headers|args|url|apiKey)(\/|$)/.test(path) ? `a ${typeof data}` : JSON.stringify(data);
}

/** What to write instead, where the validator only says that a value is wrong. */
function describeRule({ keyword, message, params, parentSchema, schema }: ErrorObject): string | undefined {
  switch (keyword) {
    case 'enum':
      return `must be one of ${(schema as unknown[]).map((value) => JSON.stringify(value)).join(', ')}`;
    case 'additionalProperties': {
      const { additionalProperty: unknown } = params as { additionalProperty: string };
      const known = Object.keys((parentSchema as { properties: object }).properties);
      return `has an unknown field "${unknown}".${didYouMean(unknown, known)}`;
    }
    case 'oneOf': {
      const choices = schema as { required?: string[]; type?: string }[];
      return choices[0].required
        ? `must have either ${choices.map(({ required }) => `"${required}"`).join(' or ')}`
        : `must be ${choices.map(({ type }) => (type === 'array' ? 'a list of names' : type)).join(' or ')}`;
    }
    default:
      return message;
  }
}

/**
 * Validates JSON config against schema
 */
function validateConfig(config: unknown, filePath: string, log: Log): ServerConfigJSON {
  if (!validate(config)) {
    const errors = (validate.errors as ErrorObject[])
      // What each choice of a oneOf misses says less than what the choices are.
      .filter(({ schemaPath }) => !schemaPath.includes('/oneOf/'))
      .map(
        (err) =>
          `  - ${err.instancePath || 'root'}: ${describeRule(err)}\n    Found: ${describeInvalid(err.instancePath, err.data)}`
      );
    throw new Error(`Invalid server configuration in ${filePath}:\n${errors.join('\n')}`);
  }

  const validated = config as ServerConfigJSON;

  // Derived from the schema rather than hand-listed, so a field added there
  // cannot start warning about itself.
  const knownServerKeys = new Set(
    Object.keys(serverConfigSchema.properties.mcpServers.items.properties)
  );

  for (const server of validated.mcpServers) {
    const unknown = Object.keys(server).filter((key) => !knownServerKeys.has(key));

    if (unknown.length > 0) {
      // A warning, not a throw. These are usually keys carried over from
      // another MCP client's config format, and failing here would take every
      // server down over a field this proxy simply does not read.
      log(
        `[Config] WARNING: server "${server.name}" has unrecognized field(s): ${unknown.join(', ')}. ` +
          `They are ignored. Check the spelling if you expected them to take effect.`
      );
    }
  }

  // The schema's `oneOf` only rules out `command` next to `url`; it has nothing
  // to say about the stdio-only fields, so a remote entry carrying `args` would
  // validate and then silently drop them. That combination is always a typo, so
  // it throws like every other config mistake here rather than warning - a soft
  // path would be the only one in this file.
  for (const server of validated.mcpServers) {
    if (server.url) {
      const offending = STDIO_ONLY_FIELDS.filter((field) => server[field] !== undefined);
      if (offending.length > 0) {
        throw new Error(
          `Invalid server configuration in ${filePath}: "${server.name}" sets ${offending.join(', ')} ` +
            `alongside "url". Those fields configure a locally spawned process and have no ` +
            `effect on a remote server; use "headers" to send credentials instead.`
        );
      }
      continue;
    }

    // The mirror of the check above. Headers are an HTTP concept, so on a
    // spawned server they would be dropped in silence - the same failure mode
    // that rejecting unknown keys was meant to end.
    if (server.headers !== undefined) {
      throw new Error(
        `Invalid server configuration in ${filePath}: "${server.name}" sets headers alongside "command". ` +
          `Headers are only sent to a remote server; use "env" to pass values to a spawned one.`
      );
    }
  }

  return validated;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Nobody waits this many seconds for a server to start, so it limits calls. */
const LEAST_CALL_LIMIT = 1000;
/** Clients that count such a limit in seconds allow an hour; the others mean milliseconds. */
const MOST_SECONDS = 3600;

function withoutEmpty(entry: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const isEmpty = (value: unknown) =>
    value === '' || (typeof value === 'object' && value !== null && Object.keys(value).length === 0);
  return Object.fromEntries(
    Object.entries(entry).filter(([field, value]) => !fields.includes(field) || !isEmpty(value))
  );
}

/**
 * Other MCP clients write `mcpServers` as an object, with each server under
 * its name. Some of them turn one off with `disabled`, call the address
 * `httpUrl`, fill in fields that do not apply, or give calls a `timeout`, in
 * seconds or milliseconds. Such a file can be used as it is.
 */
function withServerList(config: unknown): unknown {
  if (!isRecord(config) || !isRecord(config.mcpServers)) return config;
  const mcpServers = Object.entries(config.mcpServers).flatMap(([name, server]) => {
    if (!isRecord(server)) return [server];
    const { disabled, httpUrl, timeout, ...others } = server;
    const rest = withoutEmpty(httpUrl === undefined ? others : { ...others, url: httpUrl }, ['command', 'url']);
    // Turned off before it was complete; it must not stop the others.
    if (disabled === true && rest.command === undefined && rest.url === undefined) return [];
    const limit =
      typeof timeout === 'number' && timeout >= LEAST_CALL_LIMIT
        ? { callTimeout: timeout > MOST_SECONDS ? timeout / 1000 : timeout }
        : timeout !== undefined && { timeout };
    return [
      {
        // Anything else is left for the warning about fields that do nothing.
        ...(typeof disabled === 'boolean' ? { enabled: !disabled } : disabled !== undefined && { disabled }),
        ...limit,
        ...withoutEmpty(rest, rest.url === undefined ? ['headers'] : ['args', 'env']),
        name,
      },
    ];
  });
  return { ...config, mcpServers };
}

/**
 * Load and parse JSON config from a file
 */
function loadJSONConfig(filePath: string, env: NodeJS.ProcessEnv, log: Log): ServerConfigJSON | null {
  if (!existsSync(filePath)) {
    return null;
  }

  let content = '';
  try {
    content = readFileSync(filePath, 'utf-8');
    const parsed = withServerList(JSON.parse(content));
    const validated = validateConfig(parsed, filePath, log);

    // Expand environment variables
    const unresolved = new Set<string>();
    const expanded = expandEnvVarsInObject(validated, unresolved, env);

    if (unresolved.size > 0) {
      log(
        `[Config] WARNING: ${filePath} references environment variable(s) that are not set: ` +
          `${[...unresolved].join(', ')}. They were replaced with an empty string, which usually ` +
          `surfaces later as an authentication failure in the downstream server. Export them before ` +
          `starting your MCP client, or use \${VAR:-default} to supply a fallback.`
      );
    }

    return expanded;
  } catch (error) {
    if (error instanceof SyntaxError) {
      // eslint-disable-next-line preserve-caught-error -- its message may quote a token
      throw new Error(`Invalid JSON in ${filePath}: ${describeJsonError(error, content)}`);
    }
    throw error;
  }
}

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

function resolveUserConfigPath(context: ConfigContext): string {
  // A client that names no file means its default one, whatever this process was started with.
  const explicit = context.configPath?.trim() || (context.env ?? process.env).MCP_PROXY_CONFIG?.trim();
  if (explicit) {
    return resolve(context.cwd ?? process.cwd(), explicit);
  }
  return join(homedir(), '.mcp-compression-proxy', 'servers.json');
}

function isSameConfigFile(firstPath: string, secondPath: string): boolean {
  if (resolve(firstPath) === resolve(secondPath)) {
    return true;
  }
  try {
    return realpathSync(firstPath) === realpathSync(secondPath);
  } catch {
    return false;
  }
}

/**
 * The files a configuration is read from, whether or not they exist.
 * User-level: context.configPath, MCP_PROXY_CONFIG, or ~/.mcp-compression-proxy/servers.json
 * Project-level: ./servers.json
 */
export function configFiles(context: ConfigContext): { user: string; project: string } {
  return {
    user: resolveUserConfigPath(context),
    project: join(context.cwd ?? process.cwd(), 'servers.json'),
  };
}

/**
 * Convert wildcard pattern to regex
 * Supports * wildcard, case-insensitive
 */
function patternToRegex(pattern: string): RegExp {
  // Escape regex special chars except *
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  // Convert * to .*
  const regexPattern = escaped.replace(/\*/g, '.*');
  // Case insensitive
  return new RegExp(`^${regexPattern}$`, 'i');
}

/**
 * Check if tool name matches any ignore pattern
 */
export function matchesIgnorePattern(toolName: string, patterns: string[]): boolean {
  if (!patterns || patterns.length === 0) {
    return false;
  }

  return patterns.some(pattern => {
    const regex = patternToRegex(pattern);
    return regex.test(toolName);
  });
}

/** A server as a client's config gives it: what to run, and how this client treats it. */
export interface ConfiguredServer extends MCPServerConfig {
  /** Seconds a tool call may go without a result or progress. 0 disables. */
  callTimeout?: number;
}

export type ConfigResult = {
  servers: ConfiguredServer[];
  excludePatterns: string[];
  noCompressPatterns: string[];
  defaultTimeout?: number;
  callTimeout?: number;
  softMaxConnectionAgeSeconds?: number;
  hardMaxConnectionAgeSeconds?: number;
  authErrorPatterns?: string[];
  authRetryTools?: string[];
  cli?: {
    payloadThreshold?: number;
    autoStartDaemon?: boolean;
    daemonLogLevel?: string;
    daemonIdleTimeout?: number;
  };
  backendMode?: BackendMode;
  inheritEnv?: InheritEnv;
  compressionFallbackBehavior?: CompressionFallbackBehavior;
  toolExposure?: ToolExposure;
  pinnedTools?: string[];
  shareIgnoreEnv?: string[];
  search?: SearchConfig;
  model?: ModelConfig;
  compressor?: CompressorConfig;
} | null;

/**
 * Load and aggregate server configuration from JSON files
 * 1. Load user-level config and collect patterns
 * 2. Load project-level config and append servers
 * 3. Aggregate exclude and noCompress patterns from both configs
 */
export function loadJSONServers(context: ConfigContext = {}): ConfigResult {
  const paths = configFiles(context);
  const env = context.env ?? process.env;
  const log: Log = context.log ?? ((line) => console.error(line));
  let aggregatedServers: ConfiguredServer[] = [];
  let aggregatedExcludePatterns: string[] = [];
  let aggregatedNoCompressPatterns: string[] = [];
  let defaultTimeout: number | undefined;
  let callTimeout: number | undefined;
  let softMaxConnectionAgeSeconds: number | undefined;
  let hardMaxConnectionAgeSeconds: number | undefined;
  let authErrorPatterns: string[] | undefined;
  let authRetryTools: string[] | undefined;
  let cliConfig: NonNullable<ConfigResult>['cli'];
  let backendMode: BackendMode | undefined;
  let inheritEnv: InheritEnv | undefined;
  let compressionFallbackBehavior: CompressionFallbackBehavior = 'original';
  let toolExposure: ToolExposure | undefined;
  let pinnedTools: string[] = [];
  let shareIgnoreEnv: string[] = [];
  let search: SearchConfig | undefined;
  let model: ModelConfig | undefined;
  let compressor: CompressorConfig | undefined;
  let hasAnyConfig = false;

  // Step 1: Load user-level config
  const userConfig = loadJSONConfig(paths.user, env, log);
  if (userConfig) {
    hasAnyConfig = true;
    log(`[Config] Loaded user-level configuration from: ${paths.user}`);
    log(`[Config] User config contains ${userConfig.mcpServers.length} servers`);

    aggregatedServers = [...userConfig.mcpServers];
    if (userConfig.excludeTools) {
      aggregatedExcludePatterns = [...userConfig.excludeTools];
    }
    if (userConfig.noCompressTools) {
      aggregatedNoCompressPatterns = [...userConfig.noCompressTools];
    }
    if (userConfig.defaultTimeout) {
      defaultTimeout = userConfig.defaultTimeout;
    }
    callTimeout = userConfig.callTimeout;
    const userSoftMaxAge =
      userConfig.softMaxConnectionAgeSeconds ??
      userConfig.maxConnectionAgeSeconds;
    if (userSoftMaxAge !== undefined) {
      softMaxConnectionAgeSeconds = userSoftMaxAge;
    }
    if (userConfig.hardMaxConnectionAgeSeconds !== undefined) {
      hardMaxConnectionAgeSeconds = userConfig.hardMaxConnectionAgeSeconds;
    }
    if (userConfig.authErrorPatterns !== undefined) {
      authErrorPatterns = [...userConfig.authErrorPatterns];
    }
    if (userConfig.authRetryTools !== undefined) {
      authRetryTools = [...userConfig.authRetryTools];
    }
    if (userConfig.cli) {
      cliConfig = { ...userConfig.cli };
    }
    if (userConfig.inheritEnv !== undefined) {
      inheritEnv = userConfig.inheritEnv;
    }
    if (userConfig.compressionFallbackBehavior) {
      compressionFallbackBehavior = userConfig.compressionFallbackBehavior;
    }
    toolExposure = userConfig.toolExposure ?? toolExposure;
    backendMode = userConfig.backendMode ?? backendMode;
    pinnedTools = [...(userConfig.pinnedTools ?? [])];
    shareIgnoreEnv = [...(userConfig.shareIgnoreEnv ?? [])];
    search = userConfig.search ? { ...userConfig.search } : search;
    model = userConfig.model ? { ...userConfig.model } : model;
    compressor = userConfig.compressor ? { ...userConfig.compressor } : compressor;
  } else {
    log(`[Config] No user-level config found at: ${paths.user}`);
  }

  // Step 2: Load project-level config and append (unless it points to the same file as user config)
  const projectConfig = isSameConfigFile(paths.user, paths.project)
    ? null
    : loadJSONConfig(paths.project, env, log);
  if (projectConfig) {
    hasAnyConfig = true;
    log(`[Config] Loaded project-level configuration from: ${paths.project}`);
    log(`[Config] Project config contains ${projectConfig.mcpServers.length} servers`);

    // Append project servers
    aggregatedServers = [...aggregatedServers, ...projectConfig.mcpServers];

    // Append project exclude patterns
    if (projectConfig.excludeTools) {
      aggregatedExcludePatterns = [...aggregatedExcludePatterns, ...projectConfig.excludeTools];
    }

    // Append project noCompress patterns
    if (projectConfig.noCompressTools) {
      aggregatedNoCompressPatterns = [...aggregatedNoCompressPatterns, ...projectConfig.noCompressTools];
    }

    // Project-level settings override user-level
    if (projectConfig.defaultTimeout) {
      defaultTimeout = projectConfig.defaultTimeout;
    }
    callTimeout = projectConfig.callTimeout ?? callTimeout;

    const projectSoftMaxAge =
      projectConfig.softMaxConnectionAgeSeconds ??
      projectConfig.maxConnectionAgeSeconds;
    if (projectSoftMaxAge !== undefined) {
      softMaxConnectionAgeSeconds = projectSoftMaxAge;
    }
    if (projectConfig.hardMaxConnectionAgeSeconds !== undefined) {
      hardMaxConnectionAgeSeconds = projectConfig.hardMaxConnectionAgeSeconds;
    }
    if (projectConfig.authErrorPatterns !== undefined) {
      authErrorPatterns = [...projectConfig.authErrorPatterns];
    }
    if (projectConfig.authRetryTools !== undefined) {
      authRetryTools = [...projectConfig.authRetryTools];
    }

    // Project-level CLI config overrides user-level
    if (projectConfig.cli) {
      cliConfig = { ...cliConfig, ...projectConfig.cli };
    }
    if (projectConfig.inheritEnv !== undefined) {
      inheritEnv = projectConfig.inheritEnv;
    }
    if (projectConfig.compressionFallbackBehavior) {
      compressionFallbackBehavior = projectConfig.compressionFallbackBehavior;
    }
    // Scalars and sections override field by field, like cli; patterns append.
    toolExposure = projectConfig.toolExposure ?? toolExposure;
    backendMode = projectConfig.backendMode ?? backendMode;
    pinnedTools = [...pinnedTools, ...(projectConfig.pinnedTools ?? [])];
    shareIgnoreEnv = [...shareIgnoreEnv, ...(projectConfig.shareIgnoreEnv ?? [])];
    if (projectConfig.search) {
      search = { ...search, ...projectConfig.search };
    }
    if (projectConfig.model) {
      model = { ...model, ...projectConfig.model };
    }
    if (projectConfig.compressor) {
      // Credentials belong to the endpoint they were written for: a project
      // that names another url must not receive the user's apiKey or headers.
      compressor =
        compressor?.url === projectConfig.compressor.url
          ? { ...compressor, ...projectConfig.compressor }
          : { ...projectConfig.compressor };
    }
  } else {
    log(`[Config] No project-level config found at: ${paths.project}`);
  }

  if (!hasAnyConfig) {
    return null;
  }

  // Log disabled servers
  const disabled = aggregatedServers.filter(s => s.enabled === false);
  if (disabled.length > 0) {
    log(`[Config] Found ${disabled.length} disabled server(s): ${disabled.map(s => s.name).join(', ')}`);
  }

  // Log exclude patterns
  if (aggregatedExcludePatterns.length > 0) {
    log(`[Config] Tool exclude patterns: ${aggregatedExcludePatterns.join(', ')}`);
  }

  // Log noCompress patterns
  if (aggregatedNoCompressPatterns.length > 0) {
    log(`[Config] Tool noCompress patterns: ${aggregatedNoCompressPatterns.join(', ')}`);
  }

  // Log default timeout
  if (defaultTimeout) {
    log(`[Config] Default timeout: ${defaultTimeout} seconds`);
  }

  if (softMaxConnectionAgeSeconds !== undefined) {
    log(`[Config] Soft max connection age: ${softMaxConnectionAgeSeconds} seconds`);
  }

  if (hardMaxConnectionAgeSeconds !== undefined) {
    log(`[Config] Hard max connection age: ${hardMaxConnectionAgeSeconds} seconds`);
  }

  if (authErrorPatterns && authErrorPatterns.length > 0) {
    log(`[Config] Authentication error patterns configured: ${authErrorPatterns.length}`);
  }

  if (authRetryTools && authRetryTools.length > 0) {
    log(`[Config] Authentication retry-safe tools configured: ${authRetryTools.length}`);
  }

  // Log environment inheritance policy when it deviates from the default
  if (inheritEnv !== undefined && inheritEnv !== true) {
    log(
      `[Config] Environment inheritance: ${
        inheritEnv === false ? 'safe defaults only' : `allowlist (${inheritEnv.join(', ')})`
      }`
    );
  }

  // Log fallback behavior when it deviates from the default
  if (compressionFallbackBehavior !== 'original') {
    log(`[Config] Compression fallback behavior: ${compressionFallbackBehavior}`);
  }

  if (toolExposure === 'lazy') {
    log(`[Config] Tool exposure: lazy (${pinnedTools.length} pinned pattern(s))`);
  }

  if (model) {
    log(`[Config] Local model: ${model.provider}`);
  }

  if (compressor) {
    const shown = redactError(compressor.url, connectionSecrets(compressor));
    log(`[Config] Compressor endpoint: ${shown} (${compressor.model})`);
  }

  log(`[Config] Total servers after aggregation: ${aggregatedServers.length}`);

  return {
    servers: aggregatedServers,
    excludePatterns: aggregatedExcludePatterns,
    noCompressPatterns: aggregatedNoCompressPatterns,
    defaultTimeout,
    callTimeout,
    softMaxConnectionAgeSeconds,
    hardMaxConnectionAgeSeconds,
    authErrorPatterns,
    authRetryTools,
    cli: cliConfig,
    backendMode,
    inheritEnv,
    compressionFallbackBehavior,
    toolExposure,
    pinnedTools,
    shareIgnoreEnv,
    search,
    model,
    compressor,
  };
}

/**
 * Fingerprint of the config files, used to detect edits between reads.
 * Missing files are part of the fingerprint so creating one invalidates too.
 */
function configSignature(context: ConfigContext): string {
  const paths = configFiles(context);

  return [paths.user, paths.project]
    .map((path) => {
      try {
        const stat = statSync(path);
        return `${path}:${stat.mtimeMs}:${stat.size}`;
      } catch {
        return `${path}:missing`;
      }
    })
    .join('|');
}

/**
 * A cached loader for one client's configuration. `tools/list` runs on every
 * client refresh, and reading, validating and logging both files each time is
 * pure overhead, so they are read again only when their time or size changes.
 * While nothing changed it returns the same object, so callers can compare by
 * identity, or throws the same error for files that cannot be used.
 */
export function createConfigLoader(context: ConfigContext): () => ConfigResult {
  let last: { signature: string; result: ConfigResult; error?: unknown } | undefined;
  return () => {
    const signature = configSignature(context);
    if (last?.signature !== signature) {
      try {
        last = { signature, result: loadJSONServers(context) };
      } catch (error) {
        // Such as a missing permission: that may change without the file.
        if ((error as NodeJS.ErrnoException).code) throw error;
        last = { signature, result: null, error };
      }
    }
    if (last.error) throw last.error;
    return last.result;
  };
}

let ownConfig = createConfigLoader({});

/** The configuration of this process, cached; see {@link createConfigLoader}. */
export function loadJSONServersCached(): ConfigResult {
  return ownConfig();
}

/**
 * Drop the cached config. Primarily for tests that swap config files
 * within a single process.
 */
export function clearConfigCache(): void {
  ownConfig = createConfigLoader({});
}

/**
 * Get the path that would be used for config
 * (for migration script purposes)
 */
export function getConfigPath(context: ConfigContext = {}): string {
  return resolveUserConfigPath(context);
}

/**
 * Get the daemon Unix socket path
 */
export function getSocketPath(): string {
  return join(homedir(), '.mcp-compression-proxy', 'daemon.sock');
}

/**
 * Get the daemon PID file path
 */
export function getPidFilePath(): string {
  return join(homedir(), '.mcp-compression-proxy', 'daemon.pid');
}
