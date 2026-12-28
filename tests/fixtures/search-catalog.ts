import { readFileSync } from 'fs';
import { join } from 'path';
import type { DiscoveryCatalog } from '../../benchmarks/discovery/measure.js';

/**
 * The frozen catalog of benchmarks/discovery, as the ranking tests use it.
 * Descriptions paraphrase common MCP reference servers; queries are phrased
 * the way an agent asks, deliberately often without the tool's own words.
 */
export const DISCOVERY_CATALOG_FILE = join(process.cwd(), 'benchmarks/discovery/catalog.json');

export const DISCOVERY_CATALOG = JSON.parse(readFileSync(DISCOVERY_CATALOG_FILE, 'utf-8')) as DiscoveryCatalog;

export interface FixtureTool {
  server: string;
  tool: string;
  description: string;
}

export const SEARCH_CATALOG: FixtureTool[] = DISCOVERY_CATALOG.tools.map(({ server, name, description }) => ({
  server,
  tool: name,
  description,
}));

export interface FixtureQuery {
  query: string;
  expected: string;
}

/** The queries that one tool answers; `expected` is `server/tool`. */
export const SEARCH_QUERIES: FixtureQuery[] = DISCOVERY_CATALOG.requests
  .filter(({ kind }) => kind === 'task')
  .map(({ query, needs }) => ({ query, expected: needs[0].tool }));
