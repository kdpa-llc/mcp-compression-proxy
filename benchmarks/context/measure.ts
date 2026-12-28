import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Logger } from 'pino';
import { PayloadStore, type NextCall, type StoredOutput } from '../../src/cli/payload-interceptor.js';
import type { ToolExposure } from '../../src/config/schema.js';
import type { BackendAccess } from '../../src/mcp/backend-access.js';
import { ToolCatalog } from '../../src/mcp/tool-catalog.js';
import { ProxySession } from '../../src/proxy/session.js';
import { CompressionCache } from '../../src/services/compression-cache.js';
import type { CompressionPersistence } from '../../src/services/compression-persistence.js';

/**
 * What the proxy costs an agent in context: the tool list it gives a client,
 * and what it takes to read an answer that is over the payload threshold.
 * Everything is asked of a real ProxySession over backends held in memory, so
 * the numbers are those of what a client receives.
 */

export interface BenchTool {
  server: string;
  name: string;
  description: string;
  inputSchema: object;
}

export interface Catalog {
  name: string;
  tools: BenchTool[];
  /** pinnedTools patterns: what lazy exposure keeps listed. */
  pinned: string[];
}

/** catalog.json: a catalog names its own tools, or takes the discovery benchmark's, all or by server. */
export interface CatalogFile {
  version: number;
  catalogs: Record<string, { pinned: string[]; tools?: BenchTool[]; servers?: string[] }>;
}

export function readCatalogs(file: CatalogFile, discovery: { tools: BenchTool[] }): Catalog[] {
  return Object.entries(file.catalogs).map(([name, { pinned, tools, servers }]) => ({
    name,
    pinned,
    tools: tools ?? discovery.tools.filter((tool) => !servers || servers.includes(tool.server)),
  }));
}

/** The characters of a tool list as a model is given it: names, descriptions and input schemas. */
export function listChars(tools: Array<{ name: string; description?: string; inputSchema: object }>): number {
  return JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })))
    .length;
}

/** About four characters to a token: enough to compare by, not to bill by. */
export function estimatedTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

type Answer = (tool: string) => CallToolResult;

/** Run `use` as the client of a proxy over the catalog's tools. */
async function withProxy<T>(
  catalog: Catalog,
  toolExposure: ToolExposure,
  answer: Answer,
  use: (client: Client) => Promise<T>
): Promise<T> {
  const servers = new Map<string, Tool[]>();
  for (const { server, name, description, inputSchema } of catalog.tools) {
    const tool = { name, description, inputSchema: inputSchema as Tool['inputSchema'] };
    servers.set(server, [...(servers.get(server) ?? []), tool]);
  }
  const backends: BackendAccess = {
    getConfiguredServerNames: () => [...servers.keys()],
    withClient: (server, operation) =>
      operation({
        client: {
          listTools: async () => ({ tools: servers.get(server) }),
          callTool: async ({ name }: { name: string }) => answer(name),
        } as unknown as Client,
        generation: 1,
        markFailure: () => undefined,
        invalidate: () => undefined,
      }),
    isToolExcluded: () => false,
    getExcludePatterns: () => [],
    getAuthRecoveryPolicy: () => ({ authErrorPatterns: [], authRetryTools: [] }),
    getAuthFailureConfirmer: () => undefined,
    getServerStatuses: () => [...servers.keys()].map((name) => ({ name, connected: true, state: 'ready' as const })),
  };
  const directory = mkdtempSync(join(tmpdir(), 'bench-context-'));
  const quiet = () => undefined;
  const logger = { debug: quiet, info: quiet, warn: quiet, error: quiet } as unknown as Logger;
  const payloadStore = new PayloadStore({ directory: join(directory, 'payloads') });
  const nothingKept = {
    load: async () => new Map(),
    save: quiet,
    clear: quiet,
    getCacheFilePath: () => join(directory, 'cache.json'),
  } as unknown as CompressionPersistence;
  const config = { servers: [], excludePatterns: [], noCompressPatterns: [], toolExposure, pinnedTools: catalog.pinned };
  const session = new ProxySession(
    { config: () => config, backends, catalog: new ToolCatalog(backends, logger, { ttlMs: 0 }), cwd: directory },
    {
      logger,
      payloadStore,
      compressionCache: new CompressionCache(logger, nothingKept),
      models: { get: () => undefined },
      usageLogFile: join(directory, 'usage.jsonl'),
    }
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'bench-context', version: '1.0.0' }, { capabilities: {} });
  try {
    await session.connect(serverSide);
    await client.connect(clientSide);
    return await use(client);
  } finally {
    await client.close();
    await session.close();
    payloadStore.destroy();
    rmSync(directory, { recursive: true, force: true });
  }
}

export interface ListSize {
  /** How the tools were listed: 'no proxy' is the backends connected without it. */
  listing: string;
  tools: number;
  chars: number;
}

/** The tool list of a catalog without the proxy, and through it in each exposure. */
export async function listSizes(catalog: Catalog): Promise<ListSize[]> {
  const sizes: ListSize[] = [
    { listing: 'no proxy', tools: catalog.tools.length, chars: listChars(catalog.tools) },
  ];
  for (const exposure of ['full', 'lazy', 'auto'] as const) {
    const tools = await withProxy(catalog, exposure, () => ({ content: [] }), async (client) => {
      const listed: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools({ cursor });
        listed.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return listed;
    });
    sizes.push({ listing: exposure, tools: tools.length, chars: listChars(tools) });
  }
  return sizes;
}

/** An answer a backend gives, and whether it repeats it as structured content, as many SDKs do. */
export interface BackendAnswer {
  name: string;
  output: string;
  structured: boolean;
}

/** A document of instructions, of the kind that has to be read to the end. */
export function documentOf(chars: number): string {
  let text = '# Deploying the staging site\n';
  for (let step = 1; text.length < chars; step++) {
    text += `\n## Step ${step}\n\nRun the check for step ${step}, read what it prints, and only then go on. "Skipping" a step is the usual cause of a failed deploy.\n`;
  }
  return text.slice(0, chars);
}

/** A list as JSON, of the kind an agent wants a few items or fields of. */
export function listOf(chars: number): string {
  const items: object[] = [];
  let text = '';
  for (let id = 1; text.length < chars; id++) {
    items.push({
      id,
      title: `Issue ${id}: login fails after "session" expiry`,
      state: id % 3 ? 'open' : 'closed',
      user: { login: `user${id % 7}` },
      labels: ['bug', 'auth'],
    });
    text = JSON.stringify({ items });
  }
  return text;
}

/** The answers measured: long but within the default limit of 15,000 characters, over it, and far over. */
export const ANSWERS: BackendAnswer[] = [
  { name: 'document, 13,065 chars', output: documentOf(13_065), structured: false },
  { name: 'the same, also as structured content', output: documentOf(13_065), structured: true },
  { name: 'document, 20,000 chars', output: documentOf(20_000), structured: true },
  { name: 'list as JSON, 60,078 chars', output: listOf(60_000), structured: false },
];

export interface AnswerCost {
  answer: string;
  chars: number;
  /** Characters of the first answer that hold the output itself, by what the client shows its model. */
  first: { content: number; structured: number };
  /** Calls it takes to have read it to the end, the first one included. */
  calls: number;
  /** Characters of all their answers. */
  read: { content: number; structured: number };
}

function textOf(result: CallToolResult): string {
  return result.content.map((item) => (item.type === 'text' ? item.text : '')).join('\n');
}

/** The call an answer's last line names for what follows, as a model reads it there. */
export function namedCall(text: string): NextCall | undefined {
  const found = /(?:Rest|Next \d+): (\S+) (\{.*\})[^{}]*\]$/.exec(text);
  return found ? { tool: found[1], arguments: JSON.parse(found[2]) } : undefined;
}

const READER: Catalog = {
  name: 'reader',
  pinned: ['docs__read'],
  tools: [{ server: 'docs', name: 'read', description: 'Read a document.', inputSchema: { type: 'object' } }],
};

/**
 * What it costs to read an answer to its end in lazy exposure, where the
 * proxy's read_output is not listed: only the calls the answers themselves
 * name are made, once going by the text and once by the structured content.
 */
export async function answerCost({ name, output, structured }: BackendAnswer): Promise<AnswerCost> {
  const given: CallToolResult = {
    content: [{ type: 'text', text: output }],
    ...(structured ? { structuredContent: { result: output } } : {}),
  };
  return withProxy(READER, 'lazy', () => given, async (client) => {
    const call = (tool: string, args: Record<string, unknown>) =>
      client.callTool({ name: tool, arguments: args }) as Promise<CallToolResult>;
    const first = await call('docs__read', {});
    const content = textOf(first);
    const stored = (first.structuredContent as { payload?: StoredOutput } | undefined)?.payload;
    const structuredForm = first.structuredContent ? JSON.stringify(first.structuredContent) : content;

    const readOn = async (next: NextCall | string | undefined) => {
      let calls = 0;
      let chars = 0;
      while (typeof next === 'object') {
        const page = textOf(await call(next.tool, next.arguments));
        calls++;
        chars += page.length;
        next = namedCall(page);
      }
      return { calls, chars };
    };
    const byText = await readOn(namedCall(content));
    const byData = await readOn(stored?.next);
    return {
      answer: name,
      chars: output.length,
      first: { content: content.length, structured: structuredForm.length },
      calls: 1 + Math.max(byText.calls, byData.calls),
      read: { content: content.length + byText.chars, structured: structuredForm.length + byData.chars },
    };
  });
}

const number = (value: number) => value.toLocaleString('en-US');

function aligned(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}

export function listTable(catalogs: Array<{ catalog: Catalog; sizes: ListSize[] }>): string {
  return aligned([
    ['Catalog', 'Listing', 'Tools', 'Characters', '~Tokens'],
    ...catalogs.flatMap(({ catalog, sizes }) =>
      sizes.map(({ listing, tools, chars }, row) => [
        row === 0 ? `${catalog.name} (${catalog.tools.length} tools, ${catalog.pinned.length} pinned)` : '',
        listing,
        number(tools),
        number(chars),
        number(estimatedTokens(chars)),
      ])
    ),
  ]);
}

export function answerTable(costs: AnswerCost[]): string {
  const both = ({ content, structured }: { content: number; structured: number }) =>
    `${number(content)} / ${number(structured)}`;
  return aligned([
    ['Answer', 'First answer', 'Calls to read it all', 'Characters read'],
    ...costs.map(({ answer, first, calls, read }) => [answer, both(first), String(calls), both(read)]),
  ]);
}
