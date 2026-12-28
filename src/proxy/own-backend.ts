import { finished, type Readable, type Writable } from 'stream';
import {
  CONFIG_CHAIN_ENV,
  endlessStart,
  existingConfigFiles,
  isBelowProxy,
  withOtherClient,
  type ChainContext,
} from '../config/config-chain.js';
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
      stopWatching();
      resolve(line);
    };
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
    // However it is over: it may also break, or be closed without an end.
    const stopWatching = finished(input, { writable: false }, () => settle(undefined));
  });
}

/**
 * Turn away a client whose servers would start this proxy again, and so on
 * without end. Easily done: a client's own config, copied into servers.json,
 * names the proxy as well.
 *
 * An agent that a server started may use the same configuration again; it is
 * another client, and is served, which the servers started for it are told
 * through `env`. Resolves to why there is nothing to start, if that is so.
 */
export async function refuseOwnProxy(
  input: Readable,
  output: Writable,
  context: ChainContext = { env: process.env }
): Promise<string | undefined> {
  const { env } = context;
  if (!isBelowProxy(env)) return undefined;
  const line = await firstLine(input);
  if (line === undefined) return 'the client left without a word';

  let request: { id?: unknown; params?: { clientInfo?: { name?: unknown } } } | null = null;
  try {
    request = JSON.parse(line);
  } catch {
    // Not for us to answer: the server reports what it cannot read.
  }
  const clientIsProxy = request?.params?.clientInfo?.name === SERVER_NAME;
  const endless = endlessStart(context, clientIsProxy);
  if (!endless) {
    if (!clientIsProxy) env[CONFIG_CHAIN_ENV] = withOtherClient(env)[CONFIG_CHAIN_ENV];
    return undefined;
  }

  const files = existingConfigFiles(context).join(' or ');
  const message =
    endless === 'own'
      ? `This entry starts the proxy itself. The servers in ${files} run already, and each start would lead to the next. Remove the entry, or give that proxy other servers`
      : `One of the servers in ${files} starts the proxy again, and that one the next. Remove it, or give it other servers`;
  const answer = { jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32600, message } };
  await new Promise<void>((resolve) => output.write(`${JSON.stringify(answer)}\n`, () => resolve()));
  return message;
}
