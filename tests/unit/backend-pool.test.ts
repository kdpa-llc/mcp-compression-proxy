import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { mkdtempSync, realpathSync, rmSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import type { Logger } from 'pino';
import type { ConfigResult, ConfiguredServer } from '../../src/config/loader.js';
import { BackendPool, backendSpec, VOLATILE_ENV, type ClientContext } from '../../src/mcp/backend-pool.js';
import type { MCPClientManager, ManagedClientContext } from '../../src/mcp/client-manager.js';
import type { MCPServerConfig } from '../../src/types/index.js';

function makeLogger(): Logger {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;
}

function configOf(
  servers: ConfiguredServer[],
  extra: Partial<NonNullable<ConfigResult>> = {}
): NonNullable<ConfigResult> {
  return { servers, excludePatterns: [], noCompressPatterns: [], ...extra };
}

const env = { PATH: '/usr/bin', HOME: '/home/me', TOKEN: 'abc', PWD: '/work/a', SHLVL: '2' };
const client = (overrides: Partial<ClientContext> = {}): ClientContext => ({
  id: 'one',
  cwd: '/work/a',
  env,
  ...overrides,
});
const git: MCPServerConfig = { name: 'git', command: 'git-mcp', args: ['--stdio'] };

describe('backendSpec', () => {
  it('runs a spawned server in the client directory with the client environment', () => {
    const { id, config } = backendSpec(git, configOf([git]), client());
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(config).toMatchObject({
      name: `git#${id}`,
      command: 'git-mcp',
      cwd: '/work/a',
      inheritEnv: false,
      env: { TOKEN: 'abc', PATH: '/usr/bin' },
      softMaxConnectionAgeSeconds: 3600,
    });
  });

  it('shares between clients that differ only in name, key order or shell bookkeeping', () => {
    const base = backendSpec(git, configOf([git]), client()).id;
    expect(backendSpec({ args: ['--stdio'], command: 'git-mcp', name: 'git' }, configOf([]), client({ id: 'two' })).id).toBe(
      base
    );
    const noisy = { ...env, PWD: '/elsewhere', SHLVL: '5', _: '/bin/node', TERM_SESSION_ID: 'x', CLAUDE_SESSION_ID: 'y' };
    expect(backendSpec(git, configOf([git]), client({ id: 'two', env: noisy })).id).toBe(base);
    expect(VOLATILE_ENV).toContain('*_SESSION_ID');

    // The name is only a label: another name for the same server is the same backend.
    expect(backendSpec({ ...git, name: 'vcs' }, configOf([]), client()).id).toBe(base);
  });

  it('keeps clients with different credentials, directories or settings apart', () => {
    const base = backendSpec(git, configOf([git]), client()).id;
    expect(backendSpec(git, configOf([git]), client({ env: { ...env, TOKEN: 'other' } })).id).not.toBe(base);
    expect(backendSpec(git, configOf([git]), client({ cwd: '/work/b' })).id).not.toBe(base);
    expect(backendSpec({ ...git, args: [] }, configOf([git]), client()).id).not.toBe(base);
    expect(backendSpec(git, configOf([git], { authErrorPatterns: ['401'] }), client()).id).not.toBe(base);
  });

  it('ignores the variables a config lists in shareIgnoreEnv', () => {
    const config = configOf([git], { shareIgnoreEnv: ['TOK*'] });
    expect(backendSpec(git, config, client()).id).toBe(
      backendSpec(git, config, client({ env: { ...env, TOKEN: 'other' } })).id
    );
  });

  it('scopes sharing with share: session, project or global', () => {
    const session = { ...git, share: 'session' as const };
    expect(backendSpec(session, configOf([]), client()).id).not.toBe(
      backendSpec(session, configOf([]), client({ id: 'two' })).id
    );

    const global = { ...git, share: 'global' as const };
    const inA = backendSpec(global, configOf([]), client());
    const inB = backendSpec(global, configOf([]), client({ cwd: '/work/b', env: { ...env, PWD: '/work/b' } }));
    expect(inA.id).toBe(inB.id);
    expect(inA.config.cwd).toBe('/home/me');

    const withCwd = backendSpec({ ...global, cwd: 'tools' }, configOf([]), client());
    expect(withCwd.config.cwd).toBe('/work/a/tools');
  });

  it("takes safe defaults from the client, not the process, when nothing is inherited", () => {
    // Set for every server, whatever it inherits: a proxy tells by it that it started itself.
    const MCP_PROXY_CONFIG_CHAIN = expect.any(String);
    const { config } = backendSpec(
      { ...git, inheritEnv: false, env: { MODE: 'x' } },
      configOf([]),
      client({ env: { ...env, TERM: 'xterm', HOME: '() { :; }' } })
    );
    expect(config.env).toEqual({ PATH: '/usr/bin', TERM: 'xterm', MODE: 'x', MCP_PROXY_CONFIG_CHAIN });

    const listed = backendSpec({ ...git, inheritEnv: ['TOKEN'] }, configOf([]), client());
    expect(listed.config.env).toEqual({ TOKEN: 'abc', MCP_PROXY_CONFIG_CHAIN });

    const bare = backendSpec({ ...git, inheritEnv: false }, configOf([]), client());
    expect(bare.config.env).toEqual({ PATH: '/usr/bin', HOME: '/home/me', MCP_PROXY_CONFIG_CHAIN });
  });

  it('shares a server between a client and one that runs under a proxy itself', () => {
    const below = (MCP_PROXY_CONFIG_CHAIN: string) =>
      backendSpec(git, configOf([]), client({ env: { ...env, MCP_PROXY_CONFIG_CHAIN } }));
    const { id } = backendSpec(git, configOf([]), client());
    const agent = below('0123456789abcdef,-');
    expect(agent.id).toBe(id);
    expect(agent.config.env?.MCP_PROXY_CONFIG_CHAIN).toMatch(/^0123456789abcdef,-(,|$)/);
    // For a proxy, the same server may refuse to run.
    expect(below('0123456789abcdef').id).not.toBe(id);
  });

  it('shares a remote server by URL and headers, wherever its clients run', () => {
    const remote: MCPServerConfig = { name: 'docs', url: 'https://mcp.example/mcp', headers: { A: '1' } };
    const inA = backendSpec(remote, configOf([]), client());
    expect(backendSpec(remote, configOf([]), client({ cwd: '/work/b', env: {} })).id).toBe(inA.id);
    expect(inA.config.env).toBeUndefined();
    expect(inA.config.cwd).toBeUndefined();
    expect(backendSpec({ ...remote, headers: { A: '2' } }, configOf([]), client()).id).not.toBe(inA.id);
  });

  it('falls back to the home directory of the process for a global server', () => {
    const { config } = backendSpec({ ...git, share: 'global' }, configOf([]), client({ env: {} }));
    expect(config.cwd).toBe(homedir());
  });
});

type Install = (servers: MCPServerConfig[]) => Promise<void>;

function fakeManager() {
  let current: MCPServerConfig[] = [];
  const listeners = new Set<(name: string) => void>();
  const revisions = new Map<string, number>();
  const manager = {
    install: jest.fn<Install>(async (servers) => {
      current = servers;
    }),
    withClient: jest.fn(async (name: string, operation: (context: ManagedClientContext) => Promise<unknown>) =>
      operation({ client: { name } as never, generation: 1, markFailure: () => undefined, invalidate: () => undefined })
    ),
    getServerStatuses: () => current.map((server) => ({ name: server.name, connected: true })),
    disconnectAll: jest.fn(async () => undefined),
    hurry: jest.fn(),
    connected: async () => undefined,
    getToolsRevision: (name: string) => revisions.get(name),
    onToolsChanged: (listener: (name: string) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const running = () => current.map((server) => server.name.split('#')[0]).sort();
  return { manager, running, listeners, revisions, typed: manager as unknown as MCPClientManager };
}

describe('BackendPool', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('runs one backend for two clients that describe it alike, and stops it after both leave', async () => {
    jest.useFakeTimers();
    const { manager, running, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed, releaseGraceMs: 1000 });
    const a = pool.client(client());
    const b = pool.client(client({ id: 'two' }));

    await a.apply(configOf([git]));
    await b.apply(configOf([{ ...git, name: 'vcs' }]));
    expect(running()).toEqual(['git']);
    expect(pool.statuses()).toEqual([expect.objectContaining({ holders: 2 })]);
    expect(b.getConfiguredServerNames()).toEqual(['vcs']);
    expect(b.getServerStatuses()).toEqual([{ name: 'vcs', connected: true }]);

    a.release();
    b.release();
    expect(running()).toEqual(['git']);
    await jest.advanceTimersByTimeAsync(1000);
    expect(running()).toEqual([]);
    expect(manager.install).toHaveBeenLastCalledWith([]);
  });

  it('keeps a backend for a client that comes back within the grace period', async () => {
    jest.useFakeTimers();
    const { manager, running, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed, releaseGraceMs: 1000 });

    const first = pool.client(client());
    await first.apply(configOf([git]));
    first.release();
    await jest.advanceTimersByTimeAsync(500);
    await pool.client(client({ id: 'again' })).apply(configOf([git]));
    await jest.advanceTimersByTimeAsync(1000);
    expect(running()).toEqual(['git']);
    expect(manager.install).toHaveBeenCalledTimes(2);
  });

  it("stops a backend at once when its only client's config drops it", async () => {
    const { running, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const one = pool.client(client());
    await one.apply(configOf([git, { name: 'fs', command: 'fs-mcp' }]));
    expect(running()).toEqual(['fs', 'git']);

    await one.apply(configOf([{ name: 'fs', command: 'fs-mcp' }]));
    expect(running()).toEqual(['fs']);
    await one.apply(null);
    expect(running()).toEqual([]);
  });

  it("keeps a backend another client still holds when one client's config drops it", async () => {
    const { running, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed, releaseGraceMs: 0 });
    const a = pool.client(client());
    const b = pool.client(client({ id: 'two' }));
    await a.apply(configOf([git]));
    await b.apply(configOf([git]));
    await a.apply(configOf([]));
    expect(running()).toEqual(['git']);
    b.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(running()).toEqual([]);
  });

  it('logs a backend that fails to stop', async () => {
    const { manager, typed } = fakeManager();
    const logger = makeLogger();
    const pool = new BackendPool(logger, { manager: typed, releaseGraceMs: 0 });
    const one = pool.client(client());
    await one.apply(configOf([git]));
    manager.install.mockRejectedValueOnce(new Error('stuck'));
    one.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'Failed to stop an unused backend');
  });

  it('maps names, exclusions, auth policy and the confirmer for each client', async () => {
    const { manager, typed } = fakeManager();
    const confirmer = jest.fn(async () => true);
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const one = pool.client(client(), { authConfirmer: () => confirmer });
    await one.apply(
      configOf([git, { ...git, name: 'git', args: ['--later-wins'] }, { name: 'off', command: 'x', enabled: false }], {
        excludePatterns: ['git__push'],
        authErrorPatterns: ['401'],
        authRetryTools: ['git__status'],
      })
    );

    expect(one.getConfiguredServerNames()).toEqual(['git']);
    const slot = manager.install.mock.calls[0][0][0].name;
    expect(slot).toMatch(/^git#/);
    expect(manager.install.mock.calls[0][0][0].args).toEqual(['--later-wins']);
    expect(await one.withClient('git', async (context) => (context.client as unknown as { name: string }).name)).toBe(slot);
    await expect(one.withClient('nope', async () => 1)).rejects.toThrow("Server 'nope' is not configured. Configured: git.");
    expect(one.isToolExcluded('git', 'push')).toBe(true);
    expect(one.getExcludePatterns()).toEqual(['git__push']);
    expect(one.getAuthRecoveryPolicy('git')).toEqual({ authErrorPatterns: ['401'], authRetryTools: ['git__status'] });
    expect(one.getAuthRecoveryPolicy('nope')).toEqual({ authErrorPatterns: [], authRetryTools: [] });
    expect(one.getAuthFailureConfirmer()).toBe(confirmer);
    expect(pool.client(client()).getAuthFailureConfirmer()).toBeUndefined();
  });

  it('waits for a backend that an edit replaces instead of failing the call', async () => {
    const { manager, running, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const one = pool.client(client());
    const fs = { name: 'fs', command: 'fs-mcp' };
    await one.apply(configOf([git, fs]));

    let stopped = (): void => undefined;
    const oldOneGone = new Promise<void>((resolve) => (stopped = resolve));
    const install = manager.install.getMockImplementation() as Install;
    manager.install.mockImplementationOnce(async (servers) => {
      await oldOneGone;
      await install(servers);
    });
    manager.withClient.mockImplementation(async (name, operation) => {
      if (!manager.getServerStatuses().some((status) => status.name === name)) {
        throw new Error(`Server '${name}' is not configured`);
      }
      return operation({ client: { name } } as never);
    });
    const label = ({ client: called }: ManagedClientContext) => (called as unknown as { name: string }).name;

    const edited = one.apply(
      configOf([{ ...git, args: ['--verbose'] }, fs], { authErrorPatterns: ['401'], authRetryTools: ['git__status'] })
    );
    const call = one.withClient('git', async (context) => label(context));
    // The policy is the new one from the start, or a failed login would pass for an answer.
    expect(one.getAuthRecoveryPolicy('git')).toEqual({ authErrorPatterns: ['401'], authRetryTools: ['git__status'] });

    stopped();
    expect(await call).toMatch(/^git#/);
    await edited;
    expect(running()).toEqual(['fs', 'git']);
  });

  it('does not hold up calls to a server that an edit leaves alone', async () => {
    const { manager, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const one = pool.client(client());
    const fs = { name: 'fs', command: 'fs-mcp' };
    await one.apply(configOf([git, fs]));
    manager.install.mockImplementationOnce(() => new Promise(() => undefined)); // the old one never stops
    void one.apply(configOf([{ ...git, args: ['--verbose'] }, fs]));
    expect(await one.withClient('fs', async () => 'answered')).toBe('answered');
  });

  it('reports a backend under every name one client has for it', async () => {
    const { typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const one = pool.client(client());
    await one.apply(configOf([git, { ...git, name: 'vcs' }]));
    expect(one.getServerStatuses()).toEqual([
      { name: 'git', connected: true },
      { name: 'vcs', connected: true },
    ]);
  });

  it("answers with each client's own call limit without splitting the backend they share", async () => {
    const { manager, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const patient = pool.client(client());
    const hasty = pool.client(client({ id: 'two' }));
    await patient.apply(configOf([{ ...git, callTimeout: 0 }], { callTimeout: 60 }));
    await hasty.apply(configOf([git], { callTimeout: 60 }));

    expect(patient.getCallTimeout('git')).toBe(0);
    expect(hasty.getCallTimeout('git')).toBe(60);
    expect(manager.install.mock.lastCall?.[0]).toHaveLength(1);

    await hasty.apply(configOf([git]));
    expect(hasty.getCallTimeout('git')).toBeUndefined();
    await hasty.apply(null);
    expect(hasty.getCallTimeout('git')).toBeUndefined();
  });

  it("signals changes to a client's own backends and configuration, by its own names", async () => {
    const { typed, manager, listeners, revisions } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const mine = pool.client(client());
    const other = pool.client(client({ id: 'two' }));
    await mine.apply(configOf([{ ...git, timeout: 45 }]));
    await other.apply(configOf([{ name: 'fs', command: 'fs-mcp' }]));
    const [gitSlot, fsSlot] = (manager.install.mock.lastCall?.[0] ?? []).map((server) => server.name);
    revisions.set(gitSlot, 7);
    const changed = jest.fn();
    const stop = mine.onToolsChanged(changed);

    listeners.forEach((listener) => listener(fsSlot));
    expect(changed).not.toHaveBeenCalled();
    listeners.forEach((listener) => listener(gitSlot));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(mine.getToolsRevision('git')).toBe(7);
    expect(mine.getToolsRevision('fs')).toBeUndefined();
    expect(mine.getConnectTimeout('git')).toBe(45);

    await mine.apply(configOf([git]));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(mine.getConnectTimeout('git')).toBeUndefined();

    // A default that only repeats or lowers the built-in one asks for nothing.
    await mine.apply(configOf([git], { defaultTimeout: 30 }));
    expect(mine.getConnectTimeout('git')).toBeUndefined();
    await mine.apply(configOf([{ ...git, timeout: 0 }], { defaultTimeout: 90 }));
    expect(mine.getConnectTimeout('git')).toBe(90);

    changed.mockClear();
    stop();
    await mine.apply(configOf([]));
    expect(changed).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });

  it('passes on that there is no time left for backends to stop', async () => {
    const { manager, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const closing = pool.close();
    pool.hurry();
    await closing;
    expect(manager.hurry).toHaveBeenCalledTimes(1);
  });

  it('follows config changes while watched, and stops after release', async () => {
    jest.useFakeTimers();
    const { running, typed } = fakeManager();
    const logger = makeLogger();
    const pool = new BackendPool(logger, { manager: typed });
    const one = pool.client(client());
    let config: ConfigResult = configOf([git]);
    await one.apply(config);
    one.watch(() => config, 100);
    one.watch(() => config, 100); // a second watch is ignored

    config = configOf([{ name: 'fs', command: 'fs-mcp' }]);
    await jest.advanceTimersByTimeAsync(100);
    expect(running()).toEqual(['fs']);
    await jest.advanceTimersByTimeAsync(100);
    expect(running()).toEqual(['fs']);

    one.release();
    config = configOf([git]);
    await jest.advanceTimersByTimeAsync(200);
    expect(await one.apply(config)).toBeUndefined();
    one.watch(() => config, 100);
    await jest.advanceTimersByTimeAsync(200);
    expect(one.getConfiguredServerNames()).toEqual(['fs']);
  });

  it('logs a config change it could not apply', async () => {
    jest.useFakeTimers();
    const { manager, typed } = fakeManager();
    const logger = makeLogger();
    const one = new BackendPool(logger, { manager: typed }).client(client());
    let config: ConfigResult = configOf([]);
    one.watch(() => config, 100);
    manager.install.mockRejectedValueOnce(new Error('bad'));
    config = configOf([git]);
    await jest.advanceTimersByTimeAsync(100);
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'Failed to apply backend server configuration');
  });

  it('closes everything, pending releases included', async () => {
    jest.useFakeTimers();
    const { manager, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed, releaseGraceMs: 1000 });
    const one = pool.client(client());
    await one.apply(configOf([git]));
    one.release();
    await pool.close();
    expect(manager.disconnectAll).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1000);
    expect(manager.install).toHaveBeenCalledTimes(1);
    await pool.client(client()).apply(configOf([git]));
    expect(manager.install).toHaveBeenCalledTimes(1);
  });

  it('builds its own manager by default', async () => {
    const pool = new BackendPool(makeLogger());
    expect(pool.manager).toBeDefined();
    await pool.close();
  });

  it("shows each client only its own backends, and none once they are gone", async () => {
    const { typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed, releaseGraceMs: 0 });
    const a = pool.client(client());
    const b = pool.client(client({ id: 'two' }));
    await a.apply(configOf([git]));
    await b.apply(configOf([{ name: 'fs', command: 'fs-mcp' }]));
    expect(a.getServerStatuses().map((status) => status.name)).toEqual(['git']);

    pool.client(client({ id: 'never' })).release();
    a.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(a.getServerStatuses()).toEqual([]);
    await expect(a.withClient('git', async () => 1)).rejects.toThrow('not configured');
  });

  it('closes backends still held, and reports them unheld while they stop', async () => {
    const { manager, typed } = fakeManager();
    const pool = new BackendPool(makeLogger(), { manager: typed });
    const one = pool.client(client());
    await one.apply(configOf([git]));
    one.watch(() => null);
    await pool.close();
    expect(manager.disconnectAll).toHaveBeenCalled();
    expect(pool.statuses()).toEqual([expect.objectContaining({ holders: 0 })]);
    one.release();
  });
});

describe('BackendPool with real servers', () => {
  it('lets one client start while a server of another hangs', async () => {
    const pool = new BackendPool(makeLogger());
    const hung = pool.client(client());
    const other = pool.client(client({ id: 'two' }));
    let settled = false;
    const applying = hung
      .apply(configOf([{ name: 'hung', command: process.execPath, args: ['-e', 'process.stdin.resume()'] }]))
      .then(() => {
        settled = true;
      });
    await other.apply(configOf([]));
    await hung.waitForCatalogReady();
    expect(settled).toBe(false);
    expect(hung.getServerStatuses()).toMatchObject([{ name: 'hung', state: 'starting' }]);
    await pool.close();
    await applying;
  }, 20000);

  const server = join(process.cwd(), 'tests/__mocks__/multi-tool-server.js');

  it("starts one process for two clients, in the client's directory with its environment", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pool-real-')));
    const pool = new BackendPool(makeLogger(), { releaseGraceMs: 0 });
    const context = { cwd: dir, env: { ...process.env, POOL_TOKEN: 'secret' } };
    const a = pool.client({ id: 'a', ...context });
    const b = pool.client({ id: 'b', ...context });
    const config = configOf([{ name: 'mock', command: process.execPath, args: [server] }]);
    const ask = (backends: typeof a, input: string) =>
      backends.withClient('mock', async ({ client: mcp }) => {
        const result = (await mcp.callTool({ name: 'tool_000', arguments: { input } })) as {
          content: Array<{ text: string }>;
        };
        return result.content[0].text;
      });

    try {
      await a.apply(config);
      await b.apply(config);
      expect(await ask(a, '@pid')).toBe(await ask(b, '@pid'));
      expect(await ask(a, '@cwd')).toBe(dir);
      expect(await ask(b, '@env:POOL_TOKEN')).toBe('secret');
    } finally {
      a.release();
      b.release();
      await pool.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
