import type { Logger } from 'pino';
import type { BackendAccess } from '../mcp/backend-access.js';
import type { ConnectionLifecycleState, ServerStatus } from '../types/index.js';
import type { CompressionCache } from './compression-cache.js';
import type { SessionManager } from './session-manager.js';
import type { ConfigResult } from '../config/loader.js';
import { matchesIgnorePattern, loadJSONServersCached } from '../config/loader.js';
import { LIST_WAIT_MS, listAllTools } from '../mcp/tool-catalog.js';
import { settledWithin } from '../utils/settled-within.js';

type DetailLevel = 'summary' | 'full';

type ServerToolStats = {
  name: string;
  connected: boolean;
  state?: ConnectionLifecycleState;
  error?: string;
  toolsTotal: number;
  toolsCompressed: number;
  toolsUncompressed: number;
  toolsExcluded: number;
  coveragePercent: number;
  originalChars: number;
  compressedChars: number;
  estimatedTokensSaved: number;
};

export type StatsPayload = {
  summary: {
    serversConfigured: number;
    serversConnected: number;
    serversWithErrors: number;
    toolsTotal: number;
    toolsCompressed: number;
    toolsUncompressed: number;
    coveragePercent: number;
    originalChars: number;
    compressedChars: number;
    estimatedTokensSaved: number;
  };
  servers: ServerToolStats[];
  compression: {
    cacheEntries: number;
    cacheFilePath?: string;
    cacheSizeBytes: number;
    missingOriginals: number;
    latestCompressedAt?: string;
    totalOriginalChars: number;
    totalCompressedChars: number;
    estimatedTokensSaved: number;
  };
  sessions: {
    activeSessions: number;
    expandedToolsTotal: number;
    sessions?: Array<{ sessionId: string; expandedToolsCount: number }>;
  };
  config: {
    excludePatterns: string[];
    noCompressPatterns: string[];
  };
};

/** A tool as seen during aggregation, before its description is rewritten. */
export type ObservedTool = {
  serverName: string;
  toolName: string;
  description?: string;
};

/** Compression coverage over a set of tools, computed without extra I/O. */
export type LiveCoverage = {
  totalTools: number;
  compressedTools: number;
  uncompressedTools: number;
  /** Compressed from a description the backend has since changed. */
  staleTools: number;
  coveragePercent: number;
  originalChars: number;
  compressedChars: number;
  estimatedTokensSaved: number;
  latestCompressedAt?: string;
};

/** Render a token/char count compactly (1234 -> "1.2k"). */
function compact(value: number): string {
  if (value < 1000) return `${value}`;
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export class StatsService {
  private logger: Logger;
  private clientManager: BackendAccess;
  private compressionCache: CompressionCache;
  private sessionManager: SessionManager;
  private configLoader: () => ConfigResult;

  constructor(
    logger: Logger,
    clientManager: BackendAccess,
    compressionCache: CompressionCache,
    sessionManager: SessionManager,
    configLoader: () => ConfigResult = loadJSONServersCached
  ) {
    this.logger = logger;
    this.clientManager = clientManager;
    this.compressionCache = compressionCache;
    this.sessionManager = sessionManager;
    this.configLoader = configLoader;
  }

  async getStats(options?: {
    detailLevel?: DetailLevel;
    serverName?: string;
  }): Promise<StatsPayload> {
    const detailLevel: DetailLevel = options?.detailLevel === 'full' ? 'full' : 'summary';
    const serverFilter = options?.serverName;

    const config = this.configLoader() || {
      servers: [],
      excludePatterns: [],
      noCompressPatterns: [],
    };

    const excludePatterns = config.excludePatterns || [];
    const noCompressPatterns = config.noCompressPatterns || [];

    const serverStatuses = this.clientManager.getServerStatuses();

    const targetStatuses = serverFilter
      ? serverStatuses.filter((s) => s.name === serverFilter)
      : serverStatuses;

    if (serverFilter && targetStatuses.length === 0) {
      throw new Error(`Server '${serverFilter}' is not configured or not initialized`);
    }

    const statsOf = async (status: ServerStatus): Promise<ServerToolStats> => {
      try {
        const listing = this.clientManager.withClient(status.name, async ({ client }) =>
          listAllTools(client)
        );
        if (!(await settledWithin(listing, LIST_WAIT_MS))) {
          throw new Error('it has not answered yet');
        }
        const result = await listing;
        const filtered = result.filter(
          (tool) => !matchesIgnorePattern(`${status.name}__${tool.name}`, excludePatterns)
        );
        const excludedCount = result.length - filtered.length;

        let toolsCompressed = 0;
        let originalChars = 0;
        let compressedChars = 0;

        for (const { name: toolName, description } of filtered) {
          const { original, listed } = this.lengths({ serverName: status.name, toolName, description }, config);
          if (this.compressionCache.hasCompressed(status.name, toolName, description)) {
            toolsCompressed += 1;
          }
          originalChars += original;
          compressedChars += listed;
        }

        const toolsTotal = filtered.length;
        const toolsUncompressed = Math.max(toolsTotal - toolsCompressed, 0);
        const estimatedTokensSaved = this.calculateTokensSaved(originalChars, compressedChars);

        return {
          name: status.name,
          connected: true,
          state: 'ready',
          toolsTotal,
          toolsCompressed,
          toolsUncompressed,
          toolsExcluded: excludedCount,
          coveragePercent: this.coverage(toolsCompressed, toolsTotal),
          originalChars,
          compressedChars,
          estimatedTokensSaved,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        this.logger.warn({ server: status.name, error: message }, 'Failed to list tools for stats');

        return {
          name: status.name,
          connected: false,
          state: this.clientManager.getServerStatuses()
            .find((current) => current.name === status.name)?.state,
          error: message,
          toolsTotal: 0,
          toolsCompressed: 0,
          toolsUncompressed: 0,
          toolsExcluded: 0,
          coveragePercent: 0,
          originalChars: 0,
          compressedChars: 0,
          estimatedTokensSaved: 0,
        };
      }
    };
    const serverStats = await Promise.all(targetStatuses.map(statsOf));

    const aggregateTotalTools = serverStats.reduce((sum, s) => sum + s.toolsTotal, 0);
    const aggregateCompressed = serverStats.reduce((sum, s) => sum + s.toolsCompressed, 0);
    const aggregateOriginalChars = serverStats.reduce((sum, s) => sum + s.originalChars, 0);
    const aggregateCompressedChars = serverStats.reduce((sum, s) => sum + s.compressedChars, 0);

    const cacheMetrics = this.compressionCache.getCacheMetrics();

    const sessions = this.sessionManager.getAllSessions();

    const payload: StatsPayload = {
      summary: {
        serversConfigured:
          config.servers?.filter((server) => server.enabled !== false).length || serverStatuses.length,
        serversConnected: serverStats.filter((s) => s.connected).length,
        serversWithErrors: serverStats.filter((s) => !s.connected || s.error).length,
        toolsTotal: aggregateTotalTools,
        toolsCompressed: aggregateCompressed,
        toolsUncompressed: Math.max(aggregateTotalTools - aggregateCompressed, 0),
        coveragePercent: this.coverage(aggregateCompressed, aggregateTotalTools),
        originalChars: aggregateOriginalChars,
        compressedChars: aggregateCompressedChars,
        estimatedTokensSaved: this.calculateTokensSaved(
          aggregateOriginalChars,
          aggregateCompressedChars
        ),
      },
      servers: serverStats,
      compression: {
        cacheEntries: cacheMetrics.totalCached,
        cacheFilePath: this.compressionCache.getCacheFilePath(),
        cacheSizeBytes: cacheMetrics.cacheSizeBytes,
        missingOriginals: cacheMetrics.missingOriginals,
        latestCompressedAt: cacheMetrics.latestCompressedAt,
        totalOriginalChars: cacheMetrics.totalOriginalChars,
        totalCompressedChars: cacheMetrics.totalCompressedChars,
        estimatedTokensSaved: this.calculateTokensSaved(
          cacheMetrics.totalOriginalChars,
          cacheMetrics.totalCompressedChars
        ),
      },
      sessions: {
        activeSessions: sessions.length,
        expandedToolsTotal: sessions.reduce((sum, session) => sum + session.expandedTools.length, 0),
        sessions:
          detailLevel === 'full'
            ? sessions.map((session) => ({
                sessionId: session.sessionId,
                expandedToolsCount: session.expandedTools.length,
              }))
            : undefined,
      },
      config: {
        excludePatterns,
        noCompressPatterns,
      },
    };

    return payload;
  }

  /**
   * Compute coverage over tools already fetched during aggregation.
   *
   * Unlike {@link getStats} this issues no `listTools` calls, so it is cheap
   * enough to run on every `tools/list`.
   */
  computeCoverage(tools: ObservedTool[]): LiveCoverage {
    const config = this.configLoader();
    let compressedTools = 0;
    let staleTools = 0;
    let originalChars = 0;
    let compressedChars = 0;
    let latestCompressedAt: string | undefined;

    for (const tool of tools) {
      const { original, listed } = this.lengths(tool, config);
      originalChars += original;
      compressedChars += listed;

      if (this.compressionCache.hasCompressed(tool.serverName, tool.toolName, tool.description)) {
        compressedTools += 1;
        // The live description is already in hand here, so staleness costs no
        // extra listTools call - preserve that when touching this loop.
        if (this.compressionCache.isStale(tool.serverName, tool.toolName, tool.description)) {
          staleTools += 1;
        }
      }
    }

    for (const entry of this.compressionCache.getCacheEntries()) {
      if (!latestCompressedAt || latestCompressedAt < entry.compressedAt) {
        latestCompressedAt = entry.compressedAt;
      }
    }

    return {
      totalTools: tools.length,
      compressedTools,
      uncompressedTools: Math.max(tools.length - compressedTools, 0),
      staleTools,
      coveragePercent: this.coverage(compressedTools, tools.length),
      originalChars,
      compressedChars,
      estimatedTokensSaved: this.calculateTokensSaved(originalChars, compressedChars),
      latestCompressedAt,
    };
  }

  /** How long a tool's description is, and how much of it a client gets listed. */
  private lengths(tool: ObservedTool, config: ConfigResult): { original: number; listed: number } {
    const { serverName, toolName, description } = tool;
    const original =
      this.compressionCache.getOriginalDescription(serverName, toolName, description) ?? description ?? '';
    // Of a tool with a description there is always something to list, if only nothing.
    const listed = this.compressionCache.getDescription(serverName, toolName, original, false, {
      noCompressPatterns: config?.noCompressPatterns,
      fallbackBehavior: config?.compressionFallbackBehavior,
    }) as string;
    return { original: original.length, listed: listed.length };
  }

  /**
   * One-line coverage summary suitable for appending to a tool description.
   * Kept terse - it ships on every `tools/list`.
   */
  formatCoverage(coverage: LiveCoverage): string {
    if (coverage.totalTools === 0) {
      return '[live: no backend tools available]';
    }

    const parts = [
      `${coverage.compressedTools}/${coverage.totalTools} compressed (${coverage.coveragePercent}%)`,
      `${coverage.uncompressedTools} remaining`,
    ];

    // Only when non-zero: this string ships on every tools/list.
    if (coverage.staleTools > 0) {
      parts.push(`${coverage.staleTools} stale`);
    }

    if (coverage.estimatedTokensSaved > 0) {
      parts.push(`~${compact(coverage.estimatedTokensSaved)} tokens saved`);
    }

    return `[live: ${parts.join(' · ')}]`;
  }

  private coverage(done: number, total: number): number {
    if (!total) return 0;
    return Math.round((done / total) * 1000) / 10; // one decimal place
  }

  private calculateTokensSaved(originalChars: number, compressedChars: number): number {
    const savedChars = Math.max(originalChars - compressedChars, 0);
    return Math.round(savedChars / 4); // rough char->token estimate
  }
}
