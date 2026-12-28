import { describe, it, expect } from '@jest/globals';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  ANSWERS,
  answerCost,
  answerTable,
  listSizes,
  listTable,
  namedCall,
  readCatalogs,
  type AnswerCost,
  type Catalog,
  type CatalogFile,
} from '../../benchmarks/context/measure.js';
import { DISCOVERY_CATALOG } from '../fixtures/search-catalog.js';

const frozen = readFileSync(join(process.cwd(), 'benchmarks/context/catalog.json'));
const catalogs = readCatalogs(JSON.parse(frozen.toString('utf-8')) as CatalogFile, DISCOVERY_CATALOG);
const OWN: Catalog = { name: "the proxy's own tools", tools: [], pinned: [] };

/** A catalog's tool list in each way of listing it. */
async function listings(catalog: Catalog) {
  const sizes = await listSizes(catalog);
  return Object.fromEntries(sizes.map(({ listing, tools, chars }) => [listing, { tools, chars }]));
}

/**
 * Ceilings on what the proxy puts in an agent's context. They sit just above
 * what `npm run bench:context` prints today. Raise one only for words a model
 * was shown to need, and record the new numbers in benchmarks/context/README.md.
 */
describe('what the proxy costs in context', () => {
  it('measures the catalogs that were frozen', () => {
    expect(createHash('sha256').update(frozen).digest('hex')).toBe(
      '09da29f1f5354f943f34d8c0bb2b3d465184d41a6a97a93c664f427e76e5cbb7'
    );
    expect(catalogs.map(({ name, tools, pinned }) => [name, tools.length, pinned.length])).toEqual([
      ['small', 5, 3],
      ['several', 20, 1],
      ['large', 43, 0],
    ]);
  });

  it("holds the proxy's own definitions to a ceiling in each exposure", async () => {
    const own = await listings(OWN);

    expect(own.full.tools).toBe(17);
    expect(own.full.chars).toBeLessThanOrEqual(6000);
    expect(own.lazy.tools).toBe(3);
    expect(own.lazy.chars).toBeLessThanOrEqual(1600);
    // Auto exposure over a catalog small enough to list: call_tool alone.
    expect(own.auto.tools).toBe(1);
    expect(own.auto.chars).toBeLessThanOrEqual(950);
  });

  it('lists a small catalog whole and a larger one lazily', async () => {
    const [small, several, large] = [await listings(catalogs[0]), await listings(catalogs[1]), await listings(catalogs[2])];

    // Lazy exposure: the three discovery tools and the pinned ones.
    expect([small.lazy.tools, several.lazy.tools, large.lazy.tools]).toEqual([6, 4, 3]);
    expect(small.lazy.chars).toBeLessThanOrEqual(3750);
    expect(several.lazy.chars).toBeLessThanOrEqual(2000);
    expect(large.lazy.chars).toBeLessThanOrEqual(1600);
    // Auto exposure: all five tools of the small one and call_tool, for less
    // than 1,000 characters more than its backend costs without the proxy.
    expect(small.auto.tools).toBe(6);
    expect(small.auto.chars - small['no proxy'].chars).toBeLessThanOrEqual(1000);
    expect(several.auto).toEqual(several.lazy);
    expect(large.auto).toEqual(large.lazy);
    // Full exposure: every backend tool under its server's name, and the 17.
    expect(large.full.tools).toBe(60);
    expect(large.full.chars - large['no proxy'].chars).toBeLessThanOrEqual(6400);
  });

  it('gives an answer over the limit for little more than its length', async () => {
    const costs: AnswerCost[] = [];
    for (const answer of ANSWERS) costs.push(await answerCost(answer));
    const [within, repeated, over, far] = costs;

    // Within the limit: whole and in one call, whichever form a client shows.
    expect(within).toMatchObject({ chars: 13065, calls: 1, read: { content: 13065, structured: 13065 } });
    expect(repeated).toMatchObject({ calls: 1, read: { content: 13065 } });
    expect(repeated.read.structured).toBeLessThanOrEqual(13065 * 1.05);

    for (const cost of [over, far]) {
      for (const form of ['content', 'structured'] as const) {
        // The first answer is the beginning, 2,000 characters, and the call for the rest.
        expect(cost.first[form]).toBeGreaterThan(2000);
        expect(cost.first[form]).toBeLessThanOrEqual(2900);
        expect(cost.read[form]).toBeLessThanOrEqual(cost.chars * 1.035);
      }
      // Both forms name the same calls for what follows.
      expect(cost.read.content - cost.first.content).toBe(cost.read.structured - cost.first.structured);
    }
    // Up to two pages more: the rest comes in one call. Far over the limit: in pages.
    expect(over.calls).toBe(2);
    expect(far.calls).toBe(6);
  });

  it('prints what it measured, and reads the next call off an answer', () => {
    const lists = listTable([{ catalog: OWN, sizes: [{ listing: 'lazy', tools: 3, chars: 1565 }] }]);
    expect(lists.split('\n')[1]).toMatch(/^the proxy's own tools \(0 tools, 0 pinned\) +lazy +3 +1,565 +392$/);
    const answers = answerTable([
      { answer: 'a list', chars: 1, first: { content: 1, structured: 2 }, calls: 3, read: { content: 1000, structured: 2000 } },
    ]);
    expect(answers.split('\n')[1]).toMatch(/^a list +1 \/ 2 +3 +1,000 \/ 2,000$/);

    expect(namedCall('the page\n[0-10 of 30 chars. Next 10000: tool {"id":"a","offset":10}. Or search it]')).toEqual({
      tool: 'tool',
      arguments: { id: 'a', offset: 10 },
    });
    expect(namedCall('the page\n[20-30 of 30 chars]')).toBeUndefined();
  });
});
