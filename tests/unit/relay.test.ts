import { describe, expect, it } from '@jest/globals';
import { PassThrough, type Readable } from 'stream';
import { streamPair } from '../../src/daemon/connector.js';
import { INPUT_ENDED, TOOLS_SHOWN } from '../../src/daemon/protocol.js';
import { Relay } from '../../src/daemon/relay.js';
import { MAX_MESSAGE_BYTES } from '../../src/utils/line-splitter.js';

type Message = Record<string, unknown>;

/** Long enough for whatever is on its way through streams in memory. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
}

const line = (message: Message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
/** An answer as the SDK writes it: the result first, the id last. */
const result = (id: unknown, value: unknown = {}) => `${JSON.stringify({ result: value, jsonrpc: '2.0', id })}\n`;

/** What arrives at one end, as text and as messages. */
function reading(stream: Readable) {
  let text = '';
  stream.on('data', (chunk: Buffer) => (text += chunk.toString()));
  const messages = () => text.split('\n').filter(Boolean).map((one) => JSON.parse(one) as Message);
  return {
    text: () => text,
    messages,
    /** Only what tells messages apart. */
    brief: () => messages().map(({ id, method }) => [method, id].filter((part) => part !== undefined).join(' ')),
    clear: () => (text = ''),
  };
}

function relaying() {
  const input = new PassThrough();
  const output = new PassThrough();
  const relay = new Relay(input, output);
  return {
    relay,
    input,
    output,
    client: reading(output),
    async say(...lines: string[]) {
      input.write(lines.join(''));
      await settled();
    },
    /** Give the relay a session, and hear and speak at its other end. */
    async session() {
      const [ours, theirs] = streamPair();
      const heard = reading(theirs);
      const over = relay.use(ours, Buffer.alloc(0));
      await settled();
      return {
        ...heard,
        theirs,
        over,
        async say(...lines: string[]) {
          theirs.write(lines.join(''));
          await settled();
        },
        async die() {
          theirs.destroy();
          await over;
          await settled();
        },
      };
    },
  };
}

const initialize = line({ id: 0, method: 'initialize', params: { capabilities: { sampling: {} } } });
const initialized = line({ method: 'notifications/initialized' });
const call = (id: unknown) => line({ id, method: 'tools/call', params: { name: 'mock__send' } });
const cancel = (requestId: unknown) => line({ method: 'notifications/cancelled', params: { requestId } });

describe('Relay', () => {
  it('passes whole messages on, each as it was sent', async () => {
    const { client, say, session } = relaying();
    const daemon = await session();
    const request = '{"id":1, "method":"tools/call","params":{"a":"é"},"jsonrpc":"2.0"}\n';
    await say(request.slice(0, 20));
    expect(daemon.text()).toBe('');
    await say(request.slice(20), 'not json\n', 'null\n');
    expect(daemon.text()).toBe(`${request}not json\nnull\n`);

    const answer = Buffer.from(result(1, 'é'.repeat(5)));
    daemon.theirs.write(answer.subarray(0, 13)); // in the middle of a character
    await settled();
    expect(client.text()).toBe('');
    daemon.theirs.write(answer.subarray(13));
    const progress = line({ method: 'notifications/progress', params: { progressToken: 1, progress: 1 } });
    await daemon.say(progress, 'not json\n');
    expect(client.text()).toBe(`${answer.toString()}${progress}not json\n`);
  });

  it('answers a call that was running when its session was lost, and drops what was half said', async () => {
    const { client, say, session } = relaying();
    const daemon = await session();
    await say(call(1), call('two'), call(3), call(4), cancel(4), call('"5"'));
    // The id of the first answer is its own, not the one it quotes.
    await daemon.say(result(1, { text: '","id":3}' }), result('"5"'), result('two').slice(0, 15));
    await daemon.die();
    const [first, fifth, ...lost] = client.messages();
    expect(first).toEqual({ jsonrpc: '2.0', id: 1, result: { text: '","id":3}' } });
    expect(fifth).toMatchObject({ id: '"5"', result: {} });
    expect(lost.map(({ id }) => id)).toEqual(['two', 3]);
    for (const { error } of lost) {
      expect(error).toMatchObject({ code: -32603, message: expect.stringContaining('may or may not have run') });
    }

    // Nothing of it reaches the next session.
    const next = await session();
    expect(next.text()).toBe('');
  });

  it('makes the next session what the last one was, without a word to the client', async () => {
    const { client, say, session } = relaying();
    const first = await session();
    const level = (id: number, value: string) => line({ id, method: 'logging/setLevel', params: { level: value } });
    await say(initialize);
    await first.say(result(0));
    await say(initialized, level(1, 'debug'), level(2, 'loud'), line({ id: 3, method: 'tools/list' }));
    await first.say(result(1), line({ id: 2, error: { code: -32602, message: 'No such level' } }), result(3));
    client.clear();
    await first.die();

    // One that is lost before it answers makes no difference to the one after it.
    for (const answers of [true, false, true]) {
      const next = await session();
      const [again, told, last, ...rest] = next.messages();
      expect(again).toMatchObject({ method: 'initialize', params: { capabilities: { sampling: {} } } });
      expect(told).toMatchObject({ method: 'notifications/initialized' });
      expect(last).toMatchObject({ method: 'logging/setLevel', params: { level: 'debug' } });
      expect(rest).toEqual([]);
      if (answers) await next.say(result(again.id), result(last.id));
      await next.die();
    }
    expect(client.text()).toBe('');
  });

  it('asks again what runs nothing, when the answer was lost', async () => {
    const { client, relay, say, session } = relaying();
    const first = await session();
    await say(initialize, initialized, line({ id: 1, method: 'tools/list' }), call(2));
    expect(relay.wanting).toBe(false);
    await first.die();
    expect(client.brief()).toEqual(['2']);
    expect(relay.wanting).toBe(true);

    const next = await session();
    expect(next.brief()).toEqual(['initialize 0', 'notifications/initialized', 'tools/list 1']);
    await next.say(result(0), result(1));
    expect(client.brief()).toEqual(['2', '0', '1']);
  });

  it('holds what the client sends in between, in order', async () => {
    const { client, relay, say, session } = relaying();
    await (await session()).die();
    await say(line({ method: 'notifications/roots/list_changed' }));
    expect(relay.wanting).toBe(false);
    await say(call(1), call(2), cancel(1), cancel(9), line({ id: 3, method: 'ping' }), call(4));
    expect(relay.wanting).toBe(true);
    // A ping asks whether this end is there, and it is.
    expect(client.messages()).toEqual([{ jsonrpc: '2.0', id: 3, result: {} }]);
    const next = await session();
    expect(next.brief()).toEqual(['notifications/roots/list_changed', 'tools/call 2', 'tools/call 4']);

    await next.die();
    client.clear();
    await say(call(5), line({ method: 'notifications/other' }));
    relay.giveUp();
    await settled();
    expect(client.messages()).toEqual([
      { jsonrpc: '2.0', id: 5, error: { code: -32603, message: expect.stringContaining('before this request could run') } },
    ]);
    expect(relay.wanting).toBe(false);
  });

  it("keeps the requests of a lost session apart from the next one's", async () => {
    const { client, say, session } = relaying();
    const sampling = (id: number) => line({ id, method: 'sampling/createMessage', params: { maxTokens: id } });
    const first = await session();
    await first.say(sampling(0), sampling(1), sampling(2));
    const [zero, one, two] = client.messages().map(({ id }) => id);
    expect(client.messages()[1]).toMatchObject({ method: 'sampling/createMessage', params: { maxTokens: 1 } });
    await say(result(zero, 'done'));
    expect(first.messages()).toEqual([{ jsonrpc: '2.0', id: 0, result: 'done' }]);

    client.clear();
    await first.say(cancel(1), cancel(0));
    expect(client.messages()).toMatchObject([{ method: 'notifications/cancelled', params: { requestId: one } }]);
    client.clear();
    await first.die();
    expect(client.messages()).toMatchObject([{ method: 'notifications/cancelled', params: { requestId: two } }]);

    client.clear();
    const next = await session();
    await next.say(sampling(0));
    await say(result(one, 'late'), result(two, 'late'), result(client.messages()[0].id, 'in time'));
    expect(next.messages()).toEqual([{ jsonrpc: '2.0', id: 0, result: 'in time' }]);
  });

  it('remembers what tools the client was shown, and keeps that to itself', async () => {
    const { client, relay, session } = relaying();
    expect(relay.resume).toEqual({ shown: undefined });
    await (await session()).say(line({ method: TOOLS_SHOWN, params: { shown: { mock: 'digest' } } }));
    expect(relay.resume).toEqual({ shown: { mock: 'digest' } });
    expect(client.text()).toBe('');
  });

  it('tells each session once that the client has closed its input', async () => {
    const { client, input, relay, session } = relaying();
    const first = await session();
    // The last message ends with the input instead of a newline.
    input.end(line({ id: 1, method: 'tools/list' }) + call(2).trim());
    await relay.ended;
    await settled();
    expect(first.brief()).toEqual(['tools/list 1', 'tools/call 2', INPUT_ENDED]);
    expect(relay.done).toBe(true);

    await first.die();
    expect(client.brief()).toEqual(['2']);
    expect(relay.done).toBe(false);
    expect((await session()).brief()).toEqual(['tools/list 1', INPUT_ENDED]);
  });

  it('hangs up on a message without an end', async () => {
    const { input, relay, session } = relaying();
    const daemon = await session();
    const part = Buffer.alloc(8 * 1024 * 1024, 'x');
    let sent = 0;
    for (; !input.destroyed; sent += part.length) {
      input.write(part);
      await settled();
    }
    expect(sent).toBe(MAX_MESSAGE_BYTES + part.length);
    await relay.ended;
    await settled();
    expect(daemon.brief()).toEqual([INPUT_ENDED]);
  });

  it('reads no faster than the other side does', async () => {
    const input = new PassThrough();
    const output = new PassThrough({ highWaterMark: 10 });
    const relay = new Relay(input, output);
    const [ours, theirs] = streamPair();
    void relay.use(ours, Buffer.from(result(1)));
    await settled();
    expect(ours.isPaused()).toBe(true);
    theirs.write(result(2));
    const client = reading(output);
    await settled();
    expect(client.brief()).toEqual(['1', '2']);
    expect(ours.isPaused()).toBe(false);

    // More than the streams in between hold; nobody reads at the other end.
    const big = line({ id: 3, method: 'tools/call', params: 'x'.repeat(200_000) });
    input.write(big + big);
    await settled();
    expect(input.isPaused()).toBe(true);
    const daemon = reading(theirs);
    await settled();
    expect(input.isPaused()).toBe(false);
    expect(daemon.text()).toBe(big + big);
  });

  it('wakes whoever waits for the client, also for what it did before', async () => {
    const { input, relay, say } = relaying();
    await say(call(1));
    // Would take longer than this test may, if it waited.
    await relay.stirred(600_000);
    const waiting = relay.stirred(600_000);
    input.write(call(2));
    await waiting;
    await relay.stirred(1);
    input.end();
    await relay.stirred(600_000);
  });
});
