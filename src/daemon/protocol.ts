import type { Duplex } from 'stream';
import { LineSplitter, MAX_MESSAGE_BYTES } from '../utils/line-splitter.js';

/**
 * Attaching an MCP session to the daemon.
 *
 * A connector opens the daemon socket and sends one line: an attach request
 * carrying its working directory and environment, from which the daemon
 * builds that client's configuration. The daemon answers with one line, and
 * after `attached` the connection carries MCP JSON-RPC in both directions,
 * exactly as stdio would. A first line that is not an attach request is the
 * mcp-cli request protocol, served as before.
 *
 * A client may run for weeks, and goes on with the daemons of later releases.
 * Raise this number when one of them could no longer understand it, or it them.
 */
export const ATTACH_PROTOCOL = 1;

/**
 * A notification that tells the daemon that an attached client has closed its
 * input. The connection stays open for the answers still due, so that when it
 * closes, the client is known to be gone and its calls are cancelled at once.
 */
export const INPUT_ENDED = 'notifications/mcp-compression-proxy/input_ended';

/**
 * A notification that tells the connector what its client was last shown: a
 * digest of the tools per server. Kept from the client, and handed to the next
 * session if this one is lost, so that it knows whether they have changed.
 */
export const TOOLS_SHOWN = 'notifications/mcp-compression-proxy/tools_shown';

/** What a session that takes over from a lost one is told. */
export interface Resume {
  /** From TOOLS_SHOWN; undefined for a client that has not listed its tools. */
  shown?: Record<string, string>;
}

export interface AttachRequest {
  type: 'attach';
  protocol: number;
  /** The connector's package version; a new client is served only by a daemon of its own. */
  version: string;
  cwd: string;
  env: Record<string, string>;
  /** Set when the client had a session before, with a daemon that went away. */
  resume?: Resume;
}

export type AttachReply =
  | { type: 'attached'; session: string }
  | {
      type: 'refused';
      code: 'version-mismatch' | 'retiring' | 'bad-request';
      message: string;
      daemonVersion: string;
      /** The daemon is exiting now; a new one can be started right away. */
      stopping?: boolean;
    };

export function isAttachRequest(value: unknown): value is AttachRequest {
  const request = value as Partial<AttachRequest> | null;
  return (
    !!request &&
    typeof request === 'object' &&
    request.type === 'attach' &&
    typeof request.protocol === 'number' &&
    typeof request.version === 'string' &&
    typeof request.cwd === 'string' &&
    !!request.env &&
    typeof request.env === 'object'
  );
}

/** Only the string-valued variables: what a child process can inherit. */
export function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  );
}

/**
 * Read one newline-terminated line from a stream, then stop reading.
 * Resolves with the line and any bytes that arrived after it, which belong
 * to whatever reads the stream next.
 */
export function readLine(
  stream: Duplex,
  options: { maxBytes?: number; timeoutMs?: number } = {}
): Promise<{ line: string; rest: Buffer }> {
  const maxBytes = options.maxBytes ?? MAX_MESSAGE_BYTES;
  return new Promise((resolve, reject) => {
    const splitter = new LineSplitter();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (error?: Error, result?: { line: string; rest: Buffer }) => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('close', onEnd);
      stream.off('error', onError);
      if (timer) clearTimeout(timer);
      stream.pause();
      if (error) reject(error);
      else resolve(result as { line: string; rest: Buffer });
    };
    const onData = (chunk: Buffer | string) => {
      const found = splitter.take(chunk);
      if (found) {
        finish(undefined, found);
      } else if (splitter.buffered > maxBytes) {
        finish(new Error(`First line exceeds ${maxBytes} bytes`));
      }
    };
    const onEnd = () => finish(new Error('Connection closed before a complete line'));
    const onError = (error: Error) => finish(error);

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => finish(new Error(`No reply within ${options.timeoutMs}ms`)), options.timeoutMs);
      timer.unref?.();
    }
    stream.on('data', onData);
    stream.on('end', onEnd);
    // All that is heard of a connection this side gave up.
    stream.on('close', onEnd);
    stream.on('error', onError);
    stream.resume();
  });
}
