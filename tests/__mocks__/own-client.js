#!/usr/bin/env node

/**
 * An MCP client in a process of its own, for tests that kill one. Runs the
 * server that its arguments name, says when it has listed its tools, and stays.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [command, ...args] = process.argv.slice(2);
const client = new Client({ name: 'own-client', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command, args, env: process.env }));
await client.listTools();
console.log('ready');
setInterval(() => undefined, 60_000);
