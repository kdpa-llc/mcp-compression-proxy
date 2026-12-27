import { describe, it, expect } from '@jest/globals';
import { connectionSecrets, redactError } from '../../src/utils/redact.js';

describe('connectionSecrets', () => {
  it('takes what may be a credential from headers and the address, longest first', () => {
    const secrets = connectionSecrets({
      url: 'https://user1:p@ss word@host.example/s/9f8e7d6c5b4a/mcp?key=k%20ey1&v=2',
      headers: { Authorization: 'Bearer tok-123', Accept: 'application/json', 'X-Mode': '*' },
    });
    expect(secrets).toEqual(
      expect.arrayContaining(['Bearer tok-123', 'tok-123', 'user1', 'p%40ss%20word', 'p@ss word', 'k ey1', '?key=k%20ey1&v=2', '9f8e7d6c5b4a'])
    );
    for (const plain of ['2', '*', 'Bearer', 'application/json', 'mcp']) expect(secrets).not.toContain(plain);
    expect(secrets.map((secret) => secret.length)).toEqual(
      secrets.map((secret) => secret.length).sort((left, right) => right - left)
    );
  });

  it('takes every value of a cookie header, and values however they are encoded', () => {
    const secrets = connectionSecrets({
      url: 'https://user1:p%40ss%zz@host.example/s/AbCdEfGhIjKlMnOp/mcp?key=k%20ey1&flag',
      headers: { Cookie: 'session=abc=def; theme=dark', Authorization: 'Basic dXNlcjE6cGFzcw==' },
    });
    expect(secrets).toEqual(
      expect.arrayContaining(['abc=def', 'dXNlcjE6cGFzcw==', 'k%20ey1', 'k ey1', 'p%40ss%zz', 'AbCdEfGhIjKlMnOp'])
    );
    expect(connectionSecrets({ url: 'https://user1:p%40ssword@host.example' })).toContain('p@ssword');
    const inHeader = (value: string) => connectionSecrets({ headers: { Authorization: value } });
    expect(inHeader('Bearer user1234;longsecret')).toContain('user1234;longsecret');
    expect(inHeader('Digest username="bob1", response="abcdef1234567"')).toEqual(
      expect.arrayContaining(['bob1', 'abcdef1234567'])
    );
  });

  it('does not take a setting for a credential', () => {
    expect(connectionSecrets({ headers: { 'X-Debug': 'true', 'X-Cache': 'None' } })).toEqual([]);
    expect(connectionSecrets({ url: 'https://host.example/mcp?transport=http' })).toEqual(['?transport=http']);
  });

  it('hides an address that is none, and has nothing to hide without one', () => {
    expect(connectionSecrets({ url: 'host?token=abc' })).toEqual(['host?token=abc']);
    expect(connectionSecrets({ url: 'https://host.example/github-copilot/mcp' })).toEqual([]);
    expect(connectionSecrets({ url: `https://host.example/${'abcd'.repeat(6)}` })).toEqual(['abcd'.repeat(6)]);
    expect(connectionSecrets({})).toEqual([]);
  });
});

describe('redactError', () => {
  it('hides them in message, stack and causes, and keeps the rest', () => {
    const cause = Object.assign(new Error('refused tok-123'), { code: 'ECONNREFUSED' });
    const error = new TypeError('fetch with tok-123 failed', { cause });
    const shown = redactError(error, ['tok-123']) as Error & { cause: Error };
    expect(shown).toMatchObject({
      name: 'TypeError',
      message: 'fetch with [hidden] failed',
      cause: { message: 'refused [hidden]', code: 'ECONNREFUSED' },
    });
    expect(shown).toBeInstanceOf(TypeError);
    expect(shown.stack).not.toContain('tok-123');
    expect(error.message).toContain('tok-123');
  });

  it('hides a short value only where it stands alone', () => {
    expect(redactError('at least in east-1, Eastern or (east)', ['east'])).toBe(
      'at least in [hidden]-1, Eastern or ([hidden])'
    );
    expect(redactError('next=%2Fmcp%3Fkey%3Dabcd1234%26v', ['abcd1234'])).toBe('next=%2Fmcp%3Fkey%3D[hidden]%26v');
    expect(redactError('is a.b+ here', ['a.b+'])).toBe('is [hidden] here');
  });

  it('copies errors that cannot be changed, and ones that are their own cause', () => {
    const frozen = Object.freeze(new TypeError('refused tok-123'));
    expect(redactError(frozen, ['tok-123'])).toMatchObject({ name: 'TypeError', message: 'refused [hidden]' });

    const aborted = redactError(new DOMException('gave up on tok-123', 'AbortError'), ['tok-123']) as Error;
    expect(String(aborted)).toBe('AbortError: gave up on [hidden]');
    expect(aborted).toBeInstanceOf(DOMException);

    const circular = new Error('refused tok-123');
    circular.cause = circular;
    expect(redactError(circular, ['tok-123'])).toMatchObject({ message: 'refused [hidden]', cause: '[circular]' });
  });

  it('works on errors without a stack and on plain text', () => {
    expect(redactError({ name: 'E', message: 'tok-123' }, ['tok-123'])).toMatchObject({
      name: 'E',
      message: '[hidden]',
    });
    expect(redactError('said tok-123', ['tok-123'])).toBe('said [hidden]');
  });

  it.each([[new Error('nothing to hide')], [undefined], [null], [7], [{ code: 1 }]])(
    'returns %p as it is',
    (error) => {
      expect(redactError(error, ['tok-123'])).toBe(error);
    }
  );
});
