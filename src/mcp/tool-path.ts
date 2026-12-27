/**
 * Split `<server>/<tool>`. Some clients' files name servers with a slash,
 * like `github.com/owner/name`, so a server that exists decides where.
 */
export function splitToolPath(path: string, servers: string[]): { server: string; tool: string } {
  const [known] = servers
    .filter((name) => path.startsWith(`${name}/`))
    .sort((left, right) => right.length - left.length);
  const server = known ?? path.split('/', 1)[0];
  return { server, tool: path.slice(server.length + 1) };
}
