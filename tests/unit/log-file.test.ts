import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pino } from 'pino';
import { prettyFactory } from 'pino-pretty';
import { logFile, LogReader, MAX_LOG_BYTES } from '../../src/daemon/log-file.js';
import { LINE_FORMAT, loggerOptions } from '../../src/utils/logger.js';

const asItIs = (line: string) => line;
const mode = (file: string) => statSync(file).mode & 0o777;

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcpd-'));
  path = join(dir, 'daemon.log');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const log = () => readFileSync(path, 'utf-8');
const older = () => readFileSync(`${path}.1`, 'utf-8');

describe('logFile', () => {
  it('has each entry on disk at once, with its date and time', () => {
    const logger = pino(loggerOptions('daemon', 'info'), logFile(path, prettyFactory(LINE_FORMAT)));
    logger.warn({ error: new Error('why') }, 'Something failed');
    expect(log()).toMatch(/^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\] WARN \(daemon\): Something failed\n[^]*"message": "why"/);
    expect(Math.abs(Date.now() - Date.parse(log().slice(1, 24)))).toBeLessThan(60_000);
  });

  it('keeps one older file, both of them small and for their owner only', () => {
    writeFileSync(path, 'from an earlier version\n', { mode: 0o644 });
    const { write } = logFile(path, asItIs, 1000);
    const entry = (n: number) => `${n} ${'x'.repeat(90)}\n`;
    for (let n = 0; n < 100; n++) {
      write(entry(n));
      expect(statSync(path).size).toBeLessThanOrEqual(1000);
    }
    expect(readdirSync(dir)).toEqual(['daemon.log', 'daemon.log.1']);
    expect([mode(path), mode(`${path}.1`)]).toEqual([0o600, 0o600]);
    // Nothing is missing between the older file and the end of this one.
    const kept = (older() + log()).split('\n').slice(0, -1).map((line) => Number.parseInt(line, 10));
    expect(kept.length).toBeGreaterThan(10);
    expect(kept).toEqual(kept.map((_, index) => 100 - kept.length + index));
    expect(MAX_LOG_BYTES * 2).toBeLessThanOrEqual(5_000_000);
  });

  it('cuts an entry that would fill it', () => {
    const { write } = logFile(path, asItIs, 10);
    write(`${'x'.repeat(1_000_000)}\n`);
    expect(log()).toMatch(/^x{65536} \[cut\]\n$/);
    expect(mode(path)).toBe(0o600);
  });

  it('begins anew where it cannot make a second file, and does without where it cannot write', () => {
    mkdirSync(join(`${path}.1`, 'in the way'), { recursive: true });
    const { write } = logFile(path, asItIs, 10);
    for (const entry of ['one 45678\n', 'two 45678\n']) write(entry);
    expect(log()).toBe('two 45678\n');

    // It may be told to log to a device, which is not ours alone.
    const elsewhere = join(dir, 'no file');
    mkdirSync(elsewhere, { mode: 0o755 });
    logFile(elsewhere, asItIs).write('unheard\n');
    expect(mode(elsewhere)).toBe(0o755);

    const nowhere = join(dir, 'missing', 'daemon.log');
    logFile(nowhere, asItIs).write('unheard\n');
    expect(readdirSync(dir)).not.toContain('missing');
  });
});

describe('LogReader', () => {
  it('reads all there is, and then what is added, also to a log that is started over', () => {
    const reader = new LogReader(path);
    const news = () => reader.news().toString();
    expect(news()).toBe('');

    writeFileSync(`${path}.1`, 'older\n');
    writeFileSync(path, 'first\n');
    expect(news()).toBe('older\nfirst\n');
    expect(news()).toBe('');
    appendFileSync(path, 'second\n');
    expect(news()).toBe('second\n');

    // Renamed when full, after one more entry that nobody has read.
    appendFileSync(path, 'last\n');
    renameSync(path, `${path}.1`);
    writeFileSync(path, 'new\n');
    expect(news()).toBe('last\nnew\n');

    writeFileSync(path, 'n\n');
    expect(news()).toBe('n\n');
  });
});
