import type {
  CachedDescription,
  CompressedToolCache,
  CompressionStats,
} from '../types/compression.js';
import type { CacheMetrics } from '../types/compression.js';
import type { Logger } from 'pino';
import type { SampledDescription } from './compression-sampler.js';
import type { ObservedTool } from './stats-service.js';
import { CompressionPersistence, cacheKey, splitCacheKey } from './compression-persistence.js';
import { matchesIgnorePattern } from '../config/loader.js';
import type { CompressionFallbackBehavior } from '../config/schema.js';

/**
 * How one client wants descriptions shown. A daemon shares one cache between
 * clients whose servers.json files say different things, so the display
 * settings travel with each call; without them the cache's own settings apply.
 */
export interface DisplayPolicy {
  noCompressPatterns?: string[];
  fallbackBehavior?: CompressionFallbackBehavior;
}

/** In-memory cache for compressed tool descriptions, by `cacheKey`. */
export class CompressionCache {
  private cache: CompressedToolCache = {};
  /** Entries by tool name and original description; rebuilt after any change. */
  private byContent: Map<string, CachedDescription> | undefined;
  /** What changed here since the last save; the file has other writers. */
  private unsaved = new Map<string, CachedDescription | undefined>();
  private logger: Logger;
  private persistence: CompressionPersistence;
  private noCompressPatterns: string[] = [];
  private fallbackBehavior: CompressionFallbackBehavior = 'original';

  constructor(logger: Logger, persistence?: CompressionPersistence) {
    this.logger = logger;
    this.persistence = persistence || new CompressionPersistence(logger);
  }

  /**
   * Set what to show for tools that have no compressed description yet.
   * 'original' (default) keeps the server's description; 'blank' hides it so
   * uncompressed tools cost no context until they have been compressed.
   */
  setFallbackBehavior(behavior: CompressionFallbackBehavior): void {
    this.fallbackBehavior = behavior;
    this.logger.debug({ behavior }, 'Set compression fallback behavior');
  }

  /**
   * Current fallback behavior for uncompressed tools.
   */
  getFallbackBehavior(): CompressionFallbackBehavior {
    return this.fallbackBehavior;
  }

  /**
   * Set patterns for tools that should display original descriptions
   * (tools are still compressed and cached, but show original when listing)
   */
  setNoCompressPatterns(patterns: string[]): void {
    this.noCompressPatterns = patterns;
    this.logger.debug(
      { patterns },
      'Set noCompress patterns (display-only bypass)'
    );
  }

  /**
   * Get all cached entries (for reporting/stats)
   */
  getCacheEntries(): Array<{
    serverName: string;
    toolName: string;
    original?: string;
    compressed: string;
    compressedAt: string;
  }> {
    return Object.entries(this.cache).map(([key, value]) => ({
      ...splitCacheKey(key),
      original: value.original,
      compressed: value.compressed,
      compressedAt: value.compressedAt,
    }));
  }

  /**
   * Check if a tool should bypass compression display
   * (for showing original descriptions while still caching compressed versions)
   */
  private shouldBypassCompression(toolName: string, policy?: DisplayPolicy): boolean {
    return matchesIgnorePattern(toolName, policy?.noCompressPatterns ?? this.noCompressPatterns);
  }

  /**
   * The entry for a tool as its backend describes it now.
   *
   * Entries are keyed by server name, and clients of one daemon may name the
   * same server differently. When this tool's own entry is missing or was
   * made from another description, an entry for the same tool name and the
   * same original description - the same tool under another server name -
   * serves instead, so compressing it once covers every name it goes by.
   */
  private entryFor(
    serverName: string,
    toolName: string,
    liveOriginal?: string
  ): CachedDescription | undefined {
    const own = this.cache[cacheKey(serverName, toolName)];
    if (liveOriginal === undefined || (own && (!own.original || own.original === liveOriginal))) {
      return own;
    }
    this.byContent ??= new Map(
      Object.entries(this.cache).flatMap(([key, entry]) =>
        entry.original ? [[cacheKey(splitCacheKey(key).toolName, entry.original), entry] as const] : []
      )
    );
    return this.byContent.get(cacheKey(toolName, liveOriginal)) ?? own;
  }

  /**
   * Save compressed description for a tool
   * Always saves compression to cache regardless of noCompress patterns
   */
  saveCompressed(
    serverName: string,
    toolName: string,
    compressedDescription: string,
    originalDescription?: string,
    options: { kind?: CachedDescription['kind']; parameters?: Record<string, string> } = {}
  ): void {
    const key = cacheKey(serverName, toolName);
    const entry: CachedDescription = {
      original: originalDescription,
      compressed: compressedDescription,
      compressedAt: new Date().toISOString(),
      ...(options.kind ? { kind: options.kind } : {}),
      ...(options.parameters && Object.keys(options.parameters).length > 0
        ? { parameters: { ...options.parameters } }
        : {}),
    };
    this.cache[key] = entry;
    this.unsaved.set(key, entry);
    this.byContent = undefined;

    this.logger.debug(
      { serverName, toolName },
      'Saved compressed description'
    );
  }

  /** Save what was written for some of these tools, each next to the description its server gives now. */
  saveDescriptions(written: SampledDescription[], tools: ObservedTool[]): void {
    const originals = new Map(
      tools.map((tool) => [cacheKey(tool.serverName, tool.toolName), tool.description])
    );
    for (const { serverName, toolName, description } of written) {
      this.saveCompressed(serverName, toolName, description, originals.get(cacheKey(serverName, toolName)));
    }
  }

  /**
   * Get description for a tool (session-aware)
   * - If tool matches noCompress pattern: always use original (display-only bypass)
   * - If tool is expanded in session: use original, as its server gives it now
   * - If compressed exists: use compressed
   * - Otherwise: apply the configured fallback behavior
   */
  getDescription(
    serverName: string,
    toolName: string,
    originalDescription?: string,
    isExpandedInSession?: boolean,
    policy?: DisplayPolicy
  ): string | undefined {
    const fullToolName = `${serverName}__${toolName}`;
    const entry = this.entryFor(serverName, toolName, originalDescription);

    // Always bypass compression for noCompress patterns
    if (this.shouldBypassCompression(fullToolName, policy)) {
      return originalDescription;
    }

    // If tool is expanded in session, use original description
    if (isExpandedInSession) {
      return originalDescription ?? entry?.original;
    }

    const compressed = entry?.compressed;
    if (compressed) {
      return compressed;
    }

    // Nothing compressed yet - 'blank' keeps the tool callable while costing
    // no context; 'original' (default) shows the server's own description.
    return (policy?.fallbackBehavior ?? this.fallbackBehavior) === 'blank' ? '' : originalDescription;
  }

  /**
   * Check if a tool has compressed description
   */
  hasCompressed(serverName: string, toolName: string, liveOriginal?: string): boolean {
    return !!this.entryFor(serverName, toolName, liveOriginal)?.compressed;
  }

  /**
   * Whether a cached compression was made from a description the backend no
   * longer serves.
   *
   * Both sides must be present to say anything: entries cached before originals
   * were recorded have no baseline (see `missingOriginals` in the metrics), and
   * a backend that reports no description gives nothing to compare. Treating
   * either as stale would put those tools into a recompression loop they could
   * never exit.
   */
  isStale(serverName: string, toolName: string, liveOriginal?: string): boolean {
    const entry = this.entryFor(serverName, toolName, liveOriginal);

    if (!entry?.compressed) return false;
    if (!entry.original || !liveOriginal) return false;

    return entry.original !== liveOriginal;
  }

  /** The whole cached entry for a tool, if any. */
  getEntry(serverName: string, toolName: string, liveOriginal?: string): CachedDescription | undefined {
    const entry = this.entryFor(serverName, toolName, liveOriginal);
    return entry ? { ...entry, ...(entry.parameters ? { parameters: { ...entry.parameters } } : {}) } : undefined;
  }

  /**
   * An input schema with rewritten parameter descriptions applied.
   *
   * Only `description` of existing top-level properties changes; the schema
   * is copied, never mutated, and nothing is added, removed or retyped - a
   * backend validates arguments against its own schema. Follows noCompress
   * patterns like descriptions do, and serves the original schema for a
   * stale entry, whose rewrite describes parameters that may have changed.
   */
  applySchemaDescriptions<T>(
    serverName: string,
    toolName: string,
    schema: T,
    liveOriginal?: string,
    policy?: DisplayPolicy
  ): T {
    const parameters = this.entryFor(serverName, toolName, liveOriginal)?.parameters;
    if (
      !parameters ||
      this.shouldBypassCompression(`${serverName}__${toolName}`, policy) ||
      this.isStale(serverName, toolName, liveOriginal)
    ) {
      return schema;
    }
    const properties = (schema as { properties?: Record<string, unknown> } | undefined)?.properties;
    if (!properties || typeof properties !== 'object') return schema;

    const rewritten: Record<string, unknown> = { ...properties };
    for (const [name, description] of Object.entries(parameters)) {
      const property = properties[name];
      if (property && typeof property === 'object' && !Array.isArray(property)) {
        rewritten[name] = { ...(property as Record<string, unknown>), description };
      }
    }
    return { ...(schema as object), properties: rewritten } as T;
  }

  /**
   * Drop one tool's cached compression. Returns whether there was one.
   *
   * With the description its backend serves now, also those that `entryFor`
   * would show in its place: the same tool under other server names.
   *
   * Persisting is left to the caller so a batch of invalidations costs a single
   * disk write.
   */
  invalidate(serverName: string, toolName: string, liveOriginal?: string): boolean {
    const own = cacheKey(serverName, toolName);
    const dropped = Object.entries(this.cache).filter(
      ([key, entry]) =>
        key === own ||
        (liveOriginal && entry.original === liveOriginal && splitCacheKey(key).toolName === toolName)
    );
    if (dropped.length === 0) return false;

    for (const [key] of dropped) {
      delete this.cache[key];
      this.unsaved.set(key, undefined);
    }
    this.byContent = undefined;
    this.logger.debug({ serverName, toolName, entries: dropped.length }, 'Invalidated compressed description');

    return true;
  }

  /**
   * Get original description if cached
   */
  getOriginalDescription(
    serverName: string,
    toolName: string,
    liveOriginal?: string
  ): string | undefined {
    return this.entryFor(serverName, toolName, liveOriginal)?.original;
  }

  /**
   * Get compressed description if cached
   */
  getCompressedDescription(
    serverName: string,
    toolName: string,
    liveOriginal?: string
  ): string | undefined {
    return this.entryFor(serverName, toolName, liveOriginal)?.compressed;
  }

  /**
   * Get compression statistics
   */
  getStats(): CompressionStats {
    return {
      totalTools: Object.keys(this.cache).length,
      compressedTools: Object.keys(this.cache).length,
      expandedTools: [],
      cacheSize: JSON.stringify(this.cache).length,
    };
  }

  /**
   * Detailed cache metrics for reporting
   */
  getCacheMetrics(): CacheMetrics {
    const entries = this.getCacheEntries();

    const perServer: CacheMetrics['perServer'] = {};
    let totalOriginalChars = 0;
    let totalCompressedChars = 0;
    let missingOriginals = 0;
    let latestCompressedAt: string | undefined;

    for (const entry of entries) {
      const originalLength = entry.original?.length ?? 0;
      const compressedLength = entry.compressed.length;

      if (!perServer[entry.serverName]) {
        perServer[entry.serverName] = {
          cached: 0,
          totalOriginalChars: 0,
          totalCompressedChars: 0,
          missingOriginals: 0,
          latestCompressedAt: undefined,
        };
      }

      perServer[entry.serverName].cached += 1;
      perServer[entry.serverName].totalOriginalChars += originalLength;
      perServer[entry.serverName].totalCompressedChars += compressedLength;
      if (!entry.original) {
        perServer[entry.serverName].missingOriginals += 1;
      }
      const serverLatest = perServer[entry.serverName].latestCompressedAt;
      if (entry.compressedAt && (!serverLatest || serverLatest < entry.compressedAt)) {
        perServer[entry.serverName].latestCompressedAt = entry.compressedAt;
      }

      totalOriginalChars += originalLength;
      totalCompressedChars += compressedLength;
      if (!entry.original) missingOriginals += 1;
      if (!latestCompressedAt || latestCompressedAt < entry.compressedAt) {
        latestCompressedAt = entry.compressedAt;
      }
    }

    return {
      totalCached: entries.length,
      totalOriginalChars,
      totalCompressedChars,
      missingOriginals,
      latestCompressedAt,
      cacheSizeBytes: Buffer.byteLength(JSON.stringify(this.cache)),
      perServer,
    };
  }

  /**
   * Clear all compressed descriptions
   */
  clear(): void {
    for (const key of Object.keys(this.cache)) this.unsaved.set(key, undefined);
    this.cache = {};
    this.byContent = undefined;
    this.logger.info('Cleared compression cache');
  }

  /**
   * Get all cached tools
   */
  getAllCached(): Array<{ serverName: string; toolName: string }> {
    return Object.keys(this.cache).map(splitCacheKey);
  }

  /**
   * Load cache from disk
   */
  async loadFromDisk(): Promise<void> {
    const loadedCache = await this.persistence.load();

    // Convert Map to cache object
    for (const [key, value] of loadedCache.entries()) {
      this.cache[key] = value;
    }
    this.byContent = undefined;

    this.logger.info(
      { count: Object.keys(this.cache).length },
      'Loaded compression cache into memory'
    );
  }

  /**
   * Save what changed to disk, and take over what other proxies saved there.
   * What could not be saved stays for the next time.
   */
  async saveToDisk(): Promise<void> {
    const saved = this.persistence.save(new Map(Object.entries(this.cache)), this.unsaved);
    this.cache = Object.fromEntries(saved);
    this.unsaved.clear();
    this.byContent = undefined;
  }

  /**
   * Clear cache from both memory and disk
   */
  async clearAll(): Promise<void> {
    this.clear();
    await this.persistence.clear();
    this.unsaved.clear();
  }

  /**
   * Get on-disk cache file path if available
   */
  getCacheFilePath(): string {
    return this.persistence.getCacheFilePath();
  }
}
