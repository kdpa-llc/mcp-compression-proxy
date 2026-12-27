import { describe, it, expect, afterEach, beforeEach, jest } from '@jest/globals';
import { PayloadStore } from '../../src/cli/payload-interceptor.js';
import type { ResultData } from '../../src/services/result-content.js';
import {
  captureCallResult,
  hasShapeSpec,
  readShapeSpec,
  shapeAndStore,
  shapeCallResult,
} from '../../src/services/shaped-call.js';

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
    expect(shaped.shapedPayload?.id).toBeDefined();
    expect(shaped.meta.notes.join(' ')).toContain('stored as a payload');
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
  const resultOf = (value: object, beside: string): { output: string; data: ResultData } => ({
    output: `${beside}\n${JSON.stringify(value)}`,
    data: { value, beside },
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
    const data: ResultData = {
      value: { result: [item] },
      beside: '',
      asSaid: { value: item, beside: '' },
    };
    const spec = want === undefined ? { where: 'id 7' } : { want };
    expect((await shape({ output: JSON.stringify(item), data }, spec)).data).toEqual(answer);
  });

  it('refers to the rest when it is long, or gives it when it cannot be stored', async () => {
    const long = 'note '.repeat(200);
    const shaped = await shape(resultOf(rows(1), long));
    expect(shaped).not.toHaveProperty('text');
    expect(read(shaped.textPayload?.id)).toBe(long);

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

    const large = captureCallResult(resultOf(rows(50), 'Found 50'), payloads, 1000);
    expect(large.output).toMatch(/^Found 50\n/);
    expect(JSON.parse(read(large.reference?.id))).toEqual(rows(50));
    expect(captureCallResult(resultOf(rows(50), ''), payloads, 1000).output).not.toMatch(/^\n/);

    const wordy = captureCallResult(resultOf(rows(1), 'word '.repeat(300)), payloads, 1000);
    expect(wordy.output).toContain(JSON.stringify(rows(1)));
    expect(read(wordy.reference?.id)).toBe('word '.repeat(300));

    // Each part would fit, but not both.
    const both = captureCallResult(resultOf({ copy: 'x'.repeat(900) }, 'x'.repeat(900)), payloads, 1000);
    expect(both.output.length).toBeLessThan(1500);
    expect(JSON.parse(read(both.reference?.id))).toEqual({ copy: 'x'.repeat(900) });

    const plain = captureCallResult({ output: 'x'.repeat(2000) }, payloads, 1000);
    expect(read(plain.reference?.id)).toHaveLength(2000);
  });
});
