import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from 'pino';
import { didYouMean, unknownServer } from '../search/nearest.js';
import { settledWithin } from '../utils/settled-within.js';
import type { BackendAccess } from './backend-access.js';
import { toolPaths, type ToolPath } from './tool-path.js';

/**
 * Upper bound on `tools/list` pages read from one backend. A server that
 * keeps handing out fresh cursors would otherwise hold a listing open forever.
 */
export const MAX_TOOL_LIST_PAGES = 100;

/**
 * Read every page of a backend's `tools/list`.
 *
 * `client.listTools()` returns one page. A backend that paginates would
 * otherwise lose every tool after its first page, silently: nothing errors,
 * the tools are just never listed, searched or compressed.
 */
export async function listAllTools(
  client: Pick<Client, 'listTools'>,
  maxPages = MAX_TOOL_LIST_PAGES
): Promise<Tool[]> {
  const tools: Tool[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const result =
      cursor === undefined ? await client.listTools() : await client.listTools({ cursor });
    tools.push(...result.tools);

    const next = result.nextCursor;
    // A repeated cursor is a loop, not another page.
    if (!next || seenCursors.has(next)) {
      return tools;
    }
    seenCursors.add(next);
    cursor = next;
  }

  return tools;
}

/** A backend tool, with the metadata the proxy forwards or reasons about. */
export interface CatalogTool {
  serverName: string;
  toolName: string;
  description?: string;
  inputSchema: Tool['inputSchema'];
  /** The shape of its results, from the few servers that declare one. */
  outputSchema?: Tool['outputSchema'];
  title?: string;
  annotations?: Tool['annotations'];
}

function toCatalogTool(serverName: string, tool: Tool): CatalogTool {
  return {
    serverName,
    toolName: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
  };
}

/**
 * Catalog-specific signals supplied by the production backend implementations.
 * Lightweight BackendAccess adapters without them retain name/exclusion-based
 * invalidation and can explicitly invalidate after changing a backend in place.
 */
interface CatalogBackends extends BackendAccess {
  getCatalogRevision?(): number;
  waitForCatalogReady?(): Promise<void>;
  /** Changes whenever a backend's tools may have; see MCPClientManager. */
  getToolsRevision?(serverName: string): number | undefined;
  /** Told when a backend's tools, or the configuration, may have changed. */
  onToolsChanged?(listener: () => void): () => void;
  /** Seconds this client asked to wait for a server to start, when it did. */
  getConnectTimeout?(serverName: string): number | undefined;
}

/** How long a listing waits for a backend that has not answered yet. */
export const LIST_WAIT_MS = 10_000;
/** The same for a backend that last failed: a quick recovery is worth waiting for. */
const RETRY_WAIT_MS = 2_000;
/** The same for a server that is only asked to rule something out or to find a similar name. */
const HINT_WAIT_MS = 1_000;
/** Between a sign of change and looking: backends rarely change alone. */
const CHECK_DELAY_MS = 250;
const MAX_CHECK_DELAY_MS = 30_000;
/** After this long without a check, a sign of change is not chatter any more. */
const QUIET_CHECKS_MS = 60_000;

/** A configured server whose tools a listing is missing, and why. */
export interface UnavailableServer {
  server: string;
  error: string;
}

export interface ToolCatalogOptions {
  /** How long a listing is served without asking the backend again. */
  ttlMs?: number;
  /**
   * How long one is still served while the backend is asked again. The caller
   * then need not wait, and the next one gets the news. A backend that says
   * its tools changed, or that reconnects, is always waited for.
   */
  staleMs?: number;
  /** Most a listing waits for one backend; a server's own `timeout` replaces it. */
  waitMs?: number;
  /** Limit on that wait whatever the servers' settings, for a caller that has one itself. */
  maxWaitMs?: number;
}

/** What is known of one backend's tools. */
interface Listing {
  /** Undefined until the backend has listed them, and while it fails to. */
  tools?: CatalogTool[];
  /** What it listed last, so an unchanged list keeps its identity. */
  previous?: CatalogTool[];
  failure?: { error: unknown };
  checkedAt?: number;
  /** Which of all requests so far that answered; 0 before the first. */
  answered: number;
  /** The backend's tools revision this was read at. */
  revision?: number;
  request?: Request;
}

/** A listing under way, and how long it is worth waiting for. */
interface Request {
  promise: Promise<void>;
  waitUntil: number;
}

/** Told the current tools; answers whether they were news to it. */
export type CatalogListener = (tools: CatalogTool[]) => boolean;

/**
 * The combined, exclusion-filtered tool list of every backend.
 *
 * One snapshot shared by listing, search, compression and stats, so they all
 * agree on which tools exist. Each backend is listed on its own and none can
 * hold up the rest: one that does not answer in time is left out, named by
 * `unavailable()`, and joins as soon as it answers.
 */
export class ToolCatalog {
  private revision = 0;
  private listings = new Map<string, Listing>();
  private listingsKey: string | undefined;
  private requests = 0;
  private snapshot: { parts: CatalogTool[][]; tools: CatalogTool[] } = { parts: [], tools: [] };
  private readonly listeners = new Set<CatalogListener>();
  private stopWatching: (() => void) | undefined;
  private checkTimer: ReturnType<typeof setTimeout> | undefined;
  /** Checks in a row that found nothing new; each doubles the next delay. */
  private quietChecks = 0;
  private lastCheckAt = 0;
  private readonly ttlMs: number;
  private readonly staleMs: number;
  private readonly waitMs: number;
  private readonly maxWaitMs: number;

  constructor(
    private readonly manager: CatalogBackends,
    private readonly logger: Logger,
    options: ToolCatalogOptions = {}
  ) {
    this.ttlMs = options.ttlMs ?? 3000;
    this.staleMs = options.staleMs ?? 0;
    this.waitMs = options.waitMs ?? LIST_WAIT_MS;
    this.maxWaitMs = options.maxWaitMs ?? Infinity;
  }

  /**
   * Keyed on backend revisions, the configured set and exclusion patterns.
   * Hot-reload can add or drop a backend between ticks and an edited
   * servers.json can change what is filtered; serving either from a stale
   * snapshot would contradict what the caller is about to act on.
   */
  private cacheKey(): string {
    return JSON.stringify([
      this.revision,
      this.manager.getCatalogRevision?.(),
      this.manager.getExcludePatterns(),
      [...this.manager.getConfiguredServerNames()].sort(),
    ]);
  }

  /** Every non-excluded tool. A backend that fails to list contributes none. */
  list(): Promise<CatalogTool[]> {
    return this.collect(this.ttlMs);
  }

  /** Servers whose tools the last listing is missing. */
  unavailable(): UnavailableServer[] {
    return this.manager.getConfiguredServerNames().flatMap((server) => {
      const listing = this.listings.get(server);
      return !listing || listing.tools ? [] : [{ server, error: describeMissing(listing) }];
    });
  }

  /**
   * Hear the tools again whenever they may have changed. That costs a listing
   * per sign of change, so it only happens while someone listens, and slows
   * down while it is no news to anyone.
   */
  onChange(listener: CatalogListener): () => void {
    this.listeners.add(listener);
    this.stopWatching ??= this.manager.onToolsChanged?.(() => this.scheduleCheck());
    // What the listener was shown may have changed while it was being listed,
    // and a server missing from it may be back.
    const outdated = [...this.listings].some(
      ([server, listing]) => listing.checkedAt !== undefined && this.age(server, listing) === Infinity
    );
    if (outdated) this.scheduleCheck();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      this.stopWatching?.();
      this.stopWatching = undefined;
      clearTimeout(this.checkTimer);
      this.checkTimer = undefined;
    };
  }

  /**
   * One backend's non-excluded tools, waiting for it no longer than a listing
   * of all does. Throws when there are none to give.
   */
  async listServer(serverName: string, maxAgeMs = this.ttlMs, staleMs = 0): Promise<CatalogTool[]> {
    for (;;) {
      await this.manager.waitForCatalogReady?.();
      const servers = this.manager.getConfiguredServerNames();
      if (!servers.includes(serverName)) throw new Error(unknownServer(serverName, servers));
      const key = this.useCurrentKey();
      const listing = this.listing(serverName);
      await this.settle(serverName, listing, maxAgeMs, staleMs);
      // Closing a replaced connection may reject its outstanding list. Retry
      // only after configuration changed; real current-backend errors surface.
      if (key !== this.cacheKey()) continue;
      if (listing.tools) return listing.tools;
      throw new Error(`Server '${serverName}' is unavailable: ${describeMissing(listing)}`);
    }
  }

  /**
   * One tool, or undefined when it does not exist or is excluded - an excluded
   * tool is indistinguishable from a missing one on purpose. Only its own
   * server is asked.
   */
  async find(serverName: string, toolName: string): Promise<CatalogTool | undefined> {
    await this.manager.waitForCatalogReady?.();
    if (
      this.manager.isToolExcluded(serverName, toolName) ||
      !this.manager.getConfiguredServerNames().includes(serverName)
    ) {
      return undefined;
    }
    const before = this.requests;
    const wanted = (tool: CatalogTool) => tool.toolName === toolName;
    let known = (await this.listServer(serverName, this.ttlMs, this.staleMs)).find(wanted);
    // It may have gained the tool since it was last asked, or since a request
    // was sent that is still under way; that one is waited for, then repeated.
    for (let again = 0; again < 2 && !known && this.listing(serverName).answered <= before; again++) {
      known = (await this.listServer(serverName, 0)).find(wanted);
    }
    return known;
  }

  /**
   * The tool that `<server>/<tool>` or `<server>__<tool>` means. When names of
   * several servers fit, the one that has such a tool is meant; when more than
   * one has, nobody can tell, and running either could be the wrong one.
   */
  async locate(path: string, separator: string): Promise<ToolPath> {
    const places = toolPaths(path, this.manager.getConfiguredServerNames(), separator);
    if (places.length === 1) return places[0];
    const has = new Set<ToolPath>();
    const lookups = places.map(async (place) => {
      if (!(await this.find(place.server, place.tool))) throw new Error('not there');
      has.add(place);
    });
    await Promise.any(lookups).catch(() => undefined);
    // One has it: a server that is slow to list must not hold back the call.
    await settledWithin(Promise.allSettled(lookups), HINT_WAIT_MS);
    const found = places.filter((place) => has.has(place));
    if (found.length > 1) {
      const meanings = found.map(({ server, tool }) => `'${tool}' of server '${server}'`).join(' or ');
      throw new Error(`'${path}' may mean ${meanings}. Rename one of the servers in servers.json.`);
    }
    return found[0] ?? places[0];
  }

  /** Why `find` has nothing under a name, with the ones it may have meant. */
  describeUnknown(serverName: string, toolName: string): string {
    const servers = this.manager.getConfiguredServerNames();
    if (!servers.includes(serverName)) return unknownServer(serverName, servers);
    return `Tool '${toolName}' not found on server '${serverName}'.${didYouMean(toolName, this.names(serverName))}`;
  }

  /** The names a call that failed may have meant; undefined when the tool exists or nothing is close. */
  async nameHint(serverName: string, toolName: string): Promise<string | undefined> {
    if (this.names(serverName).includes(toolName)) return undefined;
    // The error is ready: a server that is slow to list must not hold it back.
    const lookup = this.find(serverName, toolName);
    if (!(await settledWithin(lookup, HINT_WAIT_MS))) return undefined;
    try {
      if (await lookup) return undefined;
    } catch {
      return undefined; // Unavailable by now: nothing to compare with.
    }
    return didYouMean(toolName, this.names(serverName)).trim() || undefined;
  }

  /** As last listed, without those excluded since. */
  private names(serverName: string): string[] {
    const tools = this.listings.get(serverName)?.tools ?? [];
    return tools
      .map((tool) => tool.toolName)
      .filter((toolName) => !this.manager.isToolExcluded(serverName, toolName));
  }

  /** Drop the snapshot so the next read lists every backend again. */
  invalidate(): void {
    this.revision += 1;
  }

  /** The tools of every backend, asking again those last asked `maxAgeMs` ago. */
  private async collect(maxAgeMs: number): Promise<CatalogTool[]> {
    for (;;) {
      await this.manager.waitForCatalogReady?.();
      const key = this.useCurrentKey();
      const listings = this.manager
        .getConfiguredServerNames()
        .map((name) => [name, this.listing(name)] as const);
      await Promise.all(listings.map(([name, listing]) => this.settle(name, listing, maxAgeMs)));
      // A slow response from a replaced backend must neither escape to its
      // caller nor extend the lifetime of an obsolete snapshot.
      if (key === this.cacheKey()) {
        return this.assemble(listings.flatMap(([, listing]) => (listing.tools ? [listing.tools] : [])));
      }
    }
  }

  /** The same array as long as no backend's tools changed. */
  private assemble(parts: CatalogTool[][]): CatalogTool[] {
    const { parts: last } = this.snapshot;
    if (parts.length !== last.length || parts.some((part, index) => part !== last[index])) {
      this.snapshot = { parts, tools: parts.flat() };
    }
    return this.snapshot.tools;
  }

  /** Forget what was listed under another configuration. */
  private useCurrentKey(): string {
    const key = this.cacheKey();
    if (key !== this.listingsKey) {
      this.listingsKey = key;
      this.listings = new Map(
        [...this.listings].map(([name, { previous }]) => [name, { previous, answered: 0 }])
      );
    }
    return key;
  }

  private listing(serverName: string): Listing {
    let listing = this.listings.get(serverName);
    if (!listing) {
      listing = { answered: 0 };
      this.listings.set(serverName, listing);
    }
    return listing;
  }

  /** Since the backend was asked; Infinity once its tools may have changed. */
  private age(serverName: string, { checkedAt, revision }: Listing): number {
    return checkedAt !== undefined && revision === this.manager.getToolsRevision?.(serverName)
      ? Date.now() - checkedAt
      : Infinity;
  }

  /**
   * Bring a listing up to date as far as its caller should wait for it: not at
   * all while a recent one can be served, and never past the deadline of the
   * request in flight, which later callers share.
   */
  private async settle(
    serverName: string,
    listing: Listing,
    maxAgeMs: number,
    staleMs = this.staleMs
  ): Promise<void> {
    const age = this.age(serverName, listing);
    if (age < maxAgeMs) return;
    const deadline = Date.now() + this.waitFor(serverName, listing);
    const joined = listing.request;
    const request = this.refresh(serverName, listing);
    if (listing.tools && age < staleMs) return;
    const answered = await answeredBy(request, deadline);
    // One already under way may have read the tools before they changed.
    if (joined && answered && this.age(serverName, listing) === Infinity) {
      await answeredBy(this.refresh(serverName, listing), deadline);
    }
  }

  private refresh(serverName: string, listing: Listing): Request {
    if (listing.request) return listing.request;
    const before = listing.tools;
    const number = (this.requests += 1);
    const waitUntil = Date.now() + this.waitFor(serverName, listing);
    const promise = this.fetchServer(serverName)
      .then(
        ({ tools, revision }) => {
          const { previous } = listing;
          const unchanged = previous && JSON.stringify(previous) === JSON.stringify(tools);
          listing.tools = listing.previous = unchanged ? previous : tools;
          listing.failure = undefined;
          listing.revision = revision;
        },
        (error) => {
          this.logger.error({ server: serverName, error }, 'Failed to list tools from server');
          listing.tools = undefined;
          listing.failure = { error };
          listing.revision = this.manager.getToolsRevision?.(serverName);
        }
      )
      .then(() => {
        listing.checkedAt = Date.now();
        listing.answered = number;
        listing.request = undefined;
        // Whoever asked was answered without these if there were none, or if
        // they came late. Other changes wait for a sign from the backend: some
        // describe their tools a little differently each time, and searching
        // must not announce that.
        const late = Date.now() >= waitUntil;
        const news =
          listing.tools !== before || this.age(serverName, listing) === Infinity;
        if (listing.tools && (!before || (late && news))) this.scheduleCheck();
      });
    listing.request = { promise, waitUntil };
    return listing.request;
  }

  private waitFor(serverName: string, listing: Listing): number {
    const status = this.manager.getServerStatuses().find(({ name }) => name === serverName);
    const failing = listing.failure || (status?.lastError !== undefined && !status.connected);
    if (failing) return RETRY_WAIT_MS;
    const seconds = this.manager.getConnectTimeout?.(serverName);
    return Math.min(seconds ? seconds * 1000 : this.waitMs, this.maxWaitMs);
  }

  /** A backend's tools, and the revision they were read at: a later one means they are old. */
  private async fetchServer(serverName: string) {
    let revision: number | undefined;
    const tools = await this.manager.withClient(serverName, async ({ client }) => {
      revision = this.manager.getToolsRevision?.(serverName);
      return listAllTools(client);
    });
    return {
      revision,
      tools: tools
        .filter((tool) => !this.manager.isToolExcluded(serverName, tool.name))
        .map((tool) => toCatalogTool(serverName, tool)),
    };
  }

  private scheduleCheck(): void {
    if (this.checkTimer || this.listeners.size === 0) return;
    if (Date.now() - this.lastCheckAt > QUIET_CHECKS_MS) this.quietChecks = 0;
    this.checkTimer = setTimeout(
      () => {
        this.checkTimer = undefined;
        void this.check();
      },
      Math.min(CHECK_DELAY_MS * 2 ** this.quietChecks, MAX_CHECK_DELAY_MS)
    );
    // Housekeeping must never be what keeps the process alive.
    this.checkTimer.unref?.();
  }

  /** Ask the backends that may have changed, and tell the listeners. */
  private async check(): Promise<void> {
    try {
      const tools = await this.collect(Infinity);
      const news = [...this.listeners].map((listener) => listener(tools)).some(Boolean);
      this.quietChecks = news ? 0 : this.quietChecks + 1;
    } catch (error) {
      this.logger.warn({ error }, 'Could not look for changed tools');
    }
    this.lastCheckAt = Date.now();
  }
}

/** Whether a request was answered by its own deadline and the caller's. */
function answeredBy({ promise, waitUntil }: Request, deadline: number): Promise<boolean> {
  return settledWithin(promise, Math.min(waitUntil, deadline) - Date.now());
}

function describeMissing({ failure }: Listing): string {
  if (!failure) return 'it has not answered yet';
  return failure.error instanceof Error ? failure.error.message : String(failure.error);
}
