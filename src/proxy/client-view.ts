import type { Logger } from 'pino';
import { configFiles } from '../config/config-files.js';
import { createConfigLoader, type ConfigResult } from '../config/loader.js';
import type { BackendPool, ClientContext, PooledBackends } from '../mcp/backend-pool.js';
import { LIST_WAIT_MS, ToolCatalog } from '../mcp/tool-catalog.js';
import type { ModelRegistry } from '../models/model-registry.js';
import { settledWithin } from '../utils/settled-within.js';
import { lastGoodConfig, type ProxyView } from './view.js';

export interface ClientViewOptions {
  /** How long a tool snapshot is reused; see ToolCatalog. */
  catalogTtlMs?: number;
  /** Most a listing waits for a server, whatever the server's own `timeout`. */
  catalogMaxWaitMs?: number;
  /** How often the client's config files are checked for edits. */
  watchIntervalMs?: number;
  /** Read the config some other way; by default it comes from the client's directory and environment. */
  loadConfig?: () => ConfigResult;
}

/**
 * How long tools listed earlier are served while their backend is asked again.
 * Agents search every few turns, longer apart than a listing stays fresh, and
 * would otherwise wait for every backend each time.
 */
const CATALOG_STALE_MS = 300_000;

/**
 * A client's view over a backend pool: the configuration its own directory
 * and environment produce, its backends under the names that configuration
 * uses, and its tool snapshot. Edits to its config files are applied while
 * it is open.
 */
export class ClientView implements ProxyView {
  readonly config: () => ConfigResult;
  readonly backends: PooledBackends;
  readonly catalog: ToolCatalog;
  readonly cwd: string;
  private configError: string | undefined;
  private applied: ConfigResult;
  /** Settles once the backends have connected or failed to; never rejects. */
  private connecting: Promise<void>;

  constructor(
    pool: BackendPool,
    models: Pick<ModelRegistry, 'authConfirmer'>,
    private readonly logger: Logger,
    readonly context: ClientContext,
    options: ClientViewOptions = {}
  ) {
    this.cwd = context.cwd;
    this.config = lastGoodConfig(
      options.loadConfig ?? createConfigLoader({ cwd: context.cwd, env: context.env }),
      logger,
      (message) => {
        this.configError = message;
      }
    );
    this.backends = pool.client(context, {
      authConfirmer: () => models.authConfirmer(this.config()?.model),
    });
    this.catalog = new ToolCatalog(this.backends, logger, {
      ttlMs: options.catalogTtlMs,
      staleMs: CATALOG_STALE_MS,
      maxWaitMs: options.catalogMaxWaitMs,
    });
    this.applied = this.config();
    this.connecting = this.apply();
    this.backends.watch(this.config, options.watchIntervalMs);
  }

  /**
   * Settles once the backends are those of the config files as they are now,
   * connected or not: whoever needs one waits for that one. The watcher gets
   * there within seconds; a command run right after an edit should not be
   * answered from before it.
   */
  async current(): Promise<void> {
    const config = this.config();
    if (config !== this.applied) {
      this.applied = config;
      this.connecting = this.apply();
    }
    // A failure is logged by apply(), and by whoever then lists the tools.
    await this.backends.waitForCatalogReady().catch(() => undefined);
  }

  /** `current`, with the time backends usually need to connect. */
  async connected(waitMs = LIST_WAIT_MS): Promise<void> {
    await this.current();
    await settledWithin(this.connecting, waitMs);
  }

  private apply(): Promise<void> {
    return this.backends
      .apply(this.applied)
      .catch((error) => this.logger.error({ error }, 'Failed to apply backend server configuration'));
  }

  /**
   * Why this client has no configuration, when its files exist but cannot be
   * used. Undefined while an earlier version of them is still in force.
   */
  unusableConfig(): string | undefined {
    return this.config() === null ? this.configError : undefined;
  }

  /**
   * What an agent needs to know when there are no servers behind the proxy at
   * all: it sees no more of that than tools it does not have. Undefined once
   * there is a configuration.
   */
  setupHelp(): string | undefined {
    if (this.config() !== null) return undefined;
    if (this.configError) {
      return (
        'None of the MCP servers behind this proxy are running, because its configuration cannot be used. ' +
        `They start by themselves once it is corrected.\n\n${this.configError}`
      );
    }
    const { user, project } = configFiles(this.context);
    return (
      `No MCP servers are set up behind this proxy yet. List them under "mcpServers" in ${user}, or in ` +
      `${project} for this directory only, as other MCP clients do. They start by themselves.`
    );
  }

  /** Let go of the backends; they stop once no other view holds them. */
  close(): void {
    this.backends.release();
  }
}
