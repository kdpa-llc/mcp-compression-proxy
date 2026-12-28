import { createHash } from 'crypto';
import { DEFAULT_PAYLOAD_THRESHOLD } from '../cli/payload-interceptor.js';
import { matchesIgnorePattern } from '../config/loader.js';
import { runCallScript, type CallScriptStep } from '../mcp/call-script.js';
import { CallCancelledError } from '../mcp/client-manager.js';
import type { UnavailableServer } from '../mcp/tool-catalog.js';
import type { ToolPath } from '../mcp/tool-path.js';
import { VOLATILE_ENV, type BackendPool, type ClientContext } from '../mcp/backend-pool.js';
import { callToolWithAuthRecovery, type CallOptions } from '../mcp/tool-call-executor.js';
import { withNameHint } from '../mcp/unknown-tool.js';
import type { LocalModel } from '../models/local-model.js';
import type { ModelRegistry } from '../models/model-registry.js';
import { ClientView } from '../proxy/client-view.js';
import type { ProxyServices } from '../proxy/view.js';
import { shortDescription, ToolSearch } from '../search/tool-search.js';
import { toolKey, UsageLog } from '../search/usage-log.js';
import { CallSuggester } from '../services/call-suggester.js';
import { auditCompression, requeueConfusable } from '../services/compression-audit.js';
import type { DisplayPolicy } from '../services/compression-cache.js';
import { CompressionSampler } from '../services/compression-sampler.js';
import {
  applyReview,
  nextBatch,
  reviewProposals,
  type DescribeMode,
} from '../services/description-rewrite.js';
import { openAiSamplingHost } from '../services/openai-compressor.js';
import { textResult, type TextResult } from '../services/result-content.js';
import { SessionManager } from '../services/session-manager.js';
import {
  captureCallResult,
  readShapeSpec,
  shapeAndStore,
  shapeCallResult,
} from '../services/shaped-call.js';
import { StatsService } from '../services/stats-service.js';
import type { IPCRequest, IPCResponse, RequestContext } from '../types/index.js';
import { stableJson } from '../utils/stable-json.js';
import { toolArguments } from '../utils/tool-arguments.js';

/** A CLI view no command has used for this long is closed. */
export const CLI_VIEW_IDLE_MS = 10 * 60_000;

/**
 * One shell's view of the daemon: the configuration its directory and
 * environment produce, with the search state its commands build up.
 */
export class CliView {
  readonly usage: UsageLog;
  readonly search: ToolSearch;
  readonly stats: StatsService;
  private readonly sessions: SessionManager;

  constructor(
    readonly view: ClientView,
    services: ProxyServices,
    private readonly models: Pick<ModelRegistry, 'get'>
  ) {
    this.usage = new UsageLog(
      services.usageLogFile,
      () => view.config()?.search?.learnFromUsage === true
    );
    this.search = new ToolSearch(view.catalog, services.compressionCache, {
      usage: this.usage,
      semantic: {
        score: (query, tools) =>
          this.model()?.embeddings?.score(query, tools) ?? Promise.resolve(undefined),
      },
    });
    this.sessions = new SessionManager(services.logger);
    this.stats = new StatsService(
      services.logger,
      view.backends,
      services.compressionCache,
      this.sessions,
      () => view.config()
    );
  }

  model(): LocalModel | undefined {
    return this.models.get(this.view.config()?.model);
  }

  threshold(): number {
    return this.view.config()?.cli?.payloadThreshold ?? DEFAULT_PAYLOAD_THRESHOLD;
  }

  policy(): DisplayPolicy {
    const config = this.view.config();
    return {
      noCompressPatterns: config?.noCompressPatterns ?? [],
      fallbackBehavior: config?.compressionFallbackBehavior ?? 'original',
    };
  }

  close(): void {
    this.sessions.destroy();
    this.view.close();
  }
}

/**
 * CLI views by the directory and environment a command ran in.
 *
 * Commands from the same shell reuse one view, keeping its tool snapshot and
 * search history warm; a view nobody has used for a while is closed, and its
 * backends stop once nothing else holds them.
 */
export class CliViews {
  private readonly views = new Map<string, { view: CliView; lastUsed: number; requests: number }>();
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly create: (context: ClientContext) => CliView,
    private readonly options: { idleMs?: number; now?: () => number } = {}
  ) {}

  get size(): number {
    return this.views.size;
  }

  /** Whether a command is being answered right now. */
  get busy(): boolean {
    return [...this.views.values()].some((entry) => entry.requests > 0);
  }

  /**
   * Answer a request from the view for its directory and environment, created
   * on first use. The view stays open until then, however long it takes.
   */
  async use<T>(context: RequestContext, answer: (view: CliView) => Promise<T>): Promise<T> {
    const entry = this.entry(context);
    entry.requests++;
    try {
      return await answer(entry.view);
    } finally {
      entry.requests--;
      entry.lastUsed = this.now();
    }
  }

  private entry(context: RequestContext) {
    const env = Object.fromEntries(
      Object.entries(context.env).filter(([name]) => !matchesIgnorePattern(name, VOLATILE_ENV))
    );
    const key = createHash('sha256').update(stableJson({ cwd: context.cwd, env })).digest('hex');
    const now = this.now();
    let entry = this.views.get(key);
    if (!entry) {
      entry = {
        view: this.create({ id: `cli-${key.slice(0, 12)}`, cwd: context.cwd, env: context.env }),
        lastUsed: now,
        requests: 0,
      };
      this.views.set(key, entry);
      this.startSweeping();
    }
    return entry;
  }

  /** Close views idle for longer than the limit. */
  sweep(): void {
    const limit = this.options.idleMs ?? CLI_VIEW_IDLE_MS;
    for (const [key, entry] of this.views) {
      if (entry.requests === 0 && this.now() - entry.lastUsed >= limit) {
        this.views.delete(key);
        entry.view.close();
      }
    }
    if (this.views.size === 0 && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  closeAll(): void {
    for (const entry of this.views.values()) entry.view.close();
    this.views.clear();
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private startSweeping(): void {
    if (this.sweeper) return;
    const limit = this.options.idleMs ?? CLI_VIEW_IDLE_MS;
    this.sweeper = setInterval(() => this.sweep(), Math.max(1000, Math.floor(limit / 2)));
    // Housekeeping must never be what keeps the process alive.
    this.sweeper.unref?.();
  }
}

/** mcp-cli itself gives up on an answer after 30 seconds. */
const MAX_LIST_WAIT_MS = 20_000;

/** Build a CLI view over a pool: config from the context, a 15 s tool snapshot. */
export function cliViewFactory(
  pool: BackendPool,
  services: ProxyServices,
  models: ModelRegistry
): (context: ClientContext) => CliView {
  return (context) =>
    new CliView(
      // CLI commands arrive seconds apart; each would otherwise list every
      // backend again.
      new ClientView(pool, models, services.logger, context, {
        catalogTtlMs: 15_000,
        catalogMaxWaitMs: MAX_LIST_WAIT_MS,
      }),
      services,
      models
    );
}

function failure(id: string, error: unknown): IPCResponse {
  return { id, error: { code: -1, message: error instanceof Error ? error.message : 'Unknown error' } };
}

/** The `--timeout` a command gave, in seconds; anything unusable leaves the configured limit. */
function timeoutSeconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The mcp-cli request protocol, answered from the view of the shell each
 * request came from. A request without a context - from an older mcp-cli -
 * is answered from the daemon's own directory and environment.
 */
export class CliRequests {
  constructor(
    private readonly options: {
      views: CliViews;
      services: ProxyServices;
      /** Used for a request that carries no context of its own. */
      fallbackContext: RequestContext;
      /** The daemon-status answer. */
      status: () => Record<string, unknown>;
    }
  ) {}

  /** `signal` aborts when the command that sent the request has gone away. */
  async handle(request: IPCRequest, options: { signal?: AbortSignal } = {}): Promise<IPCResponse> {
    const { id, method, params } = request;
    const status = method === 'daemon-status' ? this.options.status() : undefined;
    // A liveness ping must stay cheap: no view, no backends started for it.
    if (status && params?.ping === true) {
      return { id, result: status };
    }

    return this.options.views.use(request.context ?? this.options.fallbackContext, (cli) =>
      this.answer(cli, request, status, options)
    );
  }

  private async answer(
    cli: CliView,
    { id, method, params }: IPCRequest,
    status: Record<string, unknown> | undefined,
    options: { signal?: AbortSignal }
  ): Promise<IPCResponse> {
    await (status ? cli.view.connected() : cli.view.current());
    if (status) {
      // The servers of the shell that asked; the whole pool is in `backends`.
      const servers = cli.view.backends.getServerStatuses();
      return {
        id,
        result: {
          ...status,
          servers,
          connectedServers: servers.filter((server) => server.connected).length,
          totalServers: servers.length,
        },
      };
    }
    // Without this a servers.json with a typo answers "no tools found", which
    // reads as if the tools did not exist.
    const unusable = method.startsWith('payload-') ? undefined : cli.view.unusableConfig();
    if (unusable) {
      return failure(id, new Error(`servers.json cannot be used, so no servers are running.\n${unusable}`));
    }
    try {
      const result = await this.dispatch(cli, method, params ?? {}, {
        signal: options.signal,
        timeoutSeconds: timeoutSeconds(params?.timeout),
      });
      return 'error' in result ? { id, error: result.error } : { id, result: result.result };
    } catch (error) {
      if (error instanceof CallCancelledError) {
        this.options.services.logger.info({ method }, 'Request cancelled: mcp-cli disconnected');
        return failure(id, error);
      }
      this.options.services.logger.error(
        { method, error: error instanceof Error ? error.message : 'Unknown error' },
        'Request handler error'
      );
      return failure(id, error);
    }
  }

  private async dispatch(
    cli: CliView,
    method: IPCRequest['method'],
    params: Record<string, unknown>,
    options: CallOptions
  ): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
    const { compressionCache, payloadStore } = this.options.services;
    const { view } = cli;

    switch (method) {
      case 'tools': {
        // One server on its own is not held up by the others.
        const only = typeof params.server === 'string' ? params.server : undefined;
        const listed = await (only === undefined ? view.catalog.list() : view.catalog.listServer(only));
        const tools = listed.map((tool) => ({
          server: tool.serverName,
          tool: tool.toolName,
          description: shortDescription(
            compressionCache.getCompressedDescription(tool.serverName, tool.toolName, tool.description) ||
              tool.description ||
              ''
          ),
        }));
        return { result: { tools, count: tools.length, ...this.servers(cli), ...(only ? {} : this.unavailable(cli)) } };
      }

      case 'search': {
        const requested = Number(params.limit);
        const limit =
          Number.isInteger(requested) && requested > 0 ? requested : view.config()?.search?.limit;
        const found = await cli.search.search(String(params.query || ''), limit);
        return {
          result: {
            tools: found.hits,
            count: found.hits.length,
            total: found.total,
            signals: found.signals,
            ...this.servers(cli),
            ...this.unavailable(cli),
          },
        };
      }

      case 'search-quality':
        return {
          result: { enabled: view.config()?.search?.learnFromUsage === true, ...cli.usage.quality() },
        };

      case 'info': {
        const { server: serverName, tool: toolName } = await this.locate(cli, params);
        const tool = await view.catalog.find(serverName, toolName);
        if (!tool) {
          const path = toolKey(serverName, toolName);
          const message = view.backends.getConfiguredServerNames().includes(path)
            ? `'${path}' is a server. \`mcp-cli tools ${path}\` lists its tools.`
            : view.catalog.describeUnknown(serverName, toolName);
          return { error: { code: -1, message } };
        }
        cli.usage.recordSelection(serverName, toolName);
        return {
          result: {
            name: tool.toolName,
            server: serverName,
            description: tool.description || '',
            inputSchema: compressionCache.applySchemaDescriptions(
              serverName,
              tool.toolName,
              tool.inputSchema,
              tool.description,
              cli.policy()
            ),
            ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
            ...(tool.title !== undefined ? { title: tool.title } : {}),
            ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
          },
        };
      }

      case 'call': {
        const { server: serverName, tool: toolName } = await this.locate(cli, params);
        const args = toolArguments(params.arguments);
        const spec = readShapeSpec(params);
        if (!view.backends.isToolExcluded(serverName, toolName)) {
          cli.usage.recordSelection(serverName, toolName);
        }
        const executed = await this.executeText(cli, serverName, toolName, args, options);
        const { isError } = executed;
        if (spec && !isError) {
          const shaped = await shapeCallResult(executed, spec, payloadStore, (source) =>
            shapeAndStore(source, spec, payloadStore, cli.threshold(), cli.model()?.backend)
          );
          return { result: { output: '', isError, payload: shaped.source, shaped } };
        }
        const captured = captureCallResult(executed, payloadStore, cli.threshold());
        return { result: { output: captured.output, isError, payload: captured.reference } };
      }

      case 'payload-shape': {
        const spec = readShapeSpec(params);
        if (!spec) {
          return { error: { code: -1, message: 'Pass want and/or where to shape an output' } };
        }
        const content = payloadStore.read(String(params.id || ''), { all: true }).content;
        return {
          result: await shapeAndStore(content, spec, payloadStore, cli.threshold(), cli.model()?.backend),
        };
      }

      case 'suggest': {
        const suggestion = await new CallSuggester(cli.search, view.catalog, cli.model()?.backend).suggest(
          String(params.request || ''),
          { candidates: Number(params.candidates) || undefined }
        );
        if (params.run !== true || !suggestion.runnable || !suggestion.proposal) {
          return { result: { suggestion } };
        }
        const { server, tool, arguments: args } = suggestion.proposal;
        cli.usage.recordSelection(server, tool);
        const executed = await this.executeText(cli, server, tool, args, options);
        const captured = captureCallResult(executed, payloadStore, cli.threshold());
        return {
          result: {
            suggestion,
            ran: {
              output: captured.output,
              isError: executed.isError,
              payload: captured.reference,
            },
          },
        };
      }

      case 'audit': {
        // Audits compare the whole catalog; the embeddings cache spares
        // re-embedding every unchanged description each time.
        const model = cli.model();
        const tools = await view.catalog.list();
        const audit = await auditCompression(tools, compressionCache, model?.embeddings ?? model?.backend);
        const requeued = params.requeue === true ? await requeueConfusable(audit, tools, compressionCache) : 0;
        return { result: { ...audit, requeued } };
      }

      case 'describe':
        return this.describe(cli, params);

      case 'compress':
        return this.compress(cli, params);

      case 'payload-read':
        return {
          result: payloadStore.read(String(params.id || ''), {
            offset: params.offset as number | undefined,
            length: params.length as number | undefined,
            all: params.all as boolean | undefined,
          }),
        };

      case 'payload-find':
        return {
          result: payloadStore.find(String(params.id || ''), String(params.query || ''), {
            caseSensitive: params.caseSensitive as boolean | undefined,
            maxMatches: params.maxMatches as number | undefined,
            contextChars: params.contextChars as number | undefined,
          }),
        };

      case 'script': {
        if (!Array.isArray(params.steps)) {
          return { error: { code: -1, message: 'Script steps must be an array' } };
        }
        const threshold = cli.threshold();
        return {
          result: await runCallScript(
            params.steps as CallScriptStep[],
            (server, tool, args) => this.executeText(cli, server, tool, args, options),
            payloadStore,
            threshold,
            (output, spec) => shapeAndStore(output, spec, payloadStore, threshold, cli.model()?.backend),
            { signal: options.signal }
          ),
        };
      }

      case 'stats':
        return {
          result: await cli.stats.getStats({
            serverName: params.serverName as string | undefined,
            detailLevel: (params.detailLevel as 'summary' | 'full') || 'summary',
          }),
        };

      default:
        return { error: { code: -1, message: `Unknown method: ${method}` } };
    }
  }

  /** How many there are at all, so that an empty list is not misread. */
  private servers(cli: CliView): { servers: number } {
    return { servers: cli.view.backends.getConfiguredServerNames().length };
  }

  /** mcp-cli splits at the first slash without knowing the servers' names. */
  private locate(cli: CliView, params: Record<string, unknown>): Promise<ToolPath> {
    const path = toolKey(String(params.server || ''), String(params.tool || ''));
    return cli.view.catalog.locate(path, '/');
  }

  private unavailable(cli: CliView): { unavailable?: UnavailableServer[] } {
    const unavailable = cli.view.catalog.unavailable();
    return unavailable.length > 0 ? { unavailable } : {};
  }

  /** Run a backend tool and reduce its result to what a terminal can show. */
  private async executeText(
    cli: CliView,
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    options: CallOptions
  ): Promise<TextResult> {
    const { logger } = this.options.services;
    const result = await withNameHint(cli.view.catalog, serverName, toolName, () =>
      callToolWithAuthRecovery(cli.view.backends, logger, serverName, toolName, args, options)
    );
    return textResult(result, this.options.services.payloadStore);
  }

  private async describe(
    cli: CliView,
    params: Record<string, unknown>
  ): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
    const { compressionCache } = this.options.services;
    const action = String(params.action || '');
    const mode: DescribeMode = params.mode === 'compress' ? 'compress' : 'rewrite';
    const tools = await cli.view.catalog.list();

    if (action === 'next') {
      return {
        result: nextBatch(tools, compressionCache, {
          mode,
          limit: Number(params.limit) || undefined,
          server: typeof params.server === 'string' ? params.server : undefined,
          tool: typeof params.tool === 'string' ? params.tool : undefined,
          all: params.all === true,
        }),
      };
    }

    if (action === 'review' || action === 'apply') {
      const model = cli.model();
      const review = await reviewProposals(params.proposals, tools, compressionCache, {
        mode,
        model: model?.embeddings ?? model?.backend,
      });
      if (action === 'review') return { result: review };
      const outcome = applyReview(review, tools, compressionCache);
      if (outcome.applied.length > 0) await compressionCache.saveToDisk();
      return { result: { ...review, ...outcome } };
    }

    if (action === 'revert') {
      const all = params.all === true;
      const isWanted = ({ serverName, toolName }: { serverName: string; toolName: string }) =>
        all || toolKey(serverName, toolName) === params.tool;
      // One tool may show what was written for it under another server name, with no entry of its own.
      const live = all ? undefined : tools.find(isWanted);
      const reverted = [...compressionCache.getCacheEntries().filter(isWanted), ...(live ? [live] : [])]
        .filter(({ serverName, toolName }) => compressionCache.invalidate(serverName, toolName, live?.description))
        .map(({ serverName, toolName }) => toolKey(serverName, toolName));
      if (reverted.length > 0) await compressionCache.saveToDisk();
      return { result: { reverted } };
    }

    return { error: { code: -1, message: `Unknown describe action: ${action}` } };
  }

  private async compress(
    cli: CliView,
    params: Record<string, unknown>
  ): Promise<{ result: unknown } | { error: { code: number; message: string } }> {
    const { compressionCache, logger } = this.options.services;
    const compressor = cli.view.config()?.compressor;
    if (!compressor) {
      return {
        error: {
          code: -1,
          message:
            'No compressor configured. Add "compressor": { "url": "http://localhost:11434/v1", "model": "..." } to servers.json.',
        },
      };
    }
    const limit = Math.min(Math.max(Number(params.limit) || 25, 1), 100);
    const tools = await cli.view.catalog.list();
    const needsWork = (tool: (typeof tools)[number]) =>
      !compressionCache.hasCompressed(tool.serverName, tool.toolName, tool.description) ||
      compressionCache.isStale(tool.serverName, tool.toolName, tool.description);

    const pending = tools.filter(needsWork).slice(0, limit);
    const sampler = new CompressionSampler(logger, openAiSamplingHost(compressor));
    const { descriptions, batchesAttempted, batchesFailed } = await sampler.compress(pending);
    const originals = new Map(tools.map((tool) => [`${tool.serverName}:${tool.toolName}`, tool.description]));
    for (const entry of descriptions) {
      compressionCache.saveCompressed(
        entry.serverName,
        entry.toolName,
        entry.description,
        originals.get(`${entry.serverName}:${entry.toolName}`)
      );
    }
    if (descriptions.length > 0) await compressionCache.saveToDisk();
    return {
      result: {
        compressed: descriptions.length,
        attempted: pending.length,
        batchesAttempted,
        batchesFailed,
        remaining: tools.filter(needsWork).length,
      },
    };
  }
}
