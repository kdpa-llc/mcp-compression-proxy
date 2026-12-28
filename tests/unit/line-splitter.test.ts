import { describe, it, expect } from '@jest/globals';
import { LineSplitter } from '../../src/utils/line-splitter.js';

describe('LineSplitter', () => {
  it('keeps characters whole wherever the stream is cut', () => {
    const text = 'é漢😀 done';
    const bytes = Buffer.from(`${text}\n`);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const splitter = new LineSplitter();
      const lines = [...splitter.push(bytes.subarray(0, cut)), ...splitter.push(bytes.subarray(cut))];
      expect(lines).toEqual([text]);
      expect(splitter.buffered).toBe(0);
    }
  });

  it('returns every line a chunk completes and holds the unfinished one', () => {
    const splitter = new LineSplitter();
    expect(splitter.push('a\n\nb')).toEqual(['a', '']);
    expect(splitter.buffered).toBe(1);
    expect(splitter.push('')).toEqual([]);
    expect(splitter.push('c\nd\n')).toEqual(['bc', 'd']);
  });

  it('take leaves the bytes after the first line to the caller', () => {
    const splitter = new LineSplitter();
    expect(splitter.take('fir')).toBeUndefined();
    expect(splitter.take('st\nsecond\n')).toEqual({ line: 'first', rest: Buffer.from('second\n') });
  });
});
