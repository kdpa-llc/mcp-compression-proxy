import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Logger } from 'pino';
import { MCPClientManager } from '../../src/mcp/client-manager.js';
import {
  listAllTools,
  MAX_TOOL_LIST_PAGES,
  ToolCatalog,
  type CatalogListener,
  type ToolCatalogOptions,
} from '../../src/mcp/tool-catalog.js';

jest.mock('@modelcontextprotocol/sdk/client/index.js');
jest.mock('@modelcontextprotocol/sdk/client/stdio.js');

type ListTools = Client['listTools'];

function tool(name: string, extra: Record<string, unknown> = {}) {
  return { name, description: `${name} description`, inputSchema: { type: 'object' as const }, ...extra };
}

describe('listAllTools', () => {
  it('returns a single page as is', async () => {
    const listTools = jest.fn<ListTools>().mockResolvedValue({ tools: [tool('a')] });
    const tools = await listAllTools({ listTools });
    expect(tools.map((t) => t.name)).toEqual(['a']);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(listTools).toHaveBeenCalledWith();
  });

  it('follows cursors until the backend stops returning one', async () => {
    const listTools = jest
      .fn<ListTools>()
      .mockResolvedValueOnce({ tools: [tool('a')], nextCursor: 'p2' })
      .mockResolvedValueOnce({ tools: [tool('b')], nextCursor: 'p3' })
      .mockResolvedValueOnce({ tools: [tool('c')] });

    const tools = await listAllTools({ listTools });

    expect(tools.map((t) => t.name)).toEqual(['a', 'b', 'c']);
    expect(listTools).toHaveBeenNthCalledWith(2, { cursor: 'p2' });
    expect(listTools).toHaveBeenNthCalledWith(3, { cursor: 'p3' });
  });

  it('stops on a repeated cursor instead of looping', async () => {
    const listTools = jest
      .fn<ListTools>()
      .mockResolvedValue({ tools: [tool('a')], nextCursor: 'same' });

    const tools = await listAllTools({ listTools });

    expect(listTools).toHaveBeenCalledTimes(2);
    expect(tools).toHaveLength(2);
  });

  it('stops at the page cap', async () => {
    let page = 0;
    const listTools = jest.fn<ListTools>().mockImplementation(async () => ({
      tools: [tool(`t${page}`)],
      nextCursor: `c${++page}`,
    }));

    const tools = await listAllTools({ listTools }, 3);

    expect(tools).toHaveLength(3);
    expect(MAX_TOOL_LIST_PAGES).toBeGreaterThan(3);
  });
});

describe('ToolCatalog', () => {
  let manager: MCPClientManager;
  let logger: Logger;
  let listA: jest.MockedFunction<ListTools>;
  let listB: jest.MockedFunction<ListTools>;

  beforeEach(async () => {
    jest.clearAllMocks();
    logger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as Logger;
    manager = new MCPClientManager(logger);

    listA = jest.fn<ListTools>().mockResolvedValue({
      tools: [
        tool('read', { title: 'Read', annotations: { readOnlyHint: true } }),
        tool('delete_all'),
      ],
    });
    listB = jest.fn<ListTools>().mockResolvedValue({ tools: [tool('send')] });

    const clients = [listA, listB].map(
      (listTools) =>
        ({
          connect: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
          close: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
          listTools,
        }) as unknown as jest.Mocked<Client>
    );
    const { Client: ClientCtor } = await import('@modelcontextprotocol/sdk/client/index.js');
    let index = 0;
    (ClientCtor as unknown as jest.Mock).mockImplementation(() => clients[index++]);

    await manager.initializeServers([
      { name: 'a', command: 'a', softMaxConnectionAgeSeconds: 0, hardMaxConnectionAgeSeconds: 0 },
      { name: 'b', command: 'b', softMaxConnectionAgeSeconds: 0, hardMaxConnectionAgeSeconds: 0 },
    ]);
  });

  it('names what a wrong server or tool name may have meant', async () => {
    const catalog = new ToolCatalog(manager, logger);
    expect(catalog.describeUnknown('a', 'raed')).toBe("Tool 'raed' not found on server 'a'."); // not listed yet
    expect(await catalog.find('a', 'delete')).toBeUndefined();
    expect(catalog.describeUnknown('a', 'delete')).toBe(
      "Tool 'delete' not found on server 'a'. Did you mean 'delete_all'?"
    );
    expect(catalog.describeUnknown('c', 'read')).toBe("Server 'c' is not configured. Configured: a, b.");
  });

  it('hints at a name only for a tool that is not there', async () => {
    const catalog = new ToolCatalog(manager, logger);
    expect(await catalog.nameHint('a', 'read')).toBeUndefined();
    expect(await catalog.nameHint('a', 'Read_')).toBe("Did you mean 'read'?");
    expect(await catalog.nameHint('a', 'xyz')).toBeUndefined();
    listA.mockClear();
    expect(await catalog.nameHint('a', 'read')).toBeUndefined();
    expect(listA).not.toHaveBeenCalled(); // a call that fails for its own reasons costs no listing

    listB.mockRejectedValue(new Error('gone'));
    expect(await catalog.nameHint('b', 'sent')).toBeUndefined();
  });

  it('does not suggest a tool that has been excluded since it was listed', async () => {
    const catalog = new ToolCatalog(manager, logger);
    await catalog.list();
    manager.setExcludePatterns(['a__delete_all']);
    expect(await catalog.find('a', 'delete_all')).toBeUndefined();
    expect(catalog.describeUnknown('a', 'delete_all')).toBe("Tool 'delete_all' not found on server 'a'.");
    expect(await catalog.nameHint('a', 'delete')).toBeUndefined();
  });

  it('asks once for a tool it does not know, unless it was listed before', async () => {
    const catalog = new ToolCatalog(manager, logger);
    listA.mockClear();
    expect(await catalog.find('a', 'xyz')).toBeUndefined();
    expect(listA).toHaveBeenCalledTimes(1);
    expect(await catalog.find('a', 'xyz')).toBeUndefined();
    expect(listA).toHaveBeenCalledTimes(2);
  });

  it('does not hold up an error, or a listing of one server, for a server that does not list', async () => {
    listA.mockReturnValue(new Promise(() => undefined));
    const catalog = new ToolCatalog(manager, logger, { waitMs: 1500 });
    const startedAt = Date.now();
    expect(await catalog.nameHint('a', 'raed')).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(1400);
    await expect(catalog.listServer('a')).rejects.toThrow("Server 'a' is unavailable: it has not answered yet");
  });

  it('lists every backend and keeps title and annotations', async () => {
    const catalog = new ToolCatalog(manager, logger);
    const tools = await catalog.list();

    expect(tools.map((t) => `${t.serverName}/${t.toolName}`).sort()).toEqual([
      'a/delete_all',
      'a/read',
      'b/send',
    ]);
    const read = tools.find((t) => t.toolName === 'read');
    expect(read?.title).toBe('Read');
    expect(read?.annotations).toEqual({ readOnlyHint: true });
    expect(tools.find((t) => t.toolName === 'send')).not.toHaveProperty('title');
  });

  it('drops excluded tools', async () => {
    manager.setExcludePatterns(['*__delete_*']);
    const catalog = new ToolCatalog(manager, logger);

    const names = (await catalog.list()).map((t) => t.toolName);

    expect(names).not.toContain('delete_all');
    expect(await catalog.find('a', 'delete_all')).toBeUndefined();
  });

  it('serves a snapshot until it expires, and re-lists when exclusions change', async () => {
    const catalog = new ToolCatalog(manager, logger, { ttlMs: 60_000 });

    await catalog.list();
    await catalog.list();
    expect(listA).toHaveBeenCalledTimes(1);

    manager.setExcludePatterns(['a__read']);
    const names = (await catalog.list()).map((t) => t.toolName);
    expect(listA).toHaveBeenCalledTimes(2);
    expect(names).not.toContain('read');

    catalog.invalidate();
    await catalog.list();
    expect(listA).toHaveBeenCalledTimes(3);
  });

  it('shares one fan-out between concurrent callers', async () => {
    const catalog = new ToolCatalog(manager, logger);

    await Promise.all([catalog.list(), catalog.list(), catalog.list()]);

    expect(listA).toHaveBeenCalledTimes(1);
    expect(listB).toHaveBeenCalledTimes(1);
  });

  it('skips a backend that fails to list, but surfaces the failure on a direct lookup', async () => {
    listB.mockRejectedValue(new Error('backend down'));
    const catalog = new ToolCatalog(manager, logger);

    const names = (await catalog.list()).map((t) => t.toolName);
    expect(names).toEqual(['read', 'delete_all']);
    expect(logger.error).toHaveBeenCalled();

    await expect(catalog.find('b', 'send')).rejects.toThrow('backend down');
  });

  it('finds a tool, and reports unknown servers and tools as missing', async () => {
    const catalog = new ToolCatalog(manager, logger);

    expect((await catalog.find('b', 'send'))?.description).toBe('send description');
    expect(await catalog.find('b', 'nope')).toBeUndefined();
    expect(await catalog.find('zzz', 'send')).toBeUndefined();
  });

  it('does not let a stale listing clear a newer one in flight', async () => {
    const catalog = new ToolCatalog(manager, logger);

    let finishFirst!: (value: { tools: ReturnType<typeof tool>[] }) => void;
    const held = new Promise<{ tools: ReturnType<typeof tool>[] }>((resolve) => {
      finishFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      listA.mockImplementationOnce(() => { resolve(); return held; });
    });
    const first = catalog.list();
    await started;
    manager.setExcludePatterns(['a__read']);
    const second = catalog.list();
    finishFirst({ tools: [tool('read')] });

    const [, after] = await Promise.all([first, second]);
    // Exclusion is applied as each listing finishes, so the newer one is right.
    expect(after.map((t) => t.toolName)).not.toContain('read');
    // Both fan-outs ran; the first finishing did not drop the second's slot.
    expect(listA).toHaveBeenCalledTimes(2);
  });

  it('refreshes a standalone manager after same-name replacement and preserves unchanged config cache', async () => {
    const catalog = new ToolCatalog(manager, logger, { ttlMs: 60_000 });
    await catalog.list();
    const unchanged = [
      { name: 'a', command: 'a', softMaxConnectionAgeSeconds: 0, hardMaxConnectionAgeSeconds: 0 },
      { name: 'b', command: 'b', softMaxConnectionAgeSeconds: 0, hardMaxConnectionAgeSeconds: 0 },
    ];
    await manager.reconcile(unchanged); await catalog.list(); expect(listA).toHaveBeenCalledTimes(1);
    const replacement = jest.fn<ListTools>().mockResolvedValue({ tools: [tool('new_read')] });
    const { Client: ClientCtor } = await import('@modelcontextprotocol/sdk/client/index.js');
    (ClientCtor as unknown as jest.Mock).mockImplementation(() => ({
      connect: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      close: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      listTools: replacement,
    }));
    await manager.reconcile([{ ...unchanged[0], command: 'replacement' }, unchanged[1]]);
    expect((await catalog.list()).map((t) => t.toolName)).toEqual(['send', 'new_read']);
    await manager.disconnectAll(); expect(await catalog.list()).toEqual([]);
  });

  it('retains explicit invalidation compatibility for adapters without revision signals', async () => {
    const catalog = new ToolCatalog({
      getConfiguredServerNames: () => manager.getConfiguredServerNames(),
      getExcludePatterns: () => manager.getExcludePatterns(),
      isToolExcluded: (server, name) => manager.isToolExcluded(server, name),
      withClient: (server, operation) => manager.withClient(server, operation),
      getAuthRecoveryPolicy: (server) => manager.getAuthRecoveryPolicy(server),
      getAuthFailureConfirmer: () => undefined,
      getServerStatuses: () => [],
    }, logger, { ttlMs: 60_000 });
    const old = await catalog.list(); expect(await catalog.list()).toBe(old);
    listA.mockResolvedValue({ tools: [tool('fresh')] }); catalog.invalidate();
    expect((await catalog.list()).map((t) => t.toolName)).toEqual(['fresh', 'send']);
    manager.setExcludePatterns(undefined); manager.setExcludePatterns([]);
  });

});


describe('ToolCatalog with slow, failing and changing backends', () => {
  interface FakeServer {
    tools: string[];
    revision?: number;
    /** Answers wait for this. */
    hold?: Promise<void>;
    /** Wait only after reading the tools, so that the answer can be old. */
    delayed?: boolean;
    error?: Error;
    status?: { connected: boolean; lastError?: string };
    timeout?: number;
    listed: number;
  }

  let logger: Logger;
  let catalogs: Array<() => void>;

  beforeEach(() => {
    jest.useFakeTimers();
    logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;
    catalogs = [];
  });
  afterEach(() => {
    for (const stop of catalogs) stop();
    jest.useRealTimers();
  });

  const never = () => new Promise<void>(() => undefined);

  function setup(servers: Record<string, Partial<FakeServer>>, options: ToolCatalogOptions = {}) {
    const fakes = Object.fromEntries(
      Object.entries(servers).map(([name, server]) => [
        name,
        { tools: [`${name}_tool`], revision: 1, listed: 0, ...server } as FakeServer,
      ])
    );
    const watchers = new Set<() => void>();
    const backends = {
      getConfiguredServerNames: () => Object.keys(fakes),
      getExcludePatterns: () => [],
      isToolExcluded: () => false,
      getToolsRevision: (name: string) => fakes[name].revision,
      getConnectTimeout: (name: string) => fakes[name].timeout,
      getServerStatuses: () =>
        Object.entries(fakes).map(([name, { status }]) => ({ name, connected: true, ...status })),
      waitForCatalogReady: jest.fn(async () => undefined),
      onToolsChanged: (listener: () => void) => {
        watchers.add(listener);
        return () => watchers.delete(listener);
      },
      withClient: async (name: string, operation: (context: unknown) => Promise<unknown>) => {
        const server = fakes[name];
        server.listed += 1;
        const listTools = async () => {
          const tools = server.tools.map((t) => tool(t));
          if (server.delayed) await server.hold;
          return { tools };
        };
        if (!server.delayed) await server.hold;
        if (server.error) throw server.error;
        return operation({ client: { listTools } });
      },
    };
    const catalog = new ToolCatalog(
      backends as unknown as ConstructorParameters<typeof ToolCatalog>[0],
      logger,
      { ttlMs: 1000, staleMs: 60_000, waitMs: 5000, ...options }
    );
    const names = async () => (await catalog.list()).map((t) => t.toolName);
    /** What a listing answers, and after how long. */
    const timed = async () => {
      const from = Date.now();
      let took: number | undefined;
      const result = names().then((value) => {
        took = Date.now() - from;
        return value;
      });
      while (took === undefined) await jest.advanceTimersByTimeAsync(100);
      return { names: await result, took };
    };
    const signal = () => watchers.forEach((watcher) => watcher());
    const listen = (listener: CatalogListener) => {
      const stop = catalog.onChange(listener);
      catalogs.push(stop);
      return stop;
    };
    return { fakes, backends, catalog, names, timed, signal, listen, watchers };
  }

  it('waits only once, and not forever, for a backend that does not answer', async () => {
    let answer!: () => void;
    const hold = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { catalog, timed, fakes } = setup({ up: {}, hung: { hold } });

    expect(await timed()).toEqual({ names: ['up_tool'], took: 5000 });
    expect(catalog.unavailable()).toEqual([{ server: 'hung', error: 'it has not answered yet' }]);
    expect((await timed()).took).toBeLessThan(200);
    expect(fakes.hung.listed).toBe(1);

    answer();
    await jest.advanceTimersByTimeAsync(0);
    expect((await timed()).names).toEqual(['up_tool', 'hung_tool']);
    expect(catalog.unavailable()).toEqual([]);
  });

  it("gives a server the start-up time its own timeout asks for, and one that failed less", async () => {
    const slow = setup({ slow: { hold: never(), timeout: 8 } });
    expect((await slow.timed()).took).toBe(8000);
    // 0 is no time limit to wait by, and a caller's own limit goes first.
    expect((await setup({ slow: { hold: never(), timeout: 0 } }).timed()).took).toBe(5000);
    const capped = setup({ slow: { hold: never(), timeout: 8 } }, { maxWaitMs: 3000 });
    expect((await capped.timed()).took).toBe(3000);

    const down = setup({ down: { hold: never(), timeout: 8, status: { connected: false, lastError: 'refused' } } });
    expect((await down.timed()).took).toBe(2000);
    // Connected again: what it failed at before says nothing about now.
    const back = setup({ back: { hold: never(), status: { connected: true, lastError: 'refused' } } });
    expect((await back.timed()).took).toBe(5000);
  });

  it('names a backend that fails, and asks it again once the answer is old', async () => {
    const { catalog, names, fakes } = setup({ up: {}, down: { error: new Error('refused') } });
    expect(await names()).toEqual(['up_tool']);
    expect(await names()).toEqual(['up_tool']);
    expect(fakes.down.listed).toBe(1);
    expect(catalog.unavailable()).toEqual([{ server: 'down', error: 'refused' }]);

    fakes.down.error = 'just text' as unknown as Error;
    jest.advanceTimersByTime(1000);
    await names();
    expect(catalog.unavailable()).toEqual([{ server: 'down', error: 'just text' }]);

    fakes.down.error = undefined;
    jest.advanceTimersByTime(1000);
    expect(await names()).toEqual(['up_tool', 'down_tool']);
  });

  it('serves a recent listing while it asks again, and the news on the next call', async () => {
    const { catalog, names, fakes } = setup({ a: {} });
    const first = await catalog.list();
    fakes.a.tools = ['renamed'];
    jest.advanceTimersByTime(1000);
    expect(await catalog.list()).toBe(first);
    expect(fakes.a.listed).toBe(2);
    await jest.advanceTimersByTimeAsync(0);
    expect(await names()).toEqual(['renamed']);
    expect(fakes.a.listed).toBe(2);

    // Too old to serve: worth waiting for.
    fakes.a.tools = ['again'];
    jest.advanceTimersByTime(60_000);
    expect(await names()).toEqual(['again']);
  });

  it('finds a tool it knows without waiting for a server that is slow to list again', async () => {
    const { catalog, fakes } = setup({ a: {} });
    await catalog.list();
    jest.advanceTimersByTime(2000);
    fakes.a.hold = never();
    expect((await catalog.find('a', 'a_tool'))?.toolName).toBe('a_tool');
    expect(fakes.a.listed).toBe(2);

    // One it does not know may be new: that is worth the wait, but not for ever.
    let missing: unknown = 'waiting';
    void catalog.find('a', 'new').then((found) => (missing = found));
    await jest.advanceTimersByTimeAsync(1000);
    expect(missing).toBe('waiting');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(missing).toBeUndefined();
  });

  it('looks again when the listing under way was asked for before the tool was there', async () => {
    let answer!: () => void;
    const { catalog, fakes } = setup({ a: { delayed: true, hold: new Promise((resolve) => (answer = resolve)) } });
    const listing = catalog.list();
    await jest.advanceTimersByTimeAsync(0);
    fakes.a.tools = ['new'];
    const found = catalog.find('a', 'new');
    await jest.advanceTimersByTimeAsync(0);
    fakes.a.hold = undefined;
    answer();
    await listing;
    expect((await found)?.toolName).toBe('new');
  });

  it('locates the tool that a name means among servers that fit it', async () => {
    const { catalog } = setup({ a: { tools: ['b/c', 'b/d'] }, 'a/b': { tools: ['d'] }, z: { error: new Error('down') } });
    expect(await catalog.locate('a/b/c', '/')).toEqual({ server: 'a', tool: 'b/c' });
    await expect(catalog.locate('a/b/d', '/')).rejects.toThrow("'a/b/d' may mean 'd' of server 'a/b' or 'b/d' of server 'a'");
    expect(await catalog.locate('a/b/none', '/')).toEqual({ server: 'a/b', tool: 'none' });
    expect(await catalog.locate('z/any', '/')).toEqual({ server: 'z', tool: 'any' });
  });

  it('locates a tool while another server that fits its name is down, or slow to list', async () => {
    const down = setup({ a: { tools: ['b/c'] }, 'a/b': { error: new Error('down') } });
    expect(await down.catalog.locate('a/b/c', '/')).toEqual({ server: 'a', tool: 'b/c' });

    const slow = setup({ a: { tools: ['b/c'] }, 'a/b': { hold: never() } });
    let place: unknown;
    void slow.catalog.locate('a/b/c', '/').then((found) => (place = found));
    await jest.advanceTimersByTimeAsync(1000);
    expect(place).toEqual({ server: 'a', tool: 'b/c' });
  });

  it('keeps the same array when a backend lists the same tools again', async () => {
    const { catalog } = setup({ a: {}, b: {} });
    const first = await catalog.list();
    jest.advanceTimersByTime(60_000);
    expect(await catalog.list()).toBe(first);
    catalog.invalidate();
    expect(await catalog.list()).toBe(first);
  });

  it('waits for a backend whose tools changed, and falls back on the old ones', async () => {
    const { timed, fakes } = setup({ a: {} });
    await timed();
    fakes.a.revision = 2;
    fakes.a.tools = ['newer'];
    expect((await timed()).names).toEqual(['newer']);

    fakes.a.revision = 3;
    fakes.a.hold = never();
    expect(await timed()).toEqual({ names: ['newer'], took: 5000 });
  });

  it('asks only the server a tool is on, and says when that one does not answer', async () => {
    const { catalog, fakes } = setup({ up: {}, hung: { hold: never() } });
    expect((await catalog.find('up', 'up_tool'))?.toolName).toBe('up_tool');
    expect(fakes.hung.listed).toBe(0);
    const missing = expect(catalog.find('hung', 'any')).rejects.toThrow(
      "Server 'hung' is unavailable: it has not answered yet"
    );
    await jest.advanceTimersByTimeAsync(5000);
    await missing;
  });

  it('tells listeners the tools soon after a sign of change, and less often while it finds nothing', async () => {
    const { signal, listen, fakes, watchers } = setup({ a: {}, b: {} });
    const seen: string[][] = [];
    let news = true;
    const stop = listen((tools) => {
      seen.push(tools.map((t) => t.toolName));
      return news;
    });
    listen(() => false);
    expect(watchers.size).toBe(1);

    fakes.a.revision = 2;
    signal();
    signal();
    await jest.advanceTimersByTimeAsync(249);
    expect(seen).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    expect(seen).toEqual([['a_tool', 'b_tool']]);

    // That first look listed both anew, which asks for one more; settle that.
    news = false;
    await jest.advanceTimersByTimeAsync(5000);
    seen.length = 0;
    for (let i = 0; i < 12; i++) {
      signal();
      await jest.advanceTimersByTimeAsync(30_000);
    }
    expect(seen).toHaveLength(12);
    signal();
    await jest.advanceTimersByTimeAsync(29_000);
    expect(seen).toHaveLength(12);
    await jest.advanceTimersByTimeAsync(1000);
    expect(seen).toHaveLength(13);

    signal();
    stop();
    catalogs.pop()?.();
    expect(watchers.size).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(seen).toHaveLength(13);
  });

  it('tells listeners of a late answer, but not of what a routine refresh found', async () => {
    let answer!: () => void;
    const hold = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { timed, names, listen, fakes } = setup({ up: {}, slow: { hold } });
    await timed();
    const seen: string[][] = [];
    listen((tools) => {
      seen.push(tools.map((t) => t.toolName));
      return true;
    });
    answer();
    await jest.advanceTimersByTimeAsync(300);
    expect(seen).toEqual([['up_tool', 'slow_tool']]);

    fakes.up.tools = ['up_tool at 10:42'];
    jest.advanceTimersByTime(1000);
    await names();
    await jest.advanceTimersByTimeAsync(1000);
    expect(await names()).toEqual(['up_tool at 10:42', 'slow_tool']);
    expect(seen).toHaveLength(1);
  });

  it('looks for a tool again when the configuration changed meanwhile', async () => {
    let answer!: () => void;
    const hold = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { catalog, fakes } = setup({ a: { hold } });
    const found = catalog.find('a', 'a_tool');
    await jest.advanceTimersByTimeAsync(0);
    catalog.invalidate();
    answer();
    await jest.advanceTimersByTimeAsync(0);
    expect((await found)?.toolName).toBe('a_tool');
    expect(fakes.a.listed).toBe(2);
  });

  it('asks again when the tools changed while they were being listed', async () => {
    let answer!: () => void;
    const { names, signal, listen, fakes, catalog } = setup({ a: {} });
    await names();
    const seen: string[][] = [];
    listen((tools) => {
      seen.push(tools.map((t) => t.toolName));
      return true;
    });

    // A search looks again; its answer was read before the tools change.
    fakes.a.hold = new Promise<void>((resolve) => {
      answer = resolve;
    });
    fakes.a.delayed = true;
    jest.advanceTimersByTime(1000);
    await names();
    fakes.a.tools = ['changed'];
    fakes.a.revision = 2;
    signal();
    await jest.advanceTimersByTimeAsync(300);
    fakes.a.hold = undefined;
    answer();
    await jest.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([['changed']]);
    expect((await catalog.list())[0].toolName).toBe('changed');
  });

  it('looks again for a listener that was shown tools that changed while they were listed', async () => {
    const { names, listen, fakes } = setup({ a: {}, b: {} });
    await names();
    const seen: string[][] = [];
    const listener: CatalogListener = (tools) => {
      seen.push(tools.map((t) => t.toolName));
      return true;
    };
    listen(listener)();
    await jest.advanceTimersByTimeAsync(1000);
    expect(seen).toEqual([]);

    fakes.a.revision = 2;
    fakes.a.tools = ['newer'];
    listen(listener);
    await jest.advanceTimersByTimeAsync(300);
    expect(seen).toEqual([['newer', 'b_tool']]);
  });

  it('looks again for a listener that was not shown a server which is back by now', async () => {
    const { names, listen, fakes } = setup({ a: {}, b: { error: new Error('connection lost') } });
    expect(await names()).toEqual(['a_tool']);
    fakes.b.error = undefined;
    fakes.b.revision = 2;

    const seen: string[][] = [];
    listen((tools) => {
      seen.push(tools.map((t) => t.toolName));
      return true;
    });
    await jest.advanceTimersByTimeAsync(300);
    expect(seen).toEqual([['a_tool', 'b_tool']]);
  });

  it('looks again when a backend answers too late for whoever waited', async () => {
    let answer!: () => void;
    const { signal, listen, fakes } = setup({ a: {} });
    const seen: string[][] = [];
    listen((tools) => {
      seen.push(tools.map((t) => t.toolName));
      return true;
    });
    signal();
    await jest.advanceTimersByTimeAsync(1000);
    seen.length = 0;

    fakes.a.revision = 2;
    fakes.a.tools = ['newer'];
    fakes.a.hold = new Promise<void>((resolve) => {
      answer = resolve;
    });
    signal();
    await jest.advanceTimersByTimeAsync(6000);
    expect(seen).toEqual([['a_tool']]);
    fakes.a.hold = undefined;
    answer();
    await jest.advanceTimersByTimeAsync(1000);
    expect(seen).toEqual([['a_tool'], ['newer']]);
  });

  it('looks soon again after a quiet minute', async () => {
    const { signal, listen } = setup({ a: {} });
    let looks = 0;
    listen(() => {
      looks++;
      return false;
    });
    for (let i = 0; i < 9; i++) {
      signal();
      await jest.advanceTimersByTimeAsync(30_000);
    }
    await jest.advanceTimersByTimeAsync(61_000);
    looks = 0;
    signal();
    await jest.advanceTimersByTimeAsync(250);
    expect(looks).toBe(1);
  });

  it('logs a look for changes that fails', async () => {
    const { signal, listen, backends } = setup({ a: {} });
    listen(() => true);
    backends.waitForCatalogReady.mockRejectedValueOnce(new Error('apply failed'));
    signal();
    await jest.advanceTimersByTimeAsync(300);
    expect(logger.warn).toHaveBeenCalledWith(expect.anything(), 'Could not look for changed tools');
  });
});
