import type { MCPServerConfig } from '../types/index.js';

const HIDDEN = '[hidden]';
/** Shorter values also occur in ordinary words, and would hide those. */
const MIN_SECRET_CHARS = 4;
/** Headers that say how to talk, not who is talking. */
const PLAIN_HEADERS = /^(accept|content|user-agent)/i;

/**
 * The parts of a server's address and headers that may be credentials.
 *
 * A failed connection can quote them - "Request cannot be constructed from a
 * URL that includes credentials: ..." - and its error reaches the log, `doctor`
 * and the agent. Longest first, so that no part is left of one hidden in
 * pieces.
 */
export function connectionSecrets({ url, headers }: Pick<MCPServerConfig, 'url' | 'headers'>): string[] {
  const secrets = Object.entries(headers ?? {})
    .filter(([name]) => !PLAIN_HEADERS.test(name))
    // Also what follows a scheme such as "Bearer", which is no secret itself.
    .flatMap(([, value]) => [value, ...value.split(/\s+/).slice(1)]);
  if (url && URL.canParse(url)) {
    const { username, password, pathname, search, searchParams } = new URL(url);
    secrets.push(username, password, search, ...searchParams.values());
    secrets.push(...pathname.split('/').filter(looksGenerated));
    // As the config file gives them, before the URL encodes them.
    const [, userInfo = ''] = /^[^:]+:\/\/([^/?#]*)@/.exec(url) ?? [];
    secrets.push(...userInfo.split(':'));
  } else if (url) {
    secrets.push(url);
  }
  return [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_CHARS)
    .sort((left, right) => right.length - left.length);
}

/** Some hosted servers are addressed by a token in the path: `/s/<token>/mcp`. */
function looksGenerated(segment: string): boolean {
  return segment.length >= 24 || (segment.length >= 12 && /\d/.test(segment));
}

/**
 * The same failure without these values in its message, stack or cause: an
 * error of the same class, since callers tell failures apart by that. One
 * that does not mention them is returned as it is.
 */
export function redactError(error: unknown, secrets: string[]): unknown {
  const hide = (text: string) =>
    secrets.reduce((hidden, secret) => hidden.replaceAll(secret, HIDDEN), text);
  if (typeof error === 'string') return hide(error);
  if (typeof error !== 'object' || error === null) return error;

  const { message, stack, cause } = error as Error;
  if (typeof message !== 'string') return error;
  const safe = {
    message: hide(message),
    stack: stack === undefined ? undefined : hide(stack),
    cause: redactError(cause, secrets),
  };
  if (safe.message === message && safe.stack === stack && safe.cause === cause) return error;
  const copy = Object.create(Object.getPrototypeOf(error), Object.getOwnPropertyDescriptors(error));
  for (const [key, value] of Object.entries(safe)) {
    if (value === undefined) continue;
    Object.defineProperty(copy, key, { value, configurable: true, writable: true });
  }
  return copy;
}
