import { describe, it, expect, jest } from '@jest/globals';
import { McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { withNameHint } from '../../src/mcp/unknown-tool.js';

describe('withNameHint', () => {
  const nameHint = jest.fn(async (): Promise<string | undefined> => "Did you mean 'read'?");
  const run = (call: () => Promise<CallToolResult>) => withNameHint({ nameHint }, 'fs', 'raed', call);
  const text = (value: string) => ({ type: 'text' as const, text: value });

  it('adds the name to a refusal, returned or thrown', async () => {
    const refused = await run(async () => ({ isError: true, content: [text('Unknown tool')] }));
    expect(refused).toEqual({ isError: true, content: [text('Unknown tool'), text("Did you mean 'read'?")] });

    const thrown = new McpError(-32602, 'Tool raed not found.');
    await expect(run(() => Promise.reject(thrown))).rejects.toMatchObject({
      message: "MCP error -32602: Tool raed not found. Did you mean 'read'?",
      cause: thrown,
    });
  });

  it('leaves everything else as it is', async () => {
    nameHint.mockClear();
    const fine = { content: [text('done')] };
    expect(await run(async () => fine)).toBe(fine);
    for (const error of [new Error('down'), new McpError(-32001, 'Request timed out')]) {
      await expect(run(() => Promise.reject(error))).rejects.toBe(error);
    }
    expect(nameHint).not.toHaveBeenCalled();

    nameHint.mockResolvedValue(undefined);
    const failed = { isError: true, content: [text('no such file')] };
    expect(await run(async () => failed)).toBe(failed);
    const invalid = new McpError(-32602, 'path is required');
    await expect(run(() => Promise.reject(invalid))).rejects.toBe(invalid);
  });
});
