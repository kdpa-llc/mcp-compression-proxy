import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { randomUUID } from 'crypto';
import type { LocalModel } from '../../src/models/local-model.js';
import type { ModelSelection } from '../../src/models/types.js';
import { CliRequests, CliViews, CliView, cliViewFactory, CLI_VIEW_IDLE_MS } from '../../src/daemon/cli-requests.js';
import type { ClientContext } from '../../src/mcp/backend-pool.js';
import type { IPCMethod, IPCResponse } from '../../src/types/index.js';
import { daemonFixture, MOCK_SERVER } from '../helpers/daemon-fixture.js';

type Fixture = ReturnType<typeof daemonFixture>;

const ORIGINAL_000 =
  'Original verbose description for tool_000, long enough that compressing it would visibly change the character count reported by the coverage numbers.';

describe('CliRequests', () => {
  let fixture: Fixture | undefined;
  let views: CliViews | undefined;
  afterEach(async () => {
    views?.closeAll();
    views = undefined;
    await fixture?.cleanup();
    fixture = undefined;
  });

  function setup(config?: Record<string, unknown>, model?: LocalModel) {
    fixture = daemonFixture(config, { model });
    const current = fixture;
    views = new CliViews(cliViewFactory(current.pool, current.services, current.models));
    const cli = new CliRequests({
      views,
      services: current.services,
      fallbackContext: { cwd: current.project, env: current.env },
      status: () => ({ running: true, servers: current.pool.statuses() }),
    });
    const context = { cwd: current.project, env: current.env };
    const ask = (method: IPCMethod, params?: Record<string, unknown>): Promise<IPCResponse> =>
      cli.handle({ id: randomUUID(), method, params, context });
    return { cli, ask, fixture: current };
  }

  const mockConfig = (extra: Record<string, unknown> = {}) => ({
    mcpServers: [
      { name: 'mock', command: process.execPath, args: [MOCK_SERVER], env: { MOCK_TOOL_COUNT: '3' } },
    ],
    ...extra,
  });

  it('finds a tool by a field of its results, and says what they hold', async () => {
    const env = { MOCK_TOOL_COUNT: '3', MOCK_OUTPUT_SCHEMA: '1' };
    const { ask } = setup({
      mcpServers: [{ name: 'mock', command: process.execPath, args: [MOCK_SERVER], env }],
    });

    const found = (await ask('search', { query: 'email' })).result as { tools: Array<{ tool: string }> };
    expect(found.tools.map(({ tool }) => tool)).toEqual(['tool_002']);
    expect((await ask('info', { server: 'mock', tool: 'tool_002' })).result).toMatchObject({
      outputSchema: { type: 'object', properties: { email: { type: 'string' } } },
    });
  });

  it("lists, searches, describes and calls the tools of the shell's own project", async () => {
    const { ask } = setup(mockConfig({ cli: { payloadThreshold: 10 }, wholeOutputTools: ['mock__tool_002'] }));

    const tools = (await ask('tools')).result as { count: number; tools: Array<{ tool: string; description: string }> };
    expect(tools.count).toBe(3);
    expect(tools.tools[0].description.endsWith('...')).toBe(true);

    const found = (await ask('search', { query: 'tool_001', limit: 1 })).result as { tools: Array<{ tool: string }> };
    expect(found.tools).toEqual([expect.objectContaining({ tool: 'tool_001' })]);

    const info = (await ask('info', { server: 'mock', tool: 'tool_001' })).result;
    expect(info).toMatchObject({ name: 'tool_001', title: 'Tool One', annotations: { readOnlyHint: true } });
    expect(info).not.toHaveProperty('outputSchema');
    expect((await ask('info', { server: 'mock', tool: 'nope' })).error?.message).toBe(
      "Tool 'nope' not found on server 'mock'."
    );
    expect((await ask('info', { server: 'mok', tool: 'tool_001' })).error?.message).toContain("Did you mean 'mock'?");
    const wrong = (await ask('call', { server: 'mock', tool: 'tool001' })).result as { output: string; isError: boolean };
    expect(wrong.isError).toBe(true);
    expect((await ask('payload-read', { id: /output read (\w+)/.exec(wrong.output)?.[1], all: true })).result).toMatchObject({
      content: expect.stringMatching(/\nDid you mean 'tool_001'/),
    });

    const called = (await ask('call', { server: 'mock', tool: 'tool_000', arguments: { input: 'a long input value' } }))
      .result as { output: string; payload?: { id: string } };
    expect(called.payload?.id).toBeDefined();
    const read = (await ask('payload-read', { id: called.payload?.id, all: true })).result as { content: string };
    expect(read.content).toBe('tool_000 executed successfully');
    const matches = (await ask('payload-find', { id: called.payload?.id, query: 'executed' })).result as {
      matches: unknown[];
    };
    expect(matches.matches.length).toBe(1);

    // A tool whose answers are read in full is not stored, however long.
    const whole = (await ask('call', { server: 'mock', tool: 'tool_002' })).result as { payload?: unknown };
    expect(whole).toMatchObject({ output: 'tool_002 executed successfully' });
    expect(whole.payload).toBeUndefined();
  }, 20000);

  it('lists one server without waiting for the others, and says how many there are', async () => {
    const mock = { name: 'mock', command: process.execPath, args: [MOCK_SERVER], env: { MOCK_TOOL_COUNT: '3' } };
    const { ask } = setup({ mcpServers: [mock, { name: 'broken', command: '/nowhere/at-all' }] });
    const one = (await ask('tools', { server: 'mock' })).result;
    expect(one).toMatchObject({ count: 3, servers: 2 });
    expect(one).not.toHaveProperty('unavailable');
    expect((await ask('tools', { server: 'moc' })).error?.message).toContain("Did you mean 'mock'?");
    expect((await ask('search', { query: 'nothing alike' })).result).toMatchObject({ count: 0, servers: 2 });
  }, 20000);

  it.each([
    ['a scalar', 'not an object'],
    ['an array', ['not', 'an object']],
    ['invalid JSON', '{'],
  ])('refuses %s as tool arguments', async (_label, argumentsValue) => {
    const { ask } = setup();
    const response = await ask('call', {
      server: 'mock',
      tool: 'tool_000',
      arguments: argumentsValue,
    });
    expect(response.error?.message).toContain('arguments must be a JSON object');
  }, 20000);

  it('reports a servers.json it cannot use, and follows the fix on the next command', async () => {
    const { ask, fixture: current } = setup({ mcpServers: [{ name: 'mock', comand: 'node' }] });
    const response = await ask('tools');
    expect(response.error?.message).toContain('servers.json cannot be used');
    expect(response.error?.message).toContain('must be started with "command"');
    expect(response.error?.message).toContain('Found: "mock" with name, comand');
    // What was saved earlier can still be read, and status still answers.
    expect((await ask('payload-read', { id: 'x' })).error?.message).toContain('not found or expired');
    expect((await ask('daemon-status')).error).toBeUndefined();

    current.writeConfig(mockConfig());
    expect((await ask('tools')).result).toMatchObject({ count: 3 });

    // Broken again: the last good configuration stays in force.
    current.writeConfig({ mcpServers: 'none' });
    expect((await ask('tools')).result).toMatchObject({ count: 3 });
  }, 20000);

  it('names the servers whose tools a listing is missing', async () => {
    const { ask } = setup({
      mcpServers: [...mockConfig().mcpServers, { name: 'broken', command: '/nonexistent/command' }],
    });
    const unavailable = [{ server: 'broken', error: expect.stringContaining('ENOENT') }];
    expect((await ask('tools')).result).toMatchObject({ count: 3, unavailable });
    expect((await ask('search', { query: 'tool' })).result).toMatchObject({ unavailable });
  }, 20000);

  it('passes on a hang-up and the limit a command gives', async () => {
    const { cli, ask, fixture: current } = setup();
    const context = { cwd: current.project, env: current.env };
    const params = { server: 'mock', tool: 'tool_000', arguments: { input: '@wait:400' } };
    const response = await cli.handle({ id: '1', method: 'call', params, context }, { signal: AbortSignal.abort() });
    expect(response).toEqual({ id: '1', error: { code: -1, message: 'The call was cancelled' } });
    expect(current.logger.error).not.toHaveBeenCalled();

    expect((await ask('call', { ...params, timeout: 0.05 })).error?.message).toContain('sent no result');
    // A limit that is not a number of seconds leaves the configured one.
    expect((await ask('call', { ...params, timeout: 'soon' })).error).toBeUndefined();
  }, 20000);

  it('shapes a call, reshapes its saved source, and refuses to shape without want or where', async () => {
    const { ask } = setup();
    const input = JSON.stringify({ items: [{ id: 1, title: 'login bug' }, { id: 2, title: 'docs' }] });
    const shaped = (await ask('call', { server: 'mock', tool: 'tool_000', arguments: { input }, want: { items: [{ id: 'integer' }] } }))
      .result as { shaped: { data: unknown; source: { id: string } } };
    expect(shaped.shaped.data).toEqual({ items: [{ id: 1 }, { id: 2 }] });

    const reshaped = (await ask('payload-shape', { id: shaped.shaped.source.id, where: 'login' })).result as {
      data: unknown;
    };
    expect(reshaped.data).toEqual([{ id: 1, title: 'login bug' }]);
    expect((await ask('payload-shape', { id: shaped.shaped.source.id })).error?.message).toContain('want and/or where');
  }, 20000);

  it('refuses an excluded tool and reports search quality from learned usage', async () => {
    const { ask } = setup(mockConfig({ excludeTools: ['mock__tool_002'], search: { learnFromUsage: true } }));
    expect((await ask('call', { server: 'mock', tool: 'tool_002' })).error?.message).toContain('excluded');

    await ask('search', { query: 'tool_001' });
    await ask('info', { server: 'mock', tool: 'tool_001' });
    expect((await ask('search-quality')).result).toMatchObject({ enabled: true, selections: 1, top1: 1 });
  }, 20000);

  it('suggests, and runs a confident read-only proposal', async () => {
    const selectTool = jest.fn(async (): Promise<ModelSelection> => ({
      calls: [{ name: 'mock__tool_001', arguments: { input: 'x' } }],
      suppressed: [],
      confidence: 0.99,
      ungrounded: [],
    }));
    const model = { backend: { selectTool }, config: { provider: 'needle' } } as unknown as LocalModel;
    const { ask } = setup(mockConfig({ model: { provider: 'needle' } }), model);

    const proposed = (await ask('suggest', { request: 'run tool 001', candidates: 3 })).result as {
      suggestion: { runnable: boolean };
      ran?: unknown;
    };
    expect(proposed.suggestion.runnable).toBe(true);
    expect(proposed.ran).toBeUndefined();

    const ran = (await ask('suggest', { request: 'run tool 001', run: true })).result as { ran: { output: string } };
    expect(ran.ran.output).toBe('tool_001 executed successfully');
  }, 20000);

  it('finds the tools of a server that has a slash in its name', async () => {
    const name = 'github.com/up/docs';
    const { ask, fixture } = setup({
      mcpServers: { [name]: { command: process.execPath, args: [MOCK_SERVER], env: { MOCK_TOOL_COUNT: '2' } } },
    });
    // As mcp-cli splits it, not knowing the servers.
    const split = (tool: string) => ({ server: 'github.com', tool: `up/docs${tool}` });
    expect((await ask('info', split('/tool_001'))).result).toMatchObject({ server: name, name: 'tool_001' });
    expect((await ask('call', { ...split('/tool_001'), arguments: {} })).result).toMatchObject({
      output: 'tool_001 executed successfully',
    });
    expect((await ask('info', split(''))).error?.message).toBe(
      `'${name}' is a server. \`mcp-cli tools ${name}\` lists its tools.`
    );

    const proposals = [{ tool: `${name}/tool_000`, description: 'Run tool zero; it only reports success.' }];
    expect((await ask('describe', { action: 'apply', proposals })).result).toMatchObject({
      applied: [`${name}/tool_000`],
    });
    expect((await ask('describe', { action: 'revert', tool: `${name}/tool_000` })).result).toEqual({
      reverted: [`${name}/tool_000`],
    });

    fixture.compressionCache.saveCompressed(name, 'tool_000', 'Tool 001 thing.', ORIGINAL_000);
    const audit = (await ask('audit', { requeue: true })).result as { requeued: number; confusable: unknown[] };
    expect(audit.confusable).toHaveLength(1);
    expect(audit.requeued).toBe(1);
  }, 20000);

  it('tells the tools of servers apart whose names begin alike', async () => {
    const tools = (...names: string[]) => ({
      command: process.execPath,
      args: [MOCK_SERVER],
      env: { MOCK_TOOL_COUNT: String(names.length), MOCK_TOOL_NAMES: names.join(',') },
    });
    const { ask } = setup({ mcpServers: { a: tools('b/only', 'b/both'), 'a/b': tools('both', 'here') } });
    const call = (tool: string) => ask('call', { server: 'a', tool, arguments: {} });
    expect((await call('b/only')).result).toMatchObject({ output: 'b/only executed successfully' });
    expect((await call('b/here')).result).toMatchObject({ output: 'here executed successfully' });
    expect((await call('b/both')).error?.message).toBe(
      "'a/b/both' may mean 'both' of server 'a/b' or 'b/both' of server 'a'. Rename one of the servers in servers.json."
    );
    // Neither has it: the more specific name is the likelier one.
    expect((await ask('info', { server: 'a', tool: 'b/none' })).error?.message).toContain("not found on server 'a/b'");
  }, 20000);

  it('keeps apart what is written for names with colons', async () => {
    const names = 'admin,admin:users:list,admin:users:drop';
    const env = { MOCK_TOOL_COUNT: '3', MOCK_TOOL_NAMES: names };
    const server = 'plugin:data:hex';
    const { ask } = setup({ mcpServers: { [server]: { command: process.execPath, args: [MOCK_SERVER], env } } });
    const proposals = names.split(',').map((tool) => ({ server, tool, description: `Does ${tool} and reports it.` }));
    const applied = (await ask('describe', { action: 'apply', proposals })).result as { applied: string[] };
    expect(applied.applied).toEqual(proposals.map(({ tool }) => `${server}/${tool}`));

    const listed = (await ask('tools')).result as { tools: Array<{ tool: string; description: string }> };
    expect(listed.tools.map(({ tool, description }) => [tool, description])).toEqual(
      proposals.map(({ tool, description }) => [tool, description])
    );
    expect((await ask('describe', { action: 'revert', tool: `${server}/admin:users:list` })).result).toEqual({
      reverted: [`${server}/admin:users:list`],
    });
  }, 20000);

  it('audits compressions and re-queues the confusable ones', async () => {
    const { ask, fixture } = setup(mockConfig({ mcpServers: [
      { name: 'mock', command: process.execPath, args: [MOCK_SERVER], env: { MOCK_TOOL_COUNT: '2' } },
    ] }));
    const original = (index: number) =>
      `Original verbose description for tool_00${index}, long enough that compressing it would visibly change the character count reported by the coverage numbers.`;
    fixture.compressionCache.saveCompressed('mock', 'tool_000', 'Tool 001 thing.', original(0));

    const plain = (await ask('audit')).result as { requeued: number; checked: number };
    expect(plain).toMatchObject({ checked: 1, requeued: 0 });
    const requeued = (await ask('audit', { requeue: true })).result as { requeued: number; confusable: unknown[] };
    expect(requeued.requeued).toBe(requeued.confusable.length);
  }, 20000);

  it('re-queues a confusable compression that was made under another server name', async () => {
    const { ask, fixture } = setup(mockConfig({ mcpServers: [
      { name: 'mock', command: process.execPath, args: [MOCK_SERVER], env: { MOCK_TOOL_COUNT: '2' } },
    ] }));
    // Nothing is stored under mock/tool_000: this one is shown there because
    // the same tool, by its description, goes by another server name elsewhere.
    const original =
      'Original verbose description for tool_000, long enough that compressing it would visibly change the character count reported by the coverage numbers.';
    fixture.compressionCache.saveCompressed('other', 'tool_000', 'Tool 001 thing.', original);

    const audit = (await ask('audit', { requeue: true })).result as { requeued: number; confusable: unknown[] };
    expect(audit.confusable.length).toBeGreaterThan(0);
    expect(audit.requeued).toBe(audit.confusable.length);
    expect(fixture.compressionCache.getCompressedDescription('mock', 'tool_000', original)).toBeUndefined();
  }, 20000);

  it('lists, describes and calls a tool that says little', async () => {
    const { ask } = setup(mockConfig({ mcpServers: [
      { name: 'mock', command: process.execPath, args: [MOCK_SERVER], env: { MOCK_TOOL_COUNT: '1', MOCK_BARE_TOOL: '1' } },
    ] }));
    const tools = (await ask('tools')).result as { tools: Array<{ tool: string; description: string }> };
    expect(tools.tools).toContainEqual(expect.objectContaining({ tool: 'bare', description: '' }));
    expect((await ask('info', { server: 'mock', tool: 'bare' })).result).toMatchObject({ description: '' });
    const called = (await ask('call', { server: 'mock', tool: 'bare', arguments: {} })).result as { output: string };
    expect(called.output).toMatch(/^\[image: image\/png, 3 bytes, saved to .*mcp_media_.*\.png\]\nbare done$/);
  }, 20000);

  it('runs the describe workflow: next, review, apply and revert', async () => {
    const { ask, fixture } = setup();
    const next = (await ask('describe', { action: 'next', limit: 2, mode: 'compress' })).result as {
      items: unknown[];
      mode: string;
    };
    expect(next).toMatchObject({ mode: 'compress' });
    expect(next.items).toHaveLength(2);

    const proposals = [{ server: 'mock', tool: 'tool_000', description: 'Run tool zero; it only reports success.' }];
    const review = (await ask('describe', { action: 'review', proposals })).result as { accepted: number };
    expect(review.accepted).toBe(1);
    const applied = (await ask('describe', { action: 'apply', proposals })).result as { applied: string[] };
    expect(applied.applied).toEqual(['mock/tool_000']);
    expect(fixture.persistence.save).toHaveBeenCalled();

    expect((await ask('describe', { action: 'revert', tool: 'mock/tool_000' })).result).toEqual({
      reverted: ['mock/tool_000'],
    });
    // One that is shown under this name, and stored under another.
    const { description } = (await ask('info', { server: 'mock', tool: 'tool_001' })).result as { description: string };
    fixture.compressionCache.saveCompressed('other', 'tool_001', 'x', description);
    expect((await ask('describe', { action: 'revert', tool: 'mock/tool_001' })).result).toEqual({
      reverted: ['mock/tool_001'],
    });
    expect(fixture.compressionCache.getAllCached()).toEqual([]);

    fixture.compressionCache.saveCompressed('mock', 'tool_001', 'x', 'y');
    fixture.compressionCache.saveCompressed('other', 'tool_001', 'x', 'y');
    expect((await ask('describe', { action: 'revert', all: true })).result).toEqual({
      reverted: ['mock/tool_001', 'other/tool_001'],
    });
    expect((await ask('describe', { action: 'revert', tool: 'nope' })).result).toEqual({ reverted: [] });
    expect((await ask('describe', { action: 'dance' })).error?.message).toContain('Unknown describe action');
  }, 20000);

  it('compresses through the configured endpoint, or explains how to set one up', async () => {
    const without = setup();
    expect((await without.ask('compress')).error?.message).toContain('No compressor configured');
    views?.closeAll();
    await fixture?.cleanup();

    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const content = JSON.stringify([
        { serverName: 'mock', toolName: 'tool_000', description: 'Zero.' },
        { serverName: 'mock', toolName: 'tool_001', description: 'One.' },
      ]);
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    });
    try {
      const { ask } = setup(mockConfig({ compressor: { url: 'http://localhost:1/v1', model: 'tiny' } }));
      expect((await ask('compress', { limit: 2 })).result).toMatchObject({
        compressed: 2,
        attempted: 2,
        remaining: 1,
      });
      expect((await ask('compress', { limit: 1 })).result).toMatchObject({ compressed: 0, attempted: 1 });
    } finally {
      fetchMock.mockRestore();
    }
  }, 20000);

  it('runs scripts, reports stats and status, and rejects what it does not know', async () => {
    const { ask, cli, fixture } = setup();
    expect((await ask('script', { steps: 'nope' })).error?.message).toContain('must be an array');
    const script = (await ask('script', {
      steps: [
        { id: 'a', server: 'mock', tool: 'tool_000', arguments: { input: '{"x":1}' }, want: { x: 'integer' } },
      ],
    })).result as { steps: Array<{ output: string }> };
    expect(JSON.parse(script.steps[0].output)).toEqual({ x: 1 });

    expect((await ask('stats', { detailLevel: 'full' })).result).toMatchObject({ summary: { toolsTotal: 3 } });
    expect((await ask('stats')).result).toMatchObject({ summary: { toolsTotal: 3 } });

    const status = (await ask('daemon-status')).result as { servers: Array<{ name: string }>; connectedServers: number };
    expect(status.servers.map((server) => server.name)).toEqual(['mock']);
    expect(status.connectedServers).toBe(1);
    const ping = await cli.handle({ id: '1', method: 'daemon-status', params: { ping: true } });
    expect(ping.result).toMatchObject({ running: true });

    // No context: an older mcp-cli, answered from the daemon's own directory.
    const legacy = await cli.handle({ id: '2', method: 'tools' });
    expect((legacy.result as { count: number }).count).toBe(3);

    expect((await ask('dance' as IPCMethod)).error?.message).toBe('Unknown method: dance');
    expect(fixture.pool.statuses()).toHaveLength(1);
  }, 20000);

  it('answers missing or malformed parameters without crashing', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(JSON.stringify({ choices: [{ message: { content: '[]' } }] }), { status: 200 })
    );
    try {
      const { ask, fixture } = setup(mockConfig({ compressor: { url: 'http://localhost:1/v1', model: 'tiny' } }));
      expect((await ask('search')).result).toMatchObject({ tools: [] });
      expect((await ask('info')).error?.message).toBe("Server '' is not configured. Configured: mock.");
      expect((await ask('call')).error?.message).toContain('not configured');
      expect((await ask('payload-shape', { where: 'x' })).error).toBeDefined();
      expect((await ask('suggest')).result).toMatchObject({ suggestion: { runnable: false } });
      expect((await ask('payload-read')).error).toBeDefined();
      expect((await ask('payload-find')).error).toBeDefined();
      expect((await ask('describe')).error?.message).toContain('Unknown describe action');
      expect((await ask('describe', { action: 'next' })).result).toMatchObject({ mode: 'rewrite' });
      expect((await ask('describe', { action: 'next', server: 'mock', tool: 'mock/tool_001' })).result).toMatchObject({
        items: [expect.objectContaining({ tool: 'tool_001' })],
      });
      const plain = (await ask('info', { server: 'mock', tool: 'tool_000' })).result as Record<string, unknown>;
      expect(plain).not.toHaveProperty('title');
      expect(plain).not.toHaveProperty('annotations');
      expect((await ask('describe', { action: 'revert' })).result).toEqual({ reverted: [] });
      expect((await ask('describe', { action: 'apply', proposals: [{ server: 'mock', tool: 'nope', description: 'x' }] }))
        .result).toMatchObject({ applied: [] });
      expect((await ask('audit', { requeue: true })).result).toMatchObject({ requeued: 0 });
      expect((await ask('compress')).result).toMatchObject({ attempted: 3 });

      // A short compressed description is listed whole.
      fixture.compressionCache.saveCompressed(
        'mock',
        'tool_000',
        'Zero.',
        'Original verbose description for tool_000, long enough that compressing it would visibly change the character count reported by the coverage numbers.'
      );
      const tools = (await ask('tools')).result as { tools: Array<{ tool: string; description: string }> };
      expect(tools.tools.find((tool) => tool.tool === 'tool_000')?.description).toBe('Zero.');
    } finally {
      fetchMock.mockRestore();
    }
  }, 20000);

  it('reports something thrown that is not an Error', async () => {
    const { ask, fixture } = setup();
    jest.spyOn(fixture.payloadStore, 'read').mockImplementation(() => {
      throw 'store offline';
    });
    expect((await ask('payload-read', { id: 'x' })).error).toEqual({ code: -1, message: 'Unknown error' });
  }, 20000);

  it('turns a failure into an error response', async () => {
    const { ask, fixture } = setup();
    const response = await ask('payload-read', { id: 'missing' });
    expect(response.error?.code).toBe(-1);
    expect(fixture.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'payload-read' }),
      'Request handler error'
    );
  }, 20000);
});

describe('CliViews', () => {
  function fakeView() {
    return { close: jest.fn() } as unknown as CliView;
  }
  /** The view a request from there is answered with. */
  const viewOf = (views: CliViews, cwd: string, env: Record<string, string> = {}) =>
    views.use({ cwd, env }, async (view) => view);

  it('reuses a view per directory and environment, ignoring shell bookkeeping', async () => {
    const create = jest.fn((_context: ClientContext) => fakeView());
    const views = new CliViews(create);
    const a = await viewOf(views, '/p', { TOKEN: 'a', PWD: '/p', SHLVL: '1' });
    expect(await viewOf(views, '/p', { TOKEN: 'a', PWD: '/elsewhere', SHLVL: '3' })).toBe(a);
    expect(await viewOf(views, '/p', { TOKEN: 'b' })).not.toBe(a);
    expect(await viewOf(views, '/q', { TOKEN: 'a' })).not.toBe(a);
    expect(views.size).toBe(3);
    expect(create.mock.calls[0][0]).toMatchObject({ id: expect.stringMatching(/^cli-/), cwd: '/p' });
    views.closeAll();
    expect(a.close).toHaveBeenCalled();
    expect(views.size).toBe(0);
  });

  it('keeps a view open while a call runs, however long, and for a while after', async () => {
    let now = 0;
    const views = new CliViews(() => fakeView(), { idleMs: 1000, now: () => now });
    let finish!: () => void;
    let used!: CliView;
    const call = views.use({ cwd: '/p', env: {} }, (view) => {
      used = view;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    now = 5000;
    views.sweep();
    expect(views.busy).toBe(true);
    expect(used.close).not.toHaveBeenCalled();
    finish();
    await call;
    views.sweep();
    expect(views.busy).toBe(false);
    expect(used.close).not.toHaveBeenCalled();
    now = 6000;
    views.sweep();
    expect(used.close).toHaveBeenCalled();
  });

  it('closes views nobody used for a while', async () => {
    let now = 0;
    const views = new CliViews(() => fakeView(), { idleMs: 1000, now: () => now });
    const old = await viewOf(views, '/old');
    now = 600;
    const fresh = await viewOf(views, '/fresh');
    now = 1000;
    views.sweep();
    expect(old.close).toHaveBeenCalled();
    expect(fresh.close).not.toHaveBeenCalled();
    now = 2000;
    views.sweep();
    expect(views.size).toBe(0);
    views.sweep();
  });

  it('sweeps on a timer that stops once no view is left', async () => {
    jest.useFakeTimers();
    try {
      const views = new CliViews(() => fakeView());
      const view = await viewOf(views, '/p');
      await jest.advanceTimersByTimeAsync(CLI_VIEW_IDLE_MS + CLI_VIEW_IDLE_MS / 2);
      expect(view.close).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
      views.closeAll();
    } finally {
      jest.useRealTimers();
    }
  });
});

it('builds the default CLI view with the daemon settings', async () => {
  const fixture = daemonFixture();
  try {
    const view = cliViewFactory(fixture.pool, fixture.services, fixture.models)({
      id: 'cli-x',
      cwd: fixture.project,
      env: fixture.env,
    });
    await view.view.connected();
    expect(view.threshold()).toBe(15_000);
    expect(view.policy()).toEqual({ noCompressPatterns: [], fallbackBehavior: 'original' });
    expect(view.view.backends.getAuthFailureConfirmer()).toBeUndefined();

    // A directory with no configuration at all.
    const empty = cliViewFactory(fixture.pool, fixture.services, fixture.models)({
      id: 'cli-y',
      cwd: fixture.home,
      env: fixture.env,
    });
    await empty.view.connected();
    expect(empty.view.config()).toBeNull();
    expect(empty.policy()).toEqual({ noCompressPatterns: [], fallbackBehavior: 'original' });
    empty.close();
    expect(view.model()).toBeUndefined();
    view.close();
  } finally {
    await fixture.cleanup();
  }
});
