import type { MCPServerConfig } from '../types/index.js';

const HIDDEN = '[hidden]';
/** Shorter values also occur in ordinary words, and would hide those. */
const MIN_SECRET_CHARS = 4;

/**
 * The parts of a server's address and headers that may be credentials.
 *
 * A failed connection can quote them - "Request cannot be constructed from a
 * URL that includes credentials: ..." - and its error reaches the log, `doctor`
 * and the agent. Longest first, so that no part is left of one hidden in
 * pieces.
 */
export function connectionSecrets({ url, headers }: Pick<MCPServerConfig, 'url' | 'headers'>): string[] {
  const secrets = Object.values(headers ?? {}).flatMap((value) => [value, ...value.split(/\s+/)]);
  if (url && URL.canParse(url)) {
    const { username, password, search, searchParams } = new URL(url);
    secrets.push(username, password, search, ...searchParams.values());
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

/**
 * The same failure without these values in its message, stack or cause.
 * Anything it does not mention them in is returned as it is.
 */
export function redactError(error: unknown, secrets: string[]): unknown {
  const hide = (text: string) =>
    secrets.reduce((hidden, secret) => hidden.replaceAll(secret, HIDDEN), text);
  if (typeof error === 'string') return hide(error);
  if (typeof error !== 'object' || error === null) return error;

  const { name, message, stack, cause, code } = error as Error & { code?: unknown };
  if (typeof message !== 'string') return error;
  const shown = hide(message);
  const safeStack = stack === undefined ? undefined : hide(stack);
  const safeCause = redactError(cause, secrets);
  if (shown === message && safeStack === stack && safeCause === cause) return error;
  return Object.assign(new Error(shown), {
    name,
    stack: safeStack,
    ...(code !== undefined ? { code } : {}),
    ...(safeCause !== undefined ? { cause: safeCause } : {}),
  });
}
