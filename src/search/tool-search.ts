import type { CatalogTool } from '../mcp/tool-catalog.js';
import { beginning } from '../utils/whole-cut.js';
import { alphabetical, Bm25Index } from './bm25.js';
import { splitWords } from './text.js';
import { toolKey, type UsageLog } from './usage-log.js';

/**
 * Similarity of each tool to a query from a model, keyed `server/tool`.
 * Returns undefined while the model is unavailable or still indexing, so
 * search degrades to lexical ranking instead of waiting.
 */
export interface SemanticScorer {
  score(query: string, tools: CatalogTool[]): Promise<Map<string, number> | undefined>;
}

export interface ToolSearchHit {
  server: string;
  tool: string;
  description: string;
  score: number;
}

export interface ToolSearchResult {
  hits: ToolSearchHit[];
  /** Matches before the limit was applied. */
  total: number;
  /** Which signals contributed: lexical always, semantic and usage when available. */
  signals: Array<'lexical' | 'semantic' | 'usage'>;
}

export const DEFAULT_SEARCH_LIMIT = 15;
/** Semantic neighbours taken as candidates even without a shared word. */
const SEMANTIC_CANDIDATES = 10;
/**
 * Reciprocal rank fusion constant. Small because catalogs are small: the
 * difference between rank 1 and rank 3 should matter.
 */
const RRF_K = 10;
/**
 * Semantic similarity counts half as much as a lexical match. Measured with
 * Needle 3 on the 30 `task` requests of benchmarks/discovery, before search
 * read result fields: lexical alone put the right tool first 17 times and in
 * the top five 23 times; equal weights gave 14 and 26; half weight 15 and 26.
 * Search shows a list, so the top-five gain is worth the small top-one cost.
 */
const WEIGHTS = { lexical: 1, semantic: 0.5, usage: 0.5 };

/** Result fields read from one schema; the outermost come first and say the most. */
const MAX_RESULT_FIELDS = 100;

/** A schema never changes, only gets replaced, so each is read once. */
const resultTexts = new WeakMap<object, string>();

/**
 * The names and descriptions of the fields a tool's results have. A request
 * often names what it wants back ("email address of a teammate"), and that
 * may appear nowhere else: get_users says only "basic profile information".
 * Measured in benchmarks/discovery.
 */
function resultText(schema: object | undefined): string {
  if (!schema) return '';
  const known = resultTexts.get(schema);
  if (known !== undefined) return known;

  const words: string[] = [];
  const pending: unknown[] = [schema];
  let fields = 0;
  // Grows while it is walked: a level at a time, and no nesting is too deep.
  for (const next of pending) {
    if (typeof next !== 'object' || next === null) continue;
    const node = next as Record<string, unknown>;
    if (typeof node.description === 'string') words.push(node.description);
    for (const [name, field] of Object.entries(node.properties ?? {})) {
      if (++fields > MAX_RESULT_FIELDS) break;
      words.push(name);
      pending.push(field);
    }
    pending.push(node.items);
    for (const key of ['anyOf', 'oneOf', 'allOf', '$defs', 'definitions']) {
      pending.push(...Object.values(node[key] ?? {}));
    }
  }
  const text = words.join(' ');
  resultTexts.set(schema, text);
  return text;
}

/** What a listing shows of a description: about 60 characters. */
export function shortDescription(description: string): string {
  return description.length > 60 ? beginning(description, 57) + '...' : description;
}

function normalise(text: string): string {
  return splitWords(text).join(' ');
}

/** Best first; tools that score the same in an order that does not depend on their servers'. */
function byScore(a: [string, number], b: [string, number]): number {
  return b[1] - a[1] || alphabetical(a[0], b[0]);
}

/**
 * Ranked tool search: BM25 over names, descriptions and declared result
 * fields, fused with model similarity and learned usage when those are
 * available.
 *
 * Every signal is optional except the lexical one, so search works with no
 * model installed and nothing recorded, and each added signal can only add
 * candidates and reorder them.
 */
export class ToolSearch {
  /** Kept from one search to the next: a catalog rarely changes in between. */
  private index = new Bm25Index([]);
  /** Tool names as a query is compared with them, by tool key. */
  private names = new Map<string, { name: string; full: string }>();

  constructor(
    private readonly catalog: { list(): Promise<CatalogTool[]> },
    private readonly compression: {
      getCompressedDescription(
        serverName: string,
        toolName: string,
        liveOriginal?: string
      ): string | undefined;
    },
    private readonly options: { usage?: UsageLog; semantic?: SemanticScorer } = {}
  ) {}

  /**
   * `record: false` keeps internal lookups (suggest, lazy-mode helpers) out of
   * the usage log, whose quality numbers describe searches agents made.
   */
  async search(
    query: string,
    limit = DEFAULT_SEARCH_LIMIT,
    options: { record?: boolean } = {}
  ): Promise<ToolSearchResult> {
    const tools = await this.catalog.list();
    const byKey = new Map(tools.map((tool) => [toolKey(tool.serverName, tool.toolName), tool]));
    const signals: ToolSearchResult['signals'] = ['lexical'];
    const fused = new Map<string, number>();
    const add = (key: string, weight: number, rank: number) => {
      fused.set(key, (fused.get(key) ?? 0) + weight / (RRF_K + rank));
    };

    this.reindex(tools);
    this.index.search(query).forEach((hit, rank) => add(hit.id, WEIGHTS.lexical, rank + 1));
    const names = this.names;

    const semantic = await this.options.semantic?.score(query, tools).catch(() => undefined);
    if (semantic && semantic.size > 0) {
      signals.push('semantic');
      [...semantic]
        .sort(byScore)
        .slice(0, SEMANTIC_CANDIDATES)
        .forEach(([key], rank) => add(key, WEIGHTS.semantic, rank + 1));
    }

    const usage = this.options.usage?.scores(query);
    if (usage && usage.size > 0) {
      signals.push('usage');
      [...usage]
        .filter(([key]) => byKey.has(key))
        .sort(byScore)
        .forEach(([key], rank) => add(key, WEIGHTS.usage, rank + 1));
    }

    // Someone who types a tool's exact name wants that tool first, whatever
    // the descriptions say. Substring matches keep the old search's recall.
    const needle = normalise(query);
    if (needle) {
      for (const [key, { name, full }] of names) {
        if (name === needle || full === needle) {
          add(key, 10, 0);
        } else if (full.includes(needle)) {
          add(key, WEIGHTS.lexical, RRF_K);
        }
      }
    }

    const ranked = [...fused].filter(([key]) => byKey.has(key)).sort(byScore);

    const hits = ranked.slice(0, Math.max(1, limit)).map(([key, score]) => {
      const tool = byKey.get(key) as CatalogTool;
      const description =
        this.compression.getCompressedDescription(tool.serverName, tool.toolName, tool.description) ||
        tool.description ||
        '';
      return {
        server: tool.serverName,
        tool: tool.toolName,
        description: shortDescription(description),
        score: Math.round(score * 1000) / 1000,
      };
    });

    if (options.record !== false) {
      this.options.usage?.recordSearch(
        query,
        hits.map((hit) => toolKey(hit.server, hit.tool))
      );
    }

    return { hits, total: ranked.length, signals };
  }

  /** Bring the index in line with these tools and their descriptions. */
  private reindex(tools: CatalogTool[]): void {
    const index = this.index.update(
      tools.map((tool) => ({
        id: toolKey(tool.serverName, tool.toolName),
        name: `${tool.serverName} ${tool.toolName} ${tool.title ?? ''}`,
        text: `${tool.description ?? ''} ${
          this.compression.getCompressedDescription(tool.serverName, tool.toolName, tool.description) ?? ''
        }`,
        extra: resultText(tool.outputSchema),
      }))
    );
    if (index === this.index) return;
    this.index = index;
    this.names = new Map(
      tools.map(({ serverName, toolName }) => [
        toolKey(serverName, toolName),
        { name: normalise(toolName), full: normalise(`${serverName} ${toolName}`) },
      ])
    );
  }
}
