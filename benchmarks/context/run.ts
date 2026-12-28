/**
 * What the proxy costs an agent in context, on frozen catalogs:
 *
 *   npm run bench:context
 *
 * Prints the tool list of each catalog without the proxy and in each exposure,
 * and what it takes to read answers over the payload threshold to their end.
 * Nothing in it depends on the machine or the time: the same code prints the
 * same numbers, and tests/unit/context-benchmark.test.ts holds them to ceilings.
 */
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import {
  ANSWERS,
  answerCost,
  answerTable,
  listSizes,
  listTable,
  readCatalogs,
  type BenchTool,
  type Catalog,
  type CatalogFile,
} from './measure.js';

const read = (path: string) => JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf-8'));
const catalogs: Catalog[] = [
  { name: "the proxy's own tools", tools: [], pinned: [] },
  ...readCatalogs(read('catalog.json') as CatalogFile, read('../discovery/catalog.json') as { tools: BenchTool[] }),
];

const lists = [];
for (const catalog of catalogs) lists.push({ catalog, sizes: await listSizes(catalog) });
console.log('Tool list a client is given\n');
console.log(listTable(lists));

const costs = [];
for (const answer of ANSWERS) costs.push(await answerCost(answer));
console.log('\nReading an answer to its end, limit 15,000 characters (as text / as structured content)\n');
console.log(answerTable(costs));
