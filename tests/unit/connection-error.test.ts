import { describe, expect, it } from '@jest/globals';
import { connectionError, withReason } from '../../src/utils/connection-error.js';

const refused = (address: string) =>
  Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' });

/** What fetch throws, and Node below it. */
const fetchFailed = (cause: unknown) => new TypeError('fetch failed', { cause });

describe('withReason', () => {
  it('adds what an error keeps in its cause, and leaves it the same error', () => {
    const error = fetchFailed(new Error('getaddrinfo ENOTFOUND docs.invalid'));
    expect(withReason(error)).toBe(error);
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe('fetch failed: getaddrinfo ENOTFOUND docs.invalid');
    // Heard twice, as by a listener and the caller, it is not said twice.
    withReason(error);
    expect(error.message).toBe('fetch failed: getaddrinfo ENOTFOUND docs.invalid');
  });

  it('gives one reason for all the addresses that were tried', () => {
    const none = Object.assign(new AggregateError([refused('::1:59999'), refused('127.0.0.1:59999')]), {
      code: 'ECONNREFUSED',
    });
    expect(withReason(fetchFailed(none))).toHaveProperty(
      'message',
      'fetch failed: connect ECONNREFUSED 127.0.0.1:59999'
    );
    expect(withReason(new AggregateError([refused('::1:1')]))).toHaveProperty('message', 'connect ECONNREFUSED ::1:1');
  });

  it('does not repeat a cause that the message quotes, but goes on below it', () => {
    const error = new Error('Could not ask the server: fetch failed', { cause: fetchFailed(refused('10.0.0.1:80')) });
    expect(withReason(error)).toHaveProperty(
      'message',
      'Could not ask the server: fetch failed: connect ECONNREFUSED 10.0.0.1:80'
    );
  });

  it('ends where causes lead back, or go on and on', () => {
    const loop = new Error('one');
    loop.cause = new Error('two', { cause: loop });
    expect(withReason(loop)).toHaveProperty('message', 'one: two');

    let deep = new Error('9');
    for (let level = 8; level >= 0; level--) deep = new Error(String(level), { cause: deep });
    expect(withReason(deep)).toHaveProperty('message', '0: 1: 2: 3: 4');
  });

  it('leaves alone what has no reason to add, and what is no error', () => {
    for (const thrown of ['text', undefined, null, 7, {}, { errors: 'none' }, new Error('')]) {
      const before = JSON.stringify(thrown);
      expect(withReason(thrown)).toBe(thrown);
      expect(JSON.stringify(thrown)).toBe(before);
    }
    const frozen = Object.freeze(fetchFailed(refused('10.0.0.1:80')));
    expect(withReason(frozen)).toHaveProperty('message', 'fetch failed');
  });

  it('can say it of an error whose message is not its own', () => {
    const aborted = Object.assign(new DOMException('The operation was aborted', 'AbortError'), {
      cause: refused('10.0.0.1:80'),
    });
    expect(withReason(aborted)).toHaveProperty(
      'message',
      'The operation was aborted: connect ECONNREFUSED 10.0.0.1:80'
    );
    expect(aborted.name).toBe('AbortError');
  });
});

it('shows a connection error with its reason and without credentials', () => {
  const connection = { url: 'https://docs.example/mcp?key=query-secret', headers: { authorization: 'Bearer tok-12345' } };
  const cause = new Error('no route to https://docs.example/mcp?key=query-secret with tok-12345');
  expect(connectionError(fetchFailed(cause), connection)).toMatchObject({
    name: 'TypeError',
    message: 'fetch failed: no route to https://docs.example/mcp[hidden] with [hidden]',
  });
});
