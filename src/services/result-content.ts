import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

type ContentItem = CallToolResult['content'][number];

/** Where binary parts of a result go when the reader can only take text. */
export interface MediaStore {
  saveMedia(data: string, mimeType: string | undefined): { path: string; bytes: number };
}

/** A result reduced to what text-only callers - mcp-cli, shaping, scripts - can use. */
export interface TextResult {
  /** All of it, as text. */
  output: string;
  /** What the tool itself said; absent when that is all of the output. */
  text?: string;
  isError?: boolean;
  /** Set when the output holds data and something else: what to shape and point into. */
  data?: ResultData;
}

/** Data to work on, and the part of the output that is not in it. */
export interface DataView {
  value: object;
  beside: string;
}

export interface ResultData extends DataView {
  /**
   * The JSON the text holds, where that is put together differently: SDKs wrap
   * a list as `{"result": [...]}` and write only the list, or its one item, as
   * text. A caller may go by either, so both can be asked for.
   */
  asSaid?: DataView;
}

/** An embedded file's text, or undefined for every other kind of content. */
function resourceText(item: ContentItem): string | undefined {
  return item.type === 'resource' && 'text' in item.resource && typeof item.resource.text === 'string'
    ? item.resource.text
    : undefined;
}

/** Whether an item is text: a text part, or a file embedded as text. */
export function isInlineText(item: ContentItem): boolean {
  return item.type === 'text' || resourceText(item) !== undefined;
}

/**
 * Join a result's parts, describing the ones `describe` knows. Embedded files
 * are named only when there are several to tell apart, so a lone JSON file
 * still parses as JSON.
 */
function joinParts(
  content: ContentItem[],
  describe: (item: ContentItem) => string | undefined = () => undefined
): string {
  const files = content.filter((item) => resourceText(item) !== undefined).length;
  return content
    .flatMap((item) => {
      if (item.type === 'text') return item.text ? [item.text] : [];
      const text = resourceText(item);
      if (text !== undefined && item.type === 'resource') {
        return files > 1 ? [`--- ${item.resource.uri} ---`, text] : [text];
      }
      const described = describe(item);
      return described === undefined ? [] : [described];
    })
    .join('\n');
}

/** The text a result puts in a client's context: text parts and embedded files. */
export function inlineText(result: CallToolResult): string {
  return joinParts(result.content);
}

function describeMedia(data: string, mimeType: string | undefined, name: string, store: MediaStore): string {
  const kind = mimeType ?? 'application/octet-stream';
  try {
    const saved = store.saveMedia(data, mimeType);
    return `[${name}: ${kind}, ${saved.bytes} bytes, saved to ${saved.path}]`;
  } catch (error) {
    // The call is done; failing to keep a picture must not lose the rest.
    const reason = error instanceof Error ? error.message : String(error);
    return `[${name}: ${kind}, could not be saved: ${reason}]`;
  }
}

/** Every other kind of part, for a reader that cannot be handed it. */
function describePart(item: ContentItem, store: MediaStore): string | undefined {
  switch (item.type) {
    case 'image':
    case 'audio':
      return describeMedia(item.data, item.mimeType, item.type, store);
    case 'resource':
      return 'blob' in item.resource
        ? describeMedia(item.resource.blob, item.resource.mimeType, item.resource.uri, store)
        : `[${item.resource.uri}]`;
    case 'resource_link':
      return `[link: ${item.name} ${item.uri}${item.mimeType ? ` (${item.mimeType})` : ''}]`;
    default:
      return undefined;
  }
}

/**
 * A result for a reader that can only take text. Images, audio and binary
 * files are written to the store and named by path, links are listed, and
 * structured content the text does not already give follows it as JSON: a
 * part that cannot be shown is always mentioned, never dropped.
 */
export function textResult(result: CallToolResult, store: MediaStore): TextResult {
  const { content, isError, structuredContent } = result;
  const described = new Map(
    content
      .filter((item) => !isInlineText(item))
      .map((item) => [item, describePart(item, store)] as const)
  );
  const describe = (item: ContentItem) => described.get(item);
  const all = joinParts(content, describe);
  if (all === '') {
    return { output: structuredContent ? JSON.stringify(structuredContent) : '', isError };
  }
  // A tool that writes no text of its own speaks through the file it embeds.
  const own = ownText(content);
  const said = own || inlineText(result);
  const saidValue = parseData(said);
  const beside = joinParts(
    content.filter((item) => (own ? item.type !== 'text' : !isInlineText(item))),
    describe
  );
  const text = inlineText(result) || all;
  const structured = structuredData(result);
  if (structured) {
    const { value, repeatsText } = structured;
    const json = JSON.stringify(value);
    return {
      output: repeatsText ? all : `${all}\n${json}`,
      text,
      isError,
      data: {
        value,
        beside: repeatsText ? beside : all,
        ...(saidValue
          ? { asSaid: { value: saidValue, beside: repeatsText ? beside : [beside, json].filter(Boolean).join('\n') } }
          : {}),
      },
    };
  }
  return saidValue && beside !== ''
    ? { output: all, text: said, isError, data: { value: saidValue, beside } }
    : { output: all, text, isError };
}

/** The text parts alone, without embedded files. */
function ownText(content: ContentItem[]): string {
  return joinParts(content.filter((item) => item.type === 'text'));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The object or list a text holds as JSON. A number or a word is just text. */
function parseData(text: string): object | undefined {
  const parsed = parseJson(text);
  return typeof parsed === 'object' && parsed !== null ? parsed : undefined;
}

/** Whether a text is this value: the string itself, or JSON with all of it. */
function gives(text: string, value: unknown): boolean {
  return text === value || covers(parseJson(text), value);
}

/** Whether nothing of `value` is missing from `said`; a null may be left out. */
function covers(said: unknown, value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return said === value;
  if (typeof said !== 'object' || said === null || Array.isArray(said) !== Array.isArray(value)) return false;
  if (Array.isArray(value) && value.length !== (said as unknown[]).length) return false;
  return Object.entries(value).every(([key, item]) =>
    covers((said as Record<string, unknown>)[key] ?? null, item ?? null)
  );
}

/**
 * The structured content of a result, unless its text is that data already.
 *
 * Tools often answer with a sentence for people and the data itself beside
 * it; the data is what a shape or a reference means. Others send their data
 * as JSON text too, or repeat the text as `{"result": "..."}`, which adds
 * nothing to it. A list or object may be wrapped like that as well, its text
 * being the bare list or one part per item: then the structured form is what
 * the tool's outputSchema describes, but holds nothing new to read.
 */
export function structuredData(
  result: CallToolResult
): { value: object; repeatsText: boolean } | undefined {
  const value = result.structuredContent;
  const texts = [ownText(result.content), inlineText(result)];
  if (!value || Object.keys(value).length === 0) return undefined;
  if (texts.some((text) => gives(text, value))) return undefined;
  const [only, ...others] = Object.values(value);
  if (others.length > 0) return { value, repeatsText: false };
  const repeated = texts.some((text) => gives(text, only));
  if (typeof only !== 'object' || only === null) return repeated ? undefined : { value, repeatsText: false };
  const parts = result.content.flatMap((item) => (item.type === 'text' ? [item.text] : []));
  const itemByItem =
    Array.isArray(only) &&
    only.length === parts.length &&
    only.every((item, index) => gives(parts[index], item));
  return { value, repeatsText: repeated || itemByItem };
}
