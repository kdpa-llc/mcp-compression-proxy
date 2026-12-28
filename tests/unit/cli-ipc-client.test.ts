import { describe, it, expect, afterEach } from '@jest/globals';
import net from 'net';
import { join } from 'path';
import { tmpdir } from 'os';
import { unlinkSync, existsSync } from 'fs';
import { randomUUID } from 'crypto';
import { NO_TIMEOUT, sendRequest, isDaemonRunning } from '../../src/cli/ipc-client.js';
import type { IPCRequest, IPCResponse } from '../../src/types/index.js';
import { MAX_MESSAGE_BYTES } from '../../src/utils/line-splitter.js';

describe('IPC Client', () => {
  const socketPath = join(tmpdir(), `mcp-test-${randomUUID()}.sock`);
  let server: net.Server | null = null;
  const activeSockets: net.Socket[] = [];

  afterEach(async () => {
    // Destroy all active sockets first so server.close() can complete
    for (const s of activeSockets) {
      s.destroy();
    }
    activeSockets.length = 0;

    if (server) {
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
      });
      server = null;
    }
    if (existsSync(socketPath)) {
      try { unlinkSync(socketPath); } catch { /* ignore */ }
    }
  });

  function createMockServer(handler: (req: IPCRequest) => IPCResponse): Promise<void> {
    return new Promise((resolve) => {
      server = net.createServer((socket) => {
        let buffer = '';
        socket.on('data', (data) => {
          buffer += data.toString();
          const newlineIndex = buffer.indexOf('\n');
          if (newlineIndex !== -1) {
            const line = buffer.slice(0, newlineIndex);
            buffer = buffer.slice(newlineIndex + 1);
            const request: IPCRequest = JSON.parse(line);
            const response = handler(request);
            socket.write(JSON.stringify(response) + '\n');
          }
        });
      });
      server!.listen(socketPath, () => resolve());
    });
  }

  describe('sendRequest', () => {
    it('should send a request and receive a response', async () => {
      await createMockServer((req) => ({
        id: req.id,
        result: { message: 'ok' },
      }));

      const response = await sendRequest(socketPath, 'tools');

      expect(response.result).toEqual({ message: 'ok' });
      expect(response.error).toBeUndefined();
    });

    it('should forward error responses', async () => {
      await createMockServer((req) => ({
        id: req.id,
        error: { code: -1, message: 'not found' },
      }));

      const response = await sendRequest(socketPath, 'info', { server: 'x', tool: 'y' });

      expect(response.error).toEqual({ code: -1, message: 'not found' });
    });

    it('should pass params to the server', async () => {
      let receivedParams: Record<string, unknown> | undefined;

      await createMockServer((req) => {
        receivedParams = req.params;
        return { id: req.id, result: 'ok' };
      });

      await sendRequest(socketPath, 'search', { query: 'file' });

      expect(receivedParams).toEqual({ query: 'file' });
    });

    it('refuses a request longer than the daemon reads, instead of a broken pipe', async () => {
      const big = 'x'.repeat(MAX_MESSAGE_BYTES);
      await expect(sendRequest(socketPath, 'call', { big }, NO_TIMEOUT)).rejects.toThrow('larger than 64 MB');
    });

    it('should reject when daemon is not running', async () => {
      const badPath = join(tmpdir(), 'nonexistent.sock');

      await expect(sendRequest(badPath, 'tools', undefined, 1000))
        .rejects.toThrow('Daemon is not running');
    });

    it('reads a response cut in the middle of a character', async () => {
      const text = 'é漢😀';
      server = net.createServer((socket) => {
        socket.setNoDelay(true);
        socket.once('data', () => {
          const bytes = Buffer.from(JSON.stringify({ id: '1', result: text }) + '\n');
          const cut = bytes.indexOf(Buffer.from('漢')) + 1;
          socket.write(bytes.subarray(0, cut));
          setTimeout(() => socket.write(bytes.subarray(cut)), 20);
        });
      });
      await new Promise<void>((resolve) => server!.listen(socketPath, () => resolve()));
      expect((await sendRequest(socketPath, 'tools')).result).toBe(text);
    });

    it('waits without a limit when asked to, until the daemon hangs up', async () => {
      server = net.createServer((socket) => {
        socket.once('data', () => setTimeout(() => socket.destroy(), 30));
      });
      await new Promise<void>((resolve) => server!.listen(socketPath, () => resolve()));
      await expect(sendRequest(socketPath, 'call', {}, NO_TIMEOUT)).rejects.toThrow(
        'Connection closed before response'
      );
    });

    it('rejects an answer that is not JSON', async () => {
      server = net.createServer((socket) => {
        socket.once('data', () => socket.write('oops\n'));
      });
      await new Promise<void>((resolve) => server!.listen(socketPath, () => resolve()));
      await expect(sendRequest(socketPath, 'tools')).rejects.toThrow('Invalid response from daemon');
    });

    it('should timeout on slow responses', async () => {
      // Server that never responds
      server = net.createServer((socket) => {
        activeSockets.push(socket);
        // Do nothing - don't respond
      });
      await new Promise<void>((resolve) => {
        server!.listen(socketPath, () => resolve());
      });

      await expect(sendRequest(socketPath, 'tools', undefined, 500))
        .rejects.toThrow('timed out');
    }, 10000);
  });

  describe('isDaemonRunning', () => {
    it('should return true when daemon is reachable', async () => {
      await createMockServer((req) => ({
        id: req.id,
        result: { running: true },
      }));

      const running = await isDaemonRunning(socketPath);
      expect(running).toBe(true);
    });

    it('should return false when daemon is not reachable', async () => {
      const badPath = join(tmpdir(), 'nonexistent.sock');
      const running = await isDaemonRunning(badPath);
      expect(running).toBe(false);
    });
  });
});
