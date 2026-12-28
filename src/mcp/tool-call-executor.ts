import {
  CallToolResultSchema,
  ErrorCode,
  McpError,
  type CallToolResult,
  type Progress,
} from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from 'pino';
import { matchesIgnorePattern } from '../config/loader.js';
import { CallCancelledError, type AuthFailureConfirmer } from './client-manager.js';
import type { BackendAccess } from './backend-access.js';
import { LONGEST_TIMEOUT_MS } from '../utils/settled-within.js';

/**
 * How long a call may go without a result or a progress report when nothing
 * configures it. Longer than most clients wait: a client that gives up first
 * cancels the call, and one that is willing to wait should not be cut off by
 * the proxy in between.
 */
export const DEFAULT_CALL_TIMEOUT_SECONDS = 300;

/** What the caller of a tool knows about waiting for it. */
export interface CallOptions {
  /** Aborted when whoever asked for the call stops waiting; the backend is told. */
  signal?: AbortSignal;
  /** Receives the backend's progress reports. */
  onProgress?: (progress: Progress) => void;
  /** Overrides the configured callTimeout, in seconds; 0 means no limit. */
  timeoutSeconds?: number;
}

/** Raised for a call to a tool matched by `excludeTools`. */
export class ToolExcludedError extends Error {
  constructor(serverName: string, toolName: string) {
    super(`Tool '${serverName}__${toolName}' is excluded by the excludeTools configuration`);
    this.name = 'ToolExcludedError';
  }
}

/** Internal signal: keep the original auth result when replay permission ends. */
class RetryAuthorizationRevokedError extends Error {}

type AttemptResult =
  | { result: CallToolResult; authFailure: boolean }
  | { error: unknown; authFailure: boolean };

function searchableText(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`;
  }
  if (typeof value === 'string') {
    return value;
  }

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function isCallToolResult(value: unknown): value is CallToolResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { content?: unknown }).content)
  );
}

export function matchesAuthenticationFailure(
  value: unknown,
  patterns: string[]
): boolean {
  if (patterns.length === 0) return false;

  const text = searchableText(value).toLowerCase();
  return patterns.some((pattern) => {
    const normalized = pattern.trim().toLowerCase();
    return normalized.length > 0 && text.includes(normalized);
  });
}

/**
 * A successful result shorter than this that matches an auth pattern is
 * treated as an auth failure outright: error bodies are short. Longer ones
 * may be content that merely quotes the pattern, and get a second opinion
 * when one is configured.
 */
export const AUTH_CONFIRM_MIN_CHARS = 2000;

function resultText(result: CallToolResult): string {
  return result.content
    .flatMap((item) => (item.type === 'text' && typeof item.text === 'string' ? [item.text] : []))
    .join('\n');
}

/**
 * Whether a pattern match on a tool result is a real auth failure. Fails
 * safe: without a confirmer, for error results, for short results, and when
 * the confirmer itself fails, the match stands, as it always did.
 */
async function confirmAuthFailure(
  result: CallToolResult,
  confirmer: AuthFailureConfirmer | undefined
): Promise<boolean> {
  if (!confirmer || result.isError === true) return true;
  const text = resultText(result);
  if (text.length < AUTH_CONFIRM_MIN_CHARS) return true;
  try {
    return await confirmer(text);
  } catch {
    return true;
  }
}

function isRetrySafe(
  serverName: string,
  toolName: string,
  patterns: string[]
): boolean {
  return (
    matchesIgnorePattern(toolName, patterns) ||
    matchesIgnorePattern(`${serverName}__${toolName}`, patterns)
  );
}

/** Backends that may know how long their client is willing to wait. */
export interface CallBackends extends BackendAccess {
  /**
   * This client's `callTimeout` for a server, in seconds; 0 means no limit.
   * Undefined, or absent, leaves the default to the caller.
   */
  getCallTimeout?(serverName: string): number | undefined;
}

function callTimeoutMs(manager: CallBackends, serverName: string, options: CallOptions): number {
  const seconds =
    options.timeoutSeconds ?? manager.getCallTimeout?.(serverName) ?? DEFAULT_CALL_TIMEOUT_SECONDS;
  return seconds > 0 ? Math.min(seconds * 1000, LONGEST_TIMEOUT_MS) : LONGEST_TIMEOUT_MS;
}

/**
 * Replaces the SDK's bare "Request timed out" with what to do about it. A
 * backend can report the same code for a limit of its own; only the SDK's
 * error carries the limit set here.
 */
function describeTimeout(error: unknown, serverName: string, toolName: string, timeoutMs: number): unknown {
  if (!(error instanceof McpError) || error.code !== ErrorCode.RequestTimeout) return error;
  if ((error.data as { timeout?: unknown } | undefined)?.timeout !== timeoutMs) return error;
  return new Error(
    `Tool '${serverName}__${toolName}' sent no result or progress for ${timeoutMs / 1000}s and was cancelled. ` +
      'It may still have taken effect. Raise callTimeout in servers.json if it needs longer.'
  );
}

async function attemptToolCall(
  manager: CallBackends,
  logger: Logger,
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
  authErrorPatterns: string[],
  options: CallOptions,
  retry = false
): Promise<AttemptResult> {
  let authFailure = false;
  const { signal } = options;

  try {
    const result = await manager.withClient(
      serverName,
      async ({ client, invalidate, markFailure }) => {
        // It runs again in a new session when the server had forgotten the last.
        authFailure = false;
        // Acquiring a client (including auth recovery) can outlive a config
        // change. Recheck every attempt immediately before backend I/O.
        if (manager.isToolExcluded(serverName, toolName)) {
          throw new ToolExcludedError(serverName, toolName);
        }
        if (
          retry &&
          !isRetrySafe(serverName, toolName, manager.getAuthRecoveryPolicy(serverName).authRetryTools)
        ) {
          throw new RetryAuthorizationRevokedError();
        }
        if (signal?.aborted) throw new CallCancelledError();

        const timeout = callTimeoutMs(manager, serverName, options);
        // The SDK keeps listening after a request is done, and would cancel
        // it at the backend when a caller's longer-lived signal aborts.
        const attempt = new AbortController();
        const cancel = () => attempt.abort(signal?.reason);
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          const rawResult = await client.callTool(
            {
              name: toolName,
              arguments: args,
            },
            CallToolResultSchema,
            {
              signal: attempt.signal,
              timeout,
              // Asking for progress is also what lets a report extend the
              // limit, so it is asked for even when no one is listening.
              onprogress: (progress) => options.onProgress?.(progress),
              resetTimeoutOnProgress: true,
            }
          );
          if (!isCallToolResult(rawResult)) {
            throw new Error('Task-based MCP tool results are not supported by the proxy');
          }
          const callResult = rawResult;
          const patternMatched = matchesAuthenticationFailure(callResult, authErrorPatterns);
          if (
            patternMatched &&
            (await confirmAuthFailure(callResult, manager.getAuthFailureConfirmer()))
          ) {
            authFailure = true;
            invalidate('auth-error');
          } else if (patternMatched) {
            logger.info(
              { server: serverName, tool: toolName },
              'Auth error pattern appeared inside tool content; the model judged it not an authentication failure'
            );
          } else if (callResult.isError === true) {
            markFailure(`Tool '${toolName}' reported an error`);
          }
          return callResult;
        } catch (error) {
          if (signal?.aborted) throw new CallCancelledError();
          if (matchesAuthenticationFailure(error, authErrorPatterns)) {
            authFailure = true;
            invalidate('auth-error');
          }
          throw describeTimeout(error, serverName, toolName, timeout);
        } finally {
          signal?.removeEventListener('abort', cancel);
        }
      }
    );

    return { result, authFailure };
  } catch (error) {
    return { error, authFailure };
  }
}

/**
 * Execute a backend tool call and recover once from configured authentication
 * failures. Every auth failure invalidates the exact connection generation.
 * Automatic replay is restricted to explicitly configured read-only tools.
 */
export async function callToolWithAuthRecovery(
  manager: CallBackends,
  logger: Logger,
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
  options: CallOptions = {}
): Promise<CallToolResult> {
  if (manager.isToolExcluded(serverName, toolName)) {
    throw new ToolExcludedError(serverName, toolName);
  }

  const policy = manager.getAuthRecoveryPolicy(serverName);
  const retrySafe = isRetrySafe(
    serverName,
    toolName,
    policy.authRetryTools
  );

  const first = await attemptToolCall(
    manager,
    logger,
    serverName,
    toolName,
    args,
    policy.authErrorPatterns,
    options
  );

  if (
    !first.authFailure ||
    !retrySafe ||
    !isRetrySafe(serverName, toolName, manager.getAuthRecoveryPolicy(serverName).authRetryTools)
  ) {
    if (first.authFailure) {
      logger.warn(
        { server: serverName, tool: toolName },
        'Authentication failure invalidated the MCP connection; tool was not replayed'
      );
    }
    if ('error' in first) throw first.error;
    return first.result;
  }

  logger.warn(
    { server: serverName, tool: toolName },
    'Retrying read-only MCP tool after authentication recovery'
  );

  const second = await attemptToolCall(
    manager,
    logger,
    serverName,
    toolName,
    args,
    policy.authErrorPatterns,
    options,
    true
  );

  if ('error' in second) {
    if (second.error instanceof RetryAuthorizationRevokedError) {
      if ('error' in first) throw first.error;
      return first.result;
    }
    throw second.error;
  }
  return second.result;
}
