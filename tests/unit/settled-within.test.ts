import { describe, it, expect, afterEach, jest } from '@jest/globals';
import { PassThrough } from 'stream';
import { flushedWithin, settledWithin } from '../../src/utils/settled-within.js';

describe('settledWithin', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('says whether a promise settled in time, however it did', async () => {
    expect(await settledWithin(Promise.resolve(1), 1000)).toBe(true);
    expect(await settledWithin(Promise.reject(new Error('no')), 1000)).toBe(true);
    expect(await settledWithin(new Promise(() => undefined), -5)).toBe(false);
  });

  it('leaves no timer behind, and takes a wait longer than a timer can hold', async () => {
    jest.useFakeTimers();
    await settledWithin(Promise.resolve(), 1000);
    expect(jest.getTimerCount()).toBe(0);

    let done: boolean | undefined;
    void settledWithin(new Promise(() => undefined), Infinity).then((value) => {
      done = value;
    });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(done).toBeUndefined();
  });
});

describe('flushedWithin', () => {
  it('waits for a slow reader, but not for ever nor for one that is gone', async () => {
    const pipe = new PassThrough({ highWaterMark: 10 });
    pipe.write('x'.repeat(100));
    expect(await flushedWithin(pipe, 20)).toBe(false);
    setTimeout(() => pipe.resume(), 20);
    expect(await flushedWithin(pipe, 5000)).toBe(true);
    pipe.on('error', () => undefined);
    pipe.destroy();
    expect(await flushedWithin(pipe, 5000)).toBe(true);
  });
});
