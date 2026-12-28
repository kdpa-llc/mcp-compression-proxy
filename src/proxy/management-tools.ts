import type { Tool } from '@modelcontextprotocol/sdk/types.js';

const PREFIX = 'mcp-compression-proxy__';

type Properties = Record<string, object>;

/** A definition with nothing in it that a model can do without: see benchmarks/context. */
function define(name: string, description: string, properties: Properties = {}, required?: string[]): Tool {
  return {
    name: `${PREFIX}${name}`,
    description,
    inputSchema: { type: 'object', properties, ...(required ? { required } : {}) },
  };
}

const text = { type: 'string' };
const count = { type: 'number' };
const flag = { type: 'boolean' };
const ONE_TOOL: Properties = { serverName: text, toolName: text };
const ITS_NAMES = ['serverName', 'toolName'];

/**
 * The proxy's own management tools, as listed to a client. `liveStats` is the
 * coverage line appended to the compression tools' descriptions, so an agent
 * sees how much is left to compress without calling stats first.
 */
export function managementTools(liveStats: string): Tool[] {
  const coverage = liveStats && ` ${liveStats}`;
  return [
    define('create_session', 'Start a session, in which expand_tool shows original descriptions.'),
    define('delete_session', 'Delete a session.', { sessionId: text }, ['sessionId']),
    define('set_session', 'Make a session from create_session the active one.', { sessionId: text }, ['sessionId']),
    define('clear_compressed_tools_cache', 'Forget every cached compressed tool description.'),
    define(
      'get_uncompressed_tools',
      `Tools whose descriptions are not compressed yet: 25 of them, or limit (at most 100). Shorten each, save them with cache_compressed_tools, and repeat until none are left.${coverage}`,
      { limit: count, outputFile: { ...text, description: 'Write them to this file instead.' } }
    ),
    define(
      'cache_compressed_tools',
      `Save compressed tool descriptions, at most 100: either descriptions, or inputFile, a JSON file with the same list. Then get_uncompressed_tools again.${coverage}`,
      {
        descriptions: {
          type: 'array',
          items: {
            type: 'object',
            properties: { ...ONE_TOOL, description: text },
            required: [...ITS_NAMES, 'description'],
          },
        },
        inputFile: text,
      }
    ),
    define(
      'invalidate_tool_cache',
      "Drop one tool's compressed description, so that it is compressed again. For one that lost something; stale ones are queued again by themselves.",
      ONE_TOOL,
      ITS_NAMES
    ),
    define('expand_tool', "Show a tool's original description in the active session.", ONE_TOOL, ITS_NAMES),
    define('collapse_tool', "Show a tool's compressed description again.", ONE_TOOL, ITS_NAMES),
    define(
      'compress_via_sampling',
      `Compress tool descriptions with this client's own model (MCP sampling) or the configured compressor: 25 of them, or limit (at most 100).${coverage}`,
      { limit: count }
    ),
    define('stats', 'Servers, compression coverage, cache and sessions, as JSON.', {
      serverName: text,
      detailLevel: { ...text, enum: ['summary', 'full'] },
    }),
    define(
      'read_output',
      'Read a stored output by its id: 10,000 characters from offset, or length of them, or all that follow.',
      { id: text, offset: count, length: count, all: flag },
      ['id']
    ),
    define(
      'find_output',
      'Find text in a stored output without reading all of it.',
      { id: text, query: text, caseSensitive: flag, maxMatches: count, contextChars: count },
      ['id', 'query']
    ),
    define(
      'run_script',
      'Run up to 20 tool calls in order, in one call. Arguments may take a value from an earlier step\'s output: {"$ref":"stepId#/json/pointer"}. A step may have want, where and limit, as in call_tool.',
      {
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: text, server: text, tool: text, arguments: { type: 'object' }, continueOnError: flag },
            required: ['id', 'server', 'tool'],
          },
        },
      },
      ['steps']
    ),
  ];
}
