/**
 * Compare ways of finding a tool on the frozen catalog:
 *
 *   npm run bench:discovery -- [--limit 5] [--rounds 20] [--json results.json] [--router <command> [args...]]
 *
 * The local model joins in when NEEDLE_PYTHON names an interpreter that has
 * cactus-needle. --router comes last: everything after it is the command of a
 * router that speaks the protocol in router-process.ts.
 */
import { createHash } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import type { Logger } from 'pino';
import { EmbeddingIndex } from '../../src/models/embedding-index.js';
import { NeedleBridge } from '../../src/models/needle-bridge.js';
import { ToolSearch, type SemanticScorer } from '../../src/search/tool-search.js';
import { catalogTools, listEverything, measure, table, watched, type DiscoveryCatalog, type Mode } from './measure.js';
import { RouterProcess } from './router-process.js';

const argv = process.argv.slice(2);
const routerAt = argv.indexOf('--router');
const own = routerAt === -1 ? argv : argv.slice(0, routerAt);
const router = routerAt === -1 ? [] : argv.slice(routerAt + 1);
const option = (name: string) => (own.includes(name) ? own[own.indexOf(name) + 1] : undefined);
const limit = Number(option('--limit') ?? 5);
const rounds = Number(option('--rounds') ?? 20);
const jsonFile = option('--json');
if (!(limit >= 1 && rounds >= 1) || (routerAt !== -1 && router.length === 0)) {
  console.error('Usage: run.ts [--limit 5] [--rounds 20] [--json results.json] [--router <command> [args...]]');
  process.exit(2);
}

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const frozen = readFileSync(file('catalog.json'));
const catalog = JSON.parse(frozen.toString('utf-8')) as DiscoveryCatalog;
const tools = catalogTools(catalog);
const searchWith = (semantic?: SemanticScorer, over = tools) =>
  new ToolSearch({ list: async () => over }, { getCompressedDescription: () => undefined }, { semantic });

const modes: Mode[] = [
  listEverything(catalog),
  {
    name: 'BM25, names and descriptions only',
    search: searchWith(undefined, tools.map(({ outputSchema: _unread, ...tool }) => tool)),
  },
  { name: 'BM25 with result fields (default)', search: searchWith() },
];
const cleanUp: Array<() => unknown> = [];

try {
  if (process.env.NEEDLE_PYTHON) {
    const logger = { debug: () => undefined, info: () => undefined, warn: console.warn, error: console.error };
    const bridge = new NeedleBridge(
      { provider: 'needle', command: process.env.NEEDLE_PYTHON, timeout: 300 },
      file('../../python/needle_bridge.py'),
      logger as unknown as Logger
    );
    cleanUp.push(() => bridge.close());
    const index = new EmbeddingIndex(bridge, logger as unknown as Logger);
    await index.warm(tools);
    const scorer = watched(index);
    modes.push({ name: 'BM25 + Needle 3', search: searchWith(scorer), assertAnswered: scorer.assertAnswered });
  }
  if (router.length > 0) {
    const typed = new RouterProcess(router[0], router.slice(1));
    cleanUp.push(() => typed.close());
    await typed.load(catalog);
    const scorer = watched(typed);
    modes.push(
      { name: typed.name, search: typed },
      { name: `BM25 + ${typed.name}`, search: searchWith(scorer), assertAnswered: scorer.assertAnswered }
    );
  }

  const reports = [];
  for (const mode of modes) reports.push(await measure(catalog, mode, { limit, rounds }));
  console.log(table(reports));
  for (const { mode, missed, notRejected } of reports.slice(1)) {
    console.log(`\n${mode}`);
    for (const { query, tool } of missed) console.log(`  missed ${tool}: ${query}`);
    for (const query of notRejected) console.log(`  not rejected: ${query}`);
  }
  if (jsonFile) {
    const about = {
      measured: new Date().toISOString().slice(0, 10),
      catalogSha256: createHash('sha256').update(frozen).digest('hex'),
      limit,
      rounds,
      runtime: `Node ${process.versions.node}, ${process.platform} ${process.arch}`,
    };
    writeFileSync(jsonFile, `${JSON.stringify({ ...about, reports }, null, 2)}\n`);
  }
} finally {
  for (const close of cleanUp) await close();
}
