import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  type Progress,
  type ServerNotification,
  type ServerRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { PayloadStore } from '../../src/cli/payload-interceptor.js';
import { ToolCatalog } from '../../src/mcp/tool-catalog.js';
import { callToolWithAuthRecovery, type CallBackends } from '../../src/mcp/tool-call-executor.js';
import { ProxySession } from '../../src/proxy/session.js';
import { CompressionCache } from '../../src/services/compression-cache.js';
import { makeLogger } from '../helpers/daemon-fixture.js';
import { fakeBackends, tool } from '../helpers/fake-backends.js';

const P = 'mcp-compression-proxy__';
type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type Handler = (name: string, extra: Extra) => Promise<CallToolResult>;

const done: CallToolResult = { content: [{ type: 'text', text: 'done' }] };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A call that ends only when the backend is told to stop. */
const untilCancelled = (extra: Extra) =>
  new Promise<CallToolResult>((resolve) => extra.signal.addEventListener('abort', () => resolve(done)));
const report = (extra: Extra, progress: Progress) =>
  extra.sendNotification({
    method: 'notifications/progress',
    params: { ...progress, progressToken: extra._meta?.progressToken as number },
  });

/** Limits, cancellation and progress, through a real MCP client and server on each side. */
describe('waiting for a backend call', () => {
  const cleanups: Array<() => Promise<unknown> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function backend(handler: Handler, callTimeout?: number): Promise<CallBackends> {
    const server = new Server({ name: 'b', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => handler(request.params.name, extra));
    const client = new Client({ name: 'p', version: '1' }, { capabilities: {} });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    cleanups.push(() => client.close());
    return {
      ...fakeBackends({ b: [tool('work'), tool('other')] }),
      withClient: (_name, operation) =>
        operation({ client, generation: 1, markFailure: () => undefined, invalidate: () => undefined }),
      getCallTimeout: () => callTimeout,
    };
  }

  async function proxied(handler: Handler) {
    const logger = makeLogger();
    const backends = await backend(handler);
    const payloadStore = new PayloadStore();
    const session = new ProxySession(
      { config: () => null, backends, catalog: new ToolCatalog(backends, logger, { ttlMs: 0 }), cwd: '/' },
      {
        logger,
        payloadStore,
        compressionCache: new CompressionCache(logger),
        models: { get: () => undefined },
        usageLogFile: '/dev/null',
      }
    );
    const client = new Client({ name: 'c', version: '1' }, { capabilities: {} });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([session.connect(serverSide), client.connect(clientSide)]);
    cleanups.push(async () => {
      await client.close();
      await session.close();
      payloadStore.destroy();
    });
    return { client, logger, session };
  }

  it('cancels a call that goes quiet for longer than callTimeout, and says so', async () => {
    const cancelled = jest.fn();
    const access = await backend(async (_name, extra) => {
      const result = await untilCancelled(extra);
      cancelled();
      return result;
    }, 0.05);
    await expect(callToolWithAuthRecovery(access, makeLogger(), 'b', 'work', {})).rejects.toThrow(
      /'b__work' sent no result or progress for 0\.05s and was cancelled.*callTimeout/
    );
    await pause(5);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('lets progress reports extend the limit, listened to or not', async () => {
    const access = await backend(async (_name, extra) => {
      for (let progress = 1; progress <= 4; progress++) {
        await pause(60);
        await report(extra, { progress });
      }
      return done;
    }, 0.15);
    expect(await callToolWithAuthRecovery(access, makeLogger(), 'b', 'work', {})).toMatchObject(done);
  });

  it.each([
    ['0 as no limit', 0.01, 0],
    ['a limit given with the call over the configured one', 0.01, 5],
  ])('takes %s', async (_label, configured, timeoutSeconds) => {
    const access = await backend(async () => {
      await pause(40);
      return done;
    }, configured);
    const result = await callToolWithAuthRecovery(access, makeLogger(), 'b', 'work', {}, { timeoutSeconds });
    expect(result).toMatchObject(done);
  });

  it("does not claim a backend's own timeout error as its limit", async () => {
    const access = await backend(async () => {
      throw Object.assign(new Error('upstream slow'), { code: -32001 });
    });
    await expect(callToolWithAuthRecovery(access, makeLogger(), 'b', 'work', {})).rejects.toThrow('upstream slow');
  });

  it('does not start a call nobody is waiting for', async () => {
    const handler = jest.fn<Handler>(async () => done);
    const access = await backend(handler);
    await expect(
      callToolWithAuthRecovery(access, makeLogger(), 'b', 'work', {}, { signal: AbortSignal.abort() })
    ).rejects.toThrow('cancelled');
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not cancel a finished call when its caller goes away later', async () => {
    const cancelled = jest.fn();
    const access = await backend(async (_name, extra) => {
      extra.signal.addEventListener('abort', cancelled);
      return done;
    });
    const caller = new AbortController();
    const told = jest.fn();
    await access.withClient('b', async ({ client }) => {
      const { transport } = client;
      const send = transport?.send.bind(transport) as NonNullable<typeof transport>['send'];
      Object.assign(transport as object, {
        send: (...message: Parameters<typeof send>) => {
          told((message[0] as { method?: string }).method);
          return send(...message);
        },
      });
    });
    await callToolWithAuthRecovery(access, makeLogger(), 'b', 'work', {}, { signal: caller.signal });
    caller.abort();
    await pause(5);
    expect(told.mock.calls).toEqual([['tools/call']]);
  });

  it.each([
    ['a proxied tool', 'b__work', {}],
    ['call_tool', `${P}call_tool`, { server: 'b', tool: 'work' }],
    [
      'a script, whose remaining steps never start',
      `${P}run_script`,
      {
        steps: [
          { id: 'one', server: 'b', tool: 'work', continueOnError: true },
          { id: 'two', server: 'b', tool: 'other' },
        ],
      },
    ],
  ])('passes a client cancellation on to the backend for %s', async (_label, name, args) => {
    const started: string[] = [];
    let stopped: () => void = () => undefined;
    const backendStopped = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    let running: () => void = () => undefined;
    const backendRunning = new Promise<void>((resolve) => {
      running = resolve;
    });
    const { client, logger } = await proxied(async (toolName, extra) => {
      started.push(toolName);
      running();
      const result = await untilCancelled(extra);
      stopped();
      return result;
    });
    const controller = new AbortController();
    const call = client.callTool({ name, arguments: args }, undefined, { signal: controller.signal });
    call.catch(() => undefined);
    await backendRunning;
    controller.abort('user pressed stop');
    await expect(call).rejects.toThrow();
    await backendStopped;
    await pause(5);
    expect(started).toEqual(['work']);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('forwards progress that increases and drops progress that does not', async () => {
    const { client } = await proxied(async (_name, extra) => {
      await report(extra, { progress: 1, total: 3, message: 'one' });
      await report(extra, { progress: 1 });
      await report(extra, { progress: 3, total: 3 });
      return done;
    });
    const seen: Progress[] = [];
    await client.callTool({ name: 'b__work', arguments: {} }, undefined, {
      onprogress: (progress) => seen.push(progress),
    });
    expect(seen).toEqual([
      { progress: 1, total: 3, message: 'one' },
      { progress: 3, total: 3 },
    ]);
  });

  it('finishes a call whose progress can no longer be reported', async () => {
    const { client, session } = await proxied(async (_name, extra) => {
      await report(extra, { progress: 1 });
      return done;
    });
    const { transport } = session.server;
    const send = transport?.send.bind(transport) as NonNullable<typeof transport>['send'];
    Object.assign(transport as object, {
      send: (...message: Parameters<typeof send>) =>
        'method' in message[0] ? Promise.reject(new Error('gone')) : send(...message),
    });
    const seen = jest.fn();
    expect(
      await client.callTool({ name: 'b__work', arguments: {} }, undefined, { onprogress: seen })
    ).toMatchObject(done);
    expect(seen).not.toHaveBeenCalled();
  });

  it('can be waited for, up to a limit, before the session closes', async () => {
    let finish: () => void = () => undefined;
    let running: () => void = () => undefined;
    const backendRunning = new Promise<void>((resolve) => {
      running = resolve;
    });
    const { client, session } = await proxied(async () => {
      running();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return done;
    });
    await session.answered(1000);
    const call = client.callTool({ name: 'b__work', arguments: {} });
    await backendRunning;
    const from = Date.now();
    await session.answered(30);
    expect(Date.now() - from).toBeGreaterThanOrEqual(25);
    const answered = session.answered(5000);
    finish();
    await answered;
    await session.close();
    expect(await call).toMatchObject(done);
  });

  it("reports a script's progress in steps, not in what each step reports", async () => {
    const { client } = await proxied(async (_name, extra) => {
      await report(extra, { progress: 50, total: 100 });
      return done;
    });
    const seen: Progress[] = [];
    const steps = ['a', 'b', 'c'].map((id) => ({ id, server: 'b', tool: 'work' }));
    await client.callTool({ name: `${P}run_script`, arguments: { steps } }, undefined, {
      onprogress: (progress) => seen.push(progress),
    });
    expect(seen).toEqual([
      { progress: 1, total: 3, message: 'Finished step a' },
      { progress: 2, total: 3, message: 'Finished step b' },
    ]);
  });
});
