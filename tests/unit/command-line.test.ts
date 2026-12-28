import { describe, it, expect } from '@jest/globals';
import {
  answerInsteadOfStarting,
  asksForHelp,
  asksForVersion,
  unknownOptions,
} from '../../src/proxy/command-line.js';
import { VERSION } from '../../src/version.js';

describe('the proxy command line', () => {
  it('answers --version and --help instead of starting', () => {
    for (const flag of ['--version', '-v', '-V']) expect(answerInsteadOfStarting([flag])).toBe(VERSION);
    for (const flag of ['--help', '-h']) expect(answerInsteadOfStarting([flag])).toContain('--clear-cache');
    expect(answerInsteadOfStarting(['--version', '--help'])).toContain('servers.json');
  });

  it('starts for anything else', () => {
    expect(answerInsteadOfStarting([])).toBeUndefined();
    expect(answerInsteadOfStarting(['--clear-cache'])).toBeUndefined();
    expect(asksForHelp(undefined)).toBe(false);
    expect(asksForVersion(undefined)).toBe(false);
  });

  it('names the options it does not know, never their values', () => {
    expect(unknownOptions(['--clear-cache'])).toEqual([]);
    expect(unknownOptions(['--confg=/tmp/secret', 'value', '-x'])).toEqual(['--confg', '-x']);
  });
});
