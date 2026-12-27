import type { LoggerOptions } from 'pino';

/**
 * An error as a log line can show it. pino turns an Error into `{}` under any
 * key but `err`, because its message is not enumerable, and the reason a
 * backend would not start is the one thing the log is read for. The stack is
 * kept for debug logs only: a backend that stays down is logged every retry.
 */
export function describeLoggedError(error: unknown, withStack = false): unknown {
  if (typeof error !== 'object' || error === null) return error;
  const { name, message, code, stack, cause } = error as Error & { code?: unknown };
  if (typeof message !== 'string') return error;
  return {
    name,
    message,
    ...(code !== undefined ? { code } : {}),
    ...(cause !== undefined ? { cause: describeLoggedError(cause) } : {}),
    ...(withStack && stack !== undefined ? { stack } : {}),
  };
}

/** The log both entry points write: readable lines, to stderr or to a file. */
export function loggerOptions(
  name: string,
  level: string,
  destination: string | number
): LoggerOptions {
  const withStack = level === 'debug' || level === 'trace';
  return {
    name,
    level,
    serializers: { error: (error: unknown) => describeLoggedError(error, withStack) },
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: false,
        translateTime: 'HH:MM:ss Z',
        ignore: 'pid,hostname',
        destination,
        mkdir: true,
      },
    },
  };
}
