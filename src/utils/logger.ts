import type { Logger, LoggerOptions } from 'pino';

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

/** How the lines of both logs look: readable, and dated, as one may hold weeks. */
export const LINE_FORMAT = {
  colorize: false,
  translateTime: 'yyyy-mm-dd HH:MM:ss Z',
  ignore: 'pid,hostname',
};

/**
 * What both entry points log. With a file descriptor, a worker thread formats
 * the lines and writes them to it; without one, pino has to be given a stream.
 */
export function loggerOptions(name: string, level: string, descriptor?: number): LoggerOptions {
  const withStack = level === 'debug' || level === 'trace';
  return {
    name,
    level,
    serializers: { error: (error: unknown) => describeLoggedError(error, withStack) },
    transport:
      descriptor === undefined
        ? undefined
        : { target: 'pino-pretty', options: { ...LINE_FORMAT, destination: descriptor } },
  };
}

/**
 * For work done on behalf of one client among many. What is worth an entry in
 * the log of a single client is routine in the daemon's: its info is debug.
 */
export function quieter(logger: Logger): Logger {
  const quiet = Object.create(logger) as Logger;
  quiet.info = logger.debug;
  return quiet;
}
