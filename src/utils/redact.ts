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
    // As the config file gives them, before the URL encodes them. A password
    // may hold colons of its own.
    const [, ...userInfo] = /^[^:]+:\/\/([^/?#:]*)(?::([^/?#]*))?@/.exec(url) ?? [];
    secrets.push(...userInfo.flatMap((given = '') => [given, decoded(given)]));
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

/** Further down than anything worth reading, and well short of what a stack can hold. */
const MAX_DEPTH = 50;
/** Not always an error's own: a DOMException works these out itself, and refuses to for a copy. */
const ERROR_PARTS = ['name', 'message', 'code', 'stack', 'cause'] as const;

/**
 * The same failure without these values in anything it carries - its message,
 * stack and cause, the errors an AggregateError stands for, the data a server
 * sent along: an error of the same class, since callers tell failures apart by
 * that. One that does not mention them is returned as it is.
 */
export function redactError(error: unknown, secrets: string[]): unknown {
  const cleaned = new Map<object, unknown>();

  const clean = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return hide(value, secrets);
    if (typeof value !== 'object' || value === null) return value;
    if (cleaned.has(value)) return cleaned.get(value);
    if (depth > MAX_DEPTH) return HIDDEN;
    // What it holds may lead back to it.
    cleaned.set(value, '[circular]');
    const safe = cleanParts(value, (part) => clean(part, depth + 1));
    cleaned.set(value, safe);
    return safe;
  };

  return clean(error, 0);
}

/** An object with all it holds cleaned: a copy, or itself when there was nothing to hide. */
function cleanParts(value: object, clean: (part: unknown) => unknown): object {
  if (Array.isArray(value)) {
    const items = value.map((item) => clean(item));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }

  const prototype = Object.getPrototypeOf(value);
  const isError = typeof (value as Error).message === 'string';
  // Anything else, such as a socket, may not survive being copied.
  if (!isError && prototype !== Object.prototype && prototype !== null) return value;

  const copy = Object.create(prototype);
  let changed = false;
  const put = (key: PropertyKey, part: unknown, how: PropertyDescriptor = {}) => {
    const safe = clean(part);
    // The keys of an error are its class's; those of data may be anything.
    const safeKey = isError ? key : (clean(key) as PropertyKey);
    changed ||= safe !== part || safeKey !== key;
    Object.defineProperty(copy, safeKey, { ...how, value: safe, configurable: true, writable: true });
  };

  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
    // A frozen error passes its frozen properties on, which could not be replaced.
    if (property.get) Object.defineProperty(copy, key, { ...property, configurable: true });
    else put(key, property.value, { enumerable: property.enumerable });
  }
  if (isError) {
    for (const key of ERROR_PARTS) {
      const part = (value as Error & { code?: unknown })[key];
      if (part !== undefined) put(key, part);
    }
  }
  return changed ? copy : value;
}
