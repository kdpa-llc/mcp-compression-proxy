import type { Duplex } from 'stream';
import type { Logger } from 'pino';
import type { IPCRequest, IPCResponse } from '../types/index.js';
import { LineSplitter } from '../utils/line-splitter.js';

export interface ServeRequestsOptions {
  logger: Logger;
  /** Answer one request. The signal aborts when whoever sent it hangs up. */
  handle(request: IPCRequest, options: { signal: AbortSignal }): Promise<IPCResponse>;
  /** Called when a request arrives and again when it is answered. */
  onActivity?: () => void;
}

/**
 * Serve mcp-cli's newline-delimited requests on a connection, starting with a
 * line already read from it and the bytes that followed that line.
 *
 * mcp-cli holds the connection open until it has its answer, so a connection
 * that closes early means the command was interrupted; the work it asked for
 * is cancelled rather than left running for no one.
 */
export function serveRequests(
  socket: Duplex,
  first: { line: string; rest: Buffer },
  options: ServeRequestsOptions
): void {
  const splitter = new LineSplitter();
  const hangup = new AbortController();
  const onHangup = () => hangup.abort(new Error('mcp-cli disconnected'));
  if (socket.destroyed) onHangup();
  else socket.once('close', onHangup);

  const respond = (response: IPCResponse) => {
    if (!socket.destroyed) socket.write(JSON.stringify(response) + '\n');
  };
  const handleLine = (line: string) => {
    if (!line.trim()) return;
    const request = parseRequest(line);
    if (!request) {
      options.logger.error({ line: line.slice(0, 200) }, 'Failed to parse IPC request');
      // Without an answer the sender would wait for one that never comes.
      respond({ id: '', error: { code: -1, message: 'The request is not a JSON object' } });
      return;
    }
    options.onActivity?.();
    options
      .handle(request, { signal: hangup.signal })
      .catch(
        (error): IPCResponse => ({
          id: request.id,
          error: { code: -1, message: error instanceof Error ? error.message : 'Unknown error' },
        })
      )
      .then((response) => {
        options.onActivity?.();
        respond(response);
      });
  };

  const receive = (chunk: Buffer | string) => splitter.push(chunk).forEach(handleLine);
  handleLine(first.line);
  receive(first.rest);
  socket.on('data', receive);
  socket.resume();
}

function parseRequest(line: string): IPCRequest | undefined {
  try {
    const request: unknown = JSON.parse(line);
    return typeof request === 'object' && request !== null ? (request as IPCRequest) : undefined;
  } catch {
    return undefined;
  }
}
