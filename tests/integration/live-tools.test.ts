import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { testProcessEnv } from '../helpers/test-process-env.js';

const mock = (name: string) => ({
  command: process.execPath,
  args: [join(process.cwd(), 'tests/__mocks__', name)],
});

describe('tools that change while a client is connected', () => {
  let home: string;
  let client: Client;
  let changed: () => Promise<void>;

  const configure = (mcpServers: unknown[]) =>
    writeFileSync(
      join(home, '.mcp-compression-proxy', 'servers.json'),
      JSON.stringify({ mcpServers })
    );
  const names = async () =>
    (await client.listTools()).tools
      .map((tool) => tool.name)
      .filter((name) => !name.startsWith('mcp-compression-proxy__'));

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'mcp-live-tools-'));
    mkdirSync(join(home, '.mcp-compression-proxy'));
    configure([
      { name: 'growing', ...mock('growing-server.js') },
      // Connects to nothing and says nothing: it must not hold up the other.
      { name: 'hung', command: process.execPath, args: ['-e', 'process.stdin.resume()'], timeout: 1 },
    ]);
    client = new Client({ name: 'live-tools-test', version: '1.0.0' });
    let notify: (() => void) | undefined;
    changed = () =>
      new Promise((resolve) => {
        notify = resolve;
      });
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => notify?.());
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(process.cwd(), 'dist/index.js')],
        env: { ...(testProcessEnv(home) as Record<string, string>), LOG_LEVEL: 'error' },
      })
    );
  }, 20000);

  afterAll(async () => {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('tells the client, whether a server or servers.json changed them', async () => {
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true);
    expect(await names()).toEqual(['growing__grow']);

    let told = changed();
    await client.callTool({ name: 'growing__grow', arguments: {} });
    await told;
    expect(await names()).toEqual(['growing__grow', 'growing__grown_1']);
    const called = await client.callTool({ name: 'growing__grown_1', arguments: {} });
    expect(called.content).toEqual([{ type: 'text', text: 'new' }]);

    told = changed();
    configure([{ name: 'single', ...mock('single-tool-server.js') }]);
    await told;
    expect((await names()).every((name) => name.startsWith('single__'))).toBe(true);
  }, 30000);
});
