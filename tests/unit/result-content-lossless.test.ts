import { describe, it, expect } from '@jest/globals';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { PayloadStore } from '../../src/cli/payload-interceptor.js';
import { textResult } from '../../src/services/result-content.js';
import { captureCallResult, shapeAndStore, shapeCallResult } from '../../src/services/shaped-call.js';

/**
 * Tools pair text and structured content in more ways than anyone lists by
 * hand: the same data, part of it, wrapped, item by item, with a file. These
 * are made at random, from a fixed seed, with every value unique, so that one
 * that goes missing can be told.
 */
let seed = 7;
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const chance = (of: number) => random() < of;
let count = 100_000;
const unique = () => (chance(0.3) ? ++count : `s${++count}`);

function data(depth = 0): unknown {
  if (depth > 2 || chance(0.35)) return chance(0.1) ? null : unique();
  if (chance(0.4)) return Array.from({ length: Math.floor(random() * 4) }, () => data(depth + 1));
  const keys = ['id', 'name', 'items', 'user', 'meta'].filter(() => chance(0.5));
  return Object.fromEntries(keys.map((key) => [key, data(depth + 1)]));
}

/** The same with some fields left out and some values changed. */
function altered(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return chance(0.1) ? unique() : value;
  if (Array.isArray(value)) return value.map(altered);
  return Object.fromEntries(
    Object.entries(value).filter(() => chance(0.85)).map(([key, item]) => [key, altered(item)])
  );
}

const maybeAltered = (value: unknown) => (chance(0.5) ? value : altered(value));
const asText = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function toolResult(): CallToolResult & { structuredContent: Record<string, unknown> } {
  const base = data();
  const printed = Array.isArray(base) && chance(0.3) ? base : [base];
  const content: CallToolResult['content'] = printed.map((part) => ({
    type: 'text',
    text: chance(0.1) ? `Found ${unique()}` : asText(maybeAltered(part)),
  }));
  if (chance(0.2)) content.push({ type: 'resource', resource: { uri: 'repo://f', text: `file ${unique()}` } });
  if (chance(0.1)) content.push({ type: 'resource_link', uri: `https://x/${unique()}`, name: 'r' });
  const declared = maybeAltered(base);
  return { content, structuredContent: isObject(declared) && chance(0.6) ? declared : { result: declared } };
}

const valuesIn = (text: string) => text.match(/s?1\d{5}/g) ?? [];

describe('a tool result', () => {
  it('loses nothing on its way to a reader of text, and can be asked for any field it has', async () => {
    const store = new PayloadStore();
    const read = (id: string) => store.read(id, { all: true }).content;
    try {
      for (let round = 0; round < 1500; round++) {
        const result = toolResult();
        const everything = valuesIn(JSON.stringify(result));
        const missingFrom = (text: string) => everything.filter((value) => !text.includes(value));

        const reduced = textResult(result, store);
        const stored = captureCallResult(reduced, store, 10).output;
        const payloads = [...stored.matchAll(/mcp_output_(\w+)\.txt/g)].map(([, id]) => read(id));
        expect({ result, shown: missingFrom(reduced.output), stored: missingFrom([stored, ...payloads].join()) }).toEqual({
          result,
          shown: [],
          stored: [],
        });

        const field = Object.keys(result.structuredContent).find((key) => result.structuredContent[key] !== null);
        if (field === undefined) continue;
        const spec = { want: { [field]: 'any' } };
        const shaped = await shapeCallResult(reduced, spec, store, (source) => shapeAndStore(source, spec, store, 1e6));
        const kept = [shaped.source, shaped.textPayload].flatMap((payload) => (payload ? [read(payload.id)] : []));
        expect({ result, field, missing: shaped.meta.missing, kept: missingFrom([shaped.text, ...kept].join()) }).toEqual({
          result,
          field,
          missing: [],
          kept: [],
        });
      }
    } finally {
      store.destroy();
    }
  }, 30_000);
});
