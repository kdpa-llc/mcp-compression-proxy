import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'fs';
import { isBuiltin } from 'module';
import { dirname, resolve } from 'path';

const IMPORTS = /^(?:import|export)\b[^'"(=;]*?\bfrom\s*['"]([^'"]+)['"]|^import\s*['"]([^'"]+)['"]/gm;

/** The packages a built program loads as it starts; what it gets with `import()` comes later, if at all. */
function packagesLoadedBy(entry: string): string[] {
  const packages = new Set<string>();
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, named, bare] of readFileSync(file, 'utf-8').matchAll(IMPORTS)) {
      const from = named ?? bare;
      if (from.startsWith('.')) visit(resolve(dirname(file), from));
      else if (!isBuiltin(from)) packages.add(from);
    }
  };
  visit(entry);
  return [...packages];
}

describe('what the programs load as they start', () => {
  const dist = resolve(__dirname, '../../dist');

  // Every client of the daemon keeps one of these running. The MCP SDK and the
  // validator would double what it holds, and only the daemon needs them.
  it('is little for a client of the daemon', () => {
    expect(packagesLoadedBy(resolve(dist, 'index.js'))).toEqual(['pino', 'pino-pretty']);
  });

  it('is nothing but the program itself for an mcp-cli command', () => {
    expect(packagesLoadedBy(resolve(dist, 'cli/index.js'))).toEqual([]);
  });

  it('is known: the daemon does load them', () => {
    const packages = packagesLoadedBy(resolve(dist, 'cli/daemon.js'));
    expect(packages).toEqual(expect.arrayContaining(['pino', 'ajv', '@modelcontextprotocol/sdk/types.js']));
  });
});
