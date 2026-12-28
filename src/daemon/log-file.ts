import {
  appendFileSync,
  chmodSync,
  closeSync,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  truncateSync,
} from 'fs';

/** At this size a log becomes the older one and a new one begins. */
export const MAX_LOG_BYTES = 2 * 1024 * 1024;

/** An entry longer than this is cut: an error may quote all that a server sent. */
const LONGEST_ENTRY = 64 * 1024;

/** The log before the current one, and the only one that is kept. */
const olderThan = (path: string) => `${path}.1`;

/**
 * The daemon's log, for pino to write to: a file that only its owner can read
 * and that stays small however long the daemon runs.
 *
 * Each entry is on disk before the daemon goes on. One that is killed writes
 * nothing more, so its last entry is the one that tells what it was doing.
 */
export function logFile(path: string, format: (line: string) => string, maxBytes = MAX_LOG_BYTES) {
  try {
    // Earlier versions left that to the umask. Not on a device such as /dev/null.
    if (statSync(path).isFile()) chmodSync(path, 0o600);
  } catch {
    // There is none yet.
  }
  return {
    write(line: string): void {
      const text = format(line);
      const entry = text.length > LONGEST_ENTRY ? `${text.slice(0, LONGEST_ENTRY)} [cut]\n` : text;
      try {
        const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
        if (size > 0 && size + Buffer.byteLength(entry) > maxBytes) startOver(path);
        appendFileSync(path, entry, { mode: 0o600 });
      } catch {
        // No log is no reason for the daemon to end, and nobody else to tell.
      }
    },
  };
}

function startOver(path: string): void {
  try {
    renameSync(path, olderThan(path));
  } catch {
    truncateSync(path); // it may be the only file we can write there
  }
}

/** Reads a log that is written to, and started over, meanwhile. */
export class LogReader {
  /** How much of each file has been read. By inode, as a full log is renamed. */
  private readonly read = new Map<number, number>();

  constructor(private readonly path: string) {}

  /** What was added since the last time; the first time, all there is. */
  news(): Buffer {
    return Buffer.concat([olderThan(this.path), this.path].map((path) => this.rest(path)));
  }

  private rest(path: string): Buffer {
    let file: number;
    try {
      file = openSync(path, 'r');
    } catch {
      return Buffer.alloc(0); // none yet
    }
    try {
      const { ino, size } = fstatSync(file);
      const read = this.read.get(ino) ?? 0;
      // Smaller than what was read of it: emptied, or another file by now.
      const from = read > size ? 0 : read;
      const rest = Buffer.alloc(size - from);
      readSync(file, rest, 0, rest.length, from);
      this.read.set(ino, size);
      return rest;
    } finally {
      closeSync(file);
    }
  }
}
