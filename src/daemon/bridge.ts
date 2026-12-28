import net from 'net';
import type { Duplex } from 'stream';
import { ATTACH_PROTOCOL, readLine, type AttachReply, type AttachRequest, type Resume } from './protocol.js';

export type AttachResult =
  | {
      attached: true;
      session: string;
      /** Carries MCP messages from here on, those in `rest` first. */
      stream: Duplex;
      rest: Buffer;
    }
  | {
      attached: false;
      reason: string;
      /** From a refusal: why, and whether the daemon is exiting to make way. */
      code?: string;
      stopping?: boolean;
    };

export interface AttachOptions {
  version: string;
  cwd: string;
  env: Record<string, string>;
  /** Set when the client had a session before and lost it. */
  resume?: Resume;
  /** How long to wait for the daemon to connect this client's backends and reply. */
  timeoutMs?: number;
}

/** Attach to the daemon listening on a socket. */
export function attachToDaemon(options: AttachOptions & { socketPath: string }): Promise<AttachResult> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ path: options.socketPath });
    const onConnectError = (error: Error) => {
      socket.destroy();
      resolve({ attached: false, reason: error.message });
    };
    socket.once('error', onConnectError);
    socket.once('connect', () => {
      // From here readLine reports errors, and whoever uses the stream after it.
      socket.off('error', onConnectError);
      resolve(requestSession(socket, options));
    });
  });
}

/** Ask whoever is at the other end of a stream for a session. */
export async function requestSession(stream: Duplex, options: AttachOptions): Promise<AttachResult> {
  const { version, cwd, env, resume } = options;
  const fail = (reason: string, extra: { code?: string; stopping?: boolean } = {}): AttachResult => {
    stream.destroy();
    return { attached: false, reason, ...extra };
  };
  const request: AttachRequest = { type: 'attach', protocol: ATTACH_PROTOCOL, version, cwd, env, resume };
  stream.write(JSON.stringify(request) + '\n');

  const first = await readLine(stream, { timeoutMs: options.timeoutMs ?? 60_000 }).catch((error: Error) =>
    fail(error.message)
  );
  if ('attached' in first) return first;
  let reply: AttachReply;
  try {
    reply = JSON.parse(first.line) as AttachReply;
  } catch {
    return fail('The daemon sent an unreadable reply');
  }
  if (reply.type !== 'attached') return fail(reply.message, { code: reply.code, stopping: reply.stopping });
  return { attached: true, session: reply.session, stream, rest: first.rest };
}
