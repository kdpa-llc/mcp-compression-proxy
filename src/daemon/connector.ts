import { Duplex, PassThrough, type Readable, type Writable } from 'stream';
import type { Logger } from 'pino';
import { LAST_ANSWERS_MS, flushedWithin } from '../utils/settled-within.js';
import { requestSession, type AttachResult } from './bridge.js';
import { connectToDaemon, type ConnectOptions } from './connect.js';
import { readLine, type AttachRequest } from './protocol.js';
import { Relay } from './relay.js';
import type { SessionHost } from './session-host.js';

/** Backends that run in this process. */
export interface OwnBackends {
  host: Pick<SessionHost, 'attach'>;
  /** Do not wait for one that is slow to stop. */
  hurry(): void;
  close(): Promise<void>;
}

export interface ConnectorOptions extends ConnectOptions {
  /** The MCP client's side: usually process.stdin and process.stdout. */
  input: Readable;
  output: Writable;
  logger: Logger;
  /** Get a daemon back after one was lost; resolves false if there will be none. */
  relaunch: () => Promise<boolean>;
  /** Serve the client without a daemon, when none can be had. */
  runBackends: () => Promise<OwnBackends>;
  /** Called once, when nothing is left to do for the client. */
  onEnd: () => void;
}

type Session = Extract<AttachResult, { attached: true }>;

/** After so many sessions lost within a minute, the client is served without a daemon. */
const MOST_LOSSES = 3;
const LOSSES_WITHIN_MS = 60_000;

/** Between looks for a daemon that others may start, at first and at most. */
const FIRST_PAUSE_MS = 100;
const LONGEST_PAUSE_MS = 30_000;

/** A client gives us four seconds to stop. One that has hung up gets no new session after this. */
const HANGUP_GRACE_MS = 3000;

/**
 * An MCP client's connection to the shared daemon, for as long as the client
 * lives. Clients do not restart a server that exits, so when the daemon goes
 * away this process stays and gets the client a session in the next one.
 *
 * It starts a daemon only once the client asks for something, so that
 * `mcp-cli daemon stop` is not undone by clients with nothing to do. Until
 * then it joins one that comes up, which is what a restart amounts to.
 */
export class Connector {
  private own: OwnBackends | undefined;
  /** When its sessions were lost, within the last minute. */
  private losses: number[] = [];
  private ending: Promise<void> | undefined;

  constructor(private readonly options: ConnectorOptions) {}

  /**
   * Attach to the daemon and start serving, or say why that is not possible,
   * with nothing read from the client.
   */
  async start(): Promise<AttachResult> {
    const first = await connectToDaemon(this.options);
    if (first.attached) void this.serve(first);
    return first;
  }

  /** End now: the client is gone, or asked for it. */
  stop(): Promise<void> {
    this.own?.hurry();
    return this.end();
  }

  private end(): Promise<void> {
    this.ending ??= (async () => {
      await this.own?.close();
      this.options.onEnd();
    })();
    return this.ending;
  }

  private async serve(first: Session): Promise<void> {
    const { input, output, logger } = this.options;
    const relay = new Relay(input, output);
    const abandoned = relay.ended.then(
      () => new Promise<undefined>((resolve) => setTimeout(resolve, HANGUP_GRACE_MS, undefined).unref())
    );
    for (let session: Session | undefined = first; session; ) {
      if (!this.own) logger.info({ session: session.session }, 'Attached to the shared daemon');
      await relay.use(session.stream, session.rest);
      if (!this.own) logger.info('Daemon connection closed');
      const next = this.next(relay).catch((error) => {
        logger.error({ error }, 'Could not run backend servers in this process');
        return undefined;
      });
      session = await Promise.race([next, abandoned]);
      if (!session) void next.then((late) => late?.stream.destroy());
    }
    relay.giveUp();
    await flushedWithin(output, LAST_ANSWERS_MS);
    await this.end();
  }

  /** A session to go on with; undefined when the client needs none. */
  private async next(relay: Relay): Promise<Session | undefined> {
    const { options } = this;
    const recent = () => this.losses.filter((at) => Date.now() - at < LOSSES_WITHIN_MS);
    this.losses = [...recent(), Date.now()];
    // Growing with every session that is lost right after it was found.
    const first = FIRST_PAUSE_MS * 2 ** Math.max(0, this.losses.length - MOST_LOSSES);
    // Its own backends end a session only for good.
    for (let pause = first; !this.own && !relay.done; pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
      const { wanting, resume } = relay;
      // A client that waits for nothing may ask again, but not without a pause.
      const found: AttachResult =
        recent().length >= MOST_LOSSES && (wanting || pause === first)
          ? { attached: false, reason: `It went away ${MOST_LOSSES} times within a minute` }
          : await connectToDaemon({ ...options, resume, launch: wanting ? options.relaunch : undefined });
      if (found.attached) return found;
      if (wanting && relay.wanting) return this.takeOver(relay, found.reason);
      // Every client of that daemon lost it at the same moment, and each brings
      // its backends to the next one: not all of them at once.
      await relay.stirred(pause * (0.5 + Math.random()));
    }
    return undefined;
  }

  /** Serve the client from this process, as the daemon would have. */
  private async takeOver(relay: Relay, reason: string): Promise<Session | undefined> {
    const { options } = this;
    options.logger.warn({ reason }, 'Could not use the shared daemon; running backend servers in this process');
    const own = await options.runBackends();
    this.own = own;
    const [ours, theirs] = streamPair();
    readLine(theirs)
      .then(({ line, rest }) => own.host.attach(theirs, JSON.parse(line) as AttachRequest, rest))
      .catch((error) => {
        options.logger.error({ error }, 'Could not serve the client from this process');
        theirs.destroy();
      });
    const session = await requestSession(ours, { ...options, resume: relay.resume });
    return session.attached ? session : undefined;
  }
}

/** Two ends of a connection within this process: what one writes, the other reads. */
export function streamPair(): [Duplex, Duplex] {
  const [there, back] = [new PassThrough(), new PassThrough()];
  const ends: [Duplex, Duplex] = [
    Duplex.from({ readable: back, writable: there }),
    Duplex.from({ readable: there, writable: back }),
  ];
  // Unlike a socket, one that is destroyed reports it as an error, at both ends.
  for (const end of ends) end.on('error', () => undefined);
  return ends;
}
