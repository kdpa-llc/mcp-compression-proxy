import type { MCPServerConfig } from '../types/index.js';

const HIDDEN = '[hidden]';
/** Shorter values are found all over ordinary text. */
const MIN_SECRET_CHARS = 4;
/** Up to this length a value is hidden only where it stands alone: "east" is in "least". */
const SHORT_SECRET_CHARS = 8;
/** Settings, not secrets, and words that errors are made of. */
const PLAIN_VALUES = /^(true|false|null|none|undefined|https?|json)$/i;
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
    .flatMap(([, value]) => [value, ...headerParts(value)]);
  if (url && URL.canParse(url)) {
    const { username, password, pathname, search, searchParams } = new URL(url);
    secrets.push(username, password, search, ...searchParams.values());
    // Quoted by itself, a value may still be encoded.
    secrets.push(...search.slice(1).split('&').map((pair) => pair.slice(pair.indexOf('=') + 1)));
    secrets.push(...pathname.split('/').filter(looksGenerated));
    // As the config file gives them, before the URL encodes them.
    const [, userInfo = ''] = /^[^:]+:\/\/([^/?#]*)@/.exec(url) ?? [];
    secrets.push(...userInfo.split(':'), ...userInfo.split(':').map(decoded));
  } else if (url) {
    secrets.push(url);
  }
  return [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_CHARS && !PLAIN_VALUES.test(secret))
    .sort((left, right) => right.length - left.length);
}

/**
 * What a header holds besides names: what follows a scheme such as "Bearer",
 * and the values of `session=...; theme="..."`.
 */
function headerParts(value: string): string[] {
  const given = value.split(/[;,\s]+/).flatMap((part) => /^[\w.-]+=(.+)$/.exec(part)?.[1] ?? []);
  return [...value.split(/\s+/).slice(1), ...given, ...given.map((quoted) => quoted.replace(/^"|"$/g, ''))];
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Some hosted servers are addressed by a token in the path: `/s/<token>/mcp`. */
function looksGenerated(segment: string): boolean {
  const mixed = /\d/.test(segment) || (/[a-z]/.test(segment) && /[A-Z]/.test(segment));
  return segment.length >= 24 || (segment.length >= 12 && mixed);
}

function hide(text: string, secrets: string[]): string {
  return secrets.reduce((hidden, secret) => {
    if (secret.length > SHORT_SECRET_CHARS) return hidden.replaceAll(secret, HIDDEN);
    const literal = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // The "D" of an encoded "=" is no part of a word.
    const alone = `(?:(?<![A-Za-z0-9])|(?<=%[A-Fa-f0-9]{2}))${literal}(?![A-Za-z0-9])`;
    return hidden.replace(new RegExp(alone, 'g'), HIDDEN);
  }, text);
}

/**
 * The same failure without these values in its message, stack or cause: an
 * error of the same class, since callers tell failures apart by that. One
 * that does not mention them is returned as it is.
 */
export function redactError(error: unknown, secrets: string[], seen = new Set<unknown>()): unknown {
  if (typeof error === 'string') return hide(error, secrets);
  if (typeof error !== 'object' || error === null) return error;
  if (seen.has(error)) return '[circular]';
  seen.add(error);

  const { message, stack, cause } = error as Error;
  if (typeof message !== 'string') return error;
  const safe = {
    message: hide(message, secrets),
    // A DOMException works these out itself, and refuses to for a copy.
    name: (error as Error).name,
    code: (error as NodeJS.ErrnoException).code,
    stack: stack === undefined ? undefined : hide(stack, secrets),
    cause: redactError(cause, secrets, seen),
  };
  if (safe.message === message && safe.stack === stack && safe.cause === cause) return error;
  const copy = Object.create(Object.getPrototypeOf(error));
  for (const key of Reflect.ownKeys(error)) {
    // A frozen error passes its frozen properties on, which could not be replaced.
    Object.defineProperty(copy, key, { ...Object.getOwnPropertyDescriptor(error, key), configurable: true });
  }
  for (const [key, value] of Object.entries(safe)) {
    if (value === undefined) continue;
    Object.defineProperty(copy, key, { value, configurable: true, writable: true });
  }
  return copy;
}
