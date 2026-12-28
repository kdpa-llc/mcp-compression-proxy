import net from 'net';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Logger } from 'pino';
import type { ConfigResult } from '../../src/config/loader.js';
import { ATTACH_PROTOCOL } from '../../src/daemon/protocol.js';
import { SessionHost } from '../../src/daemon/session-host.js';
import type { BackendPool } from '../../src/mcp/backend-pool.js';
import type { ModelRegistry } from '../../src/models/model-registry.js';
import { ClientView } from '../../src/proxy/client-view.js';
import { daemonFixture } from '../helpers/daemon-fixture.js';

describe('ClientView.setupHelp', () => {
  function viewOf(loadConfig: () => ConfigResult) {
    const backends = { apply: async () => undefined, watch: jest.fn() };
    const pool = { client: () => backends } as unknown as BackendPool;
    const logger = { warn: jest.fn() } as unknown as Logger;
    const context = { id: 'x', cwd: '/project', env: { MCP_PROXY_CONFIG: '/etc/mine.json' } };
    return new ClientView(pool, {} as ModelRegistry, logger, context, { loadConfig });
  }

  it('says where to list servers when there are none', () => {
    const help = viewOf(() => null).setupHelp();
    expect(help).toContain('No MCP servers are set up');
    expect(help).toContain('/etc/mine.json');
    expect(help).toContain('/project/servers.json');
  });

  it('says what is wrong with a configuration, until it is corrected or an earlier one is kept', () => {
    const good = { servers: [], excludePatterns: [], noCompressPatterns: [] };
    let load = (): ConfigResult => {
      throw new Error('Invalid JSON in /etc/mine.json: line 3');
    };
    const view = viewOf(() => load());
    expect(view.setupHelp()).toMatch(/cannot be used[^]*Invalid JSON in \/etc\/mine\.json: line 3$/);

    const broken = load;
    load = () => good;
    expect(view.setupHelp()).toBeUndefined();
    load = broken;
    expect(view.setupHelp()).toBeUndefined();
  });
});

describe('a client attached to the daemon', () => {
  const closers: Array<() => Promise<unknown> | void> = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  /** What the client is told as it connects. */
  async function instructions(change?: (configFile: string) => void): Promise<unknown> {
    const fixture = daemonFixture();
    closers.push(() => fixture.cleanup());
    change?.(join(fixture.project, 'servers.json'));
    const { pool, models, services, project: cwd, env, socketPath } = fixture;
    const host = new SessionHost({ version: '1.0.0', pool, models, services });
    const server = net.createServer(
      (socket) => void host.attach(socket, { type: 'attach', protocol: ATTACH_PROTOCOL, version: '1.0.0', cwd, env })
    );
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    closers.push(async () => {
      await host.closeAll();
      await new Promise((resolve) => server.close(resolve));
    });

    const socket = net.createConnection({ path: socketPath });
    closers.push(() => void socket.destroy());
    const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
    let received = '';
    return new Promise((resolve) => {
      socket.on('data', (data) => {
        received += String(data);
        const lines = received.split('\n').slice(0, -1);
        // The attach reply comes first, and MCP only after it.
        if (lines.length === 1) {
          socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params })}\n`);
        }
        const answer = lines.map((line) => JSON.parse(line)).find(({ id }) => id === 1);
        if (answer) resolve(answer.result.instructions);
      });
    });
  }

  it('is told what is wrong when its servers.json cannot be used, and nothing otherwise', async () => {
    const broken = JSON.stringify({ mcpServers: [], toolExposure: 'eager' });
    await expect(instructions((file) => writeFileSync(file, broken))).resolves.toContain('must be one of "full", "lazy"');
    await expect(instructions()).resolves.toBeUndefined();
  }, 20000);
});
