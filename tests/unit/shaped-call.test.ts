import { describe, it, expect, afterEach, beforeEach, jest } from '@jest/globals';
import { PayloadStore } from '../../src/cli/payload-interceptor.js';
import { textResult, type TextResult } from '../../src/services/result-content.js';
import {
  captureCallResult,
  hasShapeSpec,
  readShapeSpec,
  shapeAndStore,
  shapeCallResult,
} from '../../src/services/shaped-call.js';
import type { ShapeSpec } from '../../src/services/output-shaper.js';

describe('shaped calls', () => {
  const stores: PayloadStore[] = [];
  const store = () => {
    const created = new PayloadStore();
    stores.push(created);
    return created;
  };

  afterEach(() => {
    stores.splice(0).forEach((created) => created.destroy());
  });

  it('reads want, where and a positive integer limit from request parameters', () => {
    expect(readShapeSpec(undefined)).toBeUndefined();
    expect(readShapeSpec({ server: 's' })).toBeUndefined();
    expect(readShapeSpec({ where: '  ' })).toBeUndefined();
    expect(readShapeSpec({ want: { a: 'string' }, limit: 3 })).toEqual({ want: { a: 'string' }, limit: 3 });
    expect(readShapeSpec({ where: 'auth', limit: 0 })).toEqual({ where: 'auth' });
    expect(hasShapeSpec({})).toBe(false);
  });

  it('keeps the full source as a payload even when it is small', async () => {
    const payloads = store();
    const shaped = await shapeAndStore('{"a":1,"b":2}', { want: { a: 'number' } }, payloads, 10_000);

    expect(shaped.data).toEqual({ a: 1 });
    expect(shaped.source?.chars).toBe(13);
    expect(payloads.read(shaped.source!.id, { all: true }).content).toBe('{"a":1,"b":2}');
  });

  it('stores a shaped answer that is still over the threshold', async () => {
    const payloads = store();
    const big = JSON.stringify(Array.from({ length: 50 }, (_unused, id) => ({ id, name: `item ${id}` })));
    const shaped = await shapeAndStore(big, { want: [{ name: 'string' }] }, payloads, 100);

    expect(shaped.data).toBeUndefined();
    // Not a bare id: where the answer begins, and the command for the rest of it.
    const { id, chars } = shaped.shapedPayload!;
    const answer = payloads.read(id, { all: true }).content;
    expect(JSON.parse(answer)).toHaveLength(50);
    expect(shaped.shapedPayload).toEqual({
      id,
      chars,
      shown: 20,
      start: answer.slice(0, 20),
      next: `mcp-cli output read ${id} 20`,
    });
    expect(shaped.meta.notes.join(' ')).toContain('shapedPayload has its beginning and the call for the rest');
  });

  it('says how to read on in the terms of whoever asked', async () => {
    const payloads = store();
    const reader = { read: (id: string, offset: number) => ({ tool: 'read', arguments: { id, offset } }), others: '' };
    const big = JSON.stringify(Array.from({ length: 50 }, (_unused, id) => ({ id })));
    const shaped = await shapeAndStore(big, { want: [{ id: 'integer' }] }, payloads, 100, undefined, reader);
    const { id } = shaped.shapedPayload!;
    expect(shaped.shapedPayload?.next).toEqual({ tool: 'read', arguments: { id, offset: 20 } });
  });
});

describe('shaped call edges', () => {
  it('stores no source for an empty output', async () => {
    const payloads = new PayloadStore();
    try {
      const shaped = await shapeAndStore('', { where: 'x' }, payloads, 10_000);
      expect(shaped.source).toBeUndefined();
      expect(shaped).not.toHaveProperty('source');
    } finally {
      payloads.destroy();
    }
  });

  it('stores an over-threshold answer even when there was no source to keep', async () => {
    const payloads = new PayloadStore();
    try {
      const shaped = await shapeAndStore('', { where: 'x' }, payloads, -1);
      expect(shaped).not.toHaveProperty('source');
      expect(shaped.shapedPayload?.id).toBeDefined();
    } finally {
      payloads.destroy();
    }
  });
});

describe('a finished call whose output is not all data', () => {
  let payloads: PayloadStore;
  beforeEach(() => {
    payloads = new PayloadStore();
  });
  afterEach(() => payloads.destroy());

  const rows = (count: number) => ({ rows: Array.from({ length: count }, (_, id) => ({ id, name: `row ${id}` })) });
  const resultOf = (value: object, beside: string): TextResult => ({
    output: `${beside}\n${JSON.stringify(value)}`,
    data: { value, json: JSON.stringify(value), beside },
  });
  const shape = (
    result: Parameters<typeof shapeCallResult>[0],
    spec: Parameters<typeof shapeCallResult>[1] = { want: { rows: [{ id: 'integer' }] } }
  ) => shapeCallResult(result, spec, payloads, (source) => shapeAndStore(source, spec, payloads, 10_000));
  const read = (id: string | undefined) => payloads.read(id as string, { all: true }).content;

  it('is shaped by its data, with the rest beside the answer', async () => {
    const shaped = await shape(resultOf(rows(2), 'More: cursor=9'));
    expect(shaped.data).toEqual({ rows: [{ id: 0 }, { id: 1 }] });
    expect(shaped.text).toBe('More: cursor=9');
    expect(JSON.parse(read(shaped.source?.id))).toEqual(rows(2));

    expect(await shape(resultOf(rows(1), ''))).not.toHaveProperty('text');
    expect(await shape({ output: JSON.stringify(rows(1)) })).not.toHaveProperty('text');
  });

  it.each<[string, unknown, unknown]>([
    ['its declared fields', { result: [{ id: 'integer' }] }, { result: [{ id: 7 }] }],
    ['its declared fields, written as JSON', '{"result":[{"id":"integer"}]}', { result: [{ id: 7 }] }],
    ['the list in it', [{ id: 'integer' }], [{ id: 7 }]],
    ['the fields its text shows', { id: 'integer' }, { id: 7 }],
    ['a type', 'object', { result: [{ id: 7, x: 1 }] }],
    ['nothing but a filter', undefined, [{ id: 7, x: 1 }]],
  ])('can be asked for by %s', async (_label, want, answer) => {
    const item = { id: 7, x: 1 };
    const text = JSON.stringify(item);
    const result = textResult({ content: [{ type: 'text', text }], structuredContent: { result: [item] } }, payloads);
    const spec = want === undefined ? { where: 'id 7' } : { want };
    expect((await shape(result, spec)).data).toEqual(answer);
  });

  it('has the field a text was declared as, and stays a text for everything else', async () => {
    const result = textResult(
      { content: [{ type: 'text', text: 'one\n\ntwo' }], structuredContent: { result: 'one\n\ntwo' } },
      payloads
    );
    expect((await shape(result, { want: { result: 'string' } })).data).toEqual({ result: 'one\n\ntwo' });
    expect((await shape(result, { where: 'two' })).data).toEqual(['two']);
    expect((await shape(result, { want: { title: 'string' } })).meta.notes[0]).toMatch('The output is not JSON');
  });

  const bodies = [1, 2, 3].map((id) => ({ id, body: `text ${id}` }));
  it.each<[string, object, Record<string, unknown>, ShapeSpec, unknown]>([
    ['rows only the text has', bodies, { count: 3, warnings: [] }, { want: [{ id: 'integer' }] }, [{ id: 1 }, { id: 2 }, { id: 3 }]],
    ['a filter on them', bodies, { count: 3, warnings: ['slow'] }, { where: 'text 2', limit: 1 }, [bodies[1]]],
    ['both, with no list declared', bodies, { count: 3 }, { want: { body: 'string' }, where: '2', limit: 1 }, [{ body: 'text 2' }]],
    ['a field only the text has', { id: 1, title: 't' }, { id: 1, trace: 'r' }, { want: { id: 'integer', title: 'string?' } }, { id: 1, title: 't' }],
    ['a field only declared', { id: 1, title: 't' }, { id: 1, trace: 'r' }, { want: { id: 'integer', trace: 'string' } }, { id: 1, trace: 'r' }],
    ['fields inside rows', { items: [{ a: 1 }] }, { items: [{ b: { c: 2 } }], n: 1 }, { want: { items: [{ b: { c: 'integer' } }] } }, { items: [{ b: { c: 2 } }] }],
    ['a field that is no object there', { a: { b: 1 } }, { a: 5, n: 1 }, { want: { a: { b: 'integer' } } }, { a: { b: 1 } }],
  ])('is shaped by whichever form has %s', async (_label, said, structuredContent, spec, answer) => {
    const result = textResult({ content: [{ type: 'text', text: JSON.stringify(said) }], structuredContent }, payloads);
    const shaped = await shape(result, spec);
    expect(shaped.data).toEqual(answer);
    expect(shaped.meta.missing).toEqual([]);
    // The other form is not lost.
    expect(`${shaped.text}${read(shaped.source?.id)}`).toContain(JSON.stringify(said));
    expect(`${shaped.text}${read(shaped.source?.id)}`).toContain(JSON.stringify(structuredContent));
  });

  it('refers to the rest when it is long, or gives it when it cannot be stored', async () => {
    const long = 'note '.repeat(200);
    const shaped = await shape(resultOf(rows(1), long));
    expect(shaped).not.toHaveProperty('text');
    const { id } = shaped.textPayload!;
    expect(read(id)).toBe(long);
    expect(shaped.textPayload).toEqual({
      id,
      chars: 1000,
      shown: 500,
      start: long.slice(0, 500),
      next: `mcp-cli output read ${id} 500`,
    });

    const { capture } = payloads;
    jest.spyOn(payloads, 'capture').mockImplementation((output, threshold) => {
      if (output === long) throw new Error('disk full');
      return capture.call(payloads, output, threshold);
    });
    expect((await shape(resultOf(rows(1), long))).text).toBe(long);
  });

  it('is stored in parts when large, so that the data can still be shaped', () => {
    const small = resultOf(rows(1), 'Found 1');
    expect(captureCallResult(small, payloads, 1000)).toEqual({ output: small.output });

    const large = captureCallResult(resultOf(rows(80), 'Found 80'), payloads, 1000);
    const id = large.reference?.id;
    // What the tool said, the beginning of its data, and the command for the rest.
    expect(large.output.split('\n')).toEqual([
      'Found 80',
      JSON.stringify(rows(80)).slice(0, 200),
      expect.stringMatching(new RegExp(`^\\[Output saved to .*; 200 shown\\. Rest: mcp-cli output read ${id} 200\\]$`)),
    ]);
    expect(JSON.parse(read(id))).toEqual(rows(80));
    expect(captureCallResult(resultOf(rows(80), ''), payloads, 1000).output).not.toMatch(/^\n/);

    const wordy = captureCallResult(resultOf(rows(1), 'word '.repeat(400)), payloads, 1000);
    expect(wordy.output).toContain(JSON.stringify(rows(1)));
    expect(read(wordy.reference?.id)).toBe('word '.repeat(400));

    // Each part would fit, but not both: of the second there is what the first leaves room for.
    const both = captureCallResult(resultOf({ copy: 'x'.repeat(900) }, 'x'.repeat(900)), payloads, 1000);
    expect(both.output.length).toBeLessThan(1500);
    expect(both.output).toContain('; 100 shown.');
    expect(JSON.parse(read(both.reference?.id))).toEqual({ copy: 'x'.repeat(900) });

    const plain = captureCallResult({ output: 'x'.repeat(2000) }, payloads, 1000);
    expect(read(plain.reference?.id)).toHaveLength(2000);
  });

  it('comes whole up to the threshold, data and text alike', () => {
    const plain = { output: 'x'.repeat(1000) };
    expect(captureCallResult(plain, payloads, 1000)).toEqual(plain);
    expect(captureCallResult({ output: 'x'.repeat(1001) }, payloads, 1000).reference?.chars).toBe(1001);
    const data = resultOf(rows(30), 'Found 30');
    const { length } = data.output;
    expect(captureCallResult(data, payloads, length)).toEqual({ output: data.output });
    expect(captureCallResult(data, payloads, length - 2).reference).toBeDefined();
  });

  it('comes whole when it cannot be stored: the call was made', () => {
    jest.spyOn(payloads, 'capture').mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device');
    });
    for (const result of [resultOf(rows(80), 'Found 80'), { output: 'x'.repeat(2000) }]) {
      expect(captureCallResult(result, payloads, 1000)).toEqual({ output: result.output });
    }
  });

  it('comes whole at any length from a tool whose answers are read in full', () => {
    const long = { output: 'x'.repeat(5000), whole: true };
    expect(captureCallResult(long, payloads, 1000)).toEqual({ output: long.output });
    const marked = textResult({ content: [{ type: 'text', text: 'x'.repeat(5000) }] }, payloads, true);
    expect(marked).toEqual({ output: long.output, text: long.output, isError: undefined, whole: true });
    expect(textResult({ content: [{ type: 'text', text: 'short' }] }, payloads)).not.toHaveProperty('whole');
  });
});
