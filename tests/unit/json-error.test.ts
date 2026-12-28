import { describe, it, expect } from '@jest/globals';
import { describeJsonError } from '../../src/config/json-error.js';

function describeParsing(content: string): string {
  try {
    JSON.parse(content);
  } catch (error) {
    return describeJsonError(error as SyntaxError, content);
  }
  throw new Error('That was valid JSON');
}

describe('describeJsonError', () => {
  const filler = '  "name": "some server",\n';

  it.each([
    ['in the middle', `{\n${filler}  "token": hunter2-hunter2,\n${filler}}`, "Unexpected token 'h' near line 3"],
    ['at the start', `{\n  "t": hunter2-hunter2,\n${filler}}`, "Unexpected token 'h' near line 2"],
    ['in a short file', '{"t":hunter2}', "Unexpected token 'h' near line 1"],
  ])('finds a mistake %s without quoting what is around it', (_label, content, expected) => {
    expect(describeParsing(content)).toBe(expected);
  });

  it('gives no line when the same characters occur twice', () => {
    const content = `{"a": "aaaaaaaaaa\\u0041aaaaaaaaaa", "b": 1}`;
    const quoted = content.slice(8, 18);
    const error = new SyntaxError(`Unexpected token 'a', ..."${quoted}"... is not valid JSON`);
    expect(describeJsonError(error, `${content}${content}`)).toBe("Unexpected token 'a'");
  });

  it('keeps messages that quote nothing, and no others', () => {
    expect(describeParsing('{"a": "hunter2')).toMatch(/^Unterminated string in JSON at position 14/);
    expect(describeJsonError(new SyntaxError('"hunter2" is not valid JSON'), 'hunter2')).toBe('not valid JSON');
  });
});
