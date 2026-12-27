import { describe, it, expect, jest } from '@jest/globals';
import { Duplex } from 'stream';
import { serveRequests, type ServeRequestsOptions } from '../../src/daemon/serve-requests.js';
import type { IPCRequest, IPCResponse } from '../../src/types/index.js';
import { makeLogger } from '../helpers/daemon-fixture.js';

/** A connection whose incoming bytes the test pushes and whose outgoing lines it reads. */
function connection() {
  const written: IPCResponse[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      written.push(JSON.parse(String(chunk)) as IPCResponse);
      done();
    },
  });
  return { socket, written };
}

const line = (id: string, params?: Record<string, unknown>) =>
  JSON.stringify({ id, method: 'tools', params } satisfies IPCRequest);
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('serveRequests', () => {
  function serve(first: string, rest: Buffer, handle: ServeRequestsOptions['handle']) {
    const { socket, written } = connection();
    const onActivity = jest.fn();
    const logger = makeLogger();
    serveRequests(socket, { line: first, rest }, { logger, handle, onActivity });
    return { socket, written, onActivity, logger };
  }
  const echo: ServeRequestsOptions['handle'] = async (request) => ({
    id: request.id,
    result: request.params,
  });

  it('answers the first line, the bytes after it, and later chunks cut mid-character', async () => {
    const third = Buffer.from(`${line('3', { text: 'é漢😀' })}\n`);
    const cut = third.indexOf(Buffer.from('漢')) + 1;
    const { socket, written, onActivity } = serve(
      line('1'),
      Buffer.from(`${line('2')}\n\n`),
      echo
    );
    socket.push(third.subarray(0, cut));
    await settle();
    socket.push(third.subarray(cut));
    await settle();

    expect(written.map((response) => response.id)).toEqual(['1', '2', '3']);
    expect(written[2].result).toEqual({ text: 'é漢😀' });
    expect(onActivity).toHaveBeenCalledTimes(6);
  });

  it.each(['{oops', 'null', '7'])('answers %s, which is no request, instead of leaving the sender waiting', (sent) => {
    const { written, logger } = serve(sent, Buffer.alloc(0), echo);
    expect(written).toEqual([{ id: '', error: { code: -1, message: 'The request is not a JSON object' } }]);
    expect(logger.error).toHaveBeenCalled();
  });

  it.each([
    ['an Error', new Error('boom'), 'boom'],
    ['anything else', 'boom', 'Unknown error'],
  ])('reports %s thrown while answering', async (_label, thrown, message) => {
    const { written } = serve(line('1'), Buffer.alloc(0), () => Promise.reject(thrown));
    await settle();
    expect(written).toEqual([{ id: '1', error: { code: -1, message } }]);
  });

  it('cancels what it is doing when the sender hangs up, and answers no one', async () => {
    let signal: AbortSignal | undefined;
    let finish: (response: IPCResponse) => void = () => undefined;
    const { socket, written } = serve(line('1'), Buffer.alloc(0), (_request, options) => {
      signal = options.signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    expect(signal?.aborted).toBe(false);
    socket.destroy();
    await settle();
    expect(signal?.aborted).toBe(true);
    finish({ id: '1', result: 'late' });
    await settle();
    expect(written).toEqual([]);
  });

  it('starts cancelled when the sender hung up before its request was read', async () => {
    const { socket } = connection();
    socket.destroy();
    const handle = jest.fn(echo);
    serveRequests(socket, { line: line('1'), rest: Buffer.alloc(0) }, { logger: makeLogger(), handle });
    expect(handle.mock.calls[0][1].signal.aborted).toBe(true);
    await settle();
  });
});
