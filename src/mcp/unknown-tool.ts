import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ToolCatalog } from './tool-catalog.js';

/**
 * Run a call and, if the backend refuses it because it has no such tool, add
 * the name that may have been meant. A model that guessed a name can then
 * correct itself without another search.
 */
export async function withNameHint(
  catalog: Pick<ToolCatalog, 'nameHint'>,
  serverName: string,
  toolName: string,
  call: () => Promise<CallToolResult>
): Promise<CallToolResult> {
  let result: CallToolResult;
  try {
    result = await call();
  } catch (error) {
    if (!(error instanceof McpError)) throw error;
    if (error.code !== ErrorCode.InvalidParams && error.code !== ErrorCode.MethodNotFound) throw error;
    const hint = await catalog.nameHint(serverName, toolName);
    throw hint ? new Error(`${error.message.replace(/\.$/, '')}. ${hint}`, { cause: error }) : error;
  }
  if (result.isError !== true) return result;
  const hint = await catalog.nameHint(serverName, toolName);
  return hint ? { ...result, content: [...result.content, { type: 'text', text: hint }] } : result;
}
