#!/usr/bin/env node

/**
 * A tool router for the protocol of benchmarks/discovery/router-process.ts.
 * It answers with the tools that have a result field named in the query, taking
 * "everybody" for "users", and misbehaves when a query says so: "fail",
 * "garble", "stop" or "hang".
 */

import { createInterface } from 'readline';

let tools = [];
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'load') {
    tools = params.tools;
    send({ id, result: { name: 'Fake router' } });
    return;
  }
  const { query, k } = params;
  if (query === 'fail') send({ id, error: 'no such query' });
  else if (query === 'garble') process.stdout.write('\nTraceback: oops\n');
  else if (query === 'stop') process.exit(3);
  else if (query !== 'hang') {
    const words = query.replace('everybody', 'users').split(' ');
    const found = tools.filter((tool) => {
      const text = JSON.stringify(tool.outputSchema);
      return words.some((word) => text.includes(`"${word}"`));
    });
    send({
      id,
      result: { tools: found.slice(0, k).map(({ server, name }, i) => ({ server, tool: name, score: 1 / (i + 1) })) },
    });
  }
});
