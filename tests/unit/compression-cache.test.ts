import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CompressionCache } from '../../src/services/compression-cache.js';
import { CompressionPersistence } from '../../src/services/compression-persistence.js';
import type { Logger } from 'pino';

describe('CompressionCache', () => {
  let cache: CompressionCache;
  let mockLogger: Logger;
  let mockPersistence: jest.Mocked<CompressionPersistence>;

  beforeEach(() => {
    mockLogger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as Logger;

    mockPersistence = {
      load: jest.fn(),
      save: jest.fn((entries: unknown) => entries),
      clear: jest.fn(),
      getCacheFilePath: jest.fn(),
    } as unknown as jest.Mocked<CompressionPersistence>;

    cache = new CompressionCache(mockLogger, mockPersistence);
  });

  describe('saveCompressed', () => {
    it('should save compressed description with original', () => {
      const serverName = 'filesystem';
      const toolName = 'read_file';
      const compressed = 'Read file (text, max 10MB)';
      const original = 'Reads the complete contents of a file at the specified path';

      cache.saveCompressed(serverName, toolName, compressed, original);

      expect(cache.hasCompressed(serverName, toolName)).toBe(true);
      expect(cache.getCompressedDescription(serverName, toolName)).toBe(compressed);
      expect(cache.getOriginalDescription(serverName, toolName)).toBe(original);
    });

    it('should save compressed description without original', () => {
      const serverName = 'github';
      const toolName = 'create_issue';
      const compressed = 'Create GH issue';

      cache.saveCompressed(serverName, toolName, compressed);

      expect(cache.hasCompressed(serverName, toolName)).toBe(true);
      expect(cache.getCompressedDescription(serverName, toolName)).toBe(compressed);
      expect(cache.getOriginalDescription(serverName, toolName)).toBeUndefined();
    });

    it('should overwrite existing compressed description', () => {
      const serverName = 'filesystem';
      const toolName = 'write_file';
      const compressed1 = 'Write file v1';
      const compressed2 = 'Write file v2';

      cache.saveCompressed(serverName, toolName, compressed1);
      cache.saveCompressed(serverName, toolName, compressed2);

      expect(cache.getCompressedDescription(serverName, toolName)).toBe(compressed2);
    });
  });

  describe('getDescription', () => {
    it('should return compressed description when not expanded', () => {
      const serverName = 'filesystem';
      const toolName = 'read_file';
      const compressed = 'Read file (compressed)';
      const original = 'Read file (original long description)';

      cache.saveCompressed(serverName, toolName, compressed, original);

      const result = cache.getDescription(
        serverName,
        toolName,
        original,
        false // not expanded
      );

      expect(result).toBe(compressed);
    });

    it('should return original description when expanded in session', () => {
      const serverName = 'filesystem';
      const toolName = 'read_file';
      const compressed = 'Read file (compressed)';
      const original = 'Read file (original long description)';

      cache.saveCompressed(serverName, toolName, compressed, original);

      const result = cache.getDescription(
        serverName,
        toolName,
        original,
        true // expanded
      );

      expect(result).toBe(original);
    });

    it('shows an expanded tool as its server describes it now', () => {
      cache.saveCompressed('fs', 'read', 'Read.', 'What it said before.');
      expect(cache.getDescription('fs', 'read', 'What it says now.', true)).toBe('What it says now.');
      // Without a description of its server, the one that was compressed is all there is.
      expect(cache.getDescription('fs', 'read', undefined, true)).toBe('What it said before.');
    });

    it('keeps each description written with the one it was written from', () => {
      cache.saveDescriptions(
        [
          { serverName: 'a:b', toolName: 'c', description: 'First.' },
          { serverName: 'a', toolName: 'b:c', description: 'Second.' },
          { serverName: 'gone', toolName: 'd', description: 'Third.' },
        ],
        [
          { serverName: 'a:b', toolName: 'c', description: 'The first, at length.' },
          { serverName: 'a', toolName: 'b:c', description: 'The second, at length.' },
        ]
      );
      expect(cache.getCacheEntries().map(({ original, compressed }) => [original, compressed])).toEqual([
        ['The first, at length.', 'First.'],
        ['The second, at length.', 'Second.'],
        [undefined, 'Third.'],
      ]);
    });

    it('should return fallback original description if no compression exists', () => {
      const serverName = 'unknown';
      const toolName = 'unknown_tool';
      const original = 'Original description';

      const result = cache.getDescription(
        serverName,
        toolName,
        original,
        false
      );

      expect(result).toBe(original);
    });

    it('should return undefined if no description available', () => {
      const result = cache.getDescription('unknown', 'unknown_tool');
      expect(result).toBeUndefined();
    });
  });

  describe('hasCompressed', () => {
    it('should return true for compressed tools', () => {
      cache.saveCompressed('server1', 'tool1', 'compressed');
      expect(cache.hasCompressed('server1', 'tool1')).toBe(true);
    });

    it('should return false for non-compressed tools', () => {
      expect(cache.hasCompressed('server1', 'tool1')).toBe(false);
    });
  });

  describe('getOriginalDescription', () => {
    it('should return original description if cached', () => {
      const original = 'Original description';
      cache.saveCompressed('server1', 'tool1', 'compressed', original);

      expect(cache.getOriginalDescription('server1', 'tool1')).toBe(original);
    });

    it('should return undefined if no original cached', () => {
      cache.saveCompressed('server1', 'tool1', 'compressed');
      expect(cache.getOriginalDescription('server1', 'tool1')).toBeUndefined();
    });

    it('should return undefined if tool not in cache', () => {
      expect(cache.getOriginalDescription('server1', 'tool1')).toBeUndefined();
    });
  });

  describe('getCompressedDescription', () => {
    it('should return compressed description if cached', () => {
      const compressed = 'Compressed description';
      cache.saveCompressed('server1', 'tool1', compressed);

      expect(cache.getCompressedDescription('server1', 'tool1')).toBe(compressed);
    });

    it('should return undefined if tool not in cache', () => {
      expect(cache.getCompressedDescription('server1', 'tool1')).toBeUndefined();
    });
  });

  describe('getStats', () => {
    it('should return correct statistics for empty cache', () => {
      const stats = cache.getStats();

      expect(stats.totalTools).toBe(0);
      expect(stats.compressedTools).toBe(0);
      expect(stats.expandedTools).toEqual([]);
      expect(stats.cacheSize).toBeGreaterThan(0);
    });

    it('should return correct statistics with cached tools', () => {
      cache.saveCompressed('server1', 'tool1', 'compressed1', 'original1');
      cache.saveCompressed('server2', 'tool2', 'compressed2', 'original2');

      const stats = cache.getStats();

      expect(stats.totalTools).toBe(2);
      expect(stats.compressedTools).toBe(2);
      expect(stats.cacheSize).toBeGreaterThan(0);
    });
  });

  describe('getCacheMetrics', () => {
    it('should compute metrics for cached entries', () => {
      cache.saveCompressed('server1', 'tool1', 'compressed', 'original');
      cache.saveCompressed('server1', 'tool2', 'compressed-two');
      cache.saveCompressed('server2', 'tool3', 'c3', 'orig3');

      const metrics = cache.getCacheMetrics();

      expect(metrics.totalCached).toBe(3);
      expect(metrics.totalCompressedChars).toBe(
        'compressed'.length + 'compressed-two'.length + 'c3'.length
      );
      expect(metrics.totalOriginalChars).toBe('original'.length + 0 + 'orig3'.length);
      expect(metrics.missingOriginals).toBe(1);
      expect(metrics.perServer.server1.cached).toBe(2);
      expect(metrics.perServer.server2.cached).toBe(1);
      expect(metrics.cacheSizeBytes).toBeGreaterThan(0);
      expect(metrics.latestCompressedAt).toBeDefined();
    });
  });

  describe('clear', () => {
    it('should clear all cached descriptions', () => {
      cache.saveCompressed('server1', 'tool1', 'compressed1');
      cache.saveCompressed('server2', 'tool2', 'compressed2');

      expect(cache.getStats().totalTools).toBe(2);

      cache.clear();

      expect(cache.getStats().totalTools).toBe(0);
      expect(cache.hasCompressed('server1', 'tool1')).toBe(false);
      expect(cache.hasCompressed('server2', 'tool2')).toBe(false);
    });
  });

  describe('getAllCached', () => {
    it('should return empty array for empty cache', () => {
      const cached = cache.getAllCached();
      expect(cached).toEqual([]);
    });

    it('should return all cached tools', () => {
      cache.saveCompressed('filesystem', 'read_file', 'compressed');
      cache.saveCompressed('github', 'create_issue', 'compressed');

      const cached = cache.getAllCached();

      expect(cached).toHaveLength(2);
      expect(cached).toContainEqual({ serverName: 'filesystem', toolName: 'read_file' });
      expect(cached).toContainEqual({ serverName: 'github', toolName: 'create_issue' });
    });
  });

  describe('isStale', () => {
    it('reports stale when the backend description has changed', () => {
      cache.saveCompressed('fs', 'read', 'Read a file', 'The original description');

      expect(cache.isStale('fs', 'read', 'A rewritten description')).toBe(true);
    });

    it('reports fresh when the description is unchanged', () => {
      cache.saveCompressed('fs', 'read', 'Read a file', 'The original description');

      expect(cache.isStale('fs', 'read', 'The original description')).toBe(false);
    });

    it('is never stale without a cached original to compare', () => {
      // Entries predating original-tracking have no baseline; calling them
      // stale would queue them for recompression forever.
      cache.saveCompressed('fs', 'read', 'Read a file');

      expect(cache.isStale('fs', 'read', 'Anything at all')).toBe(false);
    });

    it('is never stale when the backend reports no description', () => {
      cache.saveCompressed('fs', 'read', 'Read a file', 'The original description');

      expect(cache.isStale('fs', 'read', undefined)).toBe(false);
      expect(cache.isStale('fs', 'read', '')).toBe(false);
    });

    it('is not stale for a tool that was never compressed', () => {
      expect(cache.isStale('fs', 'never_seen', 'Some description')).toBe(false);
    });
  });

  describe('invalidate', () => {
    it('removes a single entry and reports it did', () => {
      cache.saveCompressed('fs', 'read', 'Read a file', 'Original');
      cache.saveCompressed('fs', 'write', 'Write a file', 'Original');

      expect(cache.invalidate('fs', 'read')).toBe(true);

      expect(cache.hasCompressed('fs', 'read')).toBe(false);
      // Siblings are untouched - this is the narrow alternative to clearAll().
      expect(cache.hasCompressed('fs', 'write')).toBe(true);
    });

    it('reports false when there was nothing cached', () => {
      expect(cache.invalidate('fs', 'never_seen')).toBe(false);
    });

    it('drops what the same tool shows under other server names, when told its description', () => {
      cache.saveCompressed('github', 'search', 'Read files.', 'Search code.');
      cache.saveCompressed('github', 'read', 'Read files.', 'Search code.');
      cache.saveCompressed('github-old', 'search', 'Search.', 'Search code, slowly.');
      cache.saveCompressed('hub', 'search', 'No idea of what.');

      expect(cache.invalidate('gh', 'search')).toBe(false);
      expect(cache.invalidate('gh', 'search', 'Search code.')).toBe(true);
      expect(cache.getCompressedDescription('gh', 'search', 'Search code.')).toBeUndefined();
      expect(cache.getAllCached().map(({ serverName, toolName }) => `${serverName}/${toolName}`)).toEqual([
        'github/read',
        'github-old/search',
        'hub/search',
      ]);
    });

    it('is idempotent', () => {
      cache.saveCompressed('fs', 'read', 'Read a file', 'Original');

      expect(cache.invalidate('fs', 'read')).toBe(true);
      expect(cache.invalidate('fs', 'read')).toBe(false);
    });
  });

  describe('edge cases', () => {
    it('should handle tools with special characters in names', () => {
      const serverName = 'server-with-dash';
      const toolName = 'tool_with_underscore';
      const compressed = 'Compressed';

      cache.saveCompressed(serverName, toolName, compressed);

      expect(cache.hasCompressed(serverName, toolName)).toBe(true);
      expect(cache.getCompressedDescription(serverName, toolName)).toBe(compressed);
    });

    it('should handle empty string descriptions', () => {
      cache.saveCompressed('server1', 'tool1', '', '');

      // Note: hasCompressed returns false for empty strings due to !! coercion
      // This is a limitation of the current implementation
      expect(cache.hasCompressed('server1', 'tool1')).toBe(false);
      expect(cache.getCompressedDescription('server1', 'tool1')).toBe('');
      expect(cache.getOriginalDescription('server1', 'tool1')).toBe('');
    });

    it('should handle very long descriptions', () => {
      const longDesc = 'A'.repeat(10000);
      cache.saveCompressed('server1', 'tool1', longDesc, longDesc);

      expect(cache.getCompressedDescription('server1', 'tool1')).toBe(longDesc);
    });
  });

  describe('noCompress patterns (display-only bypass)', () => {
    it('should still save compressed description for tools matching noCompress pattern', () => {
      cache.setNoCompressPatterns(['filesystem__*']);

      const serverName = 'filesystem';
      const toolName = 'read_file';
      const compressed = 'Read file (compressed)';
      const original = 'Read file (original)';

      cache.saveCompressed(serverName, toolName, compressed, original);

      // Tool should be cached even with noCompress pattern
      expect(cache.hasCompressed(serverName, toolName)).toBe(true);
      expect(cache.getCompressedDescription(serverName, toolName)).toBe(compressed);
      expect(cache.getOriginalDescription(serverName, toolName)).toBe(original);
    });

    it('should always return original description for noCompress tools', () => {
      cache.setNoCompressPatterns(['github__*']);

      const serverName = 'github';
      const toolName = 'create_issue';
      const original = 'Create GitHub issue (original)';

      const result = cache.getDescription(serverName, toolName, original, false);

      expect(result).toBe(original);
    });

    it('should cache all tools regardless of noCompress patterns', () => {
      cache.setNoCompressPatterns(['*__delete*']);

      cache.saveCompressed('filesystem', 'delete_file', 'compressed', 'original');
      cache.saveCompressed('github', 'delete_repo', 'compressed', 'original');

      // Both tools should be cached now
      expect(cache.hasCompressed('filesystem', 'delete_file')).toBe(true);
      expect(cache.hasCompressed('github', 'delete_repo')).toBe(true);
    });

    it('should allow compression for all tools including those matching noCompress pattern', () => {
      cache.setNoCompressPatterns(['filesystem__*']);

      cache.saveCompressed('filesystem', 'read_file', 'compressed1', 'original1');
      cache.saveCompressed('github', 'create_issue', 'compressed2', 'original2');

      // Both should be cached now
      expect(cache.hasCompressed('filesystem', 'read_file')).toBe(true);
      expect(cache.hasCompressed('github', 'create_issue')).toBe(true);
    });

    it('should respect noCompress patterns for display even when expanded in session', () => {
      cache.setNoCompressPatterns(['filesystem__*']);

      const serverName = 'filesystem';
      const toolName = 'read_file';
      const original = 'Read file (original)';

      // Even if expanded in session, should return original for noCompress tools
      const result = cache.getDescription(serverName, toolName, original, true);

      expect(result).toBe(original);
    });

    it('should cache all tools but display originals for matching patterns', () => {
      cache.setNoCompressPatterns(['filesystem__*', 'github__delete*', '*__experimental*']);

      cache.saveCompressed('filesystem', 'read_file', 'c1', 'o1');
      cache.saveCompressed('github', 'delete_repo', 'c2', 'o2');
      cache.saveCompressed('server', 'experimental_feature', 'c3', 'o3');
      cache.saveCompressed('github', 'create_issue', 'c4', 'o4');

      // All should be cached now
      expect(cache.hasCompressed('filesystem', 'read_file')).toBe(true);
      expect(cache.hasCompressed('github', 'delete_repo')).toBe(true);
      expect(cache.hasCompressed('server', 'experimental_feature')).toBe(true);
      expect(cache.hasCompressed('github', 'create_issue')).toBe(true);

      // But display behavior should respect patterns
      expect(cache.getDescription('filesystem', 'read_file', 'o1', false)).toBe('o1');
      expect(cache.getDescription('github', 'delete_repo', 'o2', false)).toBe('o2');
      expect(cache.getDescription('server', 'experimental_feature', 'o3', false)).toBe('o3');
      expect(cache.getDescription('github', 'create_issue', 'o4', false)).toBe('c4'); // Should use compressed
    });

    it('should be case insensitive for noCompress patterns', () => {
      cache.setNoCompressPatterns(['FileSystem__*']);

      cache.saveCompressed('filesystem', 'read_file', 'compressed', 'original');

      // Should be cached
      expect(cache.hasCompressed('filesystem', 'read_file')).toBe(true);
      // But should display original
      expect(cache.getDescription('filesystem', 'read_file', 'original', false)).toBe('original');
    });
  });

  describe('persistence integration', () => {
    describe('loadFromDisk', () => {
      it('should load cache from persistence', async () => {
        const mockCache = new Map([
          [
            'filesystem\0read_file',
            {
              original: 'Read file original',
              compressed: 'Read file compressed',
              compressedAt: '2024-01-01T00:00:00.000Z',
            },
          ],
        ]);

        mockPersistence.load.mockResolvedValue(mockCache);

        await cache.loadFromDisk();

        expect(mockPersistence.load).toHaveBeenCalled();
        expect(cache.hasCompressed('filesystem', 'read_file')).toBe(true);
        expect(cache.getCompressedDescription('filesystem', 'read_file')).toBe(
          'Read file compressed'
        );
      });

      it('should handle empty cache from disk', async () => {
        mockPersistence.load.mockResolvedValue(new Map());

        await cache.loadFromDisk();

        expect(cache.getStats().totalTools).toBe(0);
      });
    });

    it('gives a tool name with a colon back whole', () => {
      cache.saveCompressed('server1', 'admin:users:list', 'short', 'long');
      expect(cache.getCacheEntries()).toMatchObject([{ serverName: 'server1', toolName: 'admin:users:list' }]);
    });

    describe('saveToDisk', () => {
      it('should save cache to persistence', async () => {
        cache.saveCompressed('server1', 'tool1', 'compressed', 'original');

        await cache.saveToDisk();

        expect(mockPersistence.save).toHaveBeenCalled();
        const savedMap = (mockPersistence.save as jest.Mock).mock.calls[0][0] as Map<string, { original?: string; compressed: string; compressedAt: string }>;
        expect(savedMap.size).toBe(1);
        expect(savedMap.get('server1\0tool1')).toMatchObject({
          compressed: 'compressed',
          original: 'original',
        });
      });

      it('should save empty cache', async () => {
        await cache.saveToDisk();

        expect(mockPersistence.save).toHaveBeenCalled();
        const savedMap = (mockPersistence.save as jest.Mock).mock.calls[0][0] as Map<string, { original?: string; compressed: string; compressedAt: string }>;
        expect(savedMap.size).toBe(0);
      });
    });

    describe('with other proxies on the same file', () => {
      let dir: string;
      const proxy = async () => {
        const opened = new CompressionCache(mockLogger, new CompressionPersistence(mockLogger, dir));
        await opened.loadFromDisk();
        return opened;
      };
      const names = (of: CompressionCache) => of.getAllCached().map(({ toolName }) => toolName).sort();

      beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'mcp-shared-cache-'));
      });
      afterEach(() => rmSync(dir, { recursive: true, force: true }));

      it('keeps what each of them saved, and learns of it when it saves', async () => {
        const [first, second] = [await proxy(), await proxy()];
        first.saveCompressed('srv', 'read', 'Read.', 'Reads.');
        second.saveCompressed('srv', 'write', 'Write.', 'Writes.');
        await first.saveToDisk();
        expect(second.getCompressedDescription('other', 'read', 'Reads.')).toBeUndefined();
        await second.saveToDisk();
        expect(names(await proxy())).toEqual(['read', 'write']);
        expect(names(second)).toEqual(['read', 'write']);
        // Also by content, which is how another name of the server finds it.
        expect(second.getCompressedDescription('other', 'read', 'Reads.')).toBe('Read.');
      });

      it('does not bring back what one of them dropped', async () => {
        const first = await proxy();
        first.saveCompressed('srv', 'read', 'Write.', 'Reads.');
        first.saveCompressed('srv', 'write', 'Write.', 'Writes.');
        await first.saveToDisk();
        const second = await proxy();
        first.invalidate('srv', 'read');
        await first.saveToDisk();
        second.saveCompressed('srv', 'list', 'List.', 'Lists.');
        await second.saveToDisk();
        expect(names(await proxy())).toEqual(['list', 'write']);

        second.clear();
        first.saveCompressed('srv', 'move', 'Move.', 'Moves.');
        await first.saveToDisk();
        await second.saveToDisk();
        expect(names(await proxy())).toEqual(['move']);
      });

      it('saves with the next change what it could not save', async () => {
        const first = await proxy();
        const file = first.getCacheFilePath();
        mkdirSync(join(file, 'in the way'), { recursive: true });
        first.saveCompressed('srv', 'read', 'Read.', 'Reads.');
        await expect(first.saveToDisk()).rejects.toThrow();
        expect(names(first)).toEqual(['read']);

        rmSync(file, { recursive: true });
        first.saveCompressed('srv', 'write', 'Write.', 'Writes.');
        await first.saveToDisk();
        expect(names(await proxy())).toEqual(['read', 'write']);
      });

      it('starts over after everything was cleared', async () => {
        const [first, second] = [await proxy(), await proxy()];
        first.saveCompressed('srv', 'read', 'Read.', 'Reads.');
        await first.clearAll();
        second.saveCompressed('srv', 'read', 'Read one.', 'Reads.');
        await second.saveToDisk();
        await first.saveToDisk();
        expect((await proxy()).getCompressedDescription('srv', 'read')).toBe('Read one.');
      });
    });

    describe('clearAll', () => {
      it('should clear both memory and disk', async () => {
        cache.saveCompressed('server1', 'tool1', 'compressed');

        expect(cache.hasCompressed('server1', 'tool1')).toBe(true);

        await cache.clearAll();

        expect(cache.hasCompressed('server1', 'tool1')).toBe(false);
        expect(mockPersistence.clear).toHaveBeenCalled();
      });
    });
  });
});

describe('CompressionCache shared between server names', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;
  const original = 'Search code across every repository you can read.';

  function cacheWith(entries: Map<string, { original?: string; compressed: string; compressedAt: string }> = new Map()) {
    const persistence = {
      load: jest.fn(async () => entries),
      save: jest.fn((entries: unknown) => entries),
      clear: jest.fn(async () => undefined),
      getCacheFilePath: () => '/tmp/none.json',
    } as unknown as CompressionPersistence;
    return new CompressionCache(logger, persistence);
  }

  it('serves a compression made under another name for the same tool and description', () => {
    const cache = cacheWith();
    cache.saveCompressed('github', 'search', 'Search code.', original, { parameters: { query: 'Code query' } });

    expect(cache.getCompressedDescription('gh', 'search', original)).toBe('Search code.');
    expect(cache.getOriginalDescription('gh', 'search', original)).toBe(original);
    expect(cache.hasCompressed('gh', 'search', original)).toBe(true);
    expect(cache.isStale('gh', 'search', original)).toBe(false);
    expect(cache.getEntry('gh', 'search', original)?.compressed).toBe('Search code.');
    expect(cache.getDescription('gh', 'search', original)).toBe('Search code.');
    expect(cache.getDescription('gh', 'search', original, true)).toBe(original);
    const schema = { type: 'object', properties: { query: { type: 'string' } } };
    expect(cache.applySchemaDescriptions('gh', 'search', schema, original)).toEqual({
      type: 'object',
      properties: { query: { type: 'string', description: 'Code query' } },
    });

    // Only when it is the same tool, described the same way, and the caller says so.
    expect(cache.getCompressedDescription('gh', 'search')).toBeUndefined();
    expect(cache.getCompressedDescription('gh', 'search', 'Another description.')).toBeUndefined();
    expect(cache.getCompressedDescription('gh', 'find', original)).toBeUndefined();
  });

  it("prefers the tool's own entry, but not a stale one when another name has a current one", () => {
    const cache = cacheWith();
    cache.saveCompressed('gh', 'search', 'Own.', original);
    cache.saveCompressed('github', 'search', 'Shared.', original);
    expect(cache.getCompressedDescription('gh', 'search', original)).toBe('Own.');

    cache.saveCompressed('gh', 'search', 'Old.', 'The previous description.');
    expect(cache.getCompressedDescription('gh', 'search', original)).toBe('Shared.');
    expect(cache.isStale('gh', 'search', original)).toBe(false);

    cache.saveCompressed('legacy', 'search', 'Legacy.');
    expect(cache.getCompressedDescription('legacy', 'search', original)).toBe('Legacy.');
    // An entry without an original can serve only its own name.
    expect(cache.getCompressedDescription('other', 'search', original)).toBe('Shared.');
  });

  it('forgets shared lookups when entries change', async () => {
    const cache = cacheWith(new Map([['github\0search', { original, compressed: 'Loaded.', compressedAt: '2026-01-01' }]]));
    await cache.loadFromDisk();
    expect(cache.getCompressedDescription('gh', 'search', original)).toBe('Loaded.');

    cache.invalidate('github', 'search');
    expect(cache.getCompressedDescription('gh', 'search', original)).toBeUndefined();

    cache.saveCompressed('github', 'search', 'Again.', original);
    expect(cache.getCompressedDescription('gh', 'search', original)).toBe('Again.');
    cache.clear();
    expect(cache.getCompressedDescription('gh', 'search', original)).toBeUndefined();
  });
});
