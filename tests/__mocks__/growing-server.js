#!/usr/bin/env node

/**
 * Mock MCP server whose tools change while it runs: each call to `grow` adds
 * one and announces it.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const server = new McpServer({ name: 'growing-test-server', version: '1.0.0' });
let grown = 0;

const answer = (text) => async () => ({ content: [{ type: 'text', text }] });

server.registerTool('grow', { description: 'Add a tool' }, async () => {
  grown += 1;
  server.registerTool(`grown_${grown}`, { description: `Tool ${grown}` }, answer('new'));
  return { content: [{ type: 'text', text: `added grown_${grown}` }] };
});

await server.connect(new StdioServerTransport());
