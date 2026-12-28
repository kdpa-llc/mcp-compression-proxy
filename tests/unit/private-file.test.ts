import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { replacePrivateFile } from '../../src/utils/private-file.js';

describe('replacePrivateFile', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mcp-private-file-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const mode = (path: string) => statSync(path).mode & 0o777;

  it('writes a file, and the directory for it, that only this user can read', () => {
    const file = join(root, 'state', 'cache.json');
    replacePrivateFile(file, 'one');
    expect(readFileSync(file, 'utf-8')).toBe('one');
    expect([mode(dirname(file)), mode(file)]).toEqual([0o700, 0o600]);
  });

  it('replaces one that others could read, leaving nothing beside it', () => {
    const file = join(root, 'cache.json');
    writeFileSync(file, 'old and longer', { mode: 0o644 });
    replacePrivateFile(file, Buffer.from('new'));
    expect(readFileSync(file, 'utf-8')).toBe('new');
    expect(mode(file)).toBe(0o600);
    expect(readdirSync(root)).toEqual(['cache.json']);
  });

  it('leaves nothing behind when it cannot', () => {
    const file = join(root, 'cache.json');
    mkdirSync(join(file, 'in the way'), { recursive: true });
    expect(() => replacePrivateFile(file, 'new')).toThrow();
    expect(readdirSync(root)).toEqual(['cache.json']);
  });
});
