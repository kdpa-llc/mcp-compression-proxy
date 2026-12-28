import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CreateMessageRequestSchema,
  ToolListChangedNotificationSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Logger } from 'pino';
import type { ConfigResult } from '../../src/config/loader.js';
import { PayloadStore } from '../../src/cli/payload-interceptor.js';
import { ToolCatalog } from '../../src/mcp/tool-catalog.js';
import type { LocalModel } from '../../src/models/local-model.js';
import { ProxySession } from '../../src/proxy/session.js';
import { lastGoodConfig } from '../../src/proxy/view.js';
import { CompressionCache } from '../../src/services/compression-cache.js';
import type { CompressionPersistence } from '../../src/services/compression-persistence.js';
import { fakeBackends, tool, type FakeResponder } from '../helpers/fake-backends.js';

const P = 'mcp-compression-proxy__';

function makeLogger(): Logger {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;
}

function textOf(result: unknown): string {
  return ((result as CallToolResult).content ?? [])
    .map((item) => (item.type === 'text' ? item.text : ''))
    .join('\n');
}

const SERVERS: Record<string, Tool[]> = {
  fs: [
    tool('read_file', 'Read the complete contents of one file from disk.'),
    tool('write_file', 'Write a file to disk.', { title: 'Write', annotations: { destructiveHint: true } }),
  ],
  web: [tool('fetch', 'Fetch a URL.')],
};

interface StartOptions {
  servers?: Record<string, Tool[]>;
  config?: Partial<NonNullable<ConfigResult>>;
  exclude?: string[];
  respond?: FakeResponder;
  pageSize?: number;
  sampling?: (prompt: string) => string;
  model?: LocalModel;
  persistence?: Partial<Record<'load' | 'save' | 'clear', () => unknown>>;
  /** The client has no configuration at all. */
  noConfig?: boolean;
}

const diskFull = () => {
  throw new Error('disk full');
};

describe('ProxySession', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function start(options: StartOptions = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-session-'));
    const logger = makeLogger();
    const persistence = {
      load: jest.fn(async () => new Map()),
      save: jest.fn((entries: unknown) => entries),
      clear: jest.fn(async () => undefined),
      getCacheFilePath: () => join(dir, 'cache.json'),
      ...options.persistence,
    } as unknown as CompressionPersistence;
    const cache = new CompressionCache(logger, persistence);
    const payloads = new PayloadStore({ directory: join(dir, 'payloads') });
    const backends = fakeBackends(options.servers ?? SERVERS, {
      exclude: options.exclude,
      respond: options.respond,
    });
    let config: ConfigResult = options.noConfig
      ? null
      : {
          servers: [],
          excludePatterns: options.exclude ?? [],
          noCompressPatterns: [],
          ...options.config,
        };
    const catalog = new ToolCatalog(backends, logger, { ttlMs: 0 });
    const session = new ProxySession(
      { config: () => config, backends, catalog, cwd: dir },
      {
        logger,
        payloadStore: payloads,
        compressionCache: cache,
        models: { get: () => options.model },
        usageLogFile: join(dir, 'usage.jsonl'),
      },
      { toolsPageSize: options.pageSize }
    );

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'test', version: '1.0.0' },
      { capabilities: options.sampling ? { sampling: {} } : {} }
    );
    if (options.sampling) {
      const reply = options.sampling;
      client.setRequestHandler(CreateMessageRequestSchema, async (request) => ({
        role: 'assistant',
        model: 'test-model',
        content: {
          type: 'text',
          text: reply(JSON.stringify(request.params.messages)),
        },
      }));
    }
    await session.connect(serverSide);
    await client.connect(clientSide);

    cleanups.push(async () => {
      await client.close();
      await session.close();
      payloads.destroy();
      rmSync(dir, { recursive: true, force: true });
    });

    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
    const setConfig = (next: Partial<NonNullable<ConfigResult>>) => {
      config = { ...(config as NonNullable<ConfigResult>), ...next };
    };
    return { client, session, cache, payloads, backends, dir, persistence, logger, call, setConfig, catalog };
  }

  describe('announcing changed tools', () => {
    async function watching(options: StartOptions = {}) {
      const servers: Record<string, Tool[]> = {
        docs: [tool('read', 'Read.')],
        web: [tool('open', 'Open.')],
      };
      const started = await start({ servers, ...options });
      let look: (() => void) | undefined;
      let revision = 0;
      Object.assign(started.backends, {
        getToolsRevision: () => revision,
        onToolsChanged: (listener: () => void) => {
          look = listener;
          return () => {
            look = undefined;
          };
        },
      });
      const down = new Set<string>();
      const { withClient } = started.backends;
      started.backends.withClient = (server, operation) =>
        down.has(server) ? Promise.reject(new Error('down')) : withClient(server, operation);
      let announced = 0;
      started.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        announced += 1;
      });
      /** Signal a change, let the session look, and count what it announced. */
      const signal = async () => {
        const before = announced;
        const looked = new Promise<void>((resolve) => {
          const stop = started.catalog.onChange(() => {
            stop();
            resolve();
            return true; // keeps the next look as quick as this one
          });
        });
        revision += 1;
        look?.();
        await looked;
        await started.client.ping();
        return announced - before;
      };
      return { ...started, servers, down, signal, watched: () => look !== undefined };
    }

    it('asks for a new listing when the tools differ from what the client was shown', async () => {
      const { client, servers, signal, watched } = await watching();
      expect(watched()).toBe(false);
      await client.listTools();
      expect(watched()).toBe(true);
      expect(await signal()).toBe(0);

      servers.docs = [tool('read', 'Read a file.')];
      expect(await signal()).toBe(1);
      // Announced once; whether to list again is the client's business.
      expect(await signal()).toBe(0);
      servers.extra = [tool('new', 'New.')];
      expect(await signal()).toBe(1);
      delete servers.extra;
      expect(await signal()).toBe(1);
      // The shape of results is not part of the listing.
      servers.docs = [tool('read', 'Read a file.', { outputSchema: { type: 'object' } })];
      expect(await signal()).toBe(0);
    });

    it('does not take the tools of a server out of reach for gone', async () => {
      const { client, down, servers, signal } = await watching();
      await client.listTools();
      down.add('web');
      expect(await signal()).toBe(0);
      down.delete('web');
      expect(await signal()).toBe(0);

      // Missing from what the client was shown: news once it is back.
      down.add('web');
      await client.listTools();
      expect(await signal()).toBe(0);
      down.delete('web');
      expect(await signal()).toBe(1);
      delete servers.web;
      expect(await signal()).toBe(1);
    });

    it('goes by what this client lists: its exposure, pinned tools and display settings', async () => {
      const { client, servers, setConfig, signal } = await watching({
        config: { toolExposure: 'lazy', pinnedTools: ['docs__*'] },
      });
      await client.listTools();
      servers.web = [tool('open', 'Open a page.')];
      expect(await signal()).toBe(0);
      servers.docs = [tool('read', 'Read a file.')];
      expect(await signal()).toBe(1);
      setConfig({ pinnedTools: undefined });
      expect(await signal()).toBe(1);
      setConfig({ toolExposure: 'full' });
      expect(await signal()).toBe(1);
      setConfig({ noCompressPatterns: ['docs__*'] });
      expect(await signal()).toBe(1);
      setConfig({ compressionFallbackBehavior: 'blank' });
      expect(await signal()).toBe(1);
      setConfig({ search: { limit: 3 } });
      expect(await signal()).toBe(0);
    });

    it('lists every tool in auto exposure while the catalog is small, and gives that up only once', async () => {
      const { client, servers, signal } = await watching({
        config: { toolExposure: 'auto', pinnedTools: ['docs__*'] },
      });
      const names = async () => (await client.listTools()).tools.map((entry) => entry.name);
      const discovery = [`${P}search_tools`, `${P}get_tool`, `${P}call_tool`, 'docs__read'];
      // Of the proxy's own, only the tool the others are reached through.
      expect(await names()).toEqual([`${P}call_tool`, 'docs__read', 'web__open']);

      // Longer than it may start with, but not by enough to change the list for.
      servers.web = [tool('open', 'x'.repeat(4500))];
      expect(await signal()).toBe(1);
      expect(await names()).toEqual([`${P}call_tool`, 'docs__read', 'web__open']);

      // A good deal longer: what lazy exposure lists.
      servers.more = [tool('big', 'x'.repeat(2000))];
      expect(await signal()).toBe(1);
      expect(await names()).toEqual(discovery);

      // And never back, or a client would rebuild its prompt each time.
      delete servers.more;
      servers.web = [tool('open', 'Open.')];
      expect(await signal()).toBe(0);
      expect(await names()).toEqual(discovery);
    });

    it('starts auto exposure with the discovery tools over a large catalog, not counting pinned tools', async () => {
      const servers = { docs: [tool('read', 'x'.repeat(5000))], web: [tool('open', 'Open.')] };
      const large = await start({ servers, config: { toolExposure: 'auto' } });
      expect((await large.client.listTools()).tools.map((entry) => entry.name)).toEqual([
        `${P}search_tools`,
        `${P}get_tool`,
        `${P}call_tool`,
      ]);

      // A pinned tool is listed either way, so it does not weigh on the choice.
      const pinned = await start({ servers, config: { toolExposure: 'auto', pinnedTools: ['docs__read'] } });
      expect((await pinned.client.listTools()).tools.map((entry) => entry.name)).toEqual([
        `${P}call_tool`,
        'docs__read',
        'web__open',
      ]);
    });

    it('does not start watching for a client that left while its first listing was made', async () => {
      const { client, session, backends, watched } = await watching();
      const { withClient } = backends;
      backends.withClient = async (server, operation) => {
        await session.close();
        return withClient(server, operation);
      };
      await expect(client.listTools()).rejects.toThrow();
      await session.answered(1000);
      expect(watched()).toBe(false);
    });

    it('takes over from a lost session, with news only if the tools are not those that one showed', async () => {
      const lost = await watching();
      let shown = new Map<string, string>();
      lost.session.onShown = (tools) => (shown = tools);
      await lost.client.listTools();
      lost.servers.docs = [tool('read', 'Read a file.')];
      expect(await lost.signal()).toBe(1);
      expect([...shown.keys()].sort()).toEqual(['', 'docs', 'web']);

      for (const [docs, news] of [['Read a file.', 0], ['Read.', 1]] as const) {
        const { session, servers, signal, watched } = await watching();
        servers.docs = [tool('read', docs)];
        const announce = jest.spyOn(session.server, 'sendToolListChanged');
        await session.resume(shown);
        expect(announce).toHaveBeenCalledTimes(news);
        expect(watched()).toBe(true);
        expect(await signal()).toBe(0);
        servers.docs = [];
        expect(await signal()).toBe(1);
      }
    });

    it('keeps to what auto exposure had chosen in a lost session', async () => {
      const open = (chars: number) => [tool('open', 'x'.repeat(chars))];
      for (const { first, then, listed } of [
        // Grown by too little to change the list for.
        { first: 10, then: 4500, listed: ['call_tool', 'docs__read', 'web__open'] },
        // Small enough by now, but a list that was given up stays so.
        { first: 9000, then: 10, listed: ['search_tools', 'get_tool', 'call_tool'] },
      ]) {
        const lost = await watching({ config: { toolExposure: 'auto' } });
        let shown = new Map<string, string>();
        lost.session.onShown = (tools) => (shown = tools);
        lost.servers.web = open(first);
        await lost.client.listTools();
        lost.servers.web = open(then);
        await lost.signal();

        const { client, session, servers } = await watching({ config: { toolExposure: 'auto' } });
        servers.web = open(then);
        const announce = jest.spyOn(session.server, 'sendToolListChanged');
        await session.resume(shown);
        expect(announce).not.toHaveBeenCalled();
        const { tools } = await client.listTools();
        expect(tools.map(({ name }) => name.replace(P, ''))).toEqual(listed);
      }
    });

    it('survives a client that has gone', async () => {
      const { client, session, servers, signal, logger } = await watching();
      await client.listTools();
      jest.spyOn(session.server, 'sendToolListChanged').mockRejectedValueOnce(new Error('Not connected'));
      servers.docs = [];
      expect(await signal()).toBe(0);
      expect(logger.debug).toHaveBeenCalledWith(expect.anything(), 'Could not announce changed tools');
    });
  });

  describe('native search limits', () => {
    const searchServers = {
      fixture: Array.from({ length: 20 }, (_, index) =>
        tool(`match_${index}`, 'A matching fixture tool.')
      ),
    };

    it('uses the configured default and preserves explicit per-call limits', async () => {
      const { call } = await start({
        servers: searchServers,
        config: { toolExposure: 'lazy', search: { limit: 3 } },
      });
      const defaults = JSON.parse(textOf(await call(`${P}search_tools`, { query: 'match' })));
      expect(defaults).toMatchObject({ shown: 3, total: 20 });
      expect(defaults.tools).toHaveLength(3);

      const explicit = JSON.parse(textOf(await call(`${P}search_tools`, { query: 'match', limit: 1 })));
      expect(explicit).toMatchObject({ shown: 1, total: 20 });
      expect(explicit.tools).toHaveLength(1);
    });

    it('reads refreshed client configuration and keeps sessions independent', async () => {
      const first = await start({ servers: searchServers, config: { search: { limit: 3 } } });
      const second = await start({ servers: searchServers, config: { search: { limit: 18 } } });
      const search = async (call: typeof first.call) =>
        JSON.parse(textOf(await call(`${P}search_tools`, { query: 'match' })));

      expect(await search(first.call)).toMatchObject({ shown: 3, total: 20 });
      expect(await search(second.call)).toMatchObject({ shown: 18, total: 20 });
      first.setConfig({ search: { limit: 2 } });
      expect(await search(first.call)).toMatchObject({ shown: 2, total: 20 });
      expect(await search(second.call)).toMatchObject({ shown: 18, total: 20 });
      first.setConfig({ search: undefined });
      expect(await search(first.call)).toMatchObject({ shown: 15, total: 20 });
    });

    it('names servers it could not search', async () => {
      const { call, backends } = await start({ servers: { ...searchServers, github: [] } });
      const { withClient } = backends;
      backends.withClient = (server, operation) =>
        server === 'github'
          ? Promise.reject(new Error('connect ECONNREFUSED'))
          : withClient(server, operation);
      const found = JSON.parse(textOf(await call(`${P}search_tools`, { query: 'match' })));
      expect(found.unavailable).toEqual([{ server: 'github', error: 'connect ECONNREFUSED' }]);
    });

    it('keeps the default of 15 when the client has no configuration', async () => {
      const { call } = await start({ servers: searchServers, noConfig: true });
      const found = JSON.parse(textOf(await call(`${P}search_tools`, { query: 'match' })));
      expect(found).toMatchObject({ shown: 15, total: 20 });
      expect(found.tools).toHaveLength(15);
    });

    it('preserves configured fractional limits and invalid per-call fallback', async () => {
      const { call } = await start({ servers: searchServers, config: { search: { limit: 2.5 } } });
      const found = JSON.parse(textOf(await call(`${P}search_tools`, { query: 'match', limit: 0 })));
      expect(found).toMatchObject({ shown: 2, total: 20 });
      expect(found.tools).toHaveLength(2);
    });
  });

  describe('tools/list', () => {
    it('lists management, wrapper and backend tools with compressed descriptions and metadata', async () => {
      const { client, cache } = await start();
      cache.saveCompressed('fs', 'read_file', 'Read one file.', 'Read the complete contents of one file from disk.', {
        parameters: { path: 'File to read' },
      });

      const { tools } = await client.listTools();
      const byName = new Map(tools.map((entry) => [entry.name, entry]));

      expect(byName.get(`${P}get_uncompressed_tools`)?.description).toContain('1/3');
      expect(byName.has(`${P}call_tool`)).toBe(true);
      expect(byName.get('fs__read_file')?.description).toBe('Read one file.');
      expect(
        (byName.get('fs__read_file')?.inputSchema.properties as Record<string, { description: string }>).path
          .description
      ).toBe('File to read');
      expect(byName.get('fs__write_file')).toMatchObject({
        description: 'Write a file to disk.',
        title: 'Write',
        annotations: { destructiveHint: true },
      });
    });

    it("applies this client's noCompress patterns and blank fallback", async () => {
      const { client, cache } = await start({
        config: { noCompressPatterns: ['fs__read_*'], compressionFallbackBehavior: 'blank' },
      });
      cache.saveCompressed('fs', 'read_file', 'Read one file.', 'Read the complete contents of one file from disk.');

      const { tools } = await client.listTools();
      const byName = new Map(tools.map((entry) => [entry.name, entry.description]));
      expect(byName.get('fs__read_file')).toBe('Read the complete contents of one file from disk.');
      expect(byName.get('web__fetch')).toBe('');
    });

    it('hides excluded backend and management tools', async () => {
      const { client } = await start({ exclude: ['fs__write_*', `${P}stats`] });
      const names = (await client.listTools()).tools.map((entry) => entry.name);
      expect(names).not.toContain('fs__write_file');
      expect(names).not.toContain(`${P}stats`);
      expect(names).toContain('fs__read_file');
    });

    it('lists only discovery tools and pinned tools in lazy exposure', async () => {
      const { client } = await start({ config: { toolExposure: 'lazy', pinnedTools: ['web__*'] } });
      const names = (await client.listTools()).tools.map((entry) => entry.name);
      // Nothing else of the proxy's own: every definition listed is paid for in every session.
      expect(names).toEqual([`${P}search_tools`, `${P}get_tool`, `${P}call_tool`, 'web__fetch']);
      expect(names).not.toContain('fs__read_file');
      expect(names).not.toContain(`${P}get_uncompressed_tools`);
    });

    it('pages with cursors and refuses a cursor it did not issue', async () => {
      const { client } = await start({ pageSize: 5 });
      const first = await client.listTools();
      expect(first.tools).toHaveLength(5);
      expect(first.nextCursor).toBe('5');

      const seen = [...first.tools];
      let cursor = first.nextCursor;
      while (cursor) {
        const page = await client.listTools({ cursor });
        seen.push(...page.tools);
        cursor = page.nextCursor;
      }
      expect(new Set(seen.map((entry) => entry.name)).size).toBe(seen.length);
      expect(seen.map((entry) => entry.name)).toContain('web__fetch');

      const invalid = await client.listTools({ cursor: 'nope' });
      expect(invalid.tools).toEqual([]);
      expect(invalid._meta).toEqual({ error: 'Invalid cursor: nope' });
    });
  });

  describe('tool calls', () => {
    it('calls a backend tool and splits its name on the first separator only', async () => {
      const { call, backends } = await start({ servers: { fs: [tool('a__b', 'x')] } });
      expect(textOf(await call('fs__a__b', { path: '/tmp' }))).toBe('ran fs/a__b');
      expect(backends.calls).toEqual([{ server: 'fs', tool: 'a__b', args: { path: '/tmp' } }]);
    });

    it('calls the tools of a server that has the separator in its name', async () => {
      const { call, backends } = await start({
        servers: { my: [tool('srv__both', 'x')], my__srv: [tool('read', 'x'), tool('both', 'x')] },
      });
      expect(textOf(await call('my__srv__read', {}))).toBe('ran my__srv/read');
      const both = await call('my__srv__both', {});
      expect(both.isError).toBe(true);
      expect(textOf(both)).toContain('Rename one of the servers');
      expect(backends.calls).toHaveLength(1);
    });

    it('gives the beginning of a large result, its size and the call for the rest, in both forms', async () => {
      const big = Array.from({ length: 40 }, (_, line) => `line ${line}`).join('\n');
      const { call, payloads } = await start({
        config: { cli: { payloadThreshold: 50 } },
        respond: () => ({ content: [{ type: 'text', text: big }] }),
      });
      const result = await call('web__fetch', {});
      const { payload } = result.structuredContent as {
        payload: { id: string; next: { tool: string; arguments: Record<string, unknown> } };
      };
      const { id, next } = payload;

      // A client shows its model one of the two, so neither is a bare pointer.
      expect(payload).toEqual({
        id,
        chars: big.length,
        shown: 10,
        start: big.slice(0, 10),
        next: { tool: `${P}read_output`, arguments: { id, offset: 10 } },
      });
      expect(textOf(result)).toBe(
        `${big.slice(0, 10)}\n[10 of ${big.length} chars shown. Rest: ${P}read_output {"id":"${id}","offset":10}]`
      );
      expect(payloads.read(id, { all: true }).content).toBe(big);

      // The call it names returns the rest as it is, and says that this is the end.
      const rest = textOf(await call(next.tool, next.arguments));
      expect(rest).toBe(`${big.slice(10)}\n[10-${big.length} of ${big.length} chars]`);
    });

    it('returns an answer whole up to the limit, or when its tool is read in full', async () => {
      const items = { items: Array.from({ length: 40 }, (_, id) => ({ id, title: `t${id}` })) };
      let answer = 'x'.repeat(50);
      let repeated: { result: string } | undefined;
      const { call, setConfig } = await start({
        config: { cli: { payloadThreshold: 50 } },
        respond: () => ({
          content: [{ type: 'text', text: answer }],
          ...(repeated ? { structuredContent: repeated } : {}),
        }),
      });
      const near = await call('web__fetch');
      expect(textOf(near)).toBe(answer);
      expect(near).not.toHaveProperty('structuredContent');
      answer += 'x';
      expect((await call('web__fetch')).structuredContent).toMatchObject({ payload: { chars: 51, shown: 10 } });

      // The same text as structured content is no longer, though JSON writes it so.
      answer = 'a "b"\n'.repeat(8);
      repeated = { result: answer };
      expect(JSON.stringify(repeated).length).toBeGreaterThan(50);
      expect(await call('web__fetch')).toMatchObject({
        content: [{ type: 'text', text: answer }],
        structuredContent: repeated,
      });
      repeated = undefined;

      answer = JSON.stringify(items);
      expect((await call('web__fetch')).structuredContent).toHaveProperty('payload');
      setConfig({ wholeOutputTools: ['web__*'] });
      expect(textOf(await call('web__fetch'))).toBe(answer);
      expect(textOf(await call(`${P}call_tool`, { server: 'web', tool: 'fetch' }))).toBe(answer);
      const steps = [{ id: 'a', server: 'web', tool: 'fetch' }];
      const [step] = JSON.parse(textOf(await call(`${P}run_script`, { steps }))).steps;
      expect(step).toEqual({ id: 'a', server: 'web', tool: 'fetch', output: answer });

      // Only those tools, and what they return can still be shaped.
      expect((await call('fs__read_file')).structuredContent).toHaveProperty('payload');
      const shaped = JSON.parse(
        textOf(await call(`${P}call_tool`, { server: 'web', tool: 'fetch', where: 't7', limit: 1 }))
      );
      expect(shaped).toMatchObject({ data: [{ id: 7, title: 't7' }], source: { chars: answer.length } });
    });

    it('returns an answer whole when it cannot be stored, not as a call that failed', async () => {
      const answer = 'x'.repeat(200);
      const { call, payloads, logger } = await start({
        config: { cli: { payloadThreshold: 50 } },
        respond: () => ({ content: [{ type: 'text', text: answer }] }),
      });
      const full = new Error('ENOSPC: no space left on device');
      jest.spyOn(payloads, 'capture').mockImplementation(() => {
        throw full;
      });
      const result = await call('web__fetch');
      expect(result.isError).toBeUndefined();
      expect(textOf(result)).toBe(answer);
      expect(logger.warn).toHaveBeenCalledWith(
        { serverName: 'web', toolName: 'fetch', error: full },
        'Could not store a large answer'
      );
    });

    it("reaches the proxy's own tools through call_tool where they are not listed", async () => {
      const big = 'word '.repeat(60);
      const own = 'mcp-compression-proxy';
      const { call } = await start({
        config: { toolExposure: 'lazy', cli: { payloadThreshold: 50 } },
        exclude: [`${P}stats`],
        respond: () => ({ content: [{ type: 'text', text: big }] }),
      });
      const result = await call(`${P}call_tool`, { server: 'web', tool: 'fetch' });
      const { payload } = result.structuredContent as {
        payload: { id: string; next: { tool: string; arguments: Record<string, unknown> } };
      };
      // read_output is not listed here, so the rest is asked of the tool that is.
      const read = { server: own, tool: 'read_output', arguments: { id: payload.id, offset: 10 } };
      expect(payload.next).toEqual({ tool: `${P}call_tool`, arguments: read });
      expect(textOf(result)).toBe(
        `${big.slice(0, 10)}\n[10 of 300 chars shown. Rest: ${P}call_tool ${JSON.stringify(read)}]`
      );
      expect(textOf(await call(payload.next.tool, payload.next.arguments))).toBe(
        `${big.slice(10)}\n[10-300 of 300 chars]`
      );

      // The others are listed and described on request, less any that are excluded.
      const listed = JSON.parse(textOf(await call(`${P}get_tool`, { server: own })));
      const names = listed.tools.map((entry: { tool: string }) => entry.tool);
      expect(names).toEqual(
        expect.arrayContaining(['run_script', 'find_output', 'shape_output', 'suggest_tool', 'expand_tool'])
      );
      expect(names).toHaveLength(19);
      expect(names).not.toContain('stats');
      const described = JSON.parse(textOf(await call(`${P}get_tool`, { server: own, tool: 'find_output' })));
      expect(described.inputSchema.required).toEqual(['id', 'query']);

      const found = await call(`${P}call_tool`, {
        server: own,
        tool: `${P}find_output`,
        arguments: { id: payload.id, query: 'word', maxMatches: 1 },
        want: { totalChars: 'integer', truncated: 'boolean' },
      });
      expect(JSON.parse(textOf(found)).data).toEqual({ totalChars: 300, truncated: true });
      expect((await call(`${P}call_tool`, { server: own, tool: 'stats' })).isError).toBe(true);
      // A name that worked before still does, listed or not.
      expect(textOf(await call(`${P}read_output`, { id: payload.id, length: 4 }))).toMatch(/^word\n\[0-4 of 300/);
    });

    it('reports failures, excluded tools and malformed names as tool errors', async () => {
      const { call } = await start({
        exclude: ['fs__write_file'],
        respond: () => {
          throw new Error('backend down');
        },
      });
      const failed = await call('web__fetch');
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toBe('Error calling tool: backend down');

      expect(textOf(await call('fs__write_file'))).toContain('excluded');
      const malformed = await call('no-separator');
      expect(malformed.isError).toBe(true);
      expect(textOf(malformed)).toContain('Invalid tool name format');
    });

    it('routes the wrapper tools', async () => {
      const { call } = await start();
      const found = JSON.parse(textOf(await call(`${P}search_tools`, { query: 'fetch url' })));
      expect(found.tools[0]).toMatchObject({ server: 'web', tool: 'fetch' });
    });
  });

  describe('expanded-tool sessions', () => {
    it('creates, expands, collapses, switches and deletes sessions', async () => {
      const { client, call, cache } = await start();
      cache.saveCompressed('fs', 'read_file', 'Read one file.', 'Read the complete contents of one file from disk.');

      expect((await call(`${P}expand_tool`, { serverName: 'fs', toolName: 'read_file' })).isError).toBe(true);
      expect((await call(`${P}collapse_tool`, { serverName: 'fs', toolName: 'read_file' })).isError).toBe(true);

      const created = textOf(await call(`${P}create_session`));
      const sessionId = /Session created: (\S+)/.exec(created)?.[1] as string;
      expect(sessionId).toBeDefined();

      expect((await call(`${P}expand_tool`, { serverName: 'web', toolName: 'fetch' })).isError).toBe(true);
      expect(textOf(await call(`${P}expand_tool`, { serverName: 'fs', toolName: 'read_file' }))).toContain(
        'Compressed: Read one file.'
      );
      const listed = (await client.listTools()).tools.find((entry) => entry.name === 'fs__read_file');
      expect(listed?.description).toBe('Read the complete contents of one file from disk.');

      expect(textOf(await call(`${P}collapse_tool`, { serverName: 'fs', toolName: 'read_file' }))).toContain(
        'collapsed'
      );
      expect((await call(`${P}set_session`, { sessionId: 'missing' })).isError).toBe(true);
      expect(textOf(await call(`${P}set_session`, { sessionId }))).toContain(sessionId);
      expect(textOf(await call(`${P}delete_session`, { sessionId }))).toContain('deleted successfully');
      expect(textOf(await call(`${P}delete_session`, { sessionId }))).toContain('not found');
      expect((await call(`${P}expand_tool`, { serverName: 'fs', toolName: 'read_file' })).isError).toBe(true);
    });
  });

  describe('compression workflow', () => {
    it('hands out uncompressed tools as text or in a file relative to the client', async () => {
      const { call, dir } = await start();
      const listed = textOf(await call(`${P}get_uncompressed_tools`, { limit: 1 }));
      expect(listed).toContain('Found 3 tools');
      expect(listed).toContain('Remaining uncached tools: 2');
      expect(listed).toContain('get the next batch');

      const written = textOf(await call(`${P}get_uncompressed_tools`, { outputFile: 'todo.json' }));
      expect(written).toContain(join(dir, 'todo.json'));
      expect(JSON.parse(readFileSync(join(dir, 'todo.json'), 'utf-8'))).toHaveLength(3);

      const failed = await call(`${P}get_uncompressed_tools`, { outputFile: 'missing/dir/todo.json' });
      expect(failed.isError).toBe(true);
    });

    it('caches compressions from arguments or a file, and validates the input', async () => {
      const { call, dir, cache, persistence } = await start();
      const entry = { serverName: 'fs', toolName: 'read_file', description: 'Read one file.' };

      const cached = textOf(await call(`${P}cache_compressed_tools`, { descriptions: [entry] }));
      expect(cached).toContain('Coverage: 0/3 (0%) → 1/3');
      expect(cache.getEntry('fs', 'read_file')?.original).toBe('Read the complete contents of one file from disk.');
      expect(persistence.save).toHaveBeenCalled();

      writeFileSync(
        join(dir, 'done.json'),
        JSON.stringify([
          { serverName: 'fs', toolName: 'write_file', description: 'Write a file.' },
          { serverName: 'web', toolName: 'fetch', description: 'Fetch.' },
        ])
      );
      expect(textOf(await call(`${P}cache_compressed_tools`, { inputFile: 'done.json' }))).toContain(
        'All tools have been compressed'
      );

      writeFileSync(join(dir, 'object.json'), '{}');
      const errors = await Promise.all([
        call(`${P}cache_compressed_tools`, { descriptions: [entry], inputFile: 'done.json' }),
        call(`${P}cache_compressed_tools`, {}),
        call(`${P}cache_compressed_tools`, { inputFile: 'object.json' }),
        call(`${P}cache_compressed_tools`, { inputFile: 'absent.json' }),
        call(`${P}cache_compressed_tools`, { descriptions: Array(101).fill(entry) }),
      ]);
      expect(errors.map((result) => result.isError)).toEqual([true, true, true, true, true]);
    });

    it('is not done while a description has changed since it was compressed', async () => {
      const { call, cache } = await start({ sampling: () => 'no json here' });
      cache.saveCompressed('fs', 'read_file', 'Read.', 'What it said before.');
      const cached = textOf(
        await call(`${P}cache_compressed_tools`, {
          descriptions: [
            { serverName: 'fs', toolName: 'write_file', description: 'Write a file.' },
            { serverName: 'web', toolName: 'fetch', description: 'Fetch.' },
          ],
        })
      );
      expect(cached).toContain('Remaining tools to compress: 1\n');
      expect(cached).not.toContain('All tools have been compressed');
      expect(textOf(await call(`${P}compress_via_sampling`, {}))).toContain('Remaining: 1.');

      await call(`${P}create_session`);
      const expanded = textOf(await call(`${P}expand_tool`, { serverName: 'fs', toolName: 'read_file' }));
      expect(expanded).toContain('Original: Read the complete contents of one file from disk.\nCompressed: Read.');
    });

    it('keeps going when the cache cannot be saved', async () => {
      const { call } = await start({ persistence: { save: diskFull } });
      const result = await call(`${P}cache_compressed_tools`, {
        descriptions: [{ serverName: 'fs', toolName: 'read_file', description: 'Read.' }],
      });
      expect(result.isError).toBeUndefined();
    });

    it('invalidates one compression, and reports a failed save', async () => {
      const { call, cache } = await start();
      expect(textOf(await call(`${P}invalidate_tool_cache`, { serverName: 'fs', toolName: 'read_file' }))).toContain(
        'Nothing to invalidate'
      );
      cache.saveCompressed('fs', 'read_file', 'Read.', 'x');
      expect(textOf(await call(`${P}invalidate_tool_cache`, { serverName: 'fs', toolName: 'read_file' }))).toContain(
        'offered again'
      );

      const failing = await start({ persistence: { save: diskFull } });
      failing.cache.saveCompressed('fs', 'read_file', 'Read.', 'x');
      const result = await failing.call(`${P}invalidate_tool_cache`, { serverName: 'fs', toolName: 'read_file' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('disk full');
    });

    it('drops and expands what a tool shows from another server name', async () => {
      const { call, cache } = await start();
      const original = 'Read the complete contents of one file from disk.';
      cache.saveCompressed('files', 'read_file', 'Read one file.', original);
      await call(`${P}create_session`);
      const readFile = { serverName: 'fs', toolName: 'read_file' };
      expect(textOf(await call(`${P}expand_tool`, readFile))).toContain(`Original: ${original}\nCompressed: Read one file.`);

      expect(textOf(await call(`${P}invalidate_tool_cache`, readFile))).toContain('offered again');
      expect(cache.getAllCached()).toEqual([]);
      expect(textOf(await call(`${P}expand_tool`, readFile))).toContain('No compressed description found');
    });

    it('expands a tool whose server is out of reach to the description it was compressed from', async () => {
      const { call, cache, backends } = await start();
      cache.saveCompressed('fs', 'read_file', 'Read.', 'Read a file, as it was.');
      await call(`${P}create_session`);
      backends.withClient = async () => Promise.reject(new Error('gone'));
      expect(textOf(await call(`${P}expand_tool`, { serverName: 'fs', toolName: 'read_file' }))).toContain(
        'Original: Read a file, as it was.\nCompressed: Read.'
      );
    });

    it('says nothing of an excluded tool that another client had compressed', async () => {
      const { call, cache } = await start({ exclude: ['fs__write_*'] });
      cache.saveCompressed('fs', 'write_file', 'Write a file.', 'The secret way to write.');
      await call(`${P}create_session`);
      const shown = await call(`${P}expand_tool`, { serverName: 'fs', toolName: 'write_file' });
      expect(shown.isError).toBe(true);
      expect(textOf(shown)).toBe('Error: No compressed description found for fs:write_file');
    });

    it('clears the cache, and reports a failure to', async () => {
      const { call } = await start();
      expect(textOf(await call(`${P}clear_compressed_tools_cache`))).toContain('Successfully cleared');

      const failing = await start({ persistence: { clear: async () => Promise.reject(new Error('locked')) } });
      const result = await failing.call(`${P}clear_compressed_tools_cache`);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('locked');
    });

    it("compresses through the client's own model when it supports sampling", async () => {
      const { call, cache } = await start({
        sampling: () =>
          JSON.stringify([
            { serverName: 'fs', toolName: 'read_file', description: 'Read one file.' },
            { serverName: 'fs', toolName: 'write_file', description: 'Write a file.' },
            { serverName: 'web', toolName: 'fetch', description: 'Fetch a URL.' },
          ]),
      });
      const result = textOf(await call(`${P}compress_via_sampling`, {}));
      expect(result).toContain("using this client's LLM");
      expect(result).toContain('All tools have been compressed');
      expect(cache.getCompressedDescription('fs', 'read_file')).toBe('Read one file.');

      expect(textOf(await call(`${P}compress_via_sampling`, {}))).toContain('Nothing to compress');
    });

    it('reports batches the model could not compress', async () => {
      const { call } = await start({ sampling: () => 'no json here' });
      const result = textOf(await call(`${P}compress_via_sampling`, { limit: 1 }));
      expect(result).toContain('1 of 1 sampling batches produced no usable result');
      expect(result).toContain('Remaining: 3');
    });

    it('explains the alternatives when there is no sampling and no compressor', async () => {
      const { call } = await start();
      const result = await call(`${P}compress_via_sampling`, {});
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('no "compressor" endpoint');
    });

    it('uses the configured compressor when the client cannot sample', async () => {
      const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: '[]' } }] }), { status: 200 })
      );
      try {
        const { call } = await start({ config: { compressor: { url: 'http://localhost:1/v1', model: 'tiny' } } });
        const result = textOf(await call(`${P}compress_via_sampling`, {}));
        expect(result).toContain('the configured compressor (tiny)');
        expect(fetchMock).toHaveBeenCalled();
      } finally {
        fetchMock.mockRestore();
      }
    });
  });

  describe('stats, payloads and scripts', () => {
    it('reports stats, and an error for an unknown server', async () => {
      const { call } = await start();
      const stats = JSON.parse(textOf(await call(`${P}stats`, {})));
      expect(stats.summary.toolsTotal).toBe(3);
      const unknown = await call(`${P}stats`, { serverName: 'nope' });
      expect(unknown.isError).toBe(true);
    });

    it('reads and searches saved outputs', async () => {
      const { call, payloads } = await start();
      const saved = payloads.capture('alpha beta gamma'.repeat(10), 10).reference as { id: string };

      const read = textOf(await call(`${P}read_output`, { id: saved.id, length: 5 }));
      expect(read).toBe(`alpha\n[0-5 of 160 chars. Rest: ${P}read_output {"id":"${saved.id}","offset":5}]`);
      const found = textOf(await call(`${P}find_output`, { id: saved.id, query: 'gamma' }));
      expect(JSON.parse(found).matches.length).toBeGreaterThan(0);
      // Answers a model reads are not indented.
      expect(found).not.toContain('\n');
      expect(textOf(await call(`${P}stats`, {}))).not.toContain('\n');

      expect((await call(`${P}read_output`, { id: 'missing' })).isError).toBe(true);
      expect((await call(`${P}find_output`, { id: 'missing', query: 'x' })).isError).toBe(true);
    });

    it('runs a script, shaping a step that asks for it', async () => {
      const { call } = await start({
        respond: (_server, name) => ({
          content: [{ type: 'text', text: name === 'fetch' ? '{"items":[{"id":1,"x":2}]}' : 'ok' }],
        }),
      });
      const result = JSON.parse(
        textOf(
          await call(`${P}run_script`, {
            steps: [
              { id: 'a', server: 'web', tool: 'fetch', want: { items: [{ id: 'integer' }] } },
              { id: 'b', server: 'fs', tool: 'read_file', arguments: { path: { $ref: 'a#/items/0/x' } } },
            ],
          })
        )
      );
      expect(JSON.parse(result.steps[0].output)).toEqual({ items: [{ id: 1 }] });
      expect(result.steps[1].output).toBe('ok');

      const invalid = await call(`${P}run_script`, { steps: 'nope' });
      expect(invalid.isError).toBe(true);
    });

    it('marks a script as failed that a step has stopped, and says how far it came', async () => {
      const { call } = await start({
        respond: (_server, name) => ({ content: [{ type: 'text', text: name }], isError: name === 'fetch' }),
      });
      const [fetch, read] = [
        { id: 'a', server: 'web', tool: 'fetch' },
        { id: 'b', server: 'fs', tool: 'read_file' },
      ];
      const stopped = await call(`${P}run_script`, { steps: [read, fetch, { ...read, id: 'c' }] });
      expect(stopped.isError).toBe(true);
      expect(JSON.parse(textOf(stopped))).toMatchObject({ stoppedAt: 'a', steps: [{ output: 'read_file' }, { id: 'a' }] });

      const finished = await call(`${P}run_script`, { steps: [{ ...fetch, continueOnError: true }, read] });
      expect(finished.isError).toBeUndefined();
    });

    it('runs a script whose steps name a tool the way it is listed', async () => {
      const { call } = await start({
        respond: (server, name) => ({ content: [{ type: 'text', text: `${name} of ${server}` }] }),
      });
      const steps = [
        { id: 'a', server: 'web', tool: 'web__fetch' },
        { id: 'b', server: 'fs', tool: 'read_file' },
      ];
      const { steps: done } = JSON.parse(textOf(await call(`${P}run_script`, { steps })));
      expect(done.map(({ output }: { output: string }) => output)).toEqual(['fetch of web', 'read_file of fs']);
    });
  });

  describe('search warm-up', () => {
    type Warm = (tools: unknown[]) => Promise<void>;
    function modelWith(warm: jest.Mock<Warm>) {
      return { backend: {}, config: { provider: 'needle' }, embeddings: { warm } } as unknown as LocalModel;
    }

    it('indexes embeddings ahead of time in lazy exposure only', async () => {
      const warm = jest.fn<Warm>(async () => undefined);
      const lazy = await start({ model: modelWith(warm), config: { toolExposure: 'lazy' } });
      lazy.session.warmSearch();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(warm).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ toolName: 'fetch' })]));

      const idle = jest.fn<Warm>(async () => undefined);
      const full = await start({ model: modelWith(idle) });
      full.session.warmSearch();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(idle).not.toHaveBeenCalled();

      const none = await start({ config: { toolExposure: 'lazy' } });
      expect(() => none.session.warmSearch()).not.toThrow();
    });

    it('logs a failed warm-up instead of throwing', async () => {
      const warm = jest.fn<Warm>(async () => Promise.reject(new Error('bridge down')));
      const { session, logger } = await start({ model: modelWith(warm), config: { toolExposure: 'lazy' } });
      session.warmSearch();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(logger.warn).toHaveBeenCalledWith({ error: 'Error: bridge down' }, 'Could not index tool embeddings');
    });
  });

  describe('wrapper tools', () => {
    it("serve this session's view: schemas, calls, shaping, saved outputs and the audit", async () => {
      const { call, cache, persistence } = await start({
        respond: (_server, name) => ({
          content: [{ type: 'text', text: name === 'fetch' ? '{"items":[{"id":1,"title":"login"}]}' : 'done' }],
        }),
      });
      cache.saveCompressed('fs', 'read_file', 'Read.', 'Read the complete contents of one file from disk.', {
        parameters: { path: 'File to read' },
      });

      const described = JSON.parse(textOf(await call(`${P}get_tool`, { server: 'fs', tool: 'read_file' })));
      expect(described.inputSchema.properties.path.description).toBe('File to read');

      expect(textOf(await call(`${P}call_tool`, { server: 'fs', tool: 'read_file' }))).toBe('done');
      const shaped = JSON.parse(
        textOf(await call(`${P}call_tool`, { server: 'web', tool: 'fetch', want: { items: [{ id: 'integer' }] } }))
      );
      expect(shaped.data).toEqual({ items: [{ id: 1 }] });

      const reshaped = JSON.parse(textOf(await call(`${P}shape_output`, { id: shaped.source.id, where: 'login' })));
      expect(reshaped.data).toEqual([{ id: 1, title: 'login' }]);

      cache.saveCompressed('web', 'fetch', 'Read the complete contents of one file from disk.', 'Fetch a URL.');
      const audit = JSON.parse(textOf(await call(`${P}audit_compression`, { requeue: true })));
      expect(audit.requeued).toBeGreaterThan(0);
      expect(persistence.save).toHaveBeenCalled();
      expect(cache.hasCompressed('web', 'fetch')).toBe(false);
    });
  });

  describe('edges', () => {
    it('works with no configuration at all', async () => {
      const { client, cache } = await start({ noConfig: true });
      cache.saveCompressed('fs', 'read_file', 'Read.', 'x');
      const listed = (await client.listTools()).tools.find((entry) => entry.name === 'fs__read_file');
      expect(listed?.description).toBe('Read.');
    });

    it('lists no backend tool directly in lazy exposure without pinned tools', async () => {
      const { client } = await start({ config: { toolExposure: 'lazy' } });
      const names = (await client.listTools()).tools.map((entry) => entry.name);
      expect(names.some((name) => !name.startsWith(P))).toBe(false);
    });

    it('accepts a call with no arguments, and offers undescribed tools for compression', async () => {
      const { client, call } = await start({ servers: { bare: [tool('blank')] } });
      const created = await client.callTool({ name: `${P}create_session` });
      expect(textOf(created)).toContain('Session created');
      expect(textOf(await call(`${P}get_uncompressed_tools`))).toContain('"description": ""');
    });

    it('keeps every part of a result a script step can report', async () => {
      const { call } = await start({
        respond: () => ({
          content: [
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
            { type: 'text', text: '' },
            { type: 'text', text: 'hello' },
          ],
        }),
      });
      const result = JSON.parse(
        textOf(await call(`${P}run_script`, { steps: [{ id: 'a', server: 'web', tool: 'fetch' }] }))
      );
      expect(result.steps[0].output).toMatch(/^\[image: image\/png, 3 bytes, saved to .*\.png\]\nhello$/);
    });

    it('stores a large embedded file and keeps the parts that are not text', async () => {
      const body = 'x'.repeat(200);
      const image = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' };
      const { call, payloads } = await start({
        config: { cli: { payloadThreshold: 100 } },
        respond: () => ({
          content: [
            { type: 'text', text: 'downloaded' },
            { type: 'resource', resource: { uri: 'repo://a.txt', text: body } },
            image,
          ],
          isError: true,
        }),
      });
      const result = await call('web__fetch');
      expect(result.content).toHaveLength(2);
      expect(result.content[1]).toEqual(image);
      expect(result.isError).toBe(true);
      const { payload } = result.structuredContent as { payload: { id: string } };
      expect(payloads.read(payload.id, { all: true }).content).toBe(`downloaded\n${body}`);
    });

    it('stores large structured content and leaves small structured content alone', async () => {
      let rows = 1;
      const { call, payloads } = await start({
        config: { cli: { payloadThreshold: 100 } },
        respond: () => ({
          content: [{ type: 'text', text: 'Found rows' }],
          structuredContent: { rows: Array.from({ length: rows }, (_, id) => ({ id })) },
        }),
      });
      expect((await call('web__fetch')).structuredContent).toEqual({ rows: [{ id: 0 }] });

      rows = 50;
      const large = await call('web__fetch');
      expect(large.content[0]).toEqual({ type: 'text', text: 'Found rows' });
      expect(large.content).toHaveLength(2);
      const { payload } = large.structuredContent as { payload: { id: string; start: string } };
      const stored = payloads.read(payload.id, { all: true }).content;
      expect(JSON.parse(stored).rows).toHaveLength(50);
      // Whichever of the two a client shows, it has the beginning and the next call.
      expect(payload).toMatchObject({ chars: stored.length, shown: 20, start: stored.slice(0, 20) });
      expect(textOf({ content: [large.content[1]] })).toBe(
        `${payload.start}\n[20 of ${stored.length} chars shown. Rest: ${P}read_output {"id":"${payload.id}","offset":20}]`
      );
    });

    it.each([
      ['small', 1],
      ['large', 50],
    ])('keeps %s structured data beside a text that is stored', async (_label, rows) => {
      const structuredContent = { rows: Array.from({ length: rows }, (_, id) => ({ id })) };
      const { call, payloads } = await start({
        config: { cli: { payloadThreshold: 100 } },
        respond: () => ({ content: [{ type: 'text', text: 'word '.repeat(100) }], structuredContent }),
      });
      const result = await call('web__fetch');
      const { payload, structured } = result.structuredContent as {
        payload: { id: string };
        structured: { payload?: { id: string } };
      };
      expect(payloads.read(payload.id, { all: true }).content).toBe('word '.repeat(100));
      const kept = structured.payload
        ? JSON.parse(payloads.read(structured.payload.id, { all: true }).content)
        : structured;
      expect(kept).toEqual(structuredContent);
      expect(result.content).toHaveLength(2);
      expect(textOf(result)).toContain(structured.payload?.id ?? JSON.stringify(structuredContent));
    });

    it('does not repeat a stored text that the structured content only wraps', async () => {
      const body = 'line\n'.repeat(100);
      const items = Array.from({ length: 40 }, (_, id) => `item ${id}`);
      let answer: CallToolResult = {
        content: [{ type: 'text', text: body }],
        structuredContent: { content: body },
      };
      const { call, payloads } = await start({
        config: { cli: { payloadThreshold: 100 } },
        respond: () => answer,
      });
      const stored = async () => {
        const { payload } = (await call('web__fetch')).structuredContent as { payload: { id: string } };
        return payloads.read(payload.id, { all: true }).content;
      };
      expect((await call('web__fetch')).content).toHaveLength(1);
      expect(await stored()).toBe(body);
      answer = {
        content: items.map((text) => ({ type: 'text', text })),
        structuredContent: { result: items },
      };
      const listed = await call('web__fetch');
      expect(listed.content).toHaveLength(1);
      expect(listed.structuredContent).not.toHaveProperty('structured');
      // Kept as the JSON it is, so that shape_output can work on it...
      expect(JSON.parse(await stored())).toEqual({ result: items });
      // ...unless that would lose a file.
      answer.content.push({ type: 'resource', resource: { uri: 'repo://a', text: 'the file' } });
      expect(await stored()).toMatch(/^item 0\nitem 1\n[^]*the file$/);
      // ...or anything else the tool printed.
      const printed = JSON.stringify(items.map((id) => ({ id, body: 'more' })));
      answer = { content: [{ type: 'text', text: printed }], structuredContent: { result: items.map((id) => ({ id })) } };
      expect(await stored()).toBe(printed);
    });

    it('shapes the structured data behind a summary', async () => {
      const { call } = await start({
        respond: () => ({
          content: [{ type: 'text', text: 'Found 1 issue' }],
          structuredContent: { issues: [{ id: 7, body: 'long' }] },
        }),
      });
      const shaped = JSON.parse(
        textOf(await call(`${P}call_tool`, { server: 'web', tool: 'fetch', want: { issues: [{ id: 'integer' }] } }))
      );
      expect(shaped.data).toEqual({ issues: [{ id: 7 }] });
      expect(shaped.meta.method).toBe('projection');
      expect(shaped.text).toBe('Found 1 issue');
    });

    it('logs a failure to persist sampled compressions', async () => {
      const { call, logger } = await start({
        sampling: () => JSON.stringify([{ serverName: 'web', toolName: 'fetch', description: 'Fetch.' }]),
        persistence: { save: diskFull },
      });
      expect(textOf(await call(`${P}compress_via_sampling`, {}))).toContain('Compressed 1 of 3');
      expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'Failed to persist sampled compressions to disk');
    });

    it('reports something thrown that is not an Error', async () => {
      const { call, payloads } = await start();
      jest.spyOn(payloads, 'read').mockImplementation(() => {
        throw 'payload store offline';
      });
      const result = await call(`${P}read_output`, { id: 'x' });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toBe('payload store offline');
    });

    it('falls back to the default page size, and logs a transport that fails to close', async () => {
      const logger = makeLogger();
      const backends = fakeBackends({ many: Array.from({ length: 120 }, (_unused, index) => tool(`t${index}`, 'x')) });
      const payloads = new PayloadStore();
      const session = new ProxySession(
        {
          config: () => null,
          backends,
          catalog: new ToolCatalog(backends, logger, { ttlMs: 0 }),
          cwd: tmpdir(),
        },
        {
          logger,
          payloadStore: payloads,
          compressionCache: new CompressionCache(logger, {
            load: async () => new Map(),
          } as unknown as CompressionPersistence),
          models: { get: () => undefined },
          usageLogFile: join(tmpdir(), 'unused-usage.jsonl'),
        }
      );
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
      await session.connect(serverSide);
      await client.connect(clientSide);
      try {
        const page = await client.listTools();
        expect(page.tools).toHaveLength(100);
        expect(page.nextCursor).toBe('100');
      } finally {
        await client.close();
        jest.spyOn(session.server, 'close').mockRejectedValue(new Error('already closed'));
        await session.close();
        payloads.destroy();
      }
      expect(logger.debug).toHaveBeenCalledWith(expect.anything(), 'Error while closing a session transport');
    });

    it('ignores a page size that is not a positive integer', async () => {
      const { client } = await start({ pageSize: Number.NaN });
      expect((await client.listTools()).nextCursor).toBeUndefined();
    });

    it('survives closing twice', async () => {
      const { session } = await start();
      await session.close();
      await expect(session.close()).resolves.toBeUndefined();
    });
  });
});

describe('lastGoodConfig', () => {
  it('keeps the last configuration that loaded while the file is invalid, logging each new error once', () => {
    const logger = makeLogger();
    const good = { servers: [], excludePatterns: [], noCompressPatterns: [] };
    const results: Array<ConfigResult | Error> = [null, good, new Error('Invalid JSON'), new Error('Invalid JSON'), good];
    const config = lastGoodConfig(() => {
      const next = results.shift() as ConfigResult | Error;
      if (next instanceof Error) throw next;
      return next;
    }, logger);

    expect(config()).toBeNull();
    expect(config()).toBe(good);
    expect(config()).toBe(good);
    expect(config()).toBe(good);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith({ error: 'Invalid JSON' }, expect.stringContaining('keeping the previous one'));
    expect(config()).toBe(good);
  });

  it('reports a thrown non-Error', () => {
    const logger = makeLogger();
    const config = lastGoodConfig(() => {
      throw 'nope';
    }, logger);
    expect(config()).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith({ error: 'nope' }, expect.stringContaining('no servers run'));
  });

  it('tells its owner why the files cannot be used, and when they can again', () => {
    const results: Array<ConfigResult | Error> = [new Error('Invalid JSON'), null];
    const onError = jest.fn();
    const config = lastGoodConfig(
      () => {
        const next = results.shift() as ConfigResult | Error;
        if (next instanceof Error) throw next;
        return next;
      },
      makeLogger(),
      onError
    );
    config();
    config();
    expect(onError.mock.calls).toEqual([['Invalid JSON'], [undefined]]);
  });
});
