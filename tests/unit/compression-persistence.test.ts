import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { CompressionCache } from '../../src/services/compression-cache.js';
import { CompressionPersistence } from '../../src/services/compression-persistence.js';
import type { Logger } from 'pino';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

describe('CompressionPersistence', () => {
  let persistence: CompressionPersistence;
  let mockLogger: Logger;
  let testCacheDir: string;

  beforeEach(async () => {
    mockLogger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as Logger;

    // Use a temporary directory for tests
    // See the note in config-loader.test.ts: a bare `mcp-test-<ms>` collided
    // with that suite whenever both landed in the same millisecond.
    testCacheDir = path.join(
      os.tmpdir(),
      `mcp-persistence-test-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`
    );
    persistence = new CompressionPersistence(mockLogger, testCacheDir);
  });

  afterEach(async () => {
    // Clean up test directory
    try {
      await fs.rm(testCacheDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('save and load', () => {
    it('should save and load cache successfully', async () => {
      const cache = new Map([
        [
          'filesystem\0read_file',
          {
            original: 'Read the complete contents of a file',
            compressed: 'Read file (text, max 10MB)',
            compressedAt: '2024-01-01T00:00:00.000Z',
          },
        ],
        [
          'github\0create_issue',
          {
            compressed: 'Create GH issue',
            compressedAt: '2024-01-02T00:00:00.000Z',
          },
        ],
      ]);

      persistence.save(cache, cache);
      const loaded = await persistence.load();

      expect(loaded.size).toBe(2);
      expect(loaded.get('filesystem\0read_file')).toEqual({
        original: 'Read the complete contents of a file',
        compressed: 'Read file (text, max 10MB)',
        compressedAt: '2024-01-01T00:00:00.000Z',
      });
      expect(loaded.get('github\0create_issue')).toEqual({
        compressed: 'Create GH issue',
        compressedAt: '2024-01-02T00:00:00.000Z',
      });
    });

    it('round-trips rewrite kind and parameter descriptions', async () => {
      const cache = new Map([
        [
          'gh\0list_issues',
          {
            original: 'Gets issues.',
            compressed: 'List issues in one repository.',
            compressedAt: '2026-09-23T00:00:00.000Z',
            kind: 'rewritten' as const,
            parameters: { state: 'open, closed or all' },
          },
        ],
        ['fs\0read', { compressed: 'Read.', compressedAt: '2026-09-23T00:00:00.000Z' }],
      ]);

      persistence.save(cache, cache);
      const loaded = await persistence.load();

      expect(loaded.get('gh\0list_issues')).toEqual(cache.get('gh\0list_issues'));
      expect(loaded.get('fs\0read')).not.toHaveProperty('kind');
      expect(loaded.get('fs\0read')).not.toHaveProperty('parameters');
    });

    it('should return empty cache when file does not exist', async () => {
      const loaded = await persistence.load();
      expect(loaded.size).toBe(0);
    });

    it('should create cache directory if it does not exist', async () => {
      const cache = new Map([
        ['server\0tool', { compressed: 'Test', compressedAt: '2024-01-01T00:00:00.000Z' }],
      ]);

      persistence.save(cache, cache);

      const stat = await fs.stat(testCacheDir);
      expect(stat.isDirectory()).toBe(true);
    });

    it('keeps names with colons whole on disk', async () => {
      const names = [
        ['srv', 'admin'],
        ['srv', 'admin:users:list'],
        ['srv', 'admin:users:drop'],
        ['plugin:data', 'hex'],
        ['plugin', 'data:hex'],
      ];
      const written = new CompressionCache(mockLogger, persistence);
      for (const [server, tool] of names) written.saveCompressed(server, tool, `${tool} of ${server}`, 'long');
      await written.saveToDisk();

      const read = new CompressionCache(mockLogger, persistence);
      await read.loadFromDisk();
      expect(read.getAllCached()).toEqual(names.map(([serverName, toolName]) => ({ serverName, toolName })));
      for (const [server, tool] of names) {
        expect(read.getCompressedDescription(server, tool, 'long')).toBe(`${tool} of ${server}`);
      }
    });

    it('leaves out what earlier releases filed under one name when they cut others at a colon', async () => {
      const entry = (toolName: string, compressedDescription: string) => ({
        serverName: 'srv',
        toolName,
        compressedDescription,
        compressedAt: '2024-01-01T00:00:00.000Z',
      });
      const compressions = [entry('admin', 'Drop users.'), entry('read', 'Read.'), entry('admin', 'List users.')];
      await fs.mkdir(testCacheDir, { recursive: true });
      await fs.writeFile(
        path.join(testCacheDir, 'cache.json'),
        JSON.stringify({ version: 1, lastUpdated: '2024-01-01T00:00:00.000Z', compressions })
      );
      expect([...(await persistence.load()).keys()]).toEqual(['srv\0read']);
    });

    it('should handle cache with special characters in names', async () => {
      const cache = new Map([
        [
          'server-with-dash\0tool_with_underscore',
          { compressed: 'Test', compressedAt: '2024-01-01T00:00:00.000Z' },
        ],
      ]);

      persistence.save(cache, cache);
      const loaded = await persistence.load();

      expect(loaded.get('server-with-dash\0tool_with_underscore')).toEqual({
        compressed: 'Test',
        compressedAt: '2024-01-01T00:00:00.000Z',
      });
    });

    it('should handle empty cache', async () => {
      const cache = new Map();

      persistence.save(cache, cache);
      const loaded = await persistence.load();

      expect(loaded.size).toBe(0);
    });

    it('changes only what changed here, and says what the file holds then', async () => {
      const entry = (compressed: string) => ({ compressed, compressedAt: '2024-01-01T00:00:00.000Z' });
      const start = new Map([['srv\0read', entry('Read.')], ['srv\0write', entry('Write.')]]);
      persistence.save(start, start);

      // Meanwhile another proxy adds one tool, and has another made anew.
      persistence.save(new Map(), new Map([['srv\0list', entry('List.')], ['srv\0write', undefined]]));

      const saved = persistence.save(
        new Map([...start, ['srv\0move', entry('Move.')]]),
        new Map([['srv\0move', entry('Move.')], ['srv\0read', undefined]])
      );
      expect([...saved.keys()]).toEqual(['srv\0list', 'srv\0move']);
      expect([...(await persistence.load()).entries()]).toEqual([...saved.entries()]);
    });

    it('does not bring back what was cleared by another proxy', async () => {
      const entry = { compressed: 'Read.', compressedAt: '2024-01-01T00:00:00.000Z' };
      const start = new Map([['srv\0read', entry]]);
      persistence.save(start, start);
      await persistence.clear();
      expect([...persistence.save(start, new Map([['srv\0list', entry]])).keys()]).toEqual(['srv\0list']);
    });

    it.each(['{"version":1,"compress', JSON.stringify({ version: 999, compressions: [] })])(
      'replaces a file nobody can read with all that is known here: %s',
      async (content) => {
        await fs.mkdir(testCacheDir, { recursive: true });
        await fs.writeFile(persistence.getCacheFilePath(), content);
        const entry = { compressed: 'Read.', compressedAt: '2024-01-01T00:00:00.000Z' };
        const known = new Map([['srv\0read', entry], ['srv\0list', entry]]);
        persistence.save(known, new Map([['srv\0list', entry]]));
        expect([...(await persistence.load()).keys()]).toEqual([...known.keys()]);
      }
    );

    it('keeps the file to its user', async () => {
      persistence.save(new Map(), new Map());
      expect((await fs.stat(persistence.getCacheFilePath())).mode & 0o777).toBe(0o600);
    });

    it('reports a file it cannot write', async () => {
      await fs.mkdir(persistence.getCacheFilePath(), { recursive: true });
      expect(() => persistence.save(new Map(), new Map())).toThrow();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.anything(), 'Failed to save cache to disk');
    });
  });

  describe('version handling', () => {
    it('should include version in saved file', async () => {
      const cache = new Map([
        ['server\0tool', { compressed: 'Test', compressedAt: '2024-01-01T00:00:00.000Z' }],
      ]);

      persistence.save(cache, cache);

      const cacheFile = persistence.getCacheFilePath();
      const content = await fs.readFile(cacheFile, 'utf-8');
      const data = JSON.parse(content);

      expect(data.version).toBe(1);
    });

    it('should include lastUpdated in saved file', async () => {
      const cache = new Map([
        ['server\0tool', { compressed: 'Test', compressedAt: '2024-01-01T00:00:00.000Z' }],
      ]);

      persistence.save(cache, cache);

      const cacheFile = persistence.getCacheFilePath();
      const content = await fs.readFile(cacheFile, 'utf-8');
      const data = JSON.parse(content);

      expect(data.lastUpdated).toBeDefined();
      expect(typeof data.lastUpdated).toBe('string');
    });

    it('should ignore cache with different version', async () => {
      // Create a cache file with wrong version
      const cacheFile = persistence.getCacheFilePath();
      await fs.mkdir(testCacheDir, { recursive: true });
      await fs.writeFile(
        cacheFile,
        JSON.stringify({
          version: 999,
          lastUpdated: '2024-01-01T00:00:00.000Z',
          compressions: [
            {
              serverName: 'server',
              toolName: 'tool',
              compressedDescription: 'Test',
              compressedAt: '2024-01-01T00:00:00.000Z',
            },
          ],
        }),
        'utf-8'
      );

      const loaded = await persistence.load();

      expect(loaded.size).toBe(0);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { fileVersion: 999, currentVersion: 1 },
        'Cache version mismatch, ignoring cached data'
      );
    });
  });

  describe('clear', () => {
    it('should delete cache file', async () => {
      const cache = new Map([
        ['server\0tool', { compressed: 'Test', compressedAt: '2024-01-01T00:00:00.000Z' }],
      ]);

      persistence.save(cache, cache);

      const cacheFile = persistence.getCacheFilePath();
      let exists = true;
      try {
        await fs.access(cacheFile);
      } catch {
        exists = false;
      }
      expect(exists).toBe(true);

      await persistence.clear();

      exists = true;
      try {
        await fs.access(cacheFile);
      } catch {
        exists = false;
      }
      expect(exists).toBe(false);
    });

    it('should not throw if cache file does not exist', async () => {
      await expect(persistence.clear()).resolves.not.toThrow();
    });
  });

  describe('getCacheFilePath', () => {
    it('should return correct cache file path', () => {
      const filePath = persistence.getCacheFilePath();
      expect(filePath).toBe(path.join(testCacheDir, 'cache.json'));
    });

    it('should use repo-specific directory by default', () => {
      const defaultPersistence = new CompressionPersistence(mockLogger);
      const filePath = defaultPersistence.getCacheFilePath();

      expect(filePath).toContain('.mcp-compression-proxy');
      expect(filePath).toContain('cache.json');
    });
  });

  describe('error handling', () => {
    it('should handle corrupted cache file', async () => {
      const cacheFile = persistence.getCacheFilePath();
      await fs.mkdir(testCacheDir, { recursive: true });
      await fs.writeFile(cacheFile, 'invalid json', 'utf-8');

      const loaded = await persistence.load();

      expect(loaded.size).toBe(0);
      expect(mockLogger.error).toHaveBeenCalled();
    });
  });
});
