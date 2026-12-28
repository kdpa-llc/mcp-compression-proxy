import { describe, it, expect, afterEach } from '@jest/globals';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  catalogTools,
  declares,
  listEverything,
  measure,
  percentile,
  table,
  watched,
  type DiscoveryCatalog,
  type Mode,
  type ModeReport,
} from '../../benchmarks/discovery/measure.js';
import { RouterProcess } from '../../benchmarks/discovery/router-process.js';
import { ToolSearch, type SemanticScorer } from '../../src/search/tool-search.js';
import { DISCOVERY_CATALOG, DISCOVERY_CATALOG_FILE } from '../fixtures/search-catalog.js';

const FAKE_ROUTER = join(process.cwd(), 'tests/__mocks__/fake-router.js');

const text = { type: 'string' };
const small: DiscoveryCatalog = {
  version: 1,
  tools: [
    {
      server: 'people',
      name: 'get_users',
      description: 'List people.',
      inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
      outputSchema: {
        type: 'object',
        properties: { users: { type: 'array', items: { type: 'object', properties: { email: text } } } },
      },
    },
    {
      server: 'files',
      name: 'read_file',
      description: 'Read a file.',
      inputSchema: { type: 'object', properties: { path: text } },
      outputSchema: { type: 'object', properties: { content: text } },
    },
  ],
  requests: [
    { kind: 'field', query: 'email', needs: [{ tool: 'people/get_users', inputs: ['limit'], outputs: ['users[].email'] }] },
    {
      kind: 'several-tools',
      query: 'read a file for everybody',
      needs: [
        { tool: 'files/read_file', inputs: ['path'], outputs: ['content'] },
        { tool: 'people/get_users', inputs: [], outputs: ['users[].email'] },
      ],
    },
    { kind: 'unsupported', query: 'order a pizza', needs: [] },
    { kind: 'unsupported-near-miss', query: 'shred a file', needs: [] },
  ],
};

const searching = (catalog: DiscoveryCatalog, semantic?: SemanticScorer) => {
  const tools = catalogTools(catalog);
  return new ToolSearch({ list: async () => tools }, { getCompressedDescription: () => undefined }, { semantic });
};

describe('the frozen discovery catalog', () => {
  // Numbers are only comparable on the same catalog. After changing it on
  // purpose, raise its version, update this hash and measure every mode again.
  it('has not changed since it was measured', () => {
    const hash = createHash('sha256').update(readFileSync(DISCOVERY_CATALOG_FILE)).digest('hex');
    const results = JSON.parse(readFileSync(join(process.cwd(), 'benchmarks/discovery/results.json'), 'utf-8'));

    expect(hash).toBe('b856fa1c6676e8c33fb79f30a2a00aa5daa22e27daef3c395d7ea55bf65e8d84');
    expect(results.catalogSha256).toBe(hash);
  });

  it('names only tools and fields that exist', () => {
    const tools = new Map(DISCOVERY_CATALOG.tools.map((tool) => [`${tool.server}/${tool.name}`, tool]));
    expect(tools.size).toBe(DISCOVERY_CATALOG.tools.length);

    for (const { kind, query, needs } of DISCOVERY_CATALOG.requests) {
      expect([query, needs.length > 0]).toEqual([query, !kind.startsWith('unsupported')]);
      for (const { tool, inputs, outputs } of needs) {
        const { inputSchema, outputSchema } = tools.get(tool) ?? {};
        for (const path of inputs) expect([query, path, declares(inputSchema, path)]).toEqual([query, path, true]);
        for (const path of outputs) expect([query, path, declares(outputSchema, path)]).toEqual([query, path, true]);
      }
    }
  });

  it('is searched as well as when it was measured', async () => {
    const report = await measure(DISCOVERY_CATALOG, { name: 'BM25', search: searching(DISCOVERY_CATALOG) });

    // Measured at 31 of 44, 50 of 60 and 8 of 16, with room for small changes.
    expect(report.first?.hit).toBeGreaterThanOrEqual(27);
    expect(report.tools.hit).toBeGreaterThanOrEqual(48);
    expect(report.rejected.hit).toBeGreaterThanOrEqual(7);
    // One list and the tools worth opening stay far below the whole catalog.
    expect(report.bytes.onDemand).toBeLessThan(1500);
  });
});

describe('measuring a way of finding tools', () => {
  it('counts tools, readable fields, rejections, sizes and misses', async () => {
    const report = await measure(small, { name: 'BM25', search: searching(small) }, { limit: 1, rounds: 2 });

    expect(report).toMatchObject({
      mode: 'BM25',
      first: { hit: 1, of: 1 },
      tools: { hit: 2, of: 3 },
      inputs: { hit: 2, of: 2 },
      outputs: { hit: 2, of: 3 },
      rejected: { hit: 1, of: 2 },
      wronglyRejected: { hit: 0, of: 2 },
      shortlist: 0.75,
      missed: [{ query: 'read a file for everybody', tool: 'people/get_users' }],
      notRejected: ['shred a file'],
    });
    expect(report.bytes.onDemand).toBeGreaterThan(0);
    expect(report.bytes.contracts).toBeGreaterThan(0);
    expect(report.ms.p95).toBeGreaterThanOrEqual(report.ms.median);
  });

  it('takes the whole list as finding everything, rejecting nothing and costing the most', async () => {
    const all = await measure(small, listEverything(small));

    expect(all).toMatchObject({ tools: { hit: 3, of: 3 }, rejected: { hit: 0, of: 2 }, shortlist: 2 });
    expect(all.first).toBeUndefined();
    expect(all.bytes).toEqual({ contracts: Buffer.byteLength(JSON.stringify(small.tools)) });
  });

  it('refuses to report a mode whose signal did not answer', async () => {
    for (const score of [async () => undefined, async () => Promise.reject(new Error('down'))]) {
      const scorer = watched({ score });
      const mode: Mode = { name: 'x', search: searching(small, scorer), assertAnswered: scorer.assertAnswered };
      await expect(measure(small, mode)).rejects.toThrow('Measured without one of its signals');
    }
  });

  it('reports what the proxy says went wrong instead of counting a miss', async () => {
    const search = { search: async () => Promise.reject(new Error('index broken')) };
    await expect(measure(small, { name: 'x', search })).rejects.toThrow('index broken');
  });

  it('finds percentiles and paths', () => {
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(percentile([4, 1, 3, 2], 0.95)).toBe(4);
    expect(percentile([7], 0)).toBe(7);
    expect(declares(small.tools[0].outputSchema, 'users[].email')).toBe(true);
    expect(declares(small.tools[0].outputSchema, 'users[].phone')).toBe(false);
    expect(declares(small.tools[0].outputSchema, 'groups[].name')).toBe(false);
    expect(declares(undefined, 'users')).toBe(false);
  });

  it('prints one row per mode, with a dash for what does not apply', async () => {
    const report: ModeReport = await measure(small, { name: 'BM25', search: searching(small) });
    const lines = table([await measure(small, listEverything(small)), report]).split('\n');

    expect(lines).toHaveLength(4);
    expect(lines[2]).toMatch(/^\| Every tool listed \| – \| 3 \/ 3 \|/);
    expect(lines[3]).toMatch(/^\| BM25 \| 1 \/ 1 \| 2 \/ 3 \|/);
  });
});

describe('a router in another process', () => {
  const routers: RouterProcess[] = [];
  const start = async () => {
    const router = new RouterProcess(process.execPath, [FAKE_ROUTER]);
    routers.push(router);
    await router.load(small);
    return router;
  };
  afterEach(() => routers.splice(0).forEach((router) => router.close()));

  it('is measured alone and as a signal beside BM25', async () => {
    const router = await start();
    expect(router.name).toBe('Fake router');

    const alone = await measure(small, { name: router.name, search: router });
    expect(alone).toMatchObject({ tools: { hit: 2, of: 3 }, rejected: { hit: 2, of: 2 } });

    // What a client reads is the same whoever ranked the tools.
    const { hits } = await router.search('email');
    expect(hits).toEqual([{ server: 'people', tool: 'get_users', description: 'List people.', score: 1 }]);

    const scorer = watched(router);
    const composed = await measure(small, {
      name: 'both',
      search: searching(small, scorer),
      assertAnswered: scorer.assertAnswered,
    });
    expect(composed).toMatchObject({ tools: { hit: 3, of: 3 }, rejected: { hit: 1, of: 2 } });
  });

  it('says why it failed, and keeps failing once it is gone', async () => {
    const router = await start();
    await expect(router.search('fail')).rejects.toThrow('no such query');
    await expect(router.search('email')).resolves.toMatchObject({ total: 1 });

    await expect(router.search('garble')).rejects.toThrow('something other than JSON: Traceback: oops');
    await expect(router.search('email')).rejects.toThrow('something other than JSON');

    await expect((await start()).search('stop')).rejects.toThrow('stopped with code 3');
    // Limited only now: on a busy machine it may take long to start.
    const hanging = await start();
    hanging.answerWithinMs = 300;
    await expect(hanging.search('hang')).rejects.toThrow('did not answer retrieve in time');
  });

  it('says when it cannot be started', async () => {
    const router = new RouterProcess('/nonexistent/router', []);
    await expect(router.load(small)).rejects.toThrow('ENOENT');
  });
});
