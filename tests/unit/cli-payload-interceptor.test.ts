import { describe, it, expect, afterEach, jest } from '@jest/globals';
import {
  DEFAULT_PAYLOAD_THRESHOLD,
  PayloadStore,
  excerptChars,
  interceptPayload,
  pagePosition,
  type OutputReader,
} from '../../src/cli/payload-interceptor.js';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';

describe('PayloadInterceptor', () => {
  const createdFiles: string[] = [];

  afterEach(() => {
    // Clean up temp files created during tests
    for (const f of createdFiles) {
      try { unlinkSync(f); } catch { /* ignore */ }
    }
    createdFiles.length = 0;
  });

  it('should return short output directly', () => {
    const output = 'hello world';
    expect(interceptPayload(output)).toBe('hello world');
  });

  it('should return output at exactly the threshold directly', () => {
    const output = 'x'.repeat(500);
    expect(interceptPayload(output, 500)).toBe(output);
  });

  it('should redirect output exceeding threshold to a temp file', () => {
    const output = 'x'.repeat(501);
    const result = interceptPayload(output, 500);

    // Its beginning, then where it is, how long, and the command for the rest.
    expect(result).toMatch(/^x{100}\n\[Output saved to .*mcp_output_([a-f0-9]+)\.txt \(501 chars\); 100 shown\. Rest: mcp-cli output read \1 100\]$/);

    // Extract file path and verify file exists with correct content
    const match = result.match(/Output saved to (.*?) \(/);
    expect(match).toBeTruthy();
    const filePath = match![1];
    createdFiles.push(filePath);

    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf-8')).toBe(output);
  });

  it('should use the default threshold when not specified', () => {
    const shortOutput = 'x'.repeat(DEFAULT_PAYLOAD_THRESHOLD);
    expect(interceptPayload(shortOutput)).toBe(shortOutput);

    const longOutput = 'y'.repeat(DEFAULT_PAYLOAD_THRESHOLD + 1);
    const result = interceptPayload(longOutput);
    expect(result).toContain('Output saved to');

    // Clean up
    const match = result.match(/Output saved to (.*?) \(/);
    if (match) createdFiles.push(match[1]);
  });

  it('gives 2,000 characters of an output over the limit, or a fifth of a limit that is low', () => {
    expect([DEFAULT_PAYLOAD_THRESHOLD, 100_000, 10_000, 5000, 7, 0, -1].map(excerptChars)).toEqual([
      2000, 2000, 2000, 1000, 1, 0, 0,
    ]);
  });

  it('should use custom threshold', () => {
    const output = 'abc'; // 3 chars
    const result = interceptPayload(output, 2);

    expect(result).toContain('Output saved to');
    expect(result).toContain('3 chars');

    const match = result.match(/Output saved to (.*?) \(/);
    if (match) createdFiles.push(match[1]);
  });

  it('should produce deterministic filenames for same content', () => {
    const output = 'x'.repeat(1000);
    const result1 = interceptPayload(output, 100);
    const result2 = interceptPayload(output, 100);

    // Same content should produce same hash/filename
    expect(result1).toBe(result2);

    const match = result1.match(/Output saved to (.*?) \(/);
    if (match) createdFiles.push(match[1]);
  });

  it('should produce different filenames for different content', () => {
    const output1 = 'a'.repeat(1000);
    const output2 = 'b'.repeat(1000);

    const result1 = interceptPayload(output1, 100);
    const result2 = interceptPayload(output2, 100);

    expect(result1).not.toBe(result2);

    for (const result of [result1, result2]) {
      const match = result.match(/Output saved to (.*?) \(/);
      if (match) createdFiles.push(match[1]);
    }
  });

  it('should handle empty output', () => {
    expect(interceptPayload('')).toBe('');
  });

  it('should handle threshold of 0', () => {
    const result = interceptPayload('a', 0);
    expect(result).toContain('Output saved to');

    const match = result.match(/Output saved to (.*?) \(/);
    if (match) createdFiles.push(match[1]);
  });

  it('should write files to the system temp directory', () => {
    const output = 'x'.repeat(1000);
    const result = interceptPayload(output, 100);

    const match = result.match(/Output saved to (.*?) \(/);
    expect(match).toBeTruthy();
    expect(match![1].startsWith(tmpdir())).toBe(true);

    createdFiles.push(match![1]);
  });

  describe('temp file permissions', () => {
    const pathOf = (result: string): string => {
      const match = result.match(/Output saved to (.*?) \(/);
      expect(match).toBeTruthy();
      createdFiles.push(match![1]);
      return match![1];
    };

    it('writes payloads readable only by the owner', () => {
      const filePath = pathOf(interceptPayload('x'.repeat(1000), 100));

      // 0600 - no group or other access to whatever the backend returned.
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    });

    it('writes into a private directory, not the shared temp root', () => {
      const filePath = pathOf(interceptPayload('y'.repeat(1000), 100));
      const dir = dirname(filePath);

      // A predictable path in the world-writable temp root is what let another
      // local user pre-plant a symlink at the target.
      expect(dir).not.toBe(tmpdir());
      expect(dir.startsWith(tmpdir())).toBe(true);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    });

    it('does not make the path predictable from content alone', () => {
      const content = 'z'.repeat(1000);
      const filePath = pathOf(interceptPayload(content, 100));

      // The content hash may still name the file, but the containing
      // directory is random, so the full path cannot be guessed in advance.
      const hash = 'mcp_output_';
      expect(filePath).toContain(hash);
      expect(filePath.replace(/.*mcp-output-/, '')).not.toBe(content);
      expect(dirname(filePath)).toMatch(/mcp-output-\w+$/);
    });

    it('reuses the file when identical content is intercepted twice', () => {
      const content = 'w'.repeat(1000);
      const first = interceptPayload(content, 100);
      const second = interceptPayload(content, 100);

      expect(first).toBe(second);
      const filePath = pathOf(first);
      expect(readFileSync(filePath, 'utf-8')).toBe(content);
    });
  });

  describe('what stands in for a stored output', () => {
    /** A reader that calls a tool, as an MCP client does. */
    const reader: OutputReader = {
      read: (id, offset, all) => ({ tool: 'read', arguments: { id, offset, ...(all ? { all } : {}) } }),
      others: 'find takes the same id',
    };

    it('tells mcp-cli the beginning, the size, the file and the command for the rest', () => {
      const store = new PayloadStore();
      const output = 'abcdefghij'.repeat(60);
      const captured = store.capture(output, 500);
      const { id } = captured.reference!;
      const next = `mcp-cli output read ${id} 100`;

      // Only what reading, finding and shaping take.
      expect(captured.reference).toEqual({ id, chars: 600 });
      expect(captured.output).toBe(
        `${output.slice(0, 100)}\n[Output saved to ${store.pathOf(id)} (600 chars); 100 shown. Rest: ${next}]`
      );
      expect(captured.stored).toEqual({ id, chars: 600, shown: 100, start: output.slice(0, 100), next });
      expect(readFileSync(store.pathOf(id), 'utf-8')).toBe(output);
      store.destroy();
    });

    it('names the call that returns the rest: at once up to two pages, else a page and the other ways', () => {
      const store = new PayloadStore();
      const said = (chars: number) => {
        const { output, stored } = store.capture('x'.repeat(chars), 0, { shown: 10, reader });
        const { id } = stored!;
        return [output.replace(id, 'ID').slice(11), stored!.next, stored!.hint];
      };

      expect(said(10_010)).toEqual([
        '[10 of 10010 chars shown. Rest: read {"id":"ID","offset":10}]',
        { tool: 'read', arguments: { id: expect.any(String), offset: 10 } },
        undefined,
      ]);
      expect(said(20_010)).toEqual([
        '[10 of 20010 chars shown. Rest: read {"id":"ID","offset":10,"all":true}]',
        { tool: 'read', arguments: { id: expect.any(String), offset: 10, all: true } },
        undefined,
      ]);
      expect(said(20_011)).toEqual([
        '[10 of 20011 chars shown. Next 10000: read {"id":"ID","offset":10}. find takes the same id]',
        { tool: 'read', arguments: { id: expect.any(String), offset: 10 } },
        'find takes the same id',
      ]);
      expect(store.capture('x'.repeat(30_000), 0).output).toMatch(
        /; 0 shown\. Next 10000: mcp-cli output read \w+ 0\. mcp-cli output find and mcp-cli output shape take the same id\]$/
      );
      store.destroy();
    });

    it('does not cut a character in two, and shows nothing when asked to', () => {
      const store = new PayloadStore();
      const cut = store.capture(`ab${'😀'.repeat(4)}`, 0, { shown: 3, reader }).stored!;
      expect(cut).toMatchObject({ shown: 4, start: 'ab😀', next: { arguments: { offset: 4 } } });

      const { output, stored } = store.capture('abcdef', 0, { reader });
      expect(output).toBe(`[0 of 6 chars shown. Rest: read {"id":"${stored!.id}","offset":0}]`);
      expect(store.capture('abcdef', 0, { shown: 99, reader }).stored).toMatchObject({ shown: 6, start: 'abcdef' });
      store.destroy();
    });

    it('says where a page lies, and how to get the next one', () => {
      const store = new PayloadStore();
      const { id } = store.capture('x'.repeat(25_000), 0).reference!;
      const at = (offset: number) => pagePosition(store.read(id, { offset }), reader).replace(id, 'ID');

      expect(at(0)).toBe('[0-10000 of 25000 chars. Rest: read {"id":"ID","offset":10000,"all":true}]');
      expect(at(6000)).toBe('[6000-16000 of 25000 chars. Rest: read {"id":"ID","offset":16000}]');
      expect(at(15_000)).toBe('[15000-25000 of 25000 chars]');
      const long = store.capture('y'.repeat(40_000), 0).reference!;
      expect(pagePosition(store.read(long.id), reader)).toContain('Next 10000: read');
      store.destroy();
    });
  });

  describe('payload cache API', () => {
    it('reads bounded chunks and can explicitly load the remaining payload', () => {
      const store = new PayloadStore();
      const captured = store.capture('0123456789', 5);

      expect(captured.reference).toBeDefined();
      expect(store.read(captured.reference!.id, { offset: 2, length: 4 })).toEqual(
        expect.objectContaining({
          content: '2345',
          offset: 2,
          nextOffset: 6,
          eof: false,
          totalChars: 10,
        })
      );
      expect(store.read(captured.reference!.id, { offset: 6, all: true })).toEqual(
        expect.objectContaining({
          content: '6789',
          nextOffset: 10,
          eof: true,
        })
      );

      store.destroy();
    });

    it('cuts no character in two, wherever a page or a context begins and ends', () => {
      const store = new PayloadStore();
      const output = 'a😀b😀😀c';
      const { id } = store.capture(output, 0).reference!;
      for (let length = 1; length <= output.length; length++) {
        const pages: string[] = [];
        for (let offset = 0, eof = false; !eof; ) {
          const page = store.read(id, { offset, length });
          pages.push(page.content);
          ({ nextOffset: offset, eof } = page);
        }
        expect(pages.join('')).toBe(output);
        // Half a character does not survive being written out.
        expect(pages.map((page) => Buffer.from(page).toString())).toEqual(pages);
      }
      expect(store.read(id, { offset: 2, length: 1 })).toMatchObject({ offset: 3, content: 'b', nextOffset: 4 });
      expect(store.read(id, { offset: 5, all: true })).toMatchObject({ offset: 6, content: '😀c', eof: true });
      expect(store.find(id, 'b', { contextChars: 1 }).matches[0].context).toBe('b😀');
      store.destroy();
    });

    it('finds literal text with offsets, line numbers, and bounded context', () => {
      const store = new PayloadStore();
      const captured = store.capture('alpha\nneedle one\nbeta\nNEEDLE two\ngamma', 5);

      const result = store.find(captured.reference!.id, 'needle', {
        caseSensitive: false,
        maxMatches: 10,
        contextChars: 8,
      });

      expect(result.matches).toHaveLength(2);
      expect(result.matches[0]).toEqual(expect.objectContaining({
        line: 2,
        match: 'needle',
      }));
      expect(result.matches[1]).toEqual(expect.objectContaining({
        line: 4,
        match: 'NEEDLE',
      }));

      store.destroy();
    });

    it('keeps offsets right after letters whose lower case is longer', () => {
      const store = new PayloadStore();
      const captured = store.capture('İİİ [Needle] (x)\nneedle', 5);

      const result = store.find(captured.reference!.id, 'needle', { contextChars: 1 });
      expect(result.matches.map(({ offset, line, match, context }) => [offset, line, match, context])).toEqual([
        [5, 1, 'Needle', '[Needle]'],
        [17, 2, 'needle', '\nneedle'],
      ]);
      // The query is text to look for, not a pattern.
      expect(store.find(captured.reference!.id, '(x)').matches).toHaveLength(1);
      expect(store.find(captured.reference!.id, '.').matches).toHaveLength(0);

      store.destroy();
    });

    it('says when there are more matches than it returned', () => {
      const store = new PayloadStore();
      const { id } = store.capture('a a a', 1).reference!;
      expect(store.find(id, 'a', { maxMatches: 2 })).toMatchObject({ truncated: true });
      expect(store.find(id, 'a', { maxMatches: 3 })).toMatchObject({ truncated: false });
      store.destroy();
    });

    it('saves media once, privately, under an extension its type suggests', () => {
      const store = new PayloadStore();
      const data = Buffer.from('picture').toString('base64');
      const saved = store.saveMedia(data, 'image/PNG; charset=binary');

      expect(saved.bytes).toBe(7);
      expect(saved.path).toMatch(/mcp_media_[a-f0-9]{64}\.png$/);
      expect(readFileSync(saved.path, 'utf-8')).toBe('picture');
      expect(statSync(saved.path).mode & 0o777).toBe(0o600);
      expect(store.saveMedia(data, 'image/png')).toEqual(saved);
      expect(store.saveMedia(data, undefined).path).toMatch(/\.bin$/);

      store.destroy();
    });

    it('removes the oldest media past the entry limit, and no payloads', () => {
      const store = new PayloadStore({ maxEntries: 2 });
      const payload = store.capture('kept payload', 1).reference!;
      const save = (text: string, age: number) => {
        const { path } = store.saveMedia(Buffer.from(text).toString('base64'), 'image/png');
        utimesSync(path, new Date(age), new Date(age));
        return path;
      };
      const paths = [save('one', 1000), save('two', 2000), save('three', 3000)];

      expect(paths.map((path) => existsSync(path))).toEqual([false, true, true]);
      expect(store.read(payload.id).content).toBe('kept payload');
      store.destroy();
    });

    it('tells letter case apart in a search only when asked to', () => {
      const store = new PayloadStore();
      const { id } = store.capture('Needle needle', 1).reference!;
      expect(store.find(id, 'needle').matches).toHaveLength(2);
      expect(store.find(id, 'needle', { caseSensitive: true }).matches).toHaveLength(1);
      store.destroy();
    });

    it('makes room for media while another process removes some', () => {
      const store = new PayloadStore({ maxEntries: 1 });
      const save = (text: string) =>
        store.saveMedia(Buffer.from(text).toString('base64'), 'image/png').path;
      const first = save('one');
      // Listed, but gone by the time it is looked at.
      symlinkSync(join(dirname(first), 'removed'), join(dirname(first), 'mcp_media_removed.png'));
      expect(existsSync(save('two'))).toBe(true);
      store.destroy();
    });

    it('removes nothing when others have made room enough meanwhile', () => {
      const store = new PayloadStore({ maxEntries: 4 });
      const kept = ['one', 'two'].map((output) => store.pathOf(store.capture(output, 1).reference!.id));
      for (const name of ['a', 'b']) symlinkSync(`${kept[0]}.gone`, store.pathOf(name.repeat(64)));
      store.capture('three', 1);
      expect(kept.map((path) => existsSync(path))).toEqual([true, true]);
      store.destroy();
    });

    it('keeps media whose path was given out just now, even past the limit', () => {
      const store = new PayloadStore({ maxEntries: 1 });
      const save = (text: string) =>
        store.saveMedia(Buffer.from(text).toString('base64'), 'image/png').path;
      const first = save('one');
      expect([first, save('two')].map((path) => existsSync(path))).toEqual([true, true]);

      // Old, but asked for again.
      utimesSync(first, new Date(1000), new Date(1000));
      expect(save('one')).toBe(first);
      save('three');
      expect(existsSync(first)).toBe(true);
      expect(readdirSync(dirname(first)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      store.destroy();
    });

    it('evicts the oldest payload when the configured entry limit is reached', () => {
      const store = new PayloadStore({ maxEntries: 2 });
      const first = store.capture('first payload', 1).reference!;
      const second = store.capture('second payload', 1).reference!;
      // Not left to the clock of a file system that may count in milliseconds.
      utimesSync(store.pathOf(first.id), new Date(1000), new Date(1000));
      const third = store.capture('third payload', 1).reference!;

      expect(() => store.read(first.id)).toThrow('not found');
      expect(store.read(second.id).content).toBe('second payload');
      expect(store.read(third.id).content).toBe('third payload');

      store.destroy();
    });

    it('stores a payload again whose file was cut short', () => {
      const store = new PayloadStore();
      const output = 'an output of some length: ü';
      const { id } = store.capture(output, 1).reference!;
      const path = store.pathOf(id);
      writeFileSync(path, output.slice(0, 10));
      store.capture(output, 1);
      expect(store.read(id, { all: true }).content).toBe(output);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(dirname(path))).toHaveLength(1);
      store.destroy();
    });

    it('takes a directory that others could read for its owner alone', () => {
      const directory = mkdtempSync(join(tmpdir(), 'mcp-payload-open-'));
      chmodSync(directory, 0o755);
      new PayloadStore({ directory }).capture('an output', 1);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      rmSync(directory, { recursive: true, force: true });
    });

    it('makes its directory again when somebody has removed it', () => {
      const directory = join(mkdtempSync(join(tmpdir(), 'mcp-payload-gone-')), 'payloads');
      const store = new PayloadStore({ directory });
      const { id } = store.capture('first output', 1).reference!;
      rmSync(directory, { recursive: true });
      expect(() => store.read(id)).toThrow('not found');
      expect(store.read(store.capture('second output', 1).reference!.id).content).toBe('second output');
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      rmSync(dirname(directory), { recursive: true, force: true });
    });

    it('stores one more than wanted when an old file cannot be removed', () => {
      const store = new PayloadStore({ maxEntries: 1 });
      const stuck = store.pathOf('a'.repeat(64));
      mkdirSync(stuck);
      const { id } = store.capture('an output', 1).reference!;
      expect(store.read(id).content).toBe('an output');
      expect(existsSync(stuck)).toBe(true);
      store.destroy();
    });

    it('does not evict a payload it has just handed out again', () => {
      const store = new PayloadStore({ maxEntries: 2 });
      const notice = store.capture('the same notice', 1).reference!;
      store.capture('first data', 1);
      jest.useFakeTimers({ now: Date.now() + 1000 });
      try {
        store.capture('the same notice', 1);
        store.capture('second data', 1);
        expect(store.read(notice.id).content).toBe('the same notice');
      } finally {
        jest.useRealTimers();
        store.destroy();
      }
    });

    it('does not evict one that another process has just handed out again', () => {
      const directory = mkdtempSync(join(tmpdir(), 'mcp-shared-payload-test-'));
      const options = { directory, maxEntries: 2 };
      const [ours, theirs] = [new PayloadStore(options), new PayloadStore(options)];
      jest.useFakeTimers({ now: Date.now() - 10_000 });
      try {
        const notice = theirs.capture('the same notice', 1).reference!;
        utimesSync(theirs.pathOf(notice.id), new Date(), new Date());
        expect(ours.read(notice.id).content).toBe('the same notice');
        jest.advanceTimersByTime(1000);
        const older = ours.capture('first data', 1).reference!;
        utimesSync(ours.pathOf(older.id), new Date(), new Date());
        jest.advanceTimersByTime(1000);

        theirs.capture('the same notice', 1);
        ours.capture('second data', 1);
        expect(theirs.read(notice.id).content).toBe('the same notice');
        expect(() => ours.read(older.id)).toThrow('not found');
      } finally {
        jest.useRealTimers();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('does not evict one it hands out from an earlier process', () => {
      const directory = mkdtempSync(join(tmpdir(), 'mcp-shared-payload-test-'));
      const options = { directory, maxEntries: 3 };
      const earlier = new PayloadStore(options);
      try {
        const [notice, other] = ['the same notice', 'other data'].map((text) => earlier.capture(text, 1).reference!);
        const anHourAgo = Date.now() / 1000 - 3600;
        for (const { id } of [notice, other]) utimesSync(earlier.pathOf(id), anHourAgo, anHourAgo);

        const store = new PayloadStore(options);
        store.capture('the same notice', 1);
        store.capture('first data', 1);
        store.capture('second data', 1);
        expect(store.read(notice.id).content).toBe('the same notice');
        expect(existsSync(earlier.pathOf(other.id))).toBe(false);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('counts what other processes stored towards the limit, but no media', () => {
      const directory = mkdtempSync(join(tmpdir(), 'mcp-shared-payload-test-'));
      const options = { directory, maxEntries: 2 };
      const [ours, theirs] = [new PayloadStore(options), new PayloadStore(options)];
      const age = (path: string, seconds: number) => {
        const then = Date.now() / 1000 - seconds;
        utimesSync(path, then, then);
      };
      try {
        const { path: picture } = ours.saveMedia(Buffer.from('picture').toString('base64'), 'image/png');
        age(picture, 30);
        const oldest = theirs.capture('stored by another process', 1).reference!;
        age(ours.pathOf(oldest.id), 20);
        const older = ours.capture('first data', 1).reference!;
        age(ours.pathOf(older.id), 10);

        const newest = ours.capture('second data', 1).reference!;
        const kept = [picture, ...[oldest, older, newest].map(({ id }) => ours.pathOf(id))].map((path) => existsSync(path));
        expect(kept).toEqual([true, false, true, true]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('lets a new daemon generation read payloads written by the old one', () => {
      const directory = mkdtempSync(join(tmpdir(), 'mcp-shared-payload-test-'));
      const writer = new PayloadStore({
        directory,
        removeDirectoryOnDestroy: false,
      });
      const captured = writer.capture('shared across releases', 1).reference!;
      writer.destroy();

      const reader = new PayloadStore({
        directory,
        removeDirectoryOnDestroy: false,
      });
      expect(reader.read(captured.id, { all: true }).content).toBe(
        'shared across releases'
      );
      reader.destroy();
      rmSync(directory, { recursive: true, force: true });
    });
  });
});
