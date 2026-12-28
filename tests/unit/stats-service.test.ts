import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { Logger } from 'pino';
import type { MCPClientManager } from '../../src/mcp/client-manager.js';
import type { CompressionPersistence } from '../../src/services/compression-persistence.js';
import { CompressionCache } from '../../src/services/compression-cache.js';
import { LIST_WAIT_MS } from '../../src/mcp/tool-catalog.js';
import { SessionManager } from '../../src/services/session-manager.js';
import { StatsService } from '../../src/services/stats-service.js';
import { fakeBackends, tool } from '../helpers/fake-backends.js';

describe('StatsService', () => {
  let mockLogger: Logger;
  let mockClientManager: jest.Mocked<MCPClientManager>;
  let mockPersistence: jest.Mocked<CompressionPersistence>;
  let cache: CompressionCache;
  let sessionManager: SessionManager;

  beforeEach(() => {
    mockLogger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as Logger;

    mockPersistence = {
      load: jest.fn(),
      save: jest.fn(),
      clear: jest.fn(),
      getCacheFilePath: jest.fn().mockReturnValue('/tmp/cache.json'),
    } as unknown as jest.Mocked<CompressionPersistence>;

    cache = new CompressionCache(mockLogger, mockPersistence);
    sessionManager = new SessionManager(mockLogger);

    mockClientManager = {
      getConnectedClients: jest.fn(),
      getServerStatuses: jest.fn(),
      withClient: jest.fn(),
      initializeServers: jest.fn(),
      disconnectAll: jest.fn(),
      getClient: jest.fn(),
      hasConnectedServers: jest.fn(),
    } as unknown as jest.Mocked<MCPClientManager>;
  });

  afterEach(() => {
    sessionManager.destroy();
  });

  it('returns summary and full stats including coverage, cache, sessions, and config', async () => {
    const listTools = async () => ({
      tools: [
        { name: 'read', description: 'read original' },
        { name: 'write', description: 'write original' },
        { name: 'skip_me', description: 'skip original' },
      ],
    });

    mockClientManager.getConnectedClients.mockReturnValue([
      { name: 'serverA', client: { listTools } as any },
    ]);
    mockClientManager.withClient.mockImplementation(async (_name, operation) =>
      operation({
        client: { listTools } as any,
        generation: 1,
        markFailure: jest.fn(),
        invalidate: jest.fn(),
      })
    );
    mockClientManager.getServerStatuses.mockReturnValue([
      { name: 'serverA', connected: true, state: 'ready' },
    ]);

    // One compressed tool with original
    cache.saveCompressed('serverA', 'write', 'write cmp', 'write original');

    // Active session with an expanded tool
    const sessionId = sessionManager.createSession();
    sessionManager.expandTool(sessionId, 'serverA', 'read');

    const configLoader = () => ({
      servers: [{ name: 'serverA', command: 'cmd' }],
      excludePatterns: ['serverA__skip_*'],
      noCompressPatterns: ['serverA__no_compress_*'],
      defaultTimeout: 30,
    });

    const service = new StatsService(
      mockLogger,
      mockClientManager,
      cache,
      sessionManager,
      configLoader
    );

    const stats = await service.getStats({ detailLevel: 'full' });

    // Summary
    expect(stats.summary.serversConfigured).toBe(1);
    expect(stats.summary.serversConnected).toBe(1);
    expect(stats.summary.toolsTotal).toBe(2); // one excluded
    expect(stats.summary.toolsCompressed).toBe(1);
    expect(stats.summary.toolsUncompressed).toBe(1);
    expect(stats.summary.coveragePercent).toBe(50);

    // Per-server
    expect(stats.servers).toHaveLength(1);
    const server = stats.servers[0];
    expect(server.name).toBe('serverA');
    expect(server.toolsExcluded).toBe(1);
    expect(server.toolsTotal).toBe(2);
    expect(server.toolsCompressed).toBe(1);
    expect(server.toolsUncompressed).toBe(1);
    expect(server.coveragePercent).toBe(50);

    // Cache/compression details
    expect(stats.compression.cacheEntries).toBe(1);
    expect(stats.compression.cacheFilePath).toBe('/tmp/cache.json');
    expect(stats.compression.cacheSizeBytes).toBeGreaterThan(0);
    expect(stats.compression.totalOriginalChars).toBeGreaterThan(0);
    expect(stats.compression.totalCompressedChars).toBeGreaterThan(0);

    // Sessions
    expect(stats.sessions.activeSessions).toBe(1);
    expect(stats.sessions.expandedToolsTotal).toBe(1);
    expect(stats.sessions.sessions?.[0].sessionId).toBe(sessionId);

    // Config echo
    expect(stats.config.excludePatterns).toContain('serverA__skip_*');
    expect(stats.config.noCompressPatterns).toContain('serverA__no_compress_*');
  });

  it('throws a clear error for unknown servers', async () => {
    mockClientManager.getConnectedClients.mockReturnValue([]);
    mockClientManager.getServerStatuses.mockReturnValue([]);

    const service = new StatsService(
      mockLogger,
      mockClientManager,
      cache,
      sessionManager,
      () => ({ servers: [], excludePatterns: [], noCompressPatterns: [] })
    );

    await expect(service.getStats({ serverName: 'missing' })).rejects.toThrow(
      "Server 'missing' is not configured or not initialized"
    );
  });

  it('keeps disconnected servers in the report with errors noted', async () => {
    mockClientManager.getConnectedClients.mockReturnValue([]);
    mockClientManager.getServerStatuses.mockReturnValue([
      { name: 'offline', connected: false, lastError: 'Connection failed' } as any,
    ]);
    mockClientManager.withClient.mockRejectedValue(new Error('Connection failed'));

    const service = new StatsService(
      mockLogger,
      mockClientManager,
      cache,
      sessionManager,
      () => ({ servers: [], excludePatterns: [], noCompressPatterns: [] })
    );

    const stats = await service.getStats();

    expect(stats.servers).toHaveLength(1);
    expect(stats.servers[0].connected).toBe(false);
    expect(stats.servers[0].error).toBe('Connection failed');
    expect(stats.summary.serversWithErrors).toBe(1);
  });

  it('counts a tool with no description at all, and a compression made under another server name', async () => {
    cache.saveCompressed('github', 'search', 'Search.', 'Search code everywhere.');
    const backends = fakeBackends({
      gh: [tool('search', 'Search code everywhere.'), tool('bare')],
    });
    const service = new StatsService(mockLogger, backends, cache, sessionManager, () => null);

    const stats = await service.getStats();
    expect(stats.servers[0]).toMatchObject({ name: 'gh', toolsTotal: 2, toolsCompressed: 1 });
    expect(stats.summary.originalChars).toBe('Search code everywhere.'.length);
  });

  it.each([
    // [settings, characters listed of 23 and 40, tokens saved]
    ['compressed descriptions, and the others whole', {}, 7 + 40, 4],
    ['whole what is not to be compressed', { noCompressPatterns: ['gh__search'] }, 23 + 40, 0],
    ['nothing for the others when asked to', { compressionFallbackBehavior: 'blank' as const }, 7, 14],
  ])('counts what a client is listed: %s', async (_what, settings, listed, saved) => {
    const tools = [tool('search', 'Search code everywhere.'), tool('later', 'x'.repeat(40))];
    cache.saveCompressed('gh', 'search', 'Search.', 'Search code everywhere.');
    const service = new StatsService(mockLogger, fakeBackends({ gh: tools }), cache, sessionManager, () => ({
      servers: [],
      excludePatterns: [],
      noCompressPatterns: [],
      ...settings,
    }));

    const { summary } = await service.getStats();
    expect(summary).toMatchObject({ toolsCompressed: 1, originalChars: 63, compressedChars: listed });
    expect(summary.estimatedTokensSaved).toBe(saved);

    const observed = tools.map(({ name, description }) => ({ serverName: 'gh', toolName: name, description }));
    expect(service.computeCoverage(observed)).toMatchObject({
      compressedTools: 1,
      originalChars: 63,
      compressedChars: listed,
      estimatedTokensSaved: saved,
    });
  });

  it('leaves servers that are turned off out of those it counts', async () => {
    const servers = [
      { name: 'on', command: 'node' },
      { name: 'off', command: 'node', enabled: false },
    ];
    const service = new StatsService(mockLogger, fakeBackends({ on: [] }), cache, sessionManager, () => ({
      servers,
      excludePatterns: [],
      noCompressPatterns: [],
    }));
    expect((await service.getStats()).summary.serversConfigured).toBe(1);
  });

  it('reports a server that does not answer without waiting for it forever', async () => {
    jest.useFakeTimers();
    try {
      const backends = fakeBackends({ up: [tool('read', 'Read.')], hung: [] });
      const { withClient } = backends;
      backends.withClient = (server, operation) =>
        server === 'hung' ? new Promise(() => undefined) : withClient(server, operation);
      const service = new StatsService(mockLogger, backends, cache, sessionManager, () => null);
      const pending = service.getStats();
      await jest.advanceTimersByTimeAsync(LIST_WAIT_MS);
      expect((await pending).servers).toMatchObject([
        { name: 'up', connected: true, toolsTotal: 1 },
        { name: 'hung', connected: false, error: 'it has not answered yet' },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});
