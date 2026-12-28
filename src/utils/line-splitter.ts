/** Longest message read from anyone: arguments and results may hold whole files. */
export const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/**
 * Splits a byte stream into its newline-terminated lines.
 *
 * Bytes are decoded only once a line is complete: a socket cuts a long line
 * wherever its buffer ends, and decoding each chunk on its own turns a
 * character that straddles the cut into U+FFFD. Each chunk is searched and
 * copied once, so a line's cost grows with its length and not with its
 * length times the number of chunks it arrived in.
 */
export class LineSplitter {
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  /** Bytes held of a line whose end has not arrived. */
  get buffered(): number {
    return this.pendingBytes;
  }

  /** The lines this chunk completes, without their newlines. */
  push(chunk: Buffer | string): string[] {
    const lines: string[] = [];
    let rest = toBuffer(chunk);
    let line = this.take(rest);
    while (line) {
      lines.push(line.line);
      rest = line.rest;
      line = this.take(rest);
    }
    return lines;
  }

  /**
   * The first line this chunk completes and the bytes after it, which are left
   * to the caller; undefined, keeping the chunk, when it completes none.
   */
  take(chunk: Buffer | string): { line: string; rest: Buffer } | undefined {
    const found = this.takeBytes(chunk);
    return found && { line: found.line.toString('utf-8', 0, found.line.length - 1), rest: found.rest };
  }

  /** The same with the line as it came: not decoded, and with its newline. */
  takeBytes(chunk: Buffer | string): { line: Buffer; rest: Buffer } | undefined {
    const bytes = toBuffer(chunk);
    const end = bytes.indexOf(0x0a) + 1;
    if (end === 0) {
      if (bytes.length > 0) this.pending.push(bytes);
      this.pendingBytes += bytes.length;
      return undefined;
    }
    const line = Buffer.concat([...this.pending, bytes.subarray(0, end)]);
    this.pending = [];
    this.pendingBytes = 0;
    return { line, rest: bytes.subarray(end) };
  }
}

function toBuffer(chunk: Buffer | string): Buffer {
  return typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
}
