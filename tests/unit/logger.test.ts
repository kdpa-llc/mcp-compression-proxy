import { describe, it, expect } from '@jest/globals';
import { describeLoggedError, loggerOptions } from '../../src/utils/logger.js';

describe('describeLoggedError', () => {
  it('shows what an Error says, which JSON alone would drop', () => {
    const error = Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' });
    expect(JSON.stringify({ error })).not.toContain('spawn');
    expect(describeLoggedError(error)).toEqual({ name: 'Error', message: 'spawn x ENOENT', code: 'ENOENT' });
  });

  it('follows causes, and adds the stack only when asked', () => {
    const error = new Error('outer', { cause: new Error('inner') });
    expect(describeLoggedError(error)).toEqual({
      name: 'Error',
      message: 'outer',
      cause: { name: 'Error', message: 'inner' },
    });
    expect(describeLoggedError(error, true)).toMatchObject({ stack: expect.stringContaining('outer') });
    expect(describeLoggedError({ name: 'E', message: 'no stack' }, true)).toEqual({ name: 'E', message: 'no stack' });
  });

  it.each([['a string'], [undefined], [null], [{ code: 1 }]])('leaves %p as it is', (value) => {
    expect(describeLoggedError(value)).toBe(value);
  });
});

describe('loggerOptions', () => {
  it.each([
    ['info', undefined],
    ['debug', expect.any(String)],
    ['trace', expect.any(String)],
  ])('at %s logs an error with stack %p', (level, stack) => {
    const { serializers, ...options } = loggerOptions('name', level, 2);
    expect(options).toMatchObject({ name: 'name', level, transport: { options: { destination: 2 } } });
    expect(serializers?.error(new Error('boom'))).toEqual({ name: 'Error', message: 'boom', stack });
  });
});
