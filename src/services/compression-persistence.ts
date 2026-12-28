import { readFileSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import type { Logger } from 'pino';
import type { CachedDescription } from '../types/compression.js';
import { replacePrivateFile } from '../utils/private-file.js';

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

/** Between the parts of a tool's key. Names may hold colons and slashes, but not this. */
const SEPARATOR = '\0';

/** One key per tool: what is kept by server and tool name is kept by this. */
export function cacheKey(serverName: string, toolName: string): string {
  return `${serverName}${SEPARATOR}${toolName}`;
}

export function splitCacheKey(key: string): { serverName: string; toolName: string } {
  const [serverName, toolName] = key.split(SEPARATOR);
  return { serverName, toolName };
}

/** By `cacheKey`, what a proxy changed since it last saved: the new entry, or undefined for one it dropped. */
export type CacheChanges = ReadonlyMap<string, CachedDescription | undefined>;

/**
 * The file of compressed tool descriptions, which every proxy of this user
 * shares, daemon or not.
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
    const cache = this.read() ?? new Map<string, CachedDescription>();
    this.logger.debug({ count: cache.size, file: this.cacheFile }, 'Loaded compression cache from disk');
    return cache;
  }

  /** What the file holds, or undefined when nobody can tell: it is damaged, or of another version. */
  private read(): Map<string, CachedDescription> | undefined {
    try {
      const persisted: PersistedCompressionCache = JSON.parse(readFileSync(this.cacheFile, 'utf-8'));

      // Validate version
      if (persisted.version !== this.VERSION) {
        this.logger.warn(
          { fileVersion: persisted.version, currentVersion: this.VERSION },
          'Cache version mismatch, ignoring cached data'
        );
        return undefined;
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
      const cache = new Map<string, CachedDescription>();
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

      if (mixedUp.size > 0) {
        this.logger.info({ mixedUp: mixedUp.size }, 'Left out compressions that an earlier release mixed up');
      }
      return cache;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.logger.debug('No cache file found');
        return new Map();
      }
      this.logger.error({ error, file: this.cacheFile }, 'Failed to load cache from disk');
      return undefined;
    }
  }

  /**
   * Save what changed here, and say what the file holds then.
   *
   * Other proxies have saved to it since this one read it, so its content is
   * read again and only the changes are made to it: writing all that this
   * proxy holds would undo their work, and bring back what they dropped. It is
   * done without a pause, which leaves another one a millisecond or so to save
   * in between. `cache` is all this proxy holds, for a file that cannot be read.
   */
  save(cache: ReadonlyMap<string, CachedDescription>, changes: CacheChanges): Map<string, CachedDescription> {
    try {
      const saved = new Map(this.read() ?? cache);
      for (const [key, entry] of changes) {
        if (entry) saved.set(key, entry);
        else saved.delete(key);
      }

      // Convert cache map to persisted format
      const compressions = Array.from(saved.entries()).map(([key, value]) => {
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
      replacePrivateFile(this.cacheFile, JSON.stringify(persisted, null, 2));

      this.logger.info(
        { count: compressions.length, file: this.cacheFile },
        'Saved compression cache to disk'
      );
      return saved;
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
