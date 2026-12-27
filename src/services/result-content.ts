import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

type ContentItem = CallToolResult['content'][number];

/** Where binary parts of a result go when the reader can only take text. */
export interface MediaStore {
  saveMedia(data: string, mimeType: string | undefined): { path: string; bytes: number };
}

/** A result reduced to what text-only callers - mcp-cli, shaping, scripts - can use. */
export interface TextResult {
  output: string;
  isError?: boolean;
  /** The tool's structuredContent, when it sent any. */
  structured?: unknown;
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
function joinParts(result: CallToolResult, describe: (item: ContentItem) => string | undefined): string {
  const files = result.content.filter((item) => resourceText(item) !== undefined).length;
  return result.content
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
  return joinParts(result, () => undefined);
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

/**
 * A result for a reader that can only take text. Images, audio and binary
 * files are written to the store and named by path, links are listed, and a
 * result that is only structured content is written out as JSON: a part that
 * cannot be shown is always mentioned, never dropped.
 */
export function textResult(result: CallToolResult, store: MediaStore): TextResult {
  const structured = result.structuredContent;
  const text = joinParts(result, (item) => {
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
  });
  return {
    output: text === '' && structured !== undefined ? JSON.stringify(structured, null, 2) : text,
    isError: result.isError,
    ...(structured !== undefined ? { structured } : {}),
  };
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Some SDKs wrap a tool's plain text as `{"result": "..."}`; that adds nothing to the text. */
function wrapsText(structured: unknown): boolean {
  const entries = Object.entries(structured as object);
  return entries.length === 1 && entries[0][0] === 'result' && typeof entries[0][1] === 'string';
}

/**
 * The structured form of a result whose text is not JSON, or undefined when
 * the text is all there is. Tools often answer with a sentence for people and
 * the data itself beside it; the data is what a shape or a reference means.
 */
export function structuredBeyondText(result: TextResult): unknown {
  if (typeof result.structured !== 'object' || result.structured === null) return undefined;
  if (wrapsText(result.structured) || isJson(result.output)) return undefined;
  return result.structured;
}

/** What to shape: the tool's structured data where its text is only a summary. */
export function shapeSource(result: TextResult): string {
  const structured = structuredBeyondText(result);
  return structured === undefined ? result.output : JSON.stringify(structured);
}
