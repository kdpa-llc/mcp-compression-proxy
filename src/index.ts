#!/usr/bin/env node

import { fileURLToPath } from 'url';
import { join } from 'path';
import { pino } from 'pino';
import { prettyFactory } from 'pino-pretty';
import { applyRuntimeFlags, getDaemonRuntimePaths } from './cli/runtime-paths.js';
import { isManagedRouterConfigured } from './cli/runtime-mode.js';
import { peekSetting } from './config/config-files.js';
import { Connector } from './daemon/connector.js';
import { launchDaemon } from './daemon/launcher.js';
import { stringEnv } from './daemon/protocol.js';
import { answerInsteadOfStarting, unknownOptions } from './proxy/command-line.js';
import { refuseOwnProxy } from './proxy/own-backend.js';
import type { ProxyServices } from './proxy/view.js';
import { MAX_MESSAGE_BYTES } from './utils/line-splitter.js';
import { LINE_FORMAT, loggerOptions } from './utils/logger.js';
import { LAST_ANSWERS_MS, flushedWithin } from './utils/settled-within.js';
import { VERSION } from './version.js';

/**
 * MCP Server that aggregates tools from multiple MCP servers
 * with LLM-based description compression.
 *
 * Runs its backends itself ("local"), or attaches to the shared daemon
 * ("daemon") and relays stdio to the session the daemon runs for it, or to the
 * one after it. Either way the session is src/proxy/session.ts.
 *
 * What runs backends is imported only once this process has to: every client
 * of the daemon has a process like this for as long as it lives, and most of
 * what one holds would be code it never uses.
 */

// To stderr, keeping stdout clean for MCP JSON-RPC. Not from a worker thread:
// that alone would be a third of what a client of the daemon holds.
const format = prettyFactory(LINE_FORMAT);
const logger = pino(loggerOptions('mcp-compression-proxy', process.env.LOG_LEVEL || 'info'), {
  write: (line) => void process.stderr.write(format(line)),
});
// A client that does not want to read it still wants its answers.
process.stderr.on('error', () => undefined);

/**
 * How long a backend tool snapshot stays reusable.
 *
 * `tools/list` runs on every client refresh and the compression tools each
 * trigger their own fan-out, so without this a single agent turn can issue
 * several `listTools` round-trips per backend. Short enough that a genuinely
 * changed backend surfaces almost immediately.
 */
const TOOL_CACHE_TTL_MS = 3000;

/** A daemon the proxy starts itself exits after this long with no client. */
const DEFAULT_DAEMON_IDLE_SECONDS = '1800';

const remainingArgs = applyRuntimeFlags(process.argv.slice(2));
const runtimePaths = getDaemonRuntimePaths();

/** What a session needs to run its backends in this process. */
async function ownBackends() {
  const [{ BackendPool }, { PayloadStore }, { CompressionCache }, { ModelRegistry }] = await Promise.all([
    import('./mcp/backend-pool.js'),
    import('./cli/payload-interceptor.js'),
    import('./services/compression-cache.js'),
    import('./models/model-registry.js'),
  ]);
  // One client, so nothing to share and no reason to keep a dropped server up.
  const pool = new BackendPool(logger, { releaseGraceMs: 0 });
  const payloadStore = new PayloadStore({
    directory: runtimePaths.payloadDir,
    removeDirectoryOnDestroy: false,
  });
  const compressionCache = new CompressionCache(logger);
  const models = new ModelRegistry({
    // dist/index.js -> <package>/python/needle_bridge.py
    bridgeScript: fileURLToPath(new URL('../python/needle_bridge.py', import.meta.url)),
    stateDir: runtimePaths.baseDir,
    logger,
  });
  try {
    await compressionCache.loadFromDisk();
  } catch (error) {
    logger.warn({ error }, 'Failed to load cache, continuing with empty cache');
  }
  const services: ProxyServices = {
    logger,
    payloadStore,
    compressionCache,
    models,
    usageLogFile: join(runtimePaths.baseDir, 'search-usage.jsonl'),
  };
  const close = async () => {
    // Side by side: a client may give all of this no more than four seconds.
    const [backends] = await Promise.allSettled([pool.close(), models.closeAll()]);
    if (backends.status === 'rejected') {
      logger.error({ error: backends.reason }, 'Error while disconnecting backend servers');
    }
    payloadStore.destroy();
  };
  return { pool, models, services, close };
}

/**
 * Attach to the shared daemon, starting it if needed, and relay stdio to the
 * session it runs for this client. Resolves false when that is not possible,
 * with nothing read from stdin, so the local proxy can take over.
 */
async function runViaDaemon(): Promise<boolean> {
  const launch = (daemonScript?: string) => () =>
    launchDaemon({
      daemonScript,
      socketPath: runtimePaths.socketPath,
      pidFile: runtimePaths.pidFile,
      env: {
        ...process.env,
        MCP_DAEMON_IDLE_TIMEOUT: process.env.MCP_DAEMON_IDLE_TIMEOUT ?? DEFAULT_DAEMON_IDLE_SECONDS,
      },
    });
  // The managed router owns the socket there; never start a daemon over it.
  const managed = isManagedRouterConfigured(runtimePaths.baseDir);
  // dist/index.js -> dist/cli/daemon.js
  const daemonScript = managed ? undefined : fileURLToPath(new URL('./cli/daemon.js', import.meta.url));
  const connector = new Connector({
    socketPath: runtimePaths.socketPath,
    version: VERSION,
    cwd: process.cwd(),
    env: stringEnv(process.env),
    input: process.stdin,
    output: process.stdout,
    logger,
    launch: managed ? undefined : launch(daemonScript),
    relaunch: launch(daemonScript),
    runBackends: async () => {
      const { SessionHost } = await import('./daemon/session-host.js');
      const { pool, models, services, close } = await ownBackends();
      const host = new SessionHost({ version: VERSION, pool, models, services });
      return { host, hurry: () => pool.hurry(), close: () => host.closeAll().then(close) };
    },
    onEnd: () => process.exit(0),
  });
  const result = await connector.start();
  if (!result.attached) {
    logger.warn(
      { reason: result.reason, code: result.code },
      'Could not use the shared daemon; running backend servers in this process'
    );
    return false;
  }

  // Nobody reads the answers any more.
  process.stdout.on('error', () => void connector.stop());
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => void connector.stop());
  }
  return true;
}

/** Run the backends in this process and serve one session over stdio. */
async function runLocal(): Promise<void> {
  if (remainingArgs.includes('--clear-cache')) {
    logger.info('Clearing compression cache...');
    const { CompressionCache } = await import('./services/compression-cache.js');
    await new CompressionCache(logger).clearAll();
    logger.info('Cache cleared successfully');
    process.exit(0);
  }

  const [{ StdioServerTransport }, { loadJSONServersCached }, { ClientView }, { ProxySession }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('./config/loader.js'),
    import('./proxy/client-view.js'),
    import('./proxy/session.js'),
  ]);
  const { pool, models, services, close } = await ownBackends();

  // Start the backend servers BEFORE connecting to the client; its first
  // tools/list waits for those still connecting. The view keeps following
  // servers.json afterwards - also when there was none yet at startup.
  const view = new ClientView(
    pool,
    models,
    logger,
    { id: 'local', cwd: process.cwd(), env: process.env },
    { catalogTtlMs: TOOL_CACHE_TTL_MS, loadConfig: loadJSONServersCached }
  );
  const servers = view.config()?.servers;
  if (servers) {
    const enabled = servers.filter((server) => server.enabled !== false).map((server) => server.name);
    logger.info({ total: servers.length, enabled: enabled.length, servers: enabled }, 'Starting the backend servers');
  }
  await view.current();
  const instructions = view.setupHelp();
  // What is wrong with a configuration has been logged.
  if (instructions && !view.unusableConfig()) logger.warn(instructions);

  const session = new ProxySession(view, services, {
    toolsPageSize: Number.parseInt(process.env.MCP_TOOLS_PAGE_SIZE ?? '', 10),
    instructions,
  });
  session.warmSearch();

  /**
   * Shut down backend servers and exit.
   *
   * Without this the proxy leaves every spawned backend MCP server running
   * when its own client goes away, leaking a process tree per client restart.
   */
  let shuttingDown = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, 'Shutting down');

    view.close();
    await close();
    await session.close();
    process.exit(0);
  };

  // When the client disconnects, take the backend servers down with us. The
  // stdio transport does not notice the end of its input, which is all that a
  // client that crashed leaves behind, and running backends keep this process
  // alive. A script may close it right after its last request, though, and
  // still read the answer.
  let clientGone = false;
  for (const event of ['end', 'close'] as const) {
    process.stdin.once(event, () => {
      clientGone = true;
      void session
        .answered(LAST_ANSWERS_MS)
        .then(() => flushedWithin(process.stdout, LAST_ANSWERS_MS))
        .then(() => shutdown('client disconnected'));
    });
  }
  session.server.onclose = () => {
    void shutdown('client disconnected');
  };
  // Nobody reads the answers any more.
  process.stdout.on('error', () => {
    void shutdown('client disconnected');
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      // A client that has closed our input, or asks again, kills us next.
      if (clientGone || shuttingDown) pool.hurry();
      void shutdown(signal);
    });
  }

  await session.connect(
    new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: MAX_MESSAGE_BYTES })
  );
  logger.info('MCP Compression Proxy Server ready and connected to stdio');
}

async function main() {
  const answer = answerInsteadOfStarting(remainingArgs);
  if (answer) {
    console.log(answer);
    return;
  }
  logger.info('Starting MCP Compression Proxy Server');
  const unknown = unknownOptions(remainingArgs);
  if (unknown.length > 0) logger.warn({ options: unknown }, 'Ignoring unknown options; see --help');
  if (process.stdin.isTTY) {
    logger.info('Waiting for an MCP client on stdin. This program is started by one; see --help');
  }
  const refusal = remainingArgs.includes('--clear-cache')
    ? undefined
    : await refuseOwnProxy(process.stdin, process.stdout);
  if (refusal) {
    logger.warn({ reason: refusal }, 'Not started');
    process.exit(0);
  }
  const mode = process.env.MCP_PROXY_BACKEND_MODE ?? peekSetting((config) => config.backendMode);
  if (mode === 'daemon' && !remainingArgs.includes('--clear-cache') && (await runViaDaemon())) {
    return;
  }
  await runLocal();
}

main().catch((error) => {
  logger.error({ error }, 'Server failed to start');
  process.exit(1);
});
