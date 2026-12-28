import { Bm25Index } from '../search/bm25.js';
import { centerFor, centeredCosine } from '../models/embedding-index.js';
import type { ModelBackend } from '../models/types.js';
import { beginning, wholeCut } from '../utils/whole-cut.js';

/**
 * Reduce a tool's output to what the caller asked for, before it reaches the
 * agent's context.
 *
 * `want` is a shape, written like the answer you expect:
 *
 *   {"items": [{"number": "integer", "title": "string", "assignee": {"login": "string?"}}]}
 *
 * - an object lists the keys to keep (matched exactly, then ignoring case and
 *   `_`/`-`, then as a dotted path such as "user.login")
 * - a one-element array means "a list of this"
 * - a string leaf is a type: string, number, integer, boolean, object, array
 *   or any; `a|b|c` is one of those values; a trailing `?` makes it optional
 *
 * `where` keeps the items most relevant to a plain-English description: those
 * of the list that `want` names, or else of the output's main list.
 *
 * JSON output is projected deterministically - no model, nothing invented.
 * Text output needs the local model, which fills the shape from the text;
 * those values are marked as model-extracted with the model's confidence.
 * Either way the full output is kept by the caller as a payload, so a shaped
 * answer can always be checked against the source.
 */

export interface ShapeSpec {
  want?: unknown;
  where?: string;
  /** Items kept after `where` ranking, and the cap on model-extracted items. */
  limit?: number;
}

export interface ShapeMeta {
  method: 'projection' | 'model-extraction' | 'filter-only' | 'none';
  /** JSON Pointer of the list the shape was applied to, when one was found. */
  arrayPath?: string;
  /** Which of them were kept, unless all were. */
  items?: { total: number; kept: number; sourceIndexes?: number[] };
  filter?: { where: string; ranking: 'lexical' | 'lexical+semantic' };
  /** Required fields the source did not have; they are null in `data`. */
  missing: string[];
  /** Values whose type does not match the shape; kept as found. */
  mismatched: string[];
  /** Lowest model confidence among extracted records, when a model was used. */
  confidence?: number | null;
  notes: string[];
}

export interface ShapeResult {
  data: unknown;
  meta: ShapeMeta;
}

export const DEFAULT_WHERE_LIMIT = 20;
/** Characters of text per model extraction; Needle attends over ~1k tokens. */
const EXTRACT_CHUNK_CHARS = 2400;
const EXTRACT_CHUNK_OVERLAP = 200;
/** Item text embedded for `where` ranking. */
const EMBED_ITEM_CHARS = 1000;
const MAX_EMBEDDED_ITEMS = 300;
const LIST_KEYS = ['items', 'results', 'data', 'records', 'entries', 'nodes', 'list', 'values'];
const LEAF_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'any']);

interface Leaf {
  optional: boolean;
  type?: string;
  options?: string[];
}

function parseLeaf(spec: string): Leaf {
  let text = spec.trim();
  const optional = text.endsWith('?');
  if (optional) text = text.slice(0, -1).trim();
  if (text.includes('|')) {
    return { optional, options: text.split('|').map((option) => option.trim()).filter(Boolean) };
  }
  const type = text.toLowerCase();
  if (!LEAF_TYPES.has(type)) {
    throw new Error(
      `Unknown type "${spec}" in want; use string, number, integer, boolean, object, array, any, a|b|c, or add ? for optional`
    );
  }
  return { optional, type };
}

/** Accept the same top-level JSON-encoded shape for preflight and projection. */
function parseWant(want: unknown): unknown {
  return typeof want === 'string' && /^[[{]/.test(want.trim())
    ? JSON.parse(want)
    : want;
}

/** Check the entire requested shape before a caller performs a backend action. */
export function validateShapeSpec(spec: ShapeSpec): void {
  const ancestors = new Set<object>();
  const visit = (shape: unknown): void => {
    if (typeof shape === 'string') {
      const leaf = parseLeaf(shape);
      if (leaf.options?.length === 0) throw new Error('An enum in want must contain a value');
      return;
    }
    if (shape === null || typeof shape !== 'object') {
      throw new Error('want must be an object, a one-element list, or a type string');
    }
    if (ancestors.has(shape)) throw new Error('want must not contain a circular shape');
    ancestors.add(shape);
    if (Array.isArray(shape)) {
      if (shape.length !== 1) {
        throw new Error('A list in want must hold exactly one element: the shape of each item');
      }
      visit(shape[0]);
    } else {
      for (const child of Object.values(shape)) visit(child);
    }
    ancestors.delete(shape);
  };
  const want = parseWant(spec.want);
  if (want !== undefined) visit(want);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[_\-\s]/g, '');
}

/** A value by key: as written, ignoring case and `_`/`-`, or as a dotted path. */
function lookup(source: Record<string, unknown>, key: string): { found: boolean; value?: unknown } {
  if (Object.prototype.hasOwnProperty.call(source, key)) {
    return { found: true, value: source[key] };
  }
  const wanted = normaliseKey(key);
  for (const [candidate, value] of Object.entries(source)) {
    if (normaliseKey(candidate) === wanted) return { found: true, value };
  }
  if (key.includes('.')) {
    let current: unknown = source;
    for (const part of key.split('.')) {
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        return { found: false };
      }
      const next = lookup(current as Record<string, unknown>, part);
      if (!next.found) return { found: false };
      current = next.value;
    }
    return { found: true, value: current };
  }
  return { found: false };
}

/** Whether a present (non-null) value fits a leaf type. */
function matchesLeaf(value: unknown, leaf: Leaf): boolean {
  if (leaf.options) {
    return leaf.options.some((option) => option.toLowerCase() === String(value).toLowerCase());
  }
  switch (leaf.type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number';
    case 'integer':
      return Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'object':
      return typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    default:
      return true;
  }
}

interface ProjectionIssues {
  missing: string[];
  mismatched: string[];
}

/** Which items of one list a filter kept, best first. */
interface Kept {
  list: unknown[];
  indexes: number[];
}

/**
 * Apply a shape to a JSON value. Never invents a value: absent means null.
 * Of the list in `kept`, only those items are taken.
 */
export function project(
  value: unknown,
  shape: unknown,
  path: string,
  issues: ProjectionIssues,
  kept?: Kept
): unknown {
  const each = (items: unknown[], itemShape: unknown) =>
    (items === kept?.list ? kept.indexes : [...items.keys()]).map((index) =>
      project(items[index], itemShape, `${path}/${index}`, issues, kept)
    );

  if (typeof shape === 'string') {
    const leaf = parseLeaf(shape);
    if (value === undefined || value === null) {
      if (!leaf.optional) issues.missing.push(path || '/');
      return null;
    }
    if (!matchesLeaf(value, leaf)) issues.mismatched.push(path || '/');
    return value === kept?.list ? each(kept.list, 'any?') : value;
  }

  if (Array.isArray(shape)) {
    if (shape.length !== 1) {
      throw new Error('A list in want must hold exactly one element: the shape of each item');
    }
    if (value === undefined || value === null) {
      issues.missing.push(path || '/');
      return null;
    }
    return each(Array.isArray(value) ? value : [value], shape[0]);
  }

  if (shape && typeof shape === 'object') {
    if (value === undefined || value === null) {
      issues.missing.push(path || '/');
      return null;
    }
    if (Array.isArray(value)) return each(value, shape);
    if (typeof value !== 'object') {
      issues.mismatched.push(path || '/');
      return null;
    }
    const result: Record<string, unknown> = {};
    for (const [key, subShape] of Object.entries(shape as Record<string, unknown>)) {
      const found = lookup(value as Record<string, unknown>, key);
      result[key] = project(found.found ? found.value : undefined, subShape, `${path}/${key}`, issues, kept);
    }
    return result;
  }

  throw new Error('want must be an object, a one-element list, or a type string');
}

interface List {
  items: unknown[];
  /** JSON Pointer of it; empty when it is all there is. */
  path: string;
}

/** Those called like an output's main list come first. */
function byName(left: List, right: List): number {
  const rank = ({ path }: List) =>
    (LIST_KEYS.indexOf(normaliseKey(path.slice(path.lastIndexOf('/') + 1))) + 1 || Infinity);
  const [a, b] = [rank(left), rank(right)];
  return a === b ? 0 : a - b;
}

/**
 * The lists of an output, likeliest first: by name, then by length. Below its
 * top they count only where there is nothing else on the way, as in
 * {"data": {"issues": [...]}}: a record may well hold a list or two.
 */
function mainLists(value: unknown, path = ''): List[] {
  if (Array.isArray(value)) return [{ items: value, path }];
  if (!isRecord(value)) return [];
  const parts = Object.entries(value).map(([key, part]) => ({ part, path: `${path}/${key}` }));
  const lists = parts
    .flatMap(({ part, path: at }) => (Array.isArray(part) ? [{ items: part as unknown[], path: at }] : []))
    .sort((a, b) => byName(a, b) || b.items.length - a.items.length);
  if (lists.length > 0 || parts.some(({ part }) => part !== null && typeof part !== 'object')) return lists;
  return parts.flatMap(({ part, path: at }) => mainLists(part, at));
}

/** The lists that a shape of all the output names, such as {"issues": [{...}]}, likeliest first. */
function namedLists(value: unknown, shape: unknown, path = ''): List[] {
  if (Array.isArray(value)) return [{ items: value, path }];
  if (!isRecord(value) || !isRecord(shape)) return [];
  return Object.entries(shape)
    .flatMap(([key, part]) => namedLists(lookup(value, key).value, part, `${path}/${key}`))
    .sort(byName);
}

/**
 * The list an item-level shape or filter should apply to, and where it was
 * found: of several, the likeliest whose items have most of that shape.
 */
export function findList(value: unknown, itemShape?: unknown): List | undefined {
  const score = ({ items }: List) => fieldsFound(items[0], itemShape);
  return mainLists(value).sort((a, b) => score(b) - score(a))[0];
}

function itemText(item: unknown): string {
  // Items come from parsed JSON or split text, so JSON.stringify never sees undefined.
  return typeof item === 'string' ? item : JSON.stringify(item);
}

/**
 * Rank items by relevance to `where` and keep the best `limit`.
 * Lexical ranking drops items sharing no word with `where`; with a model,
 * embedding similarity is fused in and can keep paraphrased matches.
 */
export async function rankItems(
  items: unknown[],
  where: string,
  limit: number,
  model?: Pick<ModelBackend, 'embed'>
): Promise<{ indexes: number[]; ranking: 'lexical' | 'lexical+semantic'; notes: string[] }> {
  const notes: string[] = [];
  const fused = new Map<number, number>();
  const add = (index: number, weight: number, rank: number) =>
    fused.set(index, (fused.get(index) ?? 0) + weight / (10 + rank));

  const index = new Bm25Index(
    items.map((item, position) => ({ id: String(position), name: '', text: itemText(item) }))
  );
  index.search(where).forEach((hit, rank) => add(Number(hit.id), 1, rank + 1));

  let ranking: 'lexical' | 'lexical+semantic' = 'lexical';
  if (model && items.length > 0) {
    try {
      const considered = items.slice(0, MAX_EMBEDDED_ITEMS);
      const vectors = await model.embed(
        considered.map((item) => beginning(itemText(item), EMBED_ITEM_CHARS))
      );
      const [query] = await model.embed([where]);
      if (query && vectors.length === considered.length) {
        const center = centerFor(vectors);
        const scores = vectors.map((vector) => centeredCosine(query, vector, center));
        // A filter must be able to say "none of these", and raw model
        // similarities sit close together, so only items scoring clearly
        // above this list's average count as relevant by meaning.
        const average = scores.reduce((sum, score) => sum + score, 0) / scores.length;
        const spread = Math.sqrt(
          scores.reduce((sum, score) => sum + (score - average) ** 2, 0) / scores.length
        );
        if (spread > 0) {
          scores
            .map((score, position) => ({ position, z: (score - average) / spread }))
            .filter(({ z }) => z > 0.5)
            .sort((a, b) => b.z - a.z)
            .slice(0, limit)
            .forEach(({ position }, rank) => add(position, 0.5, rank + 1));
        }
        ranking = 'lexical+semantic';
        if (items.length > MAX_EMBEDDED_ITEMS) {
          notes.push(`Only the first ${MAX_EMBEDDED_ITEMS} items were compared by meaning.`);
        }
      }
    } catch (error) {
      notes.push(`Model ranking unavailable (${error instanceof Error ? error.message : error}); ranked by shared words only.`);
    }
  }

  const indexes = [...fused]
    // Scores come from distinct ranks, so they never tie; the sort is stable anyway.
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([position]) => position);
  return { indexes, ranking, notes };
}

/** JSON Schema parameters for a Needle extraction of this shape. */
export function shapeToSchema(shape: unknown): Record<string, unknown> {
  if (typeof shape === 'string') {
    const leaf = parseLeaf(shape);
    if (leaf.options) return { type: 'string', enum: leaf.options };
    if (leaf.type === 'any' || leaf.type === undefined) return { type: 'string' };
    if (leaf.type === 'array') return { type: 'array', items: { type: 'string' } };
    return { type: leaf.type };
  }
  if (Array.isArray(shape)) {
    return { type: 'array', items: shapeToSchema(shape[0]) };
  }
  if (shape && typeof shape === 'object') {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, subShape] of Object.entries(shape as Record<string, unknown>)) {
      properties[key] = shapeToSchema(subShape);
      const optional = typeof subShape === 'string' && subShape.trim().endsWith('?');
      if (!optional) required.push(key);
    }
    return { type: 'object', properties, required };
  }
  throw new Error('want must be an object, a one-element list, or a type string');
}

/** Split text into overlapping chunks at line boundaries where possible. */
export function chunkText(text: string, size = EXTRACT_CHUNK_CHARS, overlap = EXTRACT_CHUNK_OVERLAP): string[] {
  if (text.length <= size) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + size);
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end);
      end = newline > start + size / 2 ? newline : wholeCut(text, end);
    }
    chunks.push(text.slice(start, end));
    if (end >= text.length) break;
    start = wholeCut(text, Math.max(end - overlap, start + 1));
  }
  return chunks;
}

/** Blocks of text that are plausibly one item each: paragraphs, else lines. */
export function splitBlocks(text: string): string[] {
  const paragraphs = text.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  if (paragraphs.length > 1) return paragraphs;
  return text.split('\n').map((line) => line.trim()).filter(Boolean);
}

async function extractRecord(
  text: string,
  objectShape: unknown,
  model: Pick<ModelBackend, 'extract'>
): Promise<{ value: Record<string, unknown> | null; confidence: number | null; withheld: boolean }> {
  const parameters = shapeToSchema(objectShape);
  let merged: Record<string, unknown> | null = null;
  let confidence: number | null = null;
  let withheld = false;

  for (const chunk of chunkText(text)) {
    const extraction = await model.extract(chunk, {
      name: 'record',
      description: 'The requested fields, taken only from the text.',
      parameters,
    });
    if (!extraction.value) continue;
    merged ??= {};
    for (const [key, value] of Object.entries(extraction.value)) {
      if (merged[key] === undefined && value !== null && value !== '') merged[key] = value;
    }
    withheld ||= extraction.withheld;
    if (extraction.confidence !== null) {
      confidence = confidence === null ? extraction.confidence : Math.min(confidence, extraction.confidence);
    }
  }
  return { value: merged, confidence, withheld };
}

function parseJson(output: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = output.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

/** Shape a tool's text output according to `spec`. */
export async function shapeOutput(
  output: string,
  spec: ShapeSpec,
  model?: Pick<ModelBackend, 'embed' | 'extract'>
): Promise<ShapeResult> {
  const want = parseWant(spec.want);
  const where = spec.where?.trim() || undefined;
  const limit = Math.max(1, Math.trunc(spec.limit ?? DEFAULT_WHERE_LIMIT));
  const meta: ShapeMeta = { method: 'none', missing: [], mismatched: [], notes: [] };

  if (want === undefined && !where) {
    return { data: output, meta: { ...meta, notes: ['Nothing to shape: pass want and/or where.'] } };
  }

  const parsed = parseJson(output);
  if (parsed.ok) {
    return shapeJson(parsed.value, want, where, limit, meta, model);
  }
  return shapeText(output, want, where, limit, meta, model);
}

/** What a request is about. */
interface Reading {
  /** Whether `want` describes all the output, or else one item of a list. */
  whole: boolean;
  /** The shape of one item. */
  itemShape: unknown;
  /** The lists it may mean; `where` filters the first. */
  lists: List[];
}

/**
 * An object or a type describes the output, unless there is a filter: then
 * {"title": "string"} may as well describe each item of a list in it, and
 * means whichever has more of those keys. What names a list of the output, as
 * {"issues": [{...}]} does, describes the output, and filters that list, though
 * each issue may have a list of "issues" as well.
 */
function readingOf(value: unknown, want: unknown, where: string | undefined): Reading {
  const itemShape = Array.isArray(want) ? want[0] : want;
  const list = findList(value, itemShape);
  const named = namedLists(value, want);
  const more = isRecord(want) ? keysFound(value, want) - keysFound(list?.items[0], want) : -1;
  const whole = where
    ? more > 0 || (more === 0 && named.some(({ items }) => items === list?.items))
    : itemShape === want;
  return { whole, itemShape, lists: whole ? named : list ? [list] : [] };
}

/** How many of the keys of a shape something has, not counting a plain value where the shape goes on. */
function keysFound(value: unknown, shape: Record<string, unknown>): number {
  if (!isRecord(value)) return 0;
  return Object.entries(shape).filter(([key, part]) => {
    const { found, value: held } = lookup(value, key);
    return found && (typeof part === 'string' || typeof held === 'object');
  }).length;
}

/**
 * How much of a request some data has, to choose between two forms of a
 * result: the fields found, going by the first item of a list, or the items
 * when it only filters.
 */
export function fit(value: unknown, spec: ShapeSpec): number {
  const want = parseWant(spec.want);
  const { whole, itemShape, lists: [list] } = readingOf(value, want, spec.where);
  if (!list) return spec.where ? 0 : fieldsFound(value, want);
  if (want === undefined) return list.items.length;
  return whole ? fieldsFound(value, want) : fieldsFound(list.items[0], itemShape);
}

function fieldsFound(value: unknown, shape: unknown): number {
  if (value === undefined || value === null || shape === undefined) return 0;
  if (typeof shape === 'string') return 1;
  if (Array.isArray(value)) return fieldsFound(value[0], shape);
  if (Array.isArray(shape)) return fieldsFound(value, shape[0]);
  if (typeof value !== 'object') return 0;
  return Object.entries(shape as object).reduce(
    (found, [key, part]) => found + fieldsFound(lookup(value as Record<string, unknown>, key).value, part),
    0
  );
}

async function shapeJson(
  value: unknown,
  want: unknown,
  where: string | undefined,
  limit: number,
  meta: ShapeMeta,
  model?: Pick<ModelBackend, 'embed'>
): Promise<ShapeResult> {
  const { whole, itemShape, lists } = readingOf(value, want, where);
  const [list, ...others] = lists;
  meta.method = want === undefined ? 'filter-only' : 'projection';

  if (!list) {
    if (where) meta.notes.push('No list found in the output, so where was not applied.');
    return { data: want === undefined ? value : project(value, want, '', meta), meta };
  }

  meta.arrayPath = list.path || '/';
  meta.items = { total: list.items.length, kept: list.items.length };
  let kept: Kept | undefined;
  if (where) {
    const { indexes, ranking, notes } = await rankItems(list.items, where, limit, model);
    kept = { list: list.items, indexes };
    meta.items = { total: list.items.length, kept: indexes.length, sourceIndexes: indexes };
    meta.filter = { where, ranking };
    meta.notes.push(...notes);
    if (others.length > 0) meta.notes.push(`where was applied to ${list.path} only.`);
  }
  const data = whole
    ? project(value, want, '', meta, kept)
    : project(list.items, [itemShape ?? 'any?'], list.path, meta, kept);
  return { data, meta };
}

async function shapeText(
  output: string,
  want: unknown,
  where: string | undefined,
  limit: number,
  meta: ShapeMeta,
  model?: Pick<ModelBackend, 'embed' | 'extract'>
): Promise<ShapeResult> {
  if (want === undefined) {
    // Plain text with only a filter: rank its blocks.
    const blocks = splitBlocks(output);
    const ranked = await rankItems(blocks, where as string, limit, model);
    meta.method = 'filter-only';
    meta.filter = { where: where as string, ranking: ranked.ranking };
    meta.items = { total: blocks.length, kept: ranked.indexes.length, sourceIndexes: ranked.indexes };
    meta.notes.push('The output is text; it was split into paragraphs (or lines) to filter.', ...ranked.notes);
    return { data: ranked.indexes.map((index) => blocks[index]), meta };
  }

  if (!model) {
    meta.notes.push(
      'The output is not JSON. Extracting fields from text needs the local model ("model" in servers.json); use the payload with output find/read instead.'
    );
    return { data: null, meta };
  }

  meta.method = 'model-extraction';
  meta.notes.push('Values were extracted by the local model from text; check them against the payload before relying on them.');

  if (Array.isArray(want)) {
    let blocks = splitBlocks(output);
    let indexes = blocks.map((_block, index) => index);
    if (where) {
      const ranked = await rankItems(blocks, where, limit, model);
      indexes = ranked.indexes;
      meta.filter = { where, ranking: ranked.ranking };
      meta.notes.push(...ranked.notes);
    }
    if (indexes.length > limit) {
      meta.notes.push(`Only the first ${limit} of ${indexes.length} blocks were extracted; pass limit for more.`);
      indexes = indexes.slice(0, limit);
    }
    blocks = indexes.map((index) => blocks[index]);

    const records: unknown[] = [];
    const kept: number[] = [];
    let confidence: number | null = null;
    for (let position = 0; position < blocks.length; position++) {
      const extracted = await extractRecord(blocks[position], want[0], model);
      if (!extracted.value) continue;
      records.push(project(extracted.value, want[0], `/${indexes[position]}`, meta));
      kept.push(indexes[position]);
      if (extracted.confidence !== null) {
        confidence = confidence === null ? extracted.confidence : Math.min(confidence, extracted.confidence);
      }
      if (extracted.withheld) meta.notes.push(`Block ${indexes[position]} came from a low-confidence (withheld) extraction.`);
    }
    meta.confidence = confidence;
    meta.items = { total: splitBlocks(output).length, kept: records.length, sourceIndexes: kept };
    return { data: records, meta };
  }

  const extracted = await extractRecord(output, want, model);
  meta.confidence = extracted.confidence;
  if (extracted.withheld) meta.notes.push('The model withheld this extraction as low-confidence.');
  if (!extracted.value) {
    meta.notes.push('The model found none of the requested fields in the text.');
    return { data: null, meta };
  }
  return { data: project(extracted.value, want, '', meta), meta };
}
