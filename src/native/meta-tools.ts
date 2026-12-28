import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { OutputReader, PayloadStore } from '../cli/payload-interceptor.js';
import type { CallOptions } from '../mcp/tool-call-executor.js';
import type { ToolCatalog, UnavailableServer } from '../mcp/tool-catalog.js';
import type { ToolPath } from '../mcp/tool-path.js';
import type { ModelBackend } from '../models/types.js';
import type { ToolSearch } from '../search/tool-search.js';
import type { UsageLog } from '../search/usage-log.js';
import { CallSuggester } from '../services/call-suggester.js';
import { auditCompression, requeueConfusable } from '../services/compression-audit.js';
import type { ShapeSpec } from '../services/output-shaper.js';
import { readShapeSpec, shapeAndStore, shapeCallResult, type ShapedOutput } from '../services/shaped-call.js';
import { textResult, type TextResult } from '../services/result-content.js';
import { toolArguments } from '../utils/tool-arguments.js';

const PREFIX = 'mcp-compression-proxy__';

/** The server name under which call_tool and get_tool reach the proxy's own tools. */
export const OWN_SERVER = 'mcp-compression-proxy';

export const META_TOOLS = {
  searchTools: `${PREFIX}search_tools`,
  getTool: `${PREFIX}get_tool`,
  callTool: `${PREFIX}call_tool`,
  suggestTool: `${PREFIX}suggest_tool`,
  shapeOutput: `${PREFIX}shape_output`,
  auditCompression: `${PREFIX}audit_compression`,
} as const;

const NAMES = { server: { type: 'string' }, tool: { type: 'string' } };

/**
 * Every character here is in the context of every session that lists the
 * tool, so a definition says only what a model needs to use it correctly.
 * benchmarks/context measures them, and a test holds them to a ceiling.
 */
const DEFINITIONS: Record<string, Tool> = {
  [META_TOOLS.searchTools]: {
    name: META_TOOLS.searchTools,
    description:
      'Find a tool by what it does or by name. Returns server, tool and a short description, best first. Then get_tool for its arguments, call_tool to run it.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    },
  },
  [META_TOOLS.getTool]: {
    name: META_TOOLS.getTool,
    description:
      "A tool's full description, input schema, annotations and, if declared, the outputSchema of its results (field names for want).",
    inputSchema: { type: 'object', properties: NAMES, required: ['server'] },
  },
  [META_TOOLS.callTool]: {
    name: META_TOOLS.callTool,
    description: `Call a tool. With want and/or where only those fields or items come back, and the full output is stored under source.id. The proxy's own tools are called the same way, as server "${OWN_SERVER}": read_output, find_output and shape_output take such an id, and there are run_script, suggest_tool, stats and more (its get_tool with only that server lists them).`,
    inputSchema: {
      type: 'object',
      properties: {
        ...NAMES,
        arguments: { type: 'object' },
        want: {
          description:
            'Shape of the answer, e.g. {"items":[{"id":"integer","title":"string","user.login":"string?"}]}. Keys are kept, types checked, nothing invented.',
        },
        where: { type: 'string', description: 'Keep only the list items about this.' },
        limit: { type: 'number', description: 'Items where keeps (default 20).' },
      },
      required: ['server', 'tool'],
    },
  },
  [META_TOOLS.suggestTool]: {
    name: META_TOOLS.suggestTool,
    description:
      'Candidate tools with their schemas for a request in plain words and, with the local model, a proposed call to check. run:true runs it if the tool is read-only and the model sure.',
    inputSchema: {
      type: 'object',
      properties: { request: { type: 'string' }, run: { type: 'boolean' } },
      required: ['request'],
    },
  },
  [META_TOOLS.shapeOutput]: {
    name: META_TOOLS.shapeOutput,
    description: 'Shape a stored output by its id, with want and/or where as in call_tool.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, want: {}, where: { type: 'string' }, limit: { type: 'number' } },
      required: ['id'],
    },
  },
  [META_TOOLS.auditCompression]: {
    name: META_TOOLS.auditCompression,
    description:
      "List compressed descriptions that now read more like another tool's, and tools that look duplicated across servers. requeue:true has the former compressed again.",
    inputSchema: { type: 'object', properties: { requeue: { type: 'boolean' } } },
  },
};

/**
 * The tools of these that each way of listing shows. `lazy` shows nothing else
 * of the proxy's own, and `direct` (auto exposure over a small catalog) only
 * call_tool beside every backend tool: the others are reached through it.
 */
const EXPOSURE = {
  full: [META_TOOLS.callTool, META_TOOLS.shapeOutput, META_TOOLS.auditCompression],
  lazy: [META_TOOLS.searchTools, META_TOOLS.getTool, META_TOOLS.callTool],
  direct: [META_TOOLS.callTool],
};

/** The proxy's own tools as tools of OWN_SERVER: those a client may see, and a way to call one. */
export interface OwnTools {
  tools(): Tool[];
  call(name: string, args: Record<string, unknown>, options: CallOptions): Promise<CallToolResult>;
}

export interface MetaToolDeps {
  catalog: Pick<ToolCatalog, 'list' | 'find' | 'locate' | 'describeUnknown'>;
  search: ToolSearch;
  /** Current client default; undefined keeps ToolSearch's default. */
  searchLimit?(): number | undefined;
  usage?: UsageLog;
  /** Configured servers that cannot be reached, so an empty search is not misread. */
  unavailable?(): UnavailableServer[];
  compression: {
    getCompressedDescription(serverName: string, toolName: string, liveOriginal?: string): string | undefined;
    applySchemaDescriptions?<T>(serverName: string, toolName: string, schema: T, liveOriginal?: string): T;
    invalidate(serverName: string, toolName: string, liveOriginal?: string): boolean;
    saveToDisk(): Promise<void>;
  };
  payloadStore: PayloadStore;
  threshold(): number;
  /** How the client reads on in a stored output; as mcp-cli does, unless told. */
  reader?(): OutputReader;
  model(): ModelBackend | undefined;
  /** Embeddings for the audit, cached when the model has an index; defaults to model(). */
  embedder?(): Pick<ModelBackend, 'embed'> | undefined;
  /** A backend call as the client would see it, payload capture applied. */
  callBackend(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    options?: CallOptions
  ): Promise<CallToolResult>;
  /** A backend call reduced to text and structured data, for shaping. */
  executeText(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    options?: CallOptions
  ): Promise<TextResult>;
  /** Set where the proxy's other tools are to be reached through these. */
  own?: OwnTools;
}

/** Not indented: a model reads it as well, and it is a third shorter. */
function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function errorText(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/**
 * The native proxy's discovery, shaping and audit tools.
 *
 * In lazy exposure these replace the full tool list: a client sees three
 * small tools and loads a backend schema only when it asks for one, the way
 * mcp-cli works. In full exposure, call_tool and shape_output add the wrapper
 * call to a client that already sees every tool. Most clients can only call a
 * tool they were listed, so whatever of the proxy's own is not listed is
 * called through call_tool, as a tool of OWN_SERVER.
 */
export class MetaTools {
  constructor(private readonly deps: MetaToolDeps) {}

  /** Those one way of listing shows, or all of them. */
  definitions(mode?: keyof typeof EXPOSURE): Tool[] {
    return mode ? EXPOSURE[mode].map((name) => DEFINITIONS[name]) : Object.values(DEFINITIONS);
  }

  /**
   * Which tool is meant. A model sees tools listed as `server__tool` as well,
   * and may pass that name as the tool, with the server or without.
   */
  async named(args: Record<string, unknown>): Promise<ToolPath> {
    const { catalog } = this.deps;
    const server = String(args.server ?? '');
    const tool = String(args.tool ?? '');
    if (!server && tool.includes('__')) return catalog.locate(tool, '__');
    const prefix = `${server}__`;
    // A server may call a tool that, too.
    if (!server || !tool.startsWith(prefix) || (await catalog.find(server, tool))) return { server, tool };
    return { server, tool: tool.slice(prefix.length) };
  }

  /**
   * One of the proxy's own tools, asked for as a tool of its own server. A
   * backend may be the proxy itself under that name: a tool it really has is
   * still its own. One that is out of reach has none.
   */
  private async own(server: string, tool: string) {
    const { own, catalog } = this.deps;
    if (!own || server !== OWN_SERVER) return undefined;
    const name = `${PREFIX}${tool}`;
    const definition = own.tools().find((entry) => entry.name === name);
    if (!definition || (await catalog.find(server, tool).catch(() => undefined))) return undefined;
    return {
      definition,
      call: (args: Record<string, unknown>, options?: CallOptions) => own.call(name, args, options ?? {}),
    };
  }

  handles(name: string): boolean {
    return name in DEFINITIONS;
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    options?: CallOptions
  ): Promise<CallToolResult> {
    try {
      switch (name) {
        case META_TOOLS.searchTools:
          return await this.searchTools(args);
        case META_TOOLS.getTool:
          return await this.getTool(args);
        case META_TOOLS.callTool:
          return await this.callTool(args, options);
        case META_TOOLS.suggestTool:
          return await this.suggestTool(args, options);
        case META_TOOLS.shapeOutput:
          return await this.shapeSaved(args);
        case META_TOOLS.auditCompression:
          return await this.audit(args);
        default:
          return errorText(`Unknown tool: ${name}`);
      }
    } catch (error) {
      return errorText(`Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async searchTools(args: Record<string, unknown>): Promise<CallToolResult> {
    const query = String(args.query ?? '').trim();
    if (!query) return errorText('Error: query is required');
    const limit = Number(args.limit);
    const result = await this.deps.search.search(
      query,
      Number.isInteger(limit) && limit > 0 ? limit : this.deps.searchLimit?.()
    );
    const unavailable = this.deps.unavailable?.() ?? [];
    return json({
      tools: result.hits.map(({ server, tool, description }) => ({ server, tool, description })),
      shown: result.hits.length,
      total: result.total,
      ...(unavailable.length > 0 ? { unavailable } : {}),
    });
  }

  private async getTool(args: Record<string, unknown>): Promise<CallToolResult> {
    const { server, tool } = await this.named(args);
    const own = await this.own(server, tool);
    if (own) {
      const { description, inputSchema } = own.definition;
      return json({ server, tool, description, inputSchema });
    }
    if (server === OWN_SERVER && !tool && this.deps.own) {
      // Its tools, for a client that was listed only some of them.
      const tools = this.deps.own.tools().map(({ name, description }) => ({ tool: name.slice(PREFIX.length), description }));
      return json({ server, tools });
    }
    const found = await this.deps.catalog.find(server, tool);
    if (!found) return errorText(`Error: ${this.deps.catalog.describeUnknown(server, tool)}`);
    this.deps.usage?.recordSelection(server, tool);
    return json({
      server,
      tool,
      description: found.description ?? '',
      inputSchema:
        this.deps.compression.applySchemaDescriptions?.(server, tool, found.inputSchema, found.description) ??
        found.inputSchema,
      ...(found.outputSchema !== undefined ? { outputSchema: found.outputSchema } : {}),
      ...(found.title !== undefined ? { title: found.title } : {}),
      ...(found.annotations !== undefined ? { annotations: found.annotations } : {}),
    });
  }

  private async callTool(
    args: Record<string, unknown>,
    options: CallOptions | undefined
  ): Promise<CallToolResult> {
    const { server, tool } = await this.named(args);
    if (!server || !tool) return errorText('Error: server and tool are required');
    const toolArgs = toolArguments(args.arguments);
    const spec = readShapeSpec(args);
    const own = await this.own(server, tool);
    if (own) {
      const answer = await own.call(toolArgs, options);
      if (!spec || answer.isError) return answer;
      return this.shaped(textResult(answer, this.deps.payloadStore), spec);
    }
    this.deps.usage?.recordSelection(server, tool);
    if (!spec) {
      return this.deps.callBackend(server, tool, toolArgs, options);
    }

    const executed = await this.deps.executeText(server, tool, toolArgs, options);
    if (executed.isError) return errorText(executed.output);
    return this.shaped(executed, spec);
  }

  private async shaped(executed: TextResult, spec: ShapeSpec): Promise<CallToolResult> {
    return json(
      await shapeCallResult(
        executed,
        spec,
        this.deps.payloadStore,
        (source) => this.shape(source, spec),
        this.deps.reader?.()
      )
    );
  }

  private shape(source: string, spec: ShapeSpec): Promise<ShapedOutput> {
    const { payloadStore, threshold, model, reader } = this.deps;
    return shapeAndStore(source, spec, payloadStore, threshold(), model(), reader?.());
  }

  private async suggestTool(
    args: Record<string, unknown>,
    options: CallOptions | undefined
  ): Promise<CallToolResult> {
    const request = String(args.request ?? '').trim();
    if (!request) return errorText('Error: request is required');
    const suggestion = await new CallSuggester(
      this.deps.search,
      this.deps.catalog,
      this.deps.model()
    ).suggest(request);

    if (args.run !== true || !suggestion.runnable || !suggestion.proposal) {
      return json({ suggestion });
    }

    const { server, tool, arguments: toolArgs } = suggestion.proposal;
    this.deps.usage?.recordSelection(server, tool);
    const ran = await this.deps.callBackend(server, tool, toolArgs, options);
    return {
      ...ran,
      content: [
        { type: 'text', text: JSON.stringify({ suggestion }) },
        ...ran.content,
      ],
      // A client that shows only this must still learn what was run.
      ...(ran.structuredContent ? { structuredContent: { suggestion, ...ran.structuredContent } } : {}),
    };
  }

  private async shapeSaved(args: Record<string, unknown>): Promise<CallToolResult> {
    const spec = readShapeSpec(args);
    if (!spec) return errorText('Error: pass want and/or where');
    const content = this.deps.payloadStore.read(String(args.id ?? ''), { all: true }).content;
    return json(await this.shape(content, spec));
  }

  private async audit(args: Record<string, unknown>): Promise<CallToolResult> {
    const { catalog, compression } = this.deps;
    const tools = await catalog.list();
    const audit = await auditCompression(tools, compression, this.deps.embedder?.() ?? this.deps.model());
    const requeued = args.requeue === true ? await requeueConfusable(audit, tools, compression) : 0;
    return json({ ...audit, requeued });
  }
}
