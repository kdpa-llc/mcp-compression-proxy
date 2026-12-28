import { describe, it, expect } from '@jest/globals';
import { pino } from 'pino';
import { describeLoggedError, loggerOptions, quieter } from '../../src/utils/logger.js';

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

  it('leaves the writing to a stream, if there is one', () => {
    expect(loggerOptions('name', 'info').transport).toBeUndefined();
  });
});

describe('quieter', () => {
  it.each([
    ['info', [['warn', 40]]],
    ['debug', [['info', 20], ['debug', 20], ['warn', 40]]],
  ])('at %s logs info as debug, and the rest as it is', (level, expected) => {
    const lines: string[] = [];
    const logger = quieter(pino(loggerOptions('name', level), { write: (line) => void lines.push(line) }));
    logger.info({ n: 1 }, 'info');
    logger.debug('debug');
    logger.warn('warn');
    expect(lines.map((line) => JSON.parse(line)).map(({ msg, level }) => [msg, level])).toEqual(expected);
  });
});
