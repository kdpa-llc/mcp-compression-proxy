import { describe, it, expect, afterEach, beforeEach, jest } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { CONFIG_CHAIN_ENV, endlessStart, extendedConfigChain, withOtherClient } from '../../src/config/config-chain.js';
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
    const env = { [CONFIG_CHAIN_ENV]: chain };
    return { input, output, env, refused: refuseOwnProxy(input, output, { cwd, env }) };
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
    expect(await refused).toContain('starts the proxy itself');
    const answer = JSON.parse(String(output.read()));
    expect(answer).toMatchObject({ id: 0, error: { code: -32600 } });
    expect(answer.error.message).toContain(join(cwd, 'servers.json'));
  });

  it.each([
    ['another client', hello('an agent that a server started')],
    ['a client that makes no sense', 'null'],
    ['a client that sends no JSON', 'hello'],
  ])('is served to %s, which loses nothing it has said', async (_label, line) => {
    const { input, output, env, refused } = started();
    const own = env[CONFIG_CHAIN_ENV];
    const said = `${line}\n{"id":1}\n{"id`;
    input.write(said);
    expect(await refused).toBeUndefined();
    expect(input.listenerCount('error')).toBe(0);
    expect(output.read()).toBeNull();
    // What is started for it can tell that something else came in between.
    expect(env[CONFIG_CHAIN_ENV]).toBe(`${own},-`);
    // Heard the way the server's transport listens, which resumes nothing.
    const heard = await new Promise((resolve) => input.once('data', resolve));
    expect(String(heard)).toBe(said);
  });

  it('has no one to serve when its input ends first', async () => {
    const { input, refused } = started();
    input.end();
    expect(await refused).toBe('the client left without a word');
  });

  it.each([[undefined], [new Error('EIO')]])('has no one to serve when its input breaks: %p', async (error) => {
    const { input, refused } = started();
    input.write('{"jsonrpc"');
    input.destroy(error);
    expect(await refused).toBe('the client left without a word');
    expect(input.listenerCount('readable')).toBe(0);
  });

  it('is served to a proxy that read other files, and not looked at below none', async () => {
    const { input, env, refused } = started('0123456789abcdef');
    input.write(`${hello(SERVER_NAME)}\n`);
    expect(await refused).toBeUndefined();
    expect(env[CONFIG_CHAIN_ENV]).toBe('0123456789abcdef');
    expect(await refuseOwnProxy(new PassThrough(), new PassThrough(), { cwd, env: {} })).toBeUndefined();
    jest.replaceProperty(process, 'env', {});
    expect(await refuseOwnProxy(new PassThrough(), new PassThrough())).toBeUndefined();
  });

  it('is refused to any client once it keeps happening, as below a gateway that asks for it', async () => {
    let env: NodeJS.ProcessEnv = {};
    const refusals: Array<string | undefined> = [];
    for (let level = 0; level < 4; level++) {
      const input = new PassThrough();
      env = { ...env };
      const refused = refuseOwnProxy(input, new PassThrough(), { cwd, env });
      input.write(`${hello('other-gateway')}\n`);
      refusals.push(await refused);
      env = { [CONFIG_CHAIN_ENV]: extendedConfigChain({ cwd, env }) };
    }
    expect(refusals).toEqual([undefined, undefined, undefined, expect.stringContaining('starts the proxy again')]);
  });

  it('answers a client that gave no id, too', async () => {
    const own = extendedConfigChain({ cwd, env: {} });
    const { input, output, refused } = started([own, own, own].join(',-,'));
    input.write('null\n');
    await refused;
    expect(JSON.parse(String(output.read()))).toMatchObject({ id: null, error: { code: -32600 } });
  });

  describe('told from what the proxies above it read', () => {
    const chainOf = (...items: string[]) => ({ [CONFIG_CHAIN_ENV]: items.join(',') });
    let own: string;
    beforeEach(() => {
      own = extendedConfigChain({ cwd, env: {} });
    });

    it('passes on every one of them', () => {
      expect(extendedConfigChain({ cwd, env: chainOf('aaaa') })).toBe(`aaaa,${own}`);
      expect(extendedConfigChain({ cwd, env: chainOf('aaaa', own) })).toBe(`aaaa,${own},${own}`);
    });

    it('is refused when they read all of its files, be it with others', () => {
      expect(endlessStart({ cwd, env: chainOf(own, 'aaaa') }, true)).toBe('own');
      expect(endlessStart({ cwd, env: chainOf(`aaaa+${own}`) }, true)).toBe('own');
      mkdirSync(join(cwd, '.mcp-compression-proxy'));
      writeFileSync(join(cwd, '.mcp-compression-proxy', 'servers.json'), '{"mcpServers":[]}');
      expect(endlessStart({ cwd, env: chainOf(own) }, true)).toBeUndefined();
      const both = extendedConfigChain({ cwd, env: {} });
      expect(both.split('+')).toContain(own);
      expect(endlessStart({ cwd, env: chainOf(both) }, true)).toBe('own');
    });

    it('is served when another program came in between', () => {
      const env = withOtherClient(chainOf(own, 'aaaa'));
      expect(env[CONFIG_CHAIN_ENV]).toBe(`${own},aaaa,-`);
      expect(withOtherClient(env)).toBe(env);
      expect(endlessStart({ cwd, env }, true)).toBeUndefined();
      expect(endlessStart({ cwd, env: { [CONFIG_CHAIN_ENV]: `${env[CONFIG_CHAIN_ENV]},bbbb` } }, true)).toBeUndefined();
      expect(withOtherClient({ A: '1' })).toEqual({ A: '1' });
    });

    it('is never refused without a file, which starts nothing', () => {
      rmSync(join(cwd, 'servers.json'));
      expect(extendedConfigChain({ cwd, env: {} })).toBe('');
      expect(endlessStart({ cwd, env: chainOf(own) }, true)).toBeUndefined();
    });
  });
});
