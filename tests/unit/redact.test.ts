import { describe, it, expect } from '@jest/globals';
import { connectionSecrets, redactError } from '../../src/utils/redact.js';

describe('connectionSecrets', () => {
  it('takes what may be a credential from headers and the address, longest first', () => {
    const secrets = connectionSecrets({
      url: 'https://user1:p@ss word@host.example/mcp?key=k%20ey1&v=2',
      headers: { Authorization: 'Bearer tok-123', Accept: '*' },
    });
    expect(secrets).toEqual(
      expect.arrayContaining(['Bearer tok-123', 'tok-123', 'user1', 'p%40ss%20word', 'p@ss word', 'k ey1', '?key=k%20ey1&v=2'])
    );
    expect(secrets).not.toContain('2');
    expect(secrets).not.toContain('*');
    expect(secrets.map((secret) => secret.length)).toEqual(
      secrets.map((secret) => secret.length).sort((left, right) => right - left)
    );
  });

  it('hides an address that is none, and has nothing to hide without one', () => {
    expect(connectionSecrets({ url: 'host?token=abc' })).toEqual(['host?token=abc']);
    expect(connectionSecrets({ url: 'https://host.example/mcp' })).toEqual([]);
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
    expect(shown.stack).not.toContain('tok-123');
    expect(error.message).toContain('tok-123');
  });

  it('works on errors without a stack and on plain text', () => {
    expect(redactError({ name: 'E', message: 'tok-123' }, ['tok-123'])).toMatchObject({
      name: 'E',
      message: '[hidden]',
      stack: undefined,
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
