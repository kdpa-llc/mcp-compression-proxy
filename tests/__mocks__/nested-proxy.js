#!/usr/bin/env node

/**
 * The proxy as one of its own servers. Each start is noted in the file named
 * by its first argument, and after three it starts nothing any more: a proxy
 * that fails to notice must not fill the machine that tests it.
 */

import { appendFileSync, readFileSync } from 'fs';

const log = process.argv[2];
appendFileSync(log, 'started\n');
if (readFileSync(log, 'utf-8').split('\n').length > 4) process.exit(1);
process.argv.splice(2, 1);
await import('../../dist/index.js');
