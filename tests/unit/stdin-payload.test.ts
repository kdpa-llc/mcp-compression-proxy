import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { PassThrough } from 'stream';
import { readStdinPayload, takeCallPayload, takePayload } from '../../src/cli/stdin-payload.js';

const quietMs = 20;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A pipe that writes each part after a wait longer than the quiet time. */
function slowPipe(...parts: string[]) {
  const pipe = new PassThrough();
  const written = (async () => {
    for (const part of parts) {
      await pause(quietMs * 3);
      pipe.write(part);
    }
  })();
  return { pipe, written };
}

describe('readStdinPayload', () => {
  it('returns what the pipe held once it closes', async () => {
    const pipe = new PassThrough();
    pipe.end(' {"a":1}\n');
    await expect(readStdinPayload(pipe, { quietMs })).resolves.toBe('{"a":1}');
  });

  it('has nothing to return for an empty pipe, a terminal, or a pipe nobody writes to', async () => {
    const empty = new PassThrough();
    empty.end();
    await expect(readStdinPayload(empty, { quietMs })).resolves.toBeUndefined();
    await expect(readStdinPayload(Object.assign(new PassThrough(), { isTTY: true }))).resolves.toBeUndefined();
    await expect(readStdinPayload(new PassThrough(), { quietMs })).resolves.toBeUndefined();
  });

  it('waits for the rest of a payload that arrives in slow parts', async () => {
    const pipe = new PassThrough();
    const listening = pipe.eventNames();
    pipe.write('{"text":"');
    const read = readStdinPayload(pipe, { quietMs });
    await pause(quietMs * 3);
    pipe.write('é"}');
    // Complete, so a writer that keeps the pipe open is not waited for.
    await expect(read).resolves.toBe('{"text":"é"}');
    expect(pipe.eventNames()).toEqual(listening);
  });

  it('says that it waits, once, and does not wait for what can never be JSON', async () => {
    const said = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pipe, written } = slowPipe('{"a":', '1', '}');
    await expect(readStdinPayload(pipe, { quietMs, wait: true })).resolves.toBe('{"a":1}');
    await written;
    expect(said.mock.calls).toEqual([['Waiting for the rest of the JSON on stdin...']]);
    said.mockRestore();

  });

  it.each([
    ['text', 'not json'],
    ['a log line', '[INFO] starting'],
    ['a list with a mistake', '[1, 2,, 3'],
    ['keys without quotes', '{path: "x"}'],
    ['one message after the other', '{"input":"[1]"}\n{"input":"[2]"}'],
    ['a complete object behind a byte order mark', '\uFEFF{"a":1}'],
  ])('does not wait on an open pipe for the rest of %s', async (_label, text) => {
    const open = new PassThrough();
    open.write(`${text}\n`);
    await expect(readStdinPayload(open, { quietMs })).resolves.toBe(text.replace('\uFEFF', ''));
  });

  it('waits wherever the JSON was cut', async () => {
    const said = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const whole = '{"a b": [-1.5e+3, true, null, {}], "\\u00e9\\n": "x \\" y", "z": [ ] }';
    JSON.parse(whole);
    await Promise.all(
      Array.from({ length: whole.length - 1 }, async (_value, index) => {
        const pipe = new PassThrough();
        pipe.write(whole.slice(0, index + 1));
        const read = readStdinPayload(pipe, { quietMs });
        await pause(quietMs * 5);
        pipe.end(whole.slice(index + 1));
        await expect(read).resolves.toBe(whole);
      })
    );
    said.mockRestore();
  });

  it('waits for a first part only when told that there will be one', async () => {
    const { pipe, written } = slowPipe('{"a":1}');
    await expect(readStdinPayload(pipe, { quietMs, wait: true })).resolves.toBe('{"a":1}');
    await written;
  });

  it('passes on a failure to read, and leaves no listener behind', async () => {
    const pipe = new PassThrough();
    const read = readStdinPayload(pipe, { quietMs });
    const before = pipe.listenerCount('data');
    pipe.destroy(new Error('EIO'));
    await expect(read).rejects.toThrow('EIO');
    expect(before).toBe(1);
    expect(pipe.listenerCount('data')).toBe(0);
  });

  it('is done when the pipe is closed without an end, also before it listens', async () => {
    const pipe = new PassThrough();
    const read = readStdinPayload(pipe, { quietMs, wait: true });
    pipe.write('{"a":1}');
    await pause(1);
    pipe.destroy();
    await expect(read).resolves.toBe('{"a":1}');
    expect(pipe.listenerCount('data')).toBe(0);

    await expect(readStdinPayload(pipe, { quietMs, wait: true })).resolves.toBeUndefined();
    const broken = new PassThrough().on('error', () => undefined);
    broken.destroy(new Error('EIO'));
    await expect(readStdinPayload(broken, { quietMs, wait: true })).rejects.toThrow('EIO');
  });

  it('gives a quiet pipe a second by default', async () => {
    const started = Date.now();
    await expect(readStdinPayload(new PassThrough())).resolves.toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });
});

describe('takePayload', () => {
  it('prefers the argument, and reads stdin without one or for -', async () => {
    const piped = () => {
      const pipe = new PassThrough();
      pipe.end('[]');
      return pipe;
    };
    await expect(takePayload('{}', piped())).resolves.toBe('{}');
    await expect(takePayload(undefined, piped())).resolves.toBe('[]');
    await expect(takePayload('', piped())).resolves.toBe('[]');
    const { pipe } = slowPipe('[1]');
    await expect(takePayload('-', pipe, { quietMs })).resolves.toBe('[1]');
  });
});

describe('takeCallPayload', () => {
  let said: jest.SpiedFunction<typeof console.error>;
  beforeEach(() => {
    said = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => said.mockRestore());

  it('calls without arguments when there are none, saying so if they may be late', async () => {
    const empty = new PassThrough();
    empty.end();
    await expect(takeCallPayload(undefined, empty)).resolves.toBe('{}');
    const terminal = Object.assign(new PassThrough(), { isTTY: true });
    await expect(takeCallPayload(undefined, terminal)).resolves.toBe('{}');
    expect(said).not.toHaveBeenCalled();

    await expect(takeCallPayload(undefined, new PassThrough(), { quietMs })).resolves.toBe('{}');
    expect(said).toHaveBeenCalledWith(expect.stringContaining('calling without arguments'));
  });

  it('does not take the silence of a command before it in a pipeline for no arguments', async () => {
    await expect(takeCallPayload(undefined, new PassThrough(), { quietMs, pipeline: true })).resolves.toBeUndefined();
    const { pipe } = slowPipe();
    pipe.end();
    await expect(takeCallPayload(undefined, pipe, { quietMs, pipeline: true })).resolves.toBe('{}');
    expect(said).not.toHaveBeenCalled();
  });

  it('returns the payload, and refuses to call without the one it was promised', async () => {
    await expect(takeCallPayload('{"a":1}', new PassThrough())).resolves.toBe('{"a":1}');
    const empty = new PassThrough();
    empty.end();
    await expect(takeCallPayload('-', empty)).rejects.toThrow('No JSON arrived on stdin');
  });
});
