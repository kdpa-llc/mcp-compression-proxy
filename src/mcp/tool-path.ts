export interface ToolPath {
  server: string;
  tool: string;
}

/**
 * Every way to read `<server>/<tool>`, or `<server>__<tool>`. Some clients'
 * files name servers with a slash, like `github.com/owner/name`, so the
 * servers that exist decide where to split; the longest name comes first.
 */
export function toolPaths(path: string, servers: string[], separator = '/'): ToolPath[] {
  const known = servers
    .filter((name) => path.startsWith(`${name}${separator}`))
    .sort((left, right) => right.length - left.length);
  return (known.length > 0 ? known : [path.split(separator, 1)[0]]).map((server) => ({
    server,
    tool: path.slice(server.length + separator.length),
  }));
}

/** The likeliest of them, for callers that cannot look which tool exists. */
export function splitToolPath(path: string, servers: string[]): ToolPath {
  return toolPaths(path, servers)[0];
}
