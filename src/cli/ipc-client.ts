import net from 'net';
import { randomUUID } from 'crypto';
import { withOtherClient } from '../config/config-chain.js';
import type { IPCRequest, IPCResponse, IPCMethod, RequestContext } from '../types/index.js';
import { stringEnv } from '../daemon/protocol.js';
import { LineSplitter, MAX_MESSAGE_BYTES } from '../utils/line-splitter.js';

const DEFAULT_TIMEOUT_MS = 30000;

/**
 * For requests that run a backend tool: wait for as long as the daemon does.
 * It limits each call itself (callTimeout), and closes the socket if it dies,
 * so a shorter limit here would only drop the answer to a slow call that is
 * still running.
 */
export const NO_TIMEOUT = 0;

/**
 * Where this process runs, sent with each request so the daemon answers from
 * the configuration this directory and environment produce - the servers.json
 * of the project the command ran in, with the variables exported in its shell.
 */
export function currentContext(): RequestContext {
  return { cwd: process.cwd(), env: stringEnv(withOtherClient(process.env)) };
}

/**
 * Sends a request to the daemon via Unix domain socket
 * and waits for the response, forever when `timeoutMs` is NO_TIMEOUT.
 */
export async function sendRequest(
  socketPath: string,
  method: IPCMethod,
  params?: Record<string, unknown>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  context: RequestContext = currentContext()
): Promise<IPCResponse> {
  const request: IPCRequest = {
    id: randomUUID(),
    method,
    params,
    context,
  };

  const line = `${JSON.stringify(request)}\n`;
  if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) {
    throw new Error(`The request is larger than ${MAX_MESSAGE_BYTES / 1024 / 1024} MB`);
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath });
    const splitter = new LineSplitter();
    let settled = false;

    const timer =
      timeoutMs === NO_TIMEOUT
        ? undefined
        : setTimeout(() => {
            settled = true;
            socket.destroy();
            reject(new Error(`Request timed out after ${timeoutMs}ms`));
          }, timeoutMs);

    socket.on('connect', () => {
      socket.write(line);
    });

    socket.on('data', (data) => {
      const found = splitter.take(data);
      if (found && !settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        try {
          const response: IPCResponse = JSON.parse(found.line);
          resolve(response);
        } catch {
          reject(new Error('Invalid response from daemon'));
        }
      }
    });

    socket.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ||
            (error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error('Daemon is not running'));
        } else {
          reject(error);
        }
      }
    });

    socket.on('close', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error('Connection closed before response'));
      }
    });
  });
}

/**
 * Check if the daemon is reachable by sending a status ping.
 */
export async function isDaemonRunning(socketPath: string): Promise<boolean> {
  try {
    const response = await sendRequest(socketPath, 'daemon-status', { ping: true }, 3000);
    return !response.error;
  } catch {
    return false;
  }
}
