import { describe, it, expect, afterEach, beforeEach, jest } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { CONFIG_CHAIN_ENV, extendedConfigChain } from '../../src/config/config-chain.js';
import { configHomeDirectory } from '../../src/config/home-directory.js';
import { refuseOwnProxy } from '../../src/proxy/own-backend.js';
import { SERVER_NAME } from '../../src/version.js';

describe('a proxy started as a server of its own configuration', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'mcp-own-backend-'));
    jest.spyOn(configHomeDirectory, 'get').mockReturnValue(cwd);
    writeFileSync(join(cwd, 'servers.json'), '{"mcpServers":[]}');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(cwd, { recursive: true, force: true });
  });

  const started = (chain = extendedConfigChain({ cwd, env: {} })) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const refused = refuseOwnProxy(input, output, { cwd, env: { [CONFIG_CHAIN_ENV]: chain } });
    return { input, output, refused };
  };
  const hello = (name: string) =>
    JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { clientInfo: { name, version: '1' } } });

  it('is refused by name of the file to correct', async () => {
    const { input, output, refused } = started();
    const line = hello(SERVER_NAME);
    input.write(line.slice(0, 20));
    input.write(line.slice(20, 40));
    await new Promise((resolve) => setImmediate(resolve));
    input.write(`${line.slice(40)}\n`);
    expect(await refused).toBe(true);
    const answer = JSON.parse(String(output.read()));
    expect(answer).toMatchObject({ id: 0, error: { code: -32600 } });
    expect(answer.error.message).toContain(join(cwd, 'servers.json'));
  });

  it.each([
    ['another client', hello('an agent that a server started')],
    ['a client that makes no sense', 'null'],
    ['a client that sends no JSON', 'hello'],
  ])('is served to %s, which loses nothing it has said', async (_label, line) => {
    const { input, output, refused } = started();
    const said = `${line}\n{"id":1}\n{"id`;
    input.write(said);
    expect(await refused).toBe(false);
    expect(output.read()).toBeNull();
    // Heard the way the server's transport listens, which resumes nothing.
    const heard = await new Promise((resolve) => input.once('data', resolve));
    expect(String(heard)).toBe(said);
  });

  it('has no one to serve when its input ends first', async () => {
    const { input, refused } = started();
    input.end();
    expect(await refused).toBe(true);
  });

  it('is not waited for when a proxy above it read other files', async () => {
    expect(await started('0123456789abcdef').refused).toBe(false);
    expect(await refuseOwnProxy(new PassThrough(), new PassThrough())).toBe(false);
  });

  it('passes on every configuration above it, each once', () => {
    const own = extendedConfigChain({ cwd, env: {} });
    const chain = extendedConfigChain({ cwd, env: { [CONFIG_CHAIN_ENV]: 'aaaa' } });
    expect(chain).toBe(`aaaa,${own}`);
    expect(extendedConfigChain({ cwd, env: { [CONFIG_CHAIN_ENV]: chain } })).toBe(chain);
  });
});
