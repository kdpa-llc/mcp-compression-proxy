import { spawn, type ChildProcess } from 'child_process';
import type { CatalogTool } from '../../src/mcp/tool-catalog.js';
import { shortDescription, type SemanticScorer, type ToolSearchResult } from '../../src/search/tool-search.js';
import { LineSplitter } from '../../src/utils/line-splitter.js';
import type { DiscoveryCatalog } from './measure.js';

/** Tools asked for when a router is one signal of several, as many as ToolSearch takes. */
const CANDIDATES = 10;
const ANSWER_WITHIN_MS = 60_000;

/**
 * A tool router in another process, spoken to in lines of JSON:
 *
 *   > {"id":1,"method":"load","params":{"tools":[{server,name,description,inputSchema,outputSchema}]}}
 *   < {"id":1,"result":{"name":"some-router 1.2.3"}}
 *   > {"id":2,"method":"retrieve","params":{"query":"...","k":5}}
 *   < {"id":2,"result":{"tools":[{"server":"...","tool":"...","score":1.5}]}}
 *
 * or {"id":2,"error":"..."}. It gets names, descriptions and schemas, and can
 * only answer with a ranking: it has no way to call a tool.
 */
export class RouterProcess implements SemanticScorer {
  name = '';
  private readonly child: ChildProcess;
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private descriptions = new Map<string, string>();
  private failure: Error | undefined;
  private nextId = 1;

  constructor(
    command: string,
    args: string[],
    private readonly answerWithinMs = ANSWER_WITHIN_MS
  ) {
    this.child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = new LineSplitter();
    this.child.stdout?.on('data', (chunk: Buffer) => {
      for (const line of lines.push(chunk)) this.receive(line);
    });
    this.child.on('error', (error) => this.fail(error));
    this.child.on('exit', (code) => this.fail(new Error(`The router stopped with code ${code}`)));
    this.child.stdin?.on('error', (error) => this.fail(error));
  }

  async load(catalog: DiscoveryCatalog): Promise<void> {
    this.name = (await this.ask<{ name: string }>('load', { tools: catalog.tools })).name;
    this.descriptions = new Map(catalog.tools.map((tool) => [`${tool.server}/${tool.name}`, tool.description]));
  }

  async search(query: string, limit = CANDIDATES): Promise<ToolSearchResult> {
    const tools = await this.retrieve(query, limit);
    return {
      // Described as the proxy's own hits are: a client would read that too.
      hits: tools.map(({ server, tool, score }) => ({
        server,
        tool,
        description: shortDescription(this.descriptions.get(`${server}/${tool}`) ?? ''),
        score,
      })),
      total: tools.length,
      signals: ['semantic'],
    };
  }

  async score(query: string, _tools: CatalogTool[]): Promise<Map<string, number>> {
    const tools = await this.retrieve(query, CANDIDATES);
    return new Map(tools.map(({ server, tool, score }) => [`${server}/${tool}`, score]));
  }

  close(): void {
    this.fail(new Error('The router was closed'));
    this.child.stdin?.end();
    this.child.kill();
  }

  private async retrieve(query: string, k: number) {
    const { tools } = await this.ask<{ tools: Array<{ server: string; tool: string; score: number }> }>('retrieve', {
      query,
      k,
    });
    return tools;
  }

  private ask<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    const answer = new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`);
    });
    const late = setTimeout(() => this.fail(new Error(`The router did not answer ${method} in time`)), this.answerWithinMs);
    return answer.finally(() => clearTimeout(late));
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: { id: number; result?: unknown; error?: string };
    try {
      message = JSON.parse(line);
    } catch {
      this.fail(new Error(`The router wrote something other than JSON: ${line.slice(0, 200)}`));
      return;
    }
    const waiter = this.waiting.get(message.id);
    this.waiting.delete(message.id);
    if (message.error !== undefined) waiter?.reject(new Error(`The router failed: ${message.error}`));
    else waiter?.resolve(message.result);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const { reject } of this.waiting.values()) reject(this.failure);
    this.waiting.clear();
  }
}
