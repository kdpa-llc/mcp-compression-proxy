import { spawn } from 'child_process';
import { join } from 'path';

type Answer = { id: number; result: Record<string, unknown> };

/**
 * What the built proxy answers to a script that sends all of its requests at
 * once and closes its end, as `mcp-compression-proxy < requests` does.
 */
export function pipeRequests(
  env: NodeJS.ProcessEnv,
  cwd: string,
  requests: Array<{ method: string; params?: Record<string, unknown> }>
): Promise<Answer[]> {
  const clientInfo = { name: 'script', version: '1' };
  const messages = [
    { id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo } },
    { method: 'notifications/initialized' },
    ...requests.map((request, index) => ({ id: index + 1, ...request })),
  ];
  return new Promise((resolve, reject) => {
    const proxy = spawn(process.execPath, [join(process.cwd(), 'dist/index.js')], { cwd, env, timeout: 20_000 });
    let output = '';
    proxy.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    proxy.stderr.resume();
    proxy.once('error', reject);
    proxy.once('close', () => resolve(output.trim().split('\n').map((line) => JSON.parse(line) as Answer)));
    proxy.stdin.end(messages.map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''));
  });
}
