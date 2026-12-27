import { describe, it, expect, jest } from '@jest/globals';
import type { Logger } from 'pino';
import { ClientView } from '../../src/proxy/client-view.js';
import type { BackendPool } from '../../src/mcp/backend-pool.js';
import type { ModelRegistry } from '../../src/models/model-registry.js';

describe('ClientView', () => {
  it('settles when its backends cannot be applied, logs why, and still watches the config', async () => {
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;
    const watch = jest.fn();
    const release = jest.fn();
    let confirmer: (() => unknown) | undefined;
    const pool = {
      client: (_context: unknown, options: { authConfirmer: () => unknown }) => {
        confirmer = options.authConfirmer;
        return {
          apply: async () => Promise.reject(new Error('reconcile failed')),
          watch,
          release,
          waitForCatalogReady: async () => Promise.reject(new Error('reconcile failed')),
          getExcludePatterns: () => [],
          getConfiguredServerNames: () => [],
        };
      },
    } as unknown as BackendPool;
    const authConfirmer = jest.fn((_config: unknown) => undefined);
    const models = { authConfirmer } as unknown as ModelRegistry;
    const config = { servers: [], excludePatterns: [], noCompressPatterns: [], model: { provider: 'needle' as const } };

    const view = new ClientView(pool, models, logger, { id: 'x', cwd: '/p', env: {} }, { loadConfig: () => config });
    await view.connected();

    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'Failed to apply backend server configuration');
    expect(watch).toHaveBeenCalled();
    expect(view.cwd).toBe('/p');
    confirmer?.();
    expect(authConfirmer).toHaveBeenCalledWith({ provider: 'needle' });
    view.close();
    expect(release).toHaveBeenCalled();
  });

  it('applies an edited config before the next command, once, even when that fails', async () => {
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;
    const apply = jest.fn<(config: unknown) => Promise<void>>().mockResolvedValue(undefined);
    const pool = {
      client: () => ({
        apply,
        watch: jest.fn(),
        release: jest.fn(),
        waitForCatalogReady: async () => undefined,
      }),
    } as unknown as BackendPool;
    const first = { servers: [], excludePatterns: [], noCompressPatterns: [] };
    let config = first;
    const view = new ClientView(
      pool,
      {} as unknown as ModelRegistry,
      logger,
      { id: 'x', cwd: '/p', env: {} },
      { loadConfig: () => config }
    );
    await view.current();
    expect(apply).toHaveBeenCalledTimes(1);
    expect(view.unusableConfig()).toBeUndefined();

    config = { ...first };
    apply.mockRejectedValueOnce(new Error('spawn failed'));
    await view.current();
    await view.current();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenLastCalledWith(config);
    expect(logger.error).toHaveBeenCalledWith(expect.anything(), 'Failed to apply backend server configuration');
  });

  it('is current before its backends connect, and waits for them only so long', async () => {
    const pool = {
      client: () => ({
        apply: () => new Promise(() => undefined),
        watch: jest.fn(),
        waitForCatalogReady: async () => undefined,
      }),
    } as unknown as BackendPool;
    const view = new ClientView(
      pool,
      {} as unknown as ModelRegistry,
      {} as unknown as Logger,
      { id: 'x', cwd: '/p', env: {} },
      { loadConfig: () => null }
    );
    await view.current();
    await view.connected(1);
  });
});
