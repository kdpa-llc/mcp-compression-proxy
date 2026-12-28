import { describe, it, expect, jest, afterEach, afterAll } from '@jest/globals';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PayloadStore } from '../../src/cli/payload-interceptor.js';
import { MetaTools, META_TOOLS, OWN_SERVER, type MetaToolDeps } from '../../src/native/meta-tools.js';
import { ToolSearch } from '../../src/search/tool-search.js';
import type { CallOptions } from '../../src/mcp/tool-call-executor.js';
import type { CatalogTool } from '../../src/mcp/tool-catalog.js';
import { toolPaths } from '../../src/mcp/tool-path.js';
import type { ModelBackend } from '../../src/models/types.js';

const tools: CatalogTool[] = [
  {
    serverName: 'gh',
    toolName: 'list_issues',
    description: 'List issues in a repository.',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
    title: 'List issues',
    annotations: { readOnlyHint: true },
  },
  {
    serverName: 'gh',
    toolName: 'create_issue',
    description: 'Create a new issue.',
    inputSchema: { type: 'object' },
  },
];

const issues = JSON.stringify({
  items: [
    { number: 1, title: 'Login fails', body: 'long text' },
    { number: 2, title: 'Dark mode', body: 'long text' },
  ],
});

function text(result: CallToolResult): string {
  return result.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n');
}

const describeUnknown = (server: string, tool: string) => `Tool '${tool}' not found on server '${server}'.`;
const locate = async (path: string, separator: string) => toolPaths(path, ['gh'], separator)[0];

describe('MetaTools', () => {
  const stores: PayloadStore[] = [];
  afterEach(() => {
    stores.splice(0).forEach((store) => store.destroy());
  });

  function setup(model?: Partial<ModelBackend>, extra: Partial<MetaToolDeps> = {}) {
    const payloadStore = new PayloadStore();
    stores.push(payloadStore);
    const catalog = {
      list: async () => tools,
      find: async (server: string, tool: string) =>
        tools.find((entry) => entry.serverName === server && entry.toolName === tool),
      describeUnknown,
      locate,
    };
    const compression = {
      getCompressedDescription: jest.fn<(s: string, t: string) => string | undefined>(() => undefined),
      invalidate: jest.fn((_server: string, _tool: string, _original?: string) => true),
      saveToDisk: jest.fn(async () => undefined),
    };
    const usage = { recordSelection: jest.fn(), recordSearch: jest.fn(), scores: () => new Map() };
    const callBackend = jest.fn(
      async (
        _s: string,
        tool: string,
        _args: Record<string, unknown>,
        _options?: CallOptions
      ): Promise<CallToolResult> => ({
        content: [{ type: 'text', text: `ran ${tool}` }],
      })
    );
    const executeText = jest.fn(async () => ({ output: issues }));
    const meta = new MetaTools({
      catalog,
      search: new ToolSearch(catalog, compression),
      usage: usage as never,
      compression,
      payloadStore,
      threshold: () => 10_000,
      model: () => model as ModelBackend | undefined,
      callBackend,
      executeText,
      ...extra,
    });
    return { meta, usage, callBackend, executeText, compression, payloadStore };
  }

  it('lists three tools for lazy exposure, one beside a small catalog, and the wrappers for full exposure', () => {
    const { meta } = setup();
    const names = (mode?: Parameters<typeof meta.definitions>[0]) => meta.definitions(mode).map((tool) => tool.name);

    expect(names('lazy')).toEqual([META_TOOLS.searchTools, META_TOOLS.getTool, META_TOOLS.callTool]);
    expect(names('direct')).toEqual([META_TOOLS.callTool]);
    expect(names('full')).toEqual([META_TOOLS.callTool, META_TOOLS.shapeOutput, META_TOOLS.auditCompression]);
    expect(names().sort()).toEqual(Object.values(META_TOOLS).sort());
    expect(meta.handles(META_TOOLS.getTool)).toBe(true);
    expect(meta.handles('gh__list_issues')).toBe(false);
  });

  describe("the proxy's own tools, as tools of its own server", () => {
    const P = 'mcp-compression-proxy__';
    const read = { name: `${P}read_output`, description: 'Read.', inputSchema: { type: 'object' as const, required: ['id'] } };
    const stats = { name: `${P}stats`, description: 'Stats.', inputSchema: { type: 'object' as const } };

    /** The proxy's tools, and a backend named like the proxy that has `backendHas` of its own. */
    function withOwn(backendHas: string[] = []) {
      const call = jest.fn(async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => ({
        content: [{ type: 'text', text: JSON.stringify({ name, args }) }],
        ...(args.fail ? { isError: true } : {}),
      }));
      const catalog = {
        list: async () => tools,
        find: async (server: string, tool: string): Promise<CatalogTool | undefined> =>
          server === OWN_SERVER && backendHas.includes(tool) ? tools[0] : undefined,
        describeUnknown,
        locate,
      };
      return { ...setup(undefined, { catalog, own: { tools: () => [read, stats], call } }), call, catalog };
    }

    it('are called through call_tool by either name, and not counted as a backend tool that was chosen', async () => {
      const { meta, call, callBackend, usage } = withOwn();
      const args = { id: 'x' };

      const short = await meta.call(META_TOOLS.callTool, { server: OWN_SERVER, tool: 'read_output', arguments: args });
      expect(JSON.parse(text(short))).toEqual({ name: read.name, args });
      // With whatever the caller waits by: its signal, its progress.
      const options = { signal: new AbortController().signal };
      await meta.call(META_TOOLS.callTool, { server: OWN_SERVER, tool: read.name, arguments: args }, options);
      expect(call.mock.calls).toEqual([
        [read.name, args, {}],
        [read.name, args, options],
      ]);
      expect(callBackend).not.toHaveBeenCalled();
      expect(usage.recordSelection).not.toHaveBeenCalled();

      // Their answers can be shaped like any other, and a failure stays one.
      const shaped = await meta.call(META_TOOLS.callTool, { server: OWN_SERVER, tool: 'stats', want: { name: 'string' } });
      expect(JSON.parse(text(shaped))).toMatchObject({ data: { name: stats.name }, execution: 'completed' });
      const failed = await meta.call(META_TOOLS.callTool, {
        server: OWN_SERVER,
        tool: 'stats',
        arguments: { fail: true },
        where: 'x',
      });
      expect(failed.isError).toBe(true);
    });

    it('are described and listed by get_tool', async () => {
      const { meta, usage } = withOwn();
      const described = await meta.call(META_TOOLS.getTool, { server: OWN_SERVER, tool: 'read_output' });
      expect(JSON.parse(text(described))).toEqual({
        server: OWN_SERVER,
        tool: 'read_output',
        description: 'Read.',
        inputSchema: read.inputSchema,
      });
      expect(JSON.parse(text(await meta.call(META_TOOLS.getTool, { server: OWN_SERVER })))).toEqual({
        server: OWN_SERVER,
        tools: [
          { tool: 'read_output', description: 'Read.' },
          { tool: 'stats', description: 'Stats.' },
        ],
      });
      expect(usage.recordSelection).not.toHaveBeenCalled();
    });

    it('are there though a backend named like the proxy cannot be reached', async () => {
      const { meta, call, catalog } = withOwn();
      catalog.find = async () => Promise.reject(new Error("Server 'mcp-compression-proxy' is unavailable"));
      const result = await meta.call(META_TOOLS.callTool, { server: OWN_SERVER, tool: 'read_output' });
      expect(result.isError).toBeUndefined();
      expect(call.mock.calls).toEqual([[read.name, {}, {}]]);
    });

    it('leave to a backend what is not theirs: its own tools, and other names', async () => {
      const { meta, call, callBackend } = withOwn(['stats']);
      await meta.call(META_TOOLS.callTool, { server: OWN_SERVER, tool: 'stats' });
      await meta.call(META_TOOLS.callTool, { server: OWN_SERVER, tool: 'unknown' });
      await meta.call(META_TOOLS.callTool, { server: 'gh', tool: 'read_output' });
      expect(callBackend.mock.calls.map(([server, tool]) => [server, tool])).toEqual([
        [OWN_SERVER, 'stats'],
        [OWN_SERVER, 'unknown'],
        ['gh', 'read_output'],
      ]);
      expect(call).not.toHaveBeenCalled();

      // Where the proxy's tools are all listed, there is nothing to reach this way.
      const plain = setup();
      await plain.meta.call(META_TOOLS.callTool, { server: OWN_SERVER, tool: 'read_output' });
      expect(plain.callBackend).toHaveBeenCalledWith(OWN_SERVER, 'read_output', {}, undefined);
      expect((await plain.meta.call(META_TOOLS.getTool, { server: OWN_SERVER })).isError).toBe(true);
    });
  });

  it('searches, then describes a tool with its schema and annotations', async () => {
    const { meta, usage } = setup();

    const found = JSON.parse(text(await meta.call(META_TOOLS.searchTools, { query: 'list issues', limit: 1 })));
    expect(found.tools).toEqual([{ server: 'gh', tool: 'list_issues', description: 'List issues in a repository.' }]);
    expect(found.total).toBeGreaterThanOrEqual(1);

    const described = JSON.parse(text(await meta.call(META_TOOLS.getTool, { server: 'gh', tool: 'list_issues' })));
    expect(described).toMatchObject({
      inputSchema: { properties: { repo: { type: 'string' } } },
      title: 'List issues',
      annotations: { readOnlyHint: true },
    });
    expect(usage.recordSelection).toHaveBeenCalledWith('gh', 'list_issues');

    const missing = await meta.call(META_TOOLS.getTool, { server: 'gh', tool: 'nope' });
    expect(missing.isError).toBe(true);
    expect((await meta.call(META_TOOLS.searchTools, {})).isError).toBe(true);
  });

  it('understands the name a tool is listed under, with the server or without', async () => {
    const { meta, callBackend, usage } = setup();
    for (const given of [{ server: 'gh', tool: 'gh__list_issues' }, { tool: 'gh__list_issues' }]) {
      expect(JSON.parse(text(await meta.call(META_TOOLS.getTool, given)))).toMatchObject({
        server: 'gh',
        tool: 'list_issues',
        title: 'List issues',
      });
      await meta.call(META_TOOLS.callTool, given);
      expect(callBackend).toHaveBeenLastCalledWith('gh', 'list_issues', {}, undefined);
      expect(usage.recordSelection).toHaveBeenLastCalledWith('gh', 'list_issues');
    }

    // Unless the server has a tool of just that name.
    const odd = { ...tools[0], toolName: 'gh__odd' };
    const catalog = {
      list: async () => [odd],
      find: async (_server: string, tool: string) => (tool === odd.toolName ? odd : undefined),
      describeUnknown,
      locate,
    };
    const other = setup(undefined, { catalog });
    await other.meta.call(META_TOOLS.callTool, { server: 'gh', tool: 'gh__odd' });
    expect(other.callBackend).toHaveBeenCalledWith('gh', 'gh__odd', {}, undefined);
  });

  it('calls through unchanged without want/where, and shapes with them', async () => {
    const { meta, callBackend, payloadStore } = setup();

    expect(text(await meta.call(META_TOOLS.callTool, { server: 'gh', tool: 'list_issues' }))).toBe('ran list_issues');
    expect(callBackend).toHaveBeenCalledWith('gh', 'list_issues', {}, undefined);

    const shaped = JSON.parse(
      text(
        await meta.call(META_TOOLS.callTool, {
          server: 'gh',
          tool: 'list_issues',
          arguments: { repo: 'x/y' },
          want: { items: [{ number: 'integer', title: 'string' }] },
          where: 'login',
        })
      )
    );
    expect(shaped.data).toEqual({ items: [{ number: 1, title: 'Login fails' }] });
    expect(payloadStore.read(shaped.source.id, { all: true }).content).toBe(issues);

    const reshaped = JSON.parse(
      text(await meta.call(META_TOOLS.shapeOutput, { id: shaped.source.id, where: 'dark' }))
    );
    expect(reshaped.data).toEqual([{ number: 2, title: 'Dark mode', body: 'long text' }]);

    expect((await meta.call(META_TOOLS.shapeOutput, { id: shaped.source.id })).isError).toBe(true);
    expect((await meta.call(META_TOOLS.callTool, { tool: 'x' })).isError).toBe(true);
  });

  it('accepts arguments sent as a JSON string, and refuses ones that are not an object', async () => {
    const { meta, callBackend } = setup();

    await meta.call(META_TOOLS.callTool, { server: 'gh', tool: 'list_issues', arguments: '{"repo":"a/b"}' });
    expect(callBackend).toHaveBeenLastCalledWith('gh', 'list_issues', { repo: 'a/b' }, undefined);
    await meta.call(META_TOOLS.callTool, { server: 'gh', tool: 'list_issues', arguments: '' });
    expect(callBackend).toHaveBeenLastCalledWith('gh', 'list_issues', {}, undefined);

    for (const bad of ['{nope', '[1]', 42, ['a']]) {
      const result = await meta.call(META_TOOLS.callTool, { server: 'gh', tool: 'list_issues', arguments: bad });
      expect(result.isError).toBe(true);
      expect(text(result)).toBe('Error: arguments must be a JSON object');
    }
    expect(callBackend).toHaveBeenCalledTimes(2);
  });

  it('returns a failed backend call as an error instead of shaping it', async () => {
    const { meta, executeText } = setup();
    executeText.mockResolvedValueOnce({ output: 'boom', isError: true } as never);

    const result = await meta.call(META_TOOLS.callTool, { server: 'gh', tool: 'list_issues', where: 'x' });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('boom');
  });

  it('suggests, and runs only a runnable proposal when asked', async () => {
    const selectTool = jest.fn<ModelBackend['selectTool']>(async () => ({
      calls: [{ name: 'gh__list_issues', arguments: { repo: 'a/b' } }],
      suppressed: [],
      confidence: 0.97,
      ungrounded: [],
    }));
    const { meta, callBackend } = setup({ selectTool });

    const proposed = JSON.parse(text(await meta.call(META_TOOLS.suggestTool, { request: 'list issues in a/b' })));
    expect(proposed.suggestion.runnable).toBe(true);
    expect(callBackend).not.toHaveBeenCalled();

    const ran = await meta.call(META_TOOLS.suggestTool, { request: 'list issues in a/b', run: true });
    expect(callBackend).toHaveBeenCalledWith('gh', 'list_issues', { repo: 'a/b' }, undefined);
    expect(text(ran)).toContain('ran list_issues');
    expect(ran).not.toHaveProperty('structuredContent');

    // A client that shows only structured content must learn what was run too.
    callBackend.mockResolvedValueOnce({ content: [{ type: 'text', text: 'ran' }], structuredContent: { rows: 2 } });
    const structured = await meta.call(META_TOOLS.suggestTool, { request: 'list issues in a/b', run: true });
    expect(structured.structuredContent).toEqual({
      suggestion: expect.objectContaining({ proposal: expect.objectContaining({ tool: 'list_issues' }) }),
      rows: 2,
    });

    expect((await meta.call(META_TOOLS.suggestTool, {})).isError).toBe(true);
  });

  it('audits and re-queues confusable compressions', async () => {
    const { meta, compression } = setup();
    compression.getCompressedDescription.mockImplementation((_server, tool) =>
      tool === 'list_issues' ? 'Create a new issue.' : undefined
    );

    const audit = JSON.parse(text(await meta.call(META_TOOLS.auditCompression, { requeue: true })));

    expect(audit.confusable[0]).toMatchObject({ tool: 'gh/list_issues', closestTo: 'gh/create_issue' });
    expect(audit.requeued).toBe(1);
    const { description } = tools.find(({ toolName }) => toolName === 'list_issues')!;
    expect(compression.invalidate).toHaveBeenCalledWith('gh', 'list_issues', description);
    expect(compression.saveToDisk).toHaveBeenCalled();
  });

  it('turns thrown errors into tool errors', async () => {
    const { meta } = setup();
    const result = await meta.call(META_TOOLS.shapeOutput, { id: 'nope', where: 'x' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('not found');
    expect((await meta.call('mcp-compression-proxy__unknown', {})).isError).toBe(true);
  });
});

describe('MetaTools edges', () => {
  const store = new PayloadStore();
  afterAll(() => store.destroy());

  function metaWith(overrides: Record<string, unknown> = {}, searchLimit?: () => number | undefined) {
    const compression = {
      getCompressedDescription: () => undefined,
      invalidate: jest.fn((_server: string, _tool: string, _original?: string) => false),
      saveToDisk: jest.fn(async () => undefined),
    };
    const catalog = {
      list: async () => tools,
      find: async (server: string, tool: string) =>
        tools.find((entry) => entry.serverName === server && entry.toolName === tool),
      describeUnknown,
      locate,
      ...overrides,
    };
    return {
      compression,
      meta: new MetaTools({
        catalog,
        search: new ToolSearch(catalog, compression),
        searchLimit,
        compression,
        payloadStore: store,
        threshold: () => 10_000,
        model: () => undefined,
        callBackend: async () => ({ content: [] }),
        executeText: async () => ({ output: '' }),
      }),
    };
  }

  describe('configured search limit fallback', () => {
    const matches = Array.from({ length: 20 }, (_, index) => ({
      serverName: 'fixture',
      toolName: `match_${index}`,
      description: 'A matching fixture tool.',
      inputSchema: { type: 'object' as const },
    }));

    it.each([
      ['omitted', undefined],
      ['zero', 0],
      ['negative', -1],
      ['fractional', 2.5],
      ['nonnumeric', 'invalid'],
      ['null', null],
      ['NaN', NaN],
      ['infinite', Infinity],
    ])('uses the configured limit for an %s per-call value', async (_label, limit) => {
      const { meta } = metaWith({ list: async () => matches }, () => 3);
      const found = JSON.parse(text(await meta.call(META_TOOLS.searchTools, { query: 'match', limit })));
      expect(found).toMatchObject({ shown: 3, total: 20 });
      expect(found.tools).toHaveLength(3);
    });

    it.each<[number | string, number]>([
      [1, 1],
      ['2', 2],
      [100, 20],
    ])('keeps valid explicit limit %s ahead of the configured default', async (limit, count) => {
      const configured = jest.fn(() => 3);
      const { meta } = metaWith({ list: async () => matches }, configured);
      const found = JSON.parse(text(await meta.call(META_TOOLS.searchTools, { query: 'match', limit })));
      expect(found).toMatchObject({ shown: count, total: 20 });
      expect(found.tools).toHaveLength(count);
      expect(configured).not.toHaveBeenCalled();
    });

    it.each([
      [18, 18],
      [100, 20],
      [2.5, 2],
    ])('preserves configured limit %s without a new cap or validation rule', async (limit, count) => {
      const { meta } = metaWith({ list: async () => matches }, () => limit);
      const found = JSON.parse(text(await meta.call(META_TOOLS.searchTools, { query: 'match' })));
      expect(found).toMatchObject({ shown: count, total: 20 });
      expect(found.tools).toHaveLength(count);
    });

    it.each<[string, (() => number | undefined) | undefined]>([
      ['no getter', undefined],
      ['undefined default', () => undefined],
    ])('keeps ToolSearch default 15 with %s', async (_label, searchLimit) => {
      const { meta } = metaWith({ list: async () => matches }, searchLimit);
      const found = JSON.parse(text(await meta.call(META_TOOLS.searchTools, { query: 'match' })));
      expect(found).toMatchObject({ shown: 15, total: 20 });
      expect(found.tools).toHaveLength(15);
    });
  });

  it('rejects missing names and ids', async () => {
    const { meta } = metaWith();
    expect((await meta.call(META_TOOLS.getTool, {})).isError).toBe(true);
    expect((await meta.call(META_TOOLS.callTool, { server: 'gh' })).isError).toBe(true);
    expect((await meta.call(META_TOOLS.shapeOutput, { where: 'x' })).isError).toBe(true);
  });

  it('turns a thrown non-Error into a tool error', async () => {
    const { meta } = metaWith({
      find: async () => {
        throw 'catalog offline';
      },
    });
    const result = await meta.call(META_TOOLS.getTool, { server: 'gh', tool: 'x' });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('Error: catalog offline');
  });

  it('counts only compressions it could actually re-queue', async () => {
    const { meta, compression } = metaWith();
    compression.getCompressedDescription = ((_server: string, tool: string) =>
      tool === 'list_issues' ? 'Create a new issue.' : undefined) as never;

    const audit = JSON.parse(text(await meta.call(META_TOOLS.auditCompression, { requeue: true })));
    expect(audit.confusable).toHaveLength(1);
    expect(audit.requeued).toBe(0);
    const { description } = tools.find(({ toolName }) => toolName === 'list_issues')!;
    expect(compression.invalidate).toHaveBeenCalledWith('gh', 'list_issues', description);
  });

  it('audits with the cached embedder when one is given', async () => {
    const embed = jest.fn(async (texts: string[]) => texts.map((text) => new Float32Array([text.length, 1])));
    const compression = {
      getCompressedDescription: () => undefined,
      invalidate: () => false,
      saveToDisk: async () => undefined,
    };
    const catalog = { list: async () => tools, find: async () => undefined, describeUnknown, locate };
    const meta = new MetaTools({
      catalog,
      search: new ToolSearch(catalog, compression),
      compression,
      payloadStore: store,
      threshold: () => 10_000,
      model: () => undefined,
      embedder: () => ({ embed }),
      callBackend: async () => ({ content: [] }),
      executeText: async () => ({ output: '' }),
    });

    const audit = JSON.parse(text(await meta.call(META_TOOLS.auditCompression, {})));
    expect(audit.method).toBe('semantic');
    expect(embed).toHaveBeenCalled();
  });

  it('audits without re-queueing unless asked, and saves nothing when nothing was re-queued', async () => {
    const { meta, compression } = metaWith();
    const plain = JSON.parse(text(await meta.call(META_TOOLS.auditCompression, {})));
    expect(plain.requeued).toBe(0);

    const asked = JSON.parse(text(await meta.call(META_TOOLS.auditCompression, { requeue: true })));
    expect(asked.requeued).toBe(0);
    expect(compression.saveToDisk).not.toHaveBeenCalled();
  });

  it('searches with the default limit, and describes a tool with no description, title or annotations', async () => {
    const { meta } = metaWith();
    const found = JSON.parse(text(await meta.call(META_TOOLS.searchTools, { query: 'issue', limit: 0 })));
    expect(found.shown).toBe(2);

    const bare = { serverName: 'gh', toolName: 'bare', inputSchema: { type: 'object' as const } };
    const { meta: bareMeta } = metaWith({ find: async () => bare });
    const described = JSON.parse(text(await bareMeta.call(META_TOOLS.getTool, { server: 'gh', tool: 'bare' })));
    expect(described).toEqual({ server: 'gh', tool: 'bare', description: '', inputSchema: { type: 'object' } });
  });

  it('says what the results of a tool hold when its server does, in as few characters as it can', async () => {
    const outputSchema = { type: 'object' as const, properties: { email: { type: 'string' } } };
    const typed = { serverName: 'gh', toolName: 'typed', inputSchema: { type: 'object' as const }, outputSchema };
    const { meta } = metaWith({ find: async () => typed });

    const described = text(await meta.call(META_TOOLS.getTool, { server: 'gh', tool: 'typed' }));
    expect(JSON.parse(described).outputSchema).toEqual(outputSchema);
    expect(described).not.toContain('\n');
  });
});
