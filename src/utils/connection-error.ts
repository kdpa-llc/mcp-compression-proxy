import type { MCPServerConfig } from '../types/index.js';
import { connectionSecrets, redactError } from './redact.js';

/** Libraries wrap what Node throws, and Node what the system says. No further than this. */
const MAX_DEPTH = 5;

/**
 * An error that says why, not only what was being done.
 *
 * `fetch` fails with "fetch failed" whether the name is unknown, the port is
 * closed or the certificate has expired, and keeps the reason in its cause. A
 * status, a log line and an agent are shown no more than the message.
 */
export function withReason(error: unknown): unknown {
  const said: string[] = [];
  let part = error;
  for (let depth = 0; depth < MAX_DEPTH && typeof part === 'object' && part !== null; depth++) {
    const { message, cause, errors } = part as { message?: unknown; cause?: unknown; errors?: unknown };
    if (typeof message === 'string' && message && !said.some((text) => text.includes(message))) {
      said.push(message);
    }
    // Node tries every address of a name and has an error for each. The last
    // is of an IPv4 address, as a rule, and says most.
    part = cause ?? (Array.isArray(errors) ? errors.at(-1) : undefined);
  }
  const value = said.join(': ');
  if (value && value !== (error as Error).message) {
    // Not by assigning to it: a DOMException would throw, and so would a frozen error.
    Reflect.defineProperty(error as object, 'message', { value, configurable: true, writable: true });
  }
  return error;
}

/** What a failed connection threw, fit to be shown: with the reason, and without credentials. */
export function connectionError(
  thrown: unknown,
  connection: Pick<MCPServerConfig, 'url' | 'headers'>
): unknown {
  return redactError(withReason(thrown), connectionSecrets(connection));
}
