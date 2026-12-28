import { testProcessEnv } from '../helpers/test-process-env.js';
/**
 * Lazy tool exposure in the native proxy.
 *
 * With toolExposure "lazy" a client sees a handful of discovery tools instead
 * of every backend schema, and reaches backend tools through search_tools,
 * get_tool and call_tool - the mcp-cli flow, over plain MCP. Runs the built
 * proxy with the Node stand-in for the Needle bridge.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

describe('native proxy in lazy exposure', () => {
  let client: Client;
  let testHome: string;

  function textOf(result: unknown): string {
    const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
    return (content ?? []).map((part) => part.text ?? '').join('\n');
  }

  async function call(name: string, args: Record<string, unknown>) {
    return client.callTool({ name, arguments: args });
  }

  beforeAll(async () => {
    testHome = mkdtempSync(join(tmpdir(), 'mcp-lazy-'));
    const configDir = join(testHome, '.mcp-compression-proxy');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'servers.json'),
      JSON.stringify({
        mcpServers: [
          {
            name: 'multi',
            command: 'node',
            args: [join(process.cwd(), 'tests/__mocks__/multi-tool-server.js')],
          },
        ],
        toolExposure: 'lazy',
        pinnedTools: ['multi__tool_001'],
        excludeTools: ['multi__tool_002'],
        model: {
          provider: 'needle',
          command: process.execPath,
          args: [join(process.cwd(), 'tests/__mocks__/fake-model-bridge.js')],
        },
      })
    );

    const transport = new StdioClientTransport({
      command: 'node',
      args: [join(process.cwd(), 'dist/index.js')],
      env: { ...testProcessEnv(testHome), MOCK_TOOL_COUNT: '4', LOG_LEVEL: 'error' },
    });
    client = new Client({ name: 'lazy-test', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
  }, 20000);

  afterAll(async () => {
    await client?.close();
    rmSync(testHome, { recursive: true, force: true });
  });

  it('lists three discovery tools and the pinned tools instead of every backend schema', async () => {
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name)).toEqual([
      'mcp-compression-proxy__search_tools',
      'mcp-compression-proxy__get_tool',
      'mcp-compression-proxy__call_tool',
      'multi__tool_001',
    ]);
  });

  it('finds, describes and calls a tool that is not listed', async () => {
    const found = JSON.parse(textOf(await call('mcp-compression-proxy__search_tools', { query: 'tool_003' })));
    expect(found.tools[0]).toMatchObject({ server: 'multi', tool: 'tool_003' });
    expect(found.tools.map((tool: { tool: string }) => tool.tool)).not.toContain('tool_002');

    const described = JSON.parse(
      textOf(await call('mcp-compression-proxy__get_tool', { server: 'multi', tool: 'tool_003' }))
    );
    expect(described.inputSchema.properties.input).toBeDefined();

    const ran = await call('mcp-compression-proxy__call_tool', { server: 'multi', tool: 'tool_003' });
    expect(textOf(ran)).toBe('tool_003 executed successfully');
  });

  it('refuses an excluded tool through call_tool too', async () => {
    const result = await call('mcp-compression-proxy__call_tool', { server: 'multi', tool: 'tool_002' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('excluded');
  });

  it('returns only the requested fields and items, keeping the full output', async () => {
    const output = JSON.stringify({
      items: [
        { id: 1, title: 'Login fails with SSO', body: 'x'.repeat(500) },
        { id: 2, title: 'Dark mode', body: 'y'.repeat(500) },
      ],
    });

    const shaped = JSON.parse(
      textOf(
        await call('mcp-compression-proxy__call_tool', {
          server: 'multi',
          tool: 'tool_003',
          arguments: { input: output },
          want: { items: [{ id: 'integer', title: 'string' }] },
          where: 'login',
        })
      )
    );

    expect(shaped.data).toEqual({ items: [{ id: 1, title: 'Login fails with SSO' }] });
    expect(shaped.meta.items).toMatchObject({ total: 2, kept: 1 });

    // The proxy's other tools are not listed here: they are called through call_tool,
    // and by their own names by a client that can call what it was not listed.
    const read = { id: shaped.source.id, all: true };
    const whole = `${output}\n[0-${output.length} of ${output.length} chars]`;
    const through = await call('mcp-compression-proxy__call_tool', {
      server: 'mcp-compression-proxy',
      tool: 'read_output',
      arguments: read,
    });
    expect(textOf(through)).toBe(whole);
    expect(textOf(await call('mcp-compression-proxy__read_output', read))).toBe(whole);
  });

  it('suggests a call, and runs it only for a confident read-only proposal', async () => {
    const proposal = JSON.parse(
      textOf(await call('mcp-compression-proxy__suggest_tool', { request: 'multi tool 003 input=hello' }))
    );
    expect(proposal.suggestion.proposal).toMatchObject({ tool: 'tool_003', arguments: { input: 'hello' } });
    expect(proposal.suggestion.runnable).toBe(false);
    expect(proposal.suggestion.runBlockedBy).toContain('readOnlyHint');

    const ran = await call('mcp-compression-proxy__suggest_tool', {
      request: 'multi tool 001 input=hello',
      run: true,
    });
    expect(textOf(ran)).toContain('tool_001 executed successfully');
  });
});
