import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { MCPClientManager } from '../../src/mcp/client-manager.js';
import { callToolWithAuthRecovery } from '../../src/mcp/tool-call-executor.js';
import type { MCPServerConfig } from '../../src/types/index.js';
import { makeLogger } from '../helpers/daemon-fixture.js';

interface Refusal {
  status: number;
  message: string;
}

/** A remote server that keeps sessions, and can forget them. */
class Remote {
  /** How often a session was opened, and what ran in one. */
  opened = 0;
  readonly ran: string[] = [];
  /** How it answers a session it does not know. */
  refusal: Refusal = { status: 404, message: 'Session not found' };
  stateless = false;
  /** Forgets every session as soon as it is opened, or once the client has said that it is ready. */
  forgets: 'never' | 'when opened' | 'when used' = 'never';
  /** Whether it opens a stream for what it says by itself. */
  streaming: 'never' | 'yes' | 'not now' = 'never';
  readonly streams: ServerResponse[] = [];
  private current: string | undefined;
  private readonly server: Server = createServer((request, response) => void this.serve(request, response));

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`;
  }

  /** What a restart amounts to. */
  forget(): void {
    this.current = undefined;
  }

  close(): Promise<unknown> {
    return new Promise((resolve) => {
      this.server.close(resolve);
      this.server.closeAllConnections();
    });
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') {
      if (this.streaming === 'yes') {
        // To be opened again after this many milliseconds, instead of a second.
        response.writeHead(200, { 'content-type': 'text/event-stream' }).write('retry: 5\n\n');
        this.streams.push(response);
      } else {
        response.writeHead(this.streaming === 'never' ? 405 : 503).end();
      }
      return;
    }
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const { id, method, params } = JSON.parse(body);
    const answer = (status: number, message: object, headers = {}) =>
      response
        .writeHead(status, { 'content-type': 'application/json', ...headers })
        .end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, ...message }));

    if (method === 'initialize') {
      this.opened += 1;
      this.current = `session-${this.opened}`;
      const serverInfo = { name: 'remote', version: '1.0.0' };
      const result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo };
      answer(200, { result }, this.stateless ? {} : { 'mcp-session-id': this.current });
      if (this.forgets === 'when opened') this.forget();
    } else if (this.stateless ? this.current === undefined : request.headers['mcp-session-id'] !== this.current) {
      answer(this.refusal.status, { error: { code: -32000, message: this.refusal.message } });
    } else if (id === undefined) {
      response.writeHead(202).end();
      if (this.forgets === 'when used') this.forget();
    } else {
      this.ran.push(params.name);
      answer(200, { result: { content: [{ type: 'text', text: `${params.name} in ${this.current}` }] } });
    }
  }
}

describe('a remote server that no longer knows the session', () => {
  const closers: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
  });

  async function connected(remote: Remote, config: Partial<MCPServerConfig> = {}) {
    const url = await remote.listen();
    closers.push(() => remote.close());
    const logger = makeLogger();
    const manager = new MCPClientManager(logger);
    closers.push(() => manager.disconnectAll());
    await manager.initializeServers([{ name: 'remote', url, ...config }]);
    const call = (name: string) => manager.withClient('remote', ({ client }) => client.callTool({ name }));
    return { url, logger, manager, call };
  }

  const text = (value: string) => ({ content: [{ type: 'text', text: value }] });
  const until = async (isSo: () => boolean) => {
    for (const end = Date.now() + 5000; !isSo(); ) {
      if (Date.now() > end) throw new Error(`Never so: ${isSo}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it('is connected to anew when what it says can no longer be heard', async () => {
    const remote = new Remote();
    remote.streaming = 'yes';
    const { manager, call } = await connected(remote);
    const changed: string[] = [];
    manager.onToolsChanged((server) => changed.push(server));

    // A stream that can be opened again is no loss.
    await until(() => remote.streams.length === 1);
    remote.streams[0].destroy();
    await until(() => remote.streams.length === 2);
    await expect(call('a')).resolves.toEqual(text('a in session-1'));

    remote.streaming = 'not now';
    remote.streams[1].destroy();
    await until(() => remote.opened === 2 && changed.length > 0);
    expect(changed).toEqual(['remote']);
    await expect(call('b')).resolves.toEqual(text('b in session-2'));
    expect(manager.getServerStatuses()).toEqual([expect.objectContaining({ connected: true, consecutiveFailures: 0 })]);
  });

  it('is not connected to again for a connection that was given up already', async () => {
    const remote = new Remote();
    remote.streaming = 'yes';
    const { logger, manager, call } = await connected(remote);
    await until(() => remote.streams.length === 1);
    let finish: () => void = () => undefined;
    let givenUp = false;
    const running = manager.withClient('remote', ({ invalidate }) => {
      invalidate('no longer wanted');
      givenUp = true;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    await until(() => givenUp);
    await expect(call('a')).resolves.toEqual(text('a in session-2'));

    remote.streaming = 'not now';
    remote.streams[0].destroy();
    const reported = jest.mocked(logger.warn).mock.calls as unknown as Array<[{ error: Error }]>;
    await until(() => reported.some(([{ error }]) => error.message.startsWith('Maximum reconnection attempts')));
    expect(logger.info).not.toHaveBeenCalledWith(expect.anything(), 'Scheduling MCP server reconnect');
    finish();
    await running;
    await expect(call('b')).resolves.toEqual(text('b in session-2'));
    expect(remote.opened).toBe(2);
  });

  it.each([
    ['404, as the protocol asks', { status: 404, message: 'Session not found' }],
    ["400, as the SDK's example does", { status: 400, message: 'Bad Request: No valid session ID provided' }],
  ])('gets a new session for the calls it refused with %s, once for all of them', async (_name, refusal) => {
    const remote = new Remote();
    remote.refusal = refusal;
    const { manager, call } = await connected(remote);
    await expect(call('first')).resolves.toEqual(text('first in session-1'));

    remote.forget();
    await expect(Promise.all([call('a'), call('b'), call('c')])).resolves.toEqual(
      ['a', 'b', 'c'].map((name) => text(`${name} in session-2`))
    );
    expect(remote.opened).toBe(2);
    expect(remote.ran.sort()).toEqual(['a', 'b', 'c', 'first']);
    expect(manager.getServerStatuses()).toEqual([expect.objectContaining({ connected: true, consecutiveFailures: 0 })]);
  });

  it.each(['when opened', 'when used'] as const)('gives up on a server that forgets the new session too, %s', async (forgets) => {
    const remote = new Remote();
    const { call } = await connected(remote);
    remote.forget();
    remote.forgets = forgets;
    await expect(call('a')).rejects.toThrow('Session not found');
    expect(remote.opened).toBe(2);
    expect(remote.ran).toEqual([]);
  });

  it.each([
    ['a server without sessions is not found', true, { status: 404, message: 'No such page' }],
    ['the request itself is wrong', false, { status: 400, message: 'Unknown argument' }],
  ])('does not repeat a call when %s', async (_name, stateless, refusal) => {
    const remote = new Remote();
    remote.stateless = stateless;
    remote.refusal = refusal;
    const { call } = await connected(remote);
    remote.forget();
    await expect(call('a')).rejects.toThrow(refusal.message);
    expect(remote.opened).toBe(1);
  });

  it('runs a call once, though the refusal reads like a failed login', async () => {
    const remote = new Remote();
    const patterns = { authErrorPatterns: ['session not found'], authRetryTools: ['*'] };
    const { logger, manager } = await connected(remote, patterns);
    remote.forget();
    expect(await callToolWithAuthRecovery(manager, logger, 'remote', 'read', {})).toEqual(text('read in session-2'));
    expect(remote).toMatchObject({ ran: ['read'], opened: 2 });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('uthentication'));
  });

  it('passes on why a call failed, and says so when no reason was given', async () => {
    const { manager } = await connected(new Remote());
    const failing = async (error: Error) => {
      await expect(manager.withClient('remote', () => Promise.reject(error))).rejects.toBe(error);
      return manager.getServerStatuses()[0].lastError;
    };
    const failed = new TypeError('fetch failed', { cause: new Error('certificate has expired') });
    expect(await failing(failed)).toBe('fetch failed: certificate has expired');
    expect(failed.message).toBe('fetch failed: certificate has expired');
    expect(await failing(new Error(''))).toBe('Unknown error');
  });

  it('says why it cannot be reached, for a call and for a first connection', async () => {
    const remote = new Remote();
    const { url, manager, call } = await connected(remote);
    await remote.close();

    const reason = `fetch failed: connect ECONNREFUSED ${new URL(url).host}`;
    await expect(call('a')).rejects.toThrow(reason);
    expect(manager.getServerStatuses()[0].lastError).toBe(reason);

    const later = new MCPClientManager(makeLogger());
    await later.initializeServers([{ name: 'remote', url }]);
    expect(later.getServerStatuses()[0]).toMatchObject({ connected: false, lastError: reason });
    await later.disconnectAll();
  });
});
