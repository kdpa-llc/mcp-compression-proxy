#!/usr/bin/env node

/**
 * Mock MCP server that does not stop when its input ends, as servers with
 * work of their own do. Writes its process id to the file it is given; with
 * `deaf` as well it ignores SIGTERM. Its `wait` tool takes 700 ms.
 */

import { writeFileSync } from 'fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const [pidFile, deaf] = process.argv.slice(2);
if (deaf === 'deaf') process.on('SIGTERM', () => undefined);
setInterval(() => undefined, 1000);

const server = new McpServer({ name: 'stubborn-test-server', version: '1.0.0' });
server.registerTool('wait', { description: 'Take a while' }, async () => {
  await new Promise((resolve) => setTimeout(resolve, 700));
  return { content: [{ type: 'text', text: 'waited' }] };
});
await server.connect(new StdioServerTransport());
writeFileSync(pidFile, String(process.pid));
