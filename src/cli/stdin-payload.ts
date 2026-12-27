import type { Readable } from 'stream';

/** How long a pipe may say nothing before we take it that nobody will write to it. */
const QUIET_MS = 1000;

/** Every payload is an object or a list; anything else can only be a mistake. */
function mayGrowIntoJson(text: string): boolean {
  return /^\s*[[{]/.test(text);
}

function isCompleteJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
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
      input.off('data', onData).off('end', onEnd).off('error', onError);
      input.pause();
      finish();
    };
    const onEnd = (): void => settle(() => resolve(text.trim() || undefined));
    const onError = (error: Error): void => settle(() => reject(error));
    let told = false;
    const whenQuiet = (): void => {
      if (!text.trim()) {
        if (!options.wait) onEnd();
      } else if (isCompleteJson(text) || !mayGrowIntoJson(text)) {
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
    input.on('data', onData).on('end', onEnd).on('error', onError);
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
 * The arguments of a call. None at all is a valid call, so a pipe that was
 * merely slow would run the tool without its arguments: say that it happened.
 */
export async function takeCallPayload(
  argument: string | undefined,
  input: Readable & { isTTY?: boolean },
  options: { quietMs?: number } = {}
): Promise<string> {
  const payload = await takePayload(argument, input, options);
  if (payload) return payload;
  if (argument === '-') throw new Error('No JSON arrived on stdin');
  if (!input.isTTY && !input.readableEnded) {
    console.error("Nothing on stdin yet; calling without arguments. Pass - to wait for stdin, or '{}' for none.");
  }
  return '{}';
}
