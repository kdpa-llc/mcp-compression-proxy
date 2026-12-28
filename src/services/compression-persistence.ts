import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import type { Logger } from 'pino';
import type { CachedDescription } from '../types/compression.js';

/**
 * Persistent storage format for compressed tool descriptions
 */
interface PersistedCompressionCache {
  version: number;
  lastUpdated: string;
  compressions: Array<{
    serverName: string;
    toolName: string;
    originalDescription?: string;
    compressedDescription: string;
    compressedAt: string;
    // Optional and additive, so version 1 files from older releases still load.
    kind?: CachedDescription['kind'];
    parameters?: Record<string, string>;
  }>;
}

/** The key of a cached entry. Names may hold colons and slashes, but not this. */
const SEPARATOR = '\0';

export function cacheKey(serverName: string, toolName: string): string {
  return `${serverName}${SEPARATOR}${toolName}`;
}

export function splitCacheKey(key: string): { serverName: string; toolName: string } {
  const [serverName, toolName] = key.split(SEPARATOR);
  return { serverName, toolName };
}

/**
 * Service for persisting compressed tool descriptions to disk
 */
export class CompressionPersistence {
  private logger: Logger;
  private cacheDir: string;
  private cacheFile: string;
  private readonly VERSION = 1;

  constructor(logger: Logger, cacheDir?: string) {
    this.logger = logger;
    this.cacheDir = cacheDir || path.join(os.homedir(), '.mcp-compression-proxy');
    this.cacheFile = path.join(this.cacheDir, 'cache.json');
  }

  /**
   * Load cached compressions from disk
   */
  async load(): Promise<Map<string, CachedDescription>> {
    const cache = new Map<string, CachedDescription>();

    try {
      // Check if cache file exists
      await fs.access(this.cacheFile);

      // Read and parse cache file
      const data = await fs.readFile(this.cacheFile, 'utf-8');
      const persisted: PersistedCompressionCache = JSON.parse(data);

      // Validate version
      if (persisted.version !== this.VERSION) {
        this.logger.warn(
          { fileVersion: persisted.version, currentVersion: this.VERSION },
          'Cache version mismatch, ignoring cached data'
        );
        return cache;
      }

      // Releases up to 1.4 cut names at a colon when saving, so several tools
      // were filed under one name. Whose text is whose is lost: make them anew.
      const seen = new Set<string>();
      const mixedUp = new Set<string>();
      for (const { serverName, toolName } of persisted.compressions) {
        const key = cacheKey(serverName, toolName);
        (seen.has(key) ? mixedUp : seen).add(key);
      }

      // Load compressions into map
      for (const comp of persisted.compressions) {
        const key = cacheKey(comp.serverName, comp.toolName);
        if (mixedUp.has(key)) continue;
        cache.set(key, {
          original: comp.originalDescription,
          compressed: comp.compressedDescription,
          compressedAt: comp.compressedAt,
          ...(comp.kind ? { kind: comp.kind } : {}),
          ...(comp.parameters ? { parameters: comp.parameters } : {}),
        });
      }

      this.logger.info(
        { count: cache.size, mixedUp: mixedUp.size, file: this.cacheFile },
        'Loaded compression cache from disk'
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.debug('No cache file found, starting with empty cache');
      } else {
        this.logger.error({ error, file: this.cacheFile }, 'Failed to load cache from disk');
      }
    }

    return cache;
  }

  /**
   * Save compressions to disk
   */
  async save(cache: Map<string, CachedDescription>): Promise<void> {
    try {
      // Ensure cache directory exists
      await fs.mkdir(this.cacheDir, { recursive: true });

      // Convert cache map to persisted format
      const compressions = Array.from(cache.entries()).map(([key, value]) => {
        return {
          ...splitCacheKey(key),
          originalDescription: value.original,
          compressedDescription: value.compressed,
          compressedAt: value.compressedAt,
          ...(value.kind ? { kind: value.kind } : {}),
          ...(value.parameters ? { parameters: value.parameters } : {}),
        };
      });

      const persisted: PersistedCompressionCache = {
        version: this.VERSION,
        lastUpdated: new Date().toISOString(),
        compressions,
      };

      // Write to file with pretty formatting for debuggability
      await fs.writeFile(this.cacheFile, JSON.stringify(persisted, null, 2), 'utf-8');

      this.logger.info(
        { count: compressions.length, file: this.cacheFile },
        'Saved compression cache to disk'
      );
    } catch (error) {
      this.logger.error({ error, file: this.cacheFile }, 'Failed to save cache to disk');
      throw error;
    }
  }

  /**
   * Clear the cache file from disk
   */
  async clear(): Promise<void> {
    try {
      await fs.unlink(this.cacheFile);
      this.logger.info({ file: this.cacheFile }, 'Cleared cache file from disk');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.debug('Cache file does not exist, nothing to clear');
      } else {
        this.logger.error({ error, file: this.cacheFile }, 'Failed to clear cache file');
        throw error;
      }
    }
  }

  /**
   * Get the cache file path (useful for debugging)
   */
  getCacheFilePath(): string {
    return this.cacheFile;
  }
}
