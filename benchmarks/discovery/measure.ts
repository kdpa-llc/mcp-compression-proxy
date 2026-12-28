import { META_TOOLS, MetaTools, type MetaToolDeps } from '../../src/native/meta-tools.js';
import type { CatalogTool } from '../../src/mcp/tool-catalog.js';
import type { SemanticScorer, ToolSearch } from '../../src/search/tool-search.js';

export interface ToolContract {
  server: string;
  name: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
}

export interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  [key: string]: unknown;
}

/** One tool a request cannot do without, and the fields of it that matter. */
export interface Need {
  /** `server/tool` */
  tool: string;
  inputs: string[];
  /** Paths into the output schema, such as `users[].email`. */
  outputs: string[];
}

export interface DiscoveryRequest {
  kind: 'task' | 'field' | 'several-tools' | 'unsupported' | 'unsupported-near-miss';
  query: string;
  /** Empty when no tool in the catalog can do it. */
  needs: Need[];
}

export interface DiscoveryCatalog {
  version: number;
  tools: ToolContract[];
  requests: DiscoveryRequest[];
}

/** A way of finding tools. It ranks them; running one stays with the proxy. */
export interface Mode {
  name: string;
  search: Pick<ToolSearch, 'search'>;
  /** Lists tools in no order and with their schemas, so there is nothing to put first or open. */
  unranked?: true;
  /** Throws when a part of the mode did not answer, which would otherwise pass for a poorer ranking. */
  assertAnswered?(): void;
}

export interface Share {
  hit: number;
  of: number;
}

export interface ModeReport {
  mode: string;
  /** Requests for one tool that put it first. */
  first?: Share;
  /** Needed tools that are in the shortlist. */
  tools: Share;
  /** Needed arguments and result fields that can be read once a listed tool is opened. */
  inputs: Share;
  outputs: Share;
  /** Requests no tool can serve that were answered with an empty shortlist. */
  rejected: Share;
  /** Requests a tool can serve that were answered with an empty shortlist. */
  wronglyRejected: Share;
  /** Tools listed per request. */
  shortlist: number;
  /** Bytes a client reads per request. */
  bytes: {
    /** The names and short descriptions, then the schemas of each needed tool among them. */
    onDemand?: number;
    /** The whole contract of every tool in the shortlist. */
    contracts: number;
  };
  ms: { median: number; p95: number };
  /** Every needed tool that was not in the shortlist. */
  missed: Array<{ query: string; tool: string }>;
  /** Every request no tool can serve that was given tools all the same. */
  notRejected: string[];
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf-8');

export function catalogTools(catalog: DiscoveryCatalog): CatalogTool[] {
  return catalog.tools.map(({ server, name, description, inputSchema, outputSchema }) => ({
    serverName: server,
    toolName: name,
    description,
    inputSchema: inputSchema as CatalogTool['inputSchema'],
    outputSchema: outputSchema as CatalogTool['outputSchema'],
  }));
}

/** Whether a schema declares a path such as `events[].start`. */
export function declares(schema: JsonSchema | undefined, path: string): boolean {
  let current = schema;
  for (const step of path.split('.')) {
    const property = current?.properties?.[step.replace('[]', '')];
    current = step.endsWith('[]') ? property?.items : property;
  }
  return current !== undefined;
}

/** `p` of the values at or below the answer; the values must not be empty. */
export function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}

/** Lists the whole catalog whatever is asked: what a client sees without discovery. */
export function listEverything(catalog: DiscoveryCatalog): Mode {
  const hits = catalog.tools.map(({ server, name, description }) => ({ server, tool: name, description, score: 0 }));
  return {
    name: 'Every tool listed',
    unranked: true,
    search: { search: async () => ({ hits, total: hits.length, signals: [] }) },
  };
}

/**
 * A scorer that remembers when it had no answer. ToolSearch goes on without a
 * signal that fails, which is right in use and would falsify a measurement.
 */
export function watched(scorer: SemanticScorer): SemanticScorer & { assertAnswered(): void } {
  let problem: string | undefined;
  return {
    async score(query, tools) {
      try {
        const scores = await scorer.score(query, tools);
        if (!scores) problem ??= `no answer for "${query}"`;
        return scores;
      } catch (error) {
        problem ??= String(error);
        throw error;
      }
    },
    assertAnswered() {
      if (problem) throw new Error(`Measured without one of its signals: ${problem}`);
    },
  };
}

/**
 * Measure one mode on every request.
 *
 * What a client can read comes from the proxy's own search_tools and get_tool,
 * so the numbers are of the text it would really receive. The client is taken
 * to open exactly the needed tools it finds: the choice after the shortlist is
 * a model's, and is not measured here.
 */
export async function measure(
  catalog: DiscoveryCatalog,
  mode: Mode,
  { limit = 5, rounds = 1 }: { limit?: number; rounds?: number } = {}
): Promise<ModeReport> {
  const tools = catalogTools(catalog);
  const contracts = new Map(catalog.tools.map((tool) => [`${tool.server}/${tool.name}`, tool]));
  const proxy = new MetaTools({
    catalog: {
      list: async () => tools,
      find: async (server: string, tool: string) => tools.find((t) => t.serverName === server && t.toolName === tool),
    },
    search: mode.search as ToolSearch,
    compression: { getCompressedDescription: () => undefined },
  } as unknown as MetaToolDeps);
  const read = async (name: string, args: Record<string, unknown>) => {
    const result = await proxy.call(name, args);
    const text = (result.content[0] as { text: string }).text;
    if (result.isError) throw new Error(text);
    return { text, value: JSON.parse(text) };
  };

  const share = (): Share => ({ hit: 0, of: 0 });
  const count = (into: Share, hit: boolean) => {
    into.of++;
    if (hit) into.hit++;
  };
  const report: ModeReport = {
    mode: mode.name,
    tools: share(),
    inputs: share(),
    outputs: share(),
    rejected: share(),
    wronglyRejected: share(),
    shortlist: 0,
    bytes: { contracts: 0 },
    ms: { median: 0, p95: 0 },
    missed: [],
    notRejected: [],
  };
  const first = share();
  let shown = 0;

  for (const { query, needs } of catalog.requests) {
    const listed = await read(META_TOOLS.searchTools, { query, limit });
    const shortlist = (listed.value.tools as Array<{ server: string; tool: string }>).map(
      ({ server, tool }) => `${server}/${tool}`
    );
    report.shortlist += shortlist.length;
    shown += bytes(listed.text);
    report.bytes.contracts += bytes(JSON.stringify(shortlist.map((key) => contracts.get(key))));
    count(needs.length === 0 ? report.rejected : report.wronglyRejected, shortlist.length === 0);
    if (needs.length === 0 && shortlist.length > 0) report.notRejected.push(query);
    if (needs.length === 1) count(first, shortlist[0] === needs[0].tool);

    for (const { tool, inputs, outputs } of needs) {
      const found = shortlist.includes(tool);
      count(report.tools, found);
      if (!found) report.missed.push({ query, tool });
      const [server, name] = tool.split('/');
      const opened = found ? await read(META_TOOLS.getTool, { server, tool: name }) : undefined;
      if (opened) shown += bytes(opened.text);
      for (const path of inputs) count(report.inputs, declares(opened?.value.inputSchema, path));
      for (const path of outputs) count(report.outputs, declares(opened?.value.outputSchema, path));
    }
  }
  const asked = catalog.requests.length;
  report.shortlist = Math.round((report.shortlist / asked) * 100) / 100;
  if (!mode.unranked) {
    report.first = first;
    report.bytes.onDemand = Math.round(shown / asked);
  }
  report.bytes.contracts = Math.round(report.bytes.contracts / asked);

  // Timed apart from the above, which has already warmed every index.
  const times: number[] = [];
  for (let round = 0; round < rounds; round++) {
    for (const { query } of catalog.requests) {
      const start = performance.now();
      await mode.search.search(query, limit);
      times.push(performance.now() - start);
    }
  }
  const ms = (p: number) => Math.round(percentile(times, p) * 1000) / 1000;
  report.ms = { median: ms(0.5), p95: ms(0.95) };
  mode.assertAnswered?.();
  return report;
}

/** The reports as a Markdown table. */
export function table(reports: ModeReport[]): string {
  const of = (share?: Share) => (share ? `${share.hit} / ${share.of}` : '–');
  const rows = reports.map((r) => [
    r.mode,
    of(r.first),
    of(r.tools),
    of(r.inputs),
    of(r.outputs),
    of(r.rejected),
    of(r.wronglyRejected),
    r.shortlist.toFixed(1),
    String(r.bytes.onDemand ?? '–'),
    String(r.bytes.contracts),
    r.ms.median.toFixed(2),
    r.ms.p95.toFixed(2),
  ]);
  const head = [
    'Mode',
    'Right tool first',
    'Needed tools found',
    'Needed arguments',
    'Needed result fields',
    'Unsupported rejected',
    'Supported rejected',
    'Shortlist',
    'Bytes, schemas on demand',
    'Bytes, whole contracts',
    'Median ms',
    'p95 ms',
  ];
  return [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}
