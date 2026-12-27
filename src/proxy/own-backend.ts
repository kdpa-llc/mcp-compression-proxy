import type { Readable, Writable } from 'stream';
import { existingConfigFiles, isInConfigChain } from '../config/config-chain.js';
import type { ConfigContext } from '../config/loader.js';
import { LineSplitter } from '../utils/line-splitter.js';
import { SERVER_NAME } from '../version.js';

/**
 * The first line a client sends, left in the stream; undefined when it sends
 * none. Read without `pause()`: a stream paused by hand stays so when the
 * server's transport later listens for data, and nothing would ever arrive.
 */
function firstLine(input: Readable): Promise<string | undefined> {
  return new Promise((resolve) => {
    const splitter = new LineSplitter();
    const chunks: Buffer[] = [];
    const settle = (line: string | undefined) => {
      input.off('readable', take);
      input.off('end', ended);
      resolve(line);
    };
    const ended = () => settle(undefined);
    const take = () => {
      // To the end each time, or there is no further event for the rest.
      for (let chunk: Buffer | null; (chunk = input.read()) !== null; ) {
        chunks.push(chunk);
        const found = splitter.take(chunk);
        if (!found) continue;
        input.unshift(Buffer.concat(chunks));
        settle(found.line);
        return;
      }
    };
    input.on('readable', take);
    input.on('end', ended);
  });
}

/**
 * Turn away a proxy that runs this one as a server of the configuration both
 * read. It would start this one's servers again, itself included, and so on
 * without end. Easily done: a client's own config, copied into servers.json,
 * names the proxy as well.
 *
 * An agent that a server started may use the same configuration again; it is
 * another client, and is served. Resolves true when there is no one to serve.
 */
export async function refuseOwnProxy(
  input: Readable,
  output: Writable,
  context: ConfigContext = {}
): Promise<boolean> {
  if (!isInConfigChain(context)) return false;
  const line = await firstLine(input);
  if (line === undefined) return true;

  let request: { id?: unknown; params?: { clientInfo?: { name?: unknown } } } | null = null;
  try {
    request = JSON.parse(line);
  } catch {
    // Not for us to answer: the server reports what it cannot read.
  }
  if (request?.params?.clientInfo?.name !== SERVER_NAME) return false;

  const message =
    'This entry starts the proxy itself, which would start all servers again without end. ' +
    `Remove it from ${existingConfigFiles(context).join(' or ')}`;
  const answer = { jsonrpc: '2.0', id: request.id, error: { code: -32600, message } };
  await new Promise<void>((resolve) => output.write(`${JSON.stringify(answer)}\n`, () => resolve()));
  return true;
}
