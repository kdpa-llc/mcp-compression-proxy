import { finished, type Duplex, type Readable, type Writable } from 'stream';
import { LineSplitter, MAX_MESSAGE_BYTES } from '../utils/line-splitter.js';
import { settledWithin } from '../utils/settled-within.js';
import { INPUT_ENDED, TOOLS_SHOWN, type Resume } from './protocol.js';

type Id = string | number;

/** A JSON-RPC message, as far as passing it on depends on what it says. */
interface Message {
  id?: Id;
  method?: string;
  params?: Record<string, unknown>;
  error?: unknown;
}

interface ClientMessage {
  line: string;
  message: Message;
  /** Sent on the client's behalf to a session that took over; the answer is not for the client. */
  replayed?: boolean;
}

const INITIALIZED = 'notifications/initialized';
const CANCELLED = 'notifications/cancelled';

/** Requests that run nothing. When their answer is lost, the next session can be asked again. */
const REPEATABLE = ['initialize', 'ping', 'tools/list', 'logging/setLevel'];
/** Those of them that shape a session, in the order in which a new one has to hear them. */
const SETUP = ['initialize', 'logging/setLevel'];

/** JSON-RPC's "internal error": to an MCP client, -32000 means that its own connection closed. */
const LOST_CODE = -32603;
const MAY_HAVE_RUN =
  'The mcp-compression-proxy daemon went away before it answered this request, which may or may not have run. ' +
  'Check what it has done before sending it again.';
const HAS_NOT_RUN = 'The mcp-compression-proxy daemon went away before this request could run.';

/**
 * Passes messages between an MCP client and the session that serves it, and
 * keeps what it takes to go on with another session when that one is lost.
 *
 * Both sides get whole messages only, so one that a dying daemon left half
 * written never reaches the client. What the client sends is held while there
 * is no session. A request that was running when a session was lost is answered
 * with an error, never run again: it may have done its work.
 */
export class Relay {
  private session: Duplex | undefined;
  /** What the client has sent and no session has got yet. */
  private held: ClientMessage[] = [];
  /** Requests of the client that the session has yet to answer. */
  private readonly running = new Map<Id | undefined, ClientMessage>();
  /**
   * Requests of the session that the client has yet to answer: the session's
   * id for each, by the one the client knows. Every session counts from zero,
   * and the client may still answer a session that is gone.
   */
  private readonly asked = new Map<Id | undefined, Id>();
  private lastAsked = 0;
  /** The client's own messages that made a session what it is, by method. */
  private readonly setup = new Map<string | undefined, ClientMessage>();
  private replays = 0;
  private shown: Record<string, string> | undefined;
  private inputEnded = false;
  /** Whether the session knows that; each is told once. */
  private toldEnded = false;
  /** Whether the client has done something since stirred() last returned. */
  private news = false;
  private wake: () => void = () => undefined;
  /** Resolves when the client has closed its input, which is all that one leaves that is gone. */
  readonly ended: Promise<void>;

  constructor(
    private readonly input: Readable,
    private readonly output: Writable
  ) {
    let lines = new LineSplitter();
    input.on('data', (chunk: Buffer) => {
      lines.push(chunk).forEach((line) => this.receive(line));
      if (lines.buffered <= MAX_MESSAGE_BYTES) return;
      // More than a session reads, and no end in sight: hang up, as one would.
      lines = new LineSplitter();
      input.destroy();
    });
    this.ended = new Promise((resolve) => {
      input.once('end', resolve).once('close', resolve);
    }).then(() => {
      // The last message may end with the input instead of a newline.
      if (lines.buffered > 0) lines.push('\n').forEach((line) => this.receive(line));
      this.inputEnded = true;
      this.stir();
    });
    input.resume();
  }

  /** Whether the client waits for something that takes a session. */
  get wanting(): boolean {
    return this.held.some(({ message }) => message.method !== undefined && message.id !== undefined);
  }

  /** Whether there is nothing left to do for the client. */
  get done(): boolean {
    return this.inputEnded && !this.wanting;
  }

  /** For the attach request of the next session. */
  get resume(): Resume {
    return { shown: this.shown };
  }

  /** Resolves once the client has sent something new or closed its input, or after `ms`. */
  async stirred(ms: number): Promise<void> {
    if (!this.news) await settledWithin(new Promise<void>((resolve) => (this.wake = resolve)), ms);
    this.news = false;
  }

  /** Have this session serve the client. Resolves when it is over. */
  use(session: Duplex, rest: Buffer): Promise<void> {
    const lines = new LineSplitter();
    const take = (chunk: Buffer) => {
      for (let next = lines.takeBytes(chunk); next; next = lines.takeBytes(next.rest)) {
        this.answer(next.line);
      }
    };
    this.session = session;
    this.toldEnded = false;
    // What the client told a session before; it is not to notice another one.
    for (const method of SETUP) {
      const said = this.setup.get(method);
      if (!said) continue;
      const id = `mcp-compression-proxy/${++this.replays}`;
      const line = JSON.stringify({ ...said.message, id });
      this.pass({ line, message: { ...said.message, id }, replayed: true });
      const initialized = this.setup.get(INITIALIZED);
      if (method === 'initialize' && initialized) this.send(initialized.line);
    }
    session.on('data', take);
    session.on('error', () => undefined); // it is over then, which is noticed below
    session.resume();
    take(rest);
    this.flush();
    return new Promise((resolve) =>
      finished(session, { writable: false }, () => {
        this.session = undefined;
        session.destroy();
        this.lose();
        resolve();
      })
    );
  }

  /** Tell the client that what it still waits for will not happen. */
  giveUp(): void {
    for (const { message } of this.held) {
      if (message.method !== undefined && message.id !== undefined) this.refuse(message, HAS_NOT_RUN);
    }
    this.held = [];
  }

  /** A message from the client. */
  private receive(line: string): void {
    const message = parsed(line);
    if (!this.session) {
      if (message.method === CANCELLED) {
        // What it is about was lost with the session, or has not started.
        const cancelled = message.params?.requestId;
        this.held = this.held.filter(({ message: { id } }) => id === undefined || id !== cancelled);
        return;
      }
      if (message.method === 'ping' && message.id !== undefined) {
        // A sign of life is no reason to start a daemon.
        this.tell({ id: message.id, result: {} });
        return;
      }
    }
    this.held.push({ line, message });
    this.stir();
  }

  private stir(): void {
    this.news = true;
    this.wake();
    // Not at once: a session that is gone is noticed in the same turn of the
    // event loop, and what is written to it is lost.
    setImmediate(() => this.flush());
  }

  /** Give the session what is held for it. */
  private flush(): void {
    if (!this.session) return;
    for (const message of this.held.splice(0)) this.pass(message);
    if (!this.inputEnded || this.toldEnded) return;
    this.toldEnded = true;
    this.send(JSON.stringify({ jsonrpc: '2.0', method: INPUT_ENDED }));
  }

  private pass(sent: ClientMessage): void {
    const { message } = sent;
    if (message.method === undefined && message.id !== undefined) {
      const id = this.asked.get(message.id);
      if (id === undefined) return; // it was a lost session that asked
      this.asked.delete(message.id);
      this.send(JSON.stringify({ ...message, id }));
      return;
    }
    if (message.id !== undefined) this.running.set(message.id, sent);
    else if (message.method === INITIALIZED) this.setup.set(INITIALIZED, sent);
    else if (message.method === CANCELLED) this.running.delete(message.params?.requestId as Id);
    this.send(sent.line);
  }

  private send(line: string): void {
    const { session, input } = this;
    if (session?.write(`${line}\n`) === false && !input.isPaused()) {
      input.pause();
      session.once('drain', () => input.resume());
    }
  }

  /** A message from the session. */
  private answer(line: Buffer): void {
    const id = idOfResult(line);
    const message = id === undefined ? parsed(line.toString('utf-8')) : { id };
    if (message.method === TOOLS_SHOWN) {
      this.shown = message.params?.shown as Record<string, string>;
    } else if (message.method === undefined) {
      const request = this.running.get(message.id);
      this.running.delete(message.id);
      if (request?.replayed) return;
      if (request && SETUP.includes(request.message.method as string) && !message.error) {
        this.setup.set(request.message.method, request);
      }
      this.write(line);
    } else if (message.id !== undefined) {
      this.asked.set(++this.lastAsked, message.id);
      this.tell({ ...message, id: this.lastAsked });
    } else if (message.method === CANCELLED) {
      for (const [requestId, theirs] of this.asked) {
        if (theirs !== message.params?.requestId) continue;
        this.asked.delete(requestId);
        this.tell({ ...message, params: { ...message.params, requestId } });
      }
    } else {
      this.write(line);
    }
  }

  private tell(message: object): void {
    this.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private refuse({ id }: Message, why: string): void {
    this.tell({ id, error: { code: LOST_CODE, message: why } });
  }

  private write(line: Buffer | string): void {
    const { session, output } = this;
    if (!output.write(line) && session && !session.isPaused()) {
      session.pause();
      output.once('drain', () => session.resume());
    }
  }

  /** Settle what the session leaves open. */
  private lose(): void {
    const again: ClientMessage[] = [];
    for (const request of this.running.values()) {
      if (request.replayed) continue;
      if (!REPEATABLE.includes(request.message.method as string)) {
        this.refuse(request.message, MAY_HAVE_RUN);
        continue;
      }
      again.push(request);
      const initialized = this.setup.get(INITIALIZED);
      if (request.message.method === 'initialize' && initialized) again.push(initialized);
    }
    this.running.clear();
    this.held.unshift(...again);
    for (const requestId of this.asked.keys()) {
      this.tell({ method: CANCELLED, params: { requestId, reason: 'The session that asked is gone' } });
    }
    this.asked.clear();
    this.input.resume(); // it may have been waiting for the session to read
  }
}

/** What a line says; nothing for one that is no message, which is passed on as it is. */
function parsed(line: string): Message {
  try {
    return (JSON.parse(line) as Message | null) ?? {};
  } catch {
    return {};
  }
}

const RESULT = Buffer.from('{"result":');

/**
 * The id of an answer, without reading the answer, which may be megabytes: a
 * session writes the result first and the id last. The brace at the end closes
 * the message, so an id right before it is the message's own; within a string,
 * its quotes would be escaped. Undefined for anything else.
 */
function idOfResult(line: Buffer): Id | undefined {
  if (!line.subarray(0, RESULT.length).equals(RESULT)) return undefined;
  const id = /,"id":(\d+|"[^"\\]*")\}\n$/.exec(line.subarray(-200).toString('utf-8'))?.[1];
  return id === undefined ? undefined : (JSON.parse(id) as Id);
}
