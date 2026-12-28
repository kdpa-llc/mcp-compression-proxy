import { createHash } from 'crypto';
import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { replacePrivateFile } from '../utils/private-file.js';

/**
 * An answer longer than this is stored, and its beginning returned.
 *
 * Getting at a stored answer costs its beginning, a pointer and a second call,
 * and for that call the model reads its whole conversation again: about 3,000
 * tokens in a session of 30,000, at the price of cached input. An answer read
 * to the end half the time is cheaper whole up to nearly this length.
 */
export const DEFAULT_PAYLOAD_THRESHOLD = 15_000;
export const DEFAULT_PAYLOAD_READ_LENGTH = 10_000;

/**
 * What is left of a stored output comes in one call while it is no more than
 * this. Whoever asks for "the rest" of half a megabyte did not mean it, and is
 * given a page and the tools that search instead.
 */
const REST_AT_ONCE = 2 * DEFAULT_PAYLOAD_READ_LENGTH;

/**
 * What is given of an answer that was stored. This much shows the outline of a
 * document or the fields of the first items of a list, which is what it takes
 * to decide between reading on, searching and shaping. Reading on starts where
 * it ends, so these characters are never read twice, and are only spent in
 * vain on an answer nobody wants.
 */
const EXCERPT_CHARS = 2_000;
/** Whoever sets a low limit wants short answers: no more than this share of it. */
const EXCERPT_SHARE = 0.2;

/** How much of an answer over `threshold` is given at once. */
export function excerptChars(threshold: number): number {
  return Math.min(EXCERPT_CHARS, Math.floor(Math.max(0, threshold) * EXCERPT_SHARE));
}

/** A stored output as its reader is told of it: what reading, finding and shaping take. */
export interface PayloadReference {
  id: string;
  chars: number;
}

/** A call a reader can make next. */
export interface NextCall {
  tool: string;
  arguments: Record<string, unknown>;
}

/**
 * How a reader gets at stored outputs. mcp-cli runs commands and can open
 * files; an MCP client calls the proxy's tools, by whatever names it lists.
 */
export interface OutputReader {
  /** The call that reads one on from `offset`: a page, or with `all` everything after it. */
  read(id: string, offset: number, all: boolean): NextCall | string;
  /** The other ways to get at it, said when there is too much left to read on. */
  others: string;
  /** Where the file is, for a reader that can open it. */
  path?(id: string): string;
}

/** What is given of a stored output in place of it. */
export interface StoredOutput extends PayloadReference {
  /** The characters of it that `start` holds. */
  shown: number;
  start: string;
  /** The call that returns what follows. */
  next: NextCall | string;
  /** Other ways to get at it, when what follows is a lot. */
  hint?: string;
}

export interface CapturedPayload {
  /** The output, or its beginning with its size and the call for the rest. */
  output: string;
  reference?: PayloadReference;
  /** The same as `output`, for a reader of structured content. */
  stored?: StoredOutput;
}

export interface PayloadReadResult {
  id: string;
  content: string;
  offset: number;
  nextOffset: number;
  totalChars: number;
  eof: boolean;
}

export interface PayloadFindMatch {
  offset: number;
  line: number;
  match: string;
  context: string;
}

export interface PayloadFindResult {
  id: string;
  query: string;
  totalChars: number;
  matches: PayloadFindMatch[];
  truncated: boolean;
}

const OUTPUT_PREFIX = 'mcp_output_';
const MEDIA_PREFIX = 'mcp_media_';
/** A media file is not removed sooner: its path is in an answer someone is reading. */
const MEDIA_GRACE_MS = 60_000;

/** File extensions for the media types tools commonly return. */
const MEDIA_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
};

function callText(call: NextCall | string): string {
  return typeof call === 'string' ? call : `${call.tool} ${JSON.stringify(call.arguments)}`;
}

/** The call that reads a stored output on from `offset`, and what it will return. */
function readOn(reference: PayloadReference, offset: number, reader: OutputReader) {
  const left = reference.chars - offset;
  const atOnce = left <= REST_AT_ONCE;
  return {
    next: reader.read(reference.id, offset, atOnce && left > DEFAULT_PAYLOAD_READ_LENGTH),
    returns: atOnce ? 'Rest' : `Next ${DEFAULT_PAYLOAD_READ_LENGTH}`,
    hint: atOnce ? undefined : reader.others,
  };
}

/**
 * What a reader is given in place of an output that was stored: its
 * beginning, its size and the exact call for the rest. Text and structured
 * content say the same, since a client shows its model only one of them.
 */
export function storedOutput(
  output: string,
  reference: PayloadReference,
  shown: number,
  reader: OutputReader
): { text: string; stored: StoredOutput } {
  // Not through the middle of a character that takes two code units.
  const cut = Math.min(Math.max(0, shown), output.length);
  const start = output.slice(0, /[\uD800-\uDBFF]/.test(output.charAt(cut - 1)) ? cut - 1 : cut);
  const { next, returns, hint } = readOn(reference, start.length, reader);
  const path = reader.path?.(reference.id);
  const size = path
    ? `Output saved to ${path} (${reference.chars} chars); ${start.length} shown`
    : `${start.length} of ${reference.chars} chars shown`;
  return {
    text: `${start}${start && '\n'}[${size}. ${returns}: ${callText(next)}${hint ? `. ${hint}` : ''}]`,
    stored: { ...reference, shown: start.length, start, next, ...(hint ? { hint } : {}) },
  };
}

/** Where a page of a stored output lies in it, and the call for the next one. */
export function pagePosition(page: PayloadReadResult, reader: OutputReader): string {
  const position = `${page.offset}-${page.nextOffset} of ${page.totalChars} chars`;
  if (page.eof) return `[${position}]`;
  const { next, returns } = readOn({ id: page.id, chars: page.totalChars }, page.nextOffset, reader);
  return `[${position}. ${returns}: ${callText(next)}]`;
}

export interface PayloadStoreOptions {
  maxEntries?: number;
  directory?: string;
  removeDirectoryOnDestroy?: boolean;
}

/**
 * Process-local, file-backed storage for large MCP outputs.
 *
 * Handles, not paths, are accepted by read/find operations so callers cannot
 * use the daemon as an arbitrary local-file reader. Files live in a private
 * 0700 temp directory and are written 0600.
 */
export class PayloadStore {
  private readonly maxEntries: number;
  private readonly configuredDirectory: string | undefined;
  private readonly removeDirectoryOnDestroy: boolean;
  private payloadDir: string | undefined;
  /** mcp-cli as a reader: it is told the file, and the commands that read it. */
  readonly cli: OutputReader = {
    read: (id, offset, all) => `mcp-cli output read ${id} ${offset}${all ? ' all' : ''}`,
    others: 'mcp-cli output find and mcp-cli output shape take the same id',
    path: (id) => this.pathOf(id),
  };

  constructor(options: PayloadStoreOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 100);
    this.configuredDirectory = options.directory;
    this.removeDirectoryOnDestroy =
      options.removeDirectoryOnDestroy ??
      options.directory === undefined;
  }

  private getPayloadDir(): string {
    // A proxy runs for weeks, and somebody may have cleaned up meanwhile.
    if (this.payloadDir !== undefined && existsSync(this.payloadDir)) return this.payloadDir;
    if (this.configuredDirectory) {
      mkdirSync(this.configuredDirectory, { recursive: true, mode: 0o700 });
      // Tighten an existing directory created under a permissive umask.
      const mode = statSync(this.configuredDirectory).mode & 0o777;
      if (mode !== 0o700) {
        chmodSync(this.configuredDirectory, 0o700);
      }
      this.payloadDir = this.configuredDirectory;
    } else {
      this.payloadDir = mkdtempSync(join(tmpdir(), 'mcp-output-'));
    }
    return this.payloadDir;
  }

  /** The file a stored output is, or would be, kept in. */
  pathOf(id: string): string {
    return join(this.getPayloadDir(), `${OUTPUT_PREFIX}${id}.txt`);
  }

  private contentOf(id: string): string {
    if (!/^[a-f0-9]{16,64}$/.test(id) || !existsSync(this.pathOf(id))) {
      throw new Error(`Payload '${id}' not found or expired`);
    }
    return readFileSync(this.pathOf(id), 'utf-8');
  }

  /**
   * Whether a file is there, and in full: a write that failed half way may
   * have left one of an older version. It is then handed out again, so it
   * counts as new and is not the next to go.
   */
  private handOutAgain(path: string, bytes: number): boolean {
    try {
      if (statSync(path).size !== bytes) return false;
      const now = new Date();
      utimesSync(path, now, now);
      return true;
    } catch {
      return false; // not there, or removed just now by another process
    }
  }

  /**
   * Make room for one more file of a kind: the oldest go, unless they were
   * handed out after `before`. Other processes may use the directory too.
   */
  private makeRoom(kind: string, before = Infinity): void {
    const directory = this.getPayloadDir();
    const names = readdirSync(directory).filter((name) => name.startsWith(kind));
    if (names.length < this.maxEntries) return;
    const byAge = names
      .flatMap((name) => {
        const path = join(directory, name);
        try {
          return [{ path, handedOut: statSync(path).mtimeMs }];
        } catch {
          return []; // another process removed it
        }
      })
      .sort((left, right) => left.handedOut - right.handedOut);
    for (const { path, handedOut } of byAge.slice(0, Math.max(0, byAge.length - this.maxEntries + 1))) {
      if (handedOut >= before) continue;
      try {
        rmSync(path, { force: true });
      } catch {
        /* it stays: one file too many is no reason to store nothing */
      }
    }
  }

  /**
   * Store an output that is over the threshold. What is returned in its place
   * is written for `excerpt.reader`, mcp-cli unless told otherwise, and begins
   * with `excerpt.shown` characters of it.
   */
  capture(
    output: string,
    threshold = DEFAULT_PAYLOAD_THRESHOLD,
    excerpt: { shown?: number; reader?: OutputReader } = {}
  ): CapturedPayload {
    if (output.length <= threshold) {
      return { output };
    }

    const reference = this.keep(output);
    const { text, stored } = storedOutput(
      output,
      reference,
      excerpt.shown ?? excerptChars(threshold),
      excerpt.reader ?? this.cli
    );
    return { output: text, reference, stored };
  }

  /** Write an output to its file, or hand out again the one that holds it already. */
  private keep(output: string): PayloadReference {
    // The content names the file, so the same output is stored once.
    const id = createHash('sha256').update(output).digest('hex');
    const path = this.pathOf(id);
    if (!this.handOutAgain(path, Buffer.byteLength(output))) {
      this.makeRoom(OUTPUT_PREFIX);
      replacePrivateFile(path, output);
    }
    return { id, chars: output.length };
  }

  /**
   * Keep a binary part of a result - an image, audio, a file - as a file a
   * caller without the bytes can open. Bounded like payloads: past the entry
   * limit the oldest is removed, once whoever was given its path has had a
   * minute to use it.
   */
  saveMedia(data: string, mimeType: string | undefined): { path: string; bytes: number } {
    const content = Buffer.from(data, 'base64');
    const hash = createHash('sha256').update(content).digest('hex');
    const extension = MEDIA_EXTENSIONS[mimeType?.split(';')[0].trim().toLowerCase() ?? ''] ?? 'bin';
    const path = join(this.getPayloadDir(), `${MEDIA_PREFIX}${hash}.${extension}`);
    if (!this.handOutAgain(path, content.length)) {
      this.makeRoom(MEDIA_PREFIX, Date.now() - MEDIA_GRACE_MS);
      replacePrivateFile(path, content);
    }
    return { path, bytes: content.length };
  }

  read(
    id: string,
    options: { offset?: number; length?: number; all?: boolean } = {}
  ): PayloadReadResult {
    const content = this.contentOf(id);
    const offset = Math.min(
      Math.max(0, Math.trunc(options.offset ?? 0)),
      content.length
    );
    const requestedLength = options.all
      ? content.length - offset
      : Math.max(1, Math.trunc(options.length ?? DEFAULT_PAYLOAD_READ_LENGTH));
    const nextOffset = Math.min(offset + requestedLength, content.length);

    return {
      id,
      content: content.slice(offset, nextOffset),
      offset,
      nextOffset,
      totalChars: content.length,
      eof: nextOffset >= content.length,
    };
  }

  find(
    id: string,
    query: string,
    options: {
      caseSensitive?: boolean;
      maxMatches?: number;
      contextChars?: number;
    } = {}
  ): PayloadFindResult {
    if (query.length === 0) {
      throw new Error('Payload search query must not be empty');
    }

    const content = this.contentOf(id);
    const caseSensitive = options.caseSensitive ?? false;
    const maxMatches = Math.min(
      100,
      Math.max(1, Math.trunc(options.maxMatches ?? 20))
    );
    const contextChars = Math.min(
      2000,
      Math.max(0, Math.trunc(options.contextChars ?? 200))
    );
    // Not by lower-casing the content: that changes the length of some
    // letters, and every offset after one would then point at the wrong text.
    const pattern = new RegExp(
      query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      caseSensitive ? 'g' : 'gi'
    );
    const matches: PayloadFindMatch[] = [];
    let truncated = false;
    let line = 1;
    let counted = 0;

    for (const found of content.matchAll(pattern)) {
      if (matches.length === maxMatches) {
        truncated = true;
        break;
      }
      const offset = found.index;
      for (; counted < offset; counted++) {
        if (content.charCodeAt(counted) === 10) line++;
      }
      const contextStart = Math.max(0, offset - contextChars);
      const contextEnd = Math.min(
        content.length,
        offset + query.length + contextChars
      );
      matches.push({
        offset,
        line,
        match: found[0],
        context: content.slice(contextStart, contextEnd),
      });
    }

    return {
      id,
      query,
      totalChars: content.length,
      matches,
      truncated,
    };
  }

  destroy(): void {
    if (this.payloadDir && this.removeDirectoryOnDestroy) {
      rmSync(this.payloadDir, { recursive: true, force: true });
    }
    this.payloadDir = undefined;
  }
}

const defaultPayloadStore = new PayloadStore();

/**
 * Backward-compatible string-only wrapper used by existing callers.
 */
export function interceptPayload(
  output: string,
  threshold?: number
): string {
  return defaultPayloadStore.capture(output, threshold).output;
}
