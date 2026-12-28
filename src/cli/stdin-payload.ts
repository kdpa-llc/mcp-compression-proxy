import { finished, type Readable } from 'stream';

/** How long a pipe may say nothing before we take it that nobody will write to it. */
const QUIET_MS = 1000;

/**
 * Whether the rest of a payload may still be coming. Every payload is an
 * object or a list, and the parser gets to the end of one that was cut off;
 * what it stumbles over before that can never become JSON.
 */
function isUnfinished(text: string): boolean {
  if (!/^[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return false;
  } catch (error) {
    const { message } = error as SyntaxError;
    const position = /at position (\d+)/.exec(message)?.[1];
    return position === undefined ? message.startsWith('Unexpected end') : Number(position) >= text.length;
  }
}

/**
 * Read a JSON payload from a pipe; undefined when there is none.
 *
 * Programs that start us often leave our input open without ever writing to
 * it, so a pipe that stays quiet cannot be waited for. Once something has
 * arrived the rest is coming, however slowly, and it is taken when the pipe
 * closes or the JSON is complete. With `wait` the caller has said that there
 * will be a payload, and a quiet pipe is waited for too.
 */
export function readStdinPayload(
  input: Readable & { isTTY?: boolean },
  options: { wait?: boolean; quietMs?: number } = {}
): Promise<string | undefined> {
  if (input.isTTY && !options.wait) return Promise.resolve(undefined);

  return new Promise((resolve, reject) => {
    let text = '';
    let timer: NodeJS.Timeout | undefined;

    const settle = (finish: () => void): void => {
      clearTimeout(timer);
      input.off('data', onData);
      stopWatching();
      input.pause();
      finish();
    };
    const onEnd = (): void => settle(() => resolve(text.trim() || undefined));
    let told = false;
    const whenQuiet = (): void => {
      const arrived = text.trim();
      if (!arrived) {
        if (!options.wait) onEnd();
      } else if (!isUnfinished(arrived)) {
        onEnd();
      } else if (!told) {
        told = true;
        console.error('Waiting for the rest of the JSON on stdin...');
      }
    };
    const restart = (): void => {
      clearTimeout(timer);
      timer = setTimeout(whenQuiet, options.quietMs ?? QUIET_MS);
    };
    const onData = (chunk: string): void => {
      text += chunk;
      restart();
    };

    input.setEncoding('utf-8');
    input.on('data', onData);
    // A pipe may also be closed, now or earlier, without a word of its end.
    const stopWatching = finished(input, { writable: false }, (error) => {
      if (error && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') settle(() => reject(error));
      else onEnd();
    });
    restart();
  });
}

/**
 * The payload of a command: its argument, or what stdin holds when there is
 * no argument or it is `-`.
 */
export async function takePayload(
  argument: string | undefined,
  input: Readable & { isTTY?: boolean },
  options: { quietMs?: number } = {}
): Promise<string | undefined> {
  if (argument && argument !== '-') return argument;
  return readStdinPayload(input, { ...options, wait: argument === '-' });
}

/**
 * The arguments of a call. None at all is a valid call, so when nothing has
 * arrived it matters who may still write. Programs that run us leave their
 * end open and say nothing, but in a shell `pipeline` another command is
 * working on the arguments: undefined then, for the caller to refuse.
 */
export async function takeCallPayload(
  argument: string | undefined,
  input: Readable & { isTTY?: boolean },
  options: { quietMs?: number; pipeline?: boolean } = {}
): Promise<string | undefined> {
  const payload = await takePayload(argument, input, options);
  if (payload) return payload;
  if (argument === '-') throw new Error('No JSON arrived on stdin');
  if (input.isTTY || input.readableEnded) return '{}';
  if (options.pipeline) return undefined;
  console.error("Nothing on stdin yet; calling without arguments. Pass - to wait for stdin, or '{}' for none.");
  return '{}';
}
