import { SERVER_NAME, VERSION } from '../version.js';

const USAGE = `
${SERVER_NAME} ${VERSION} - one MCP server in front of all your others

An MCP client starts this program and talks to it over stdin and stdout; add
it to the client's configuration rather than running it by hand:

  { "mcpServers": { "${SERVER_NAME}": { "command": "${SERVER_NAME}" } } }

Your other servers go into ./servers.json or
~/.mcp-compression-proxy/servers.json. \`mcp-cli doctor\` checks them.

Options:
  --config <path>      Path to user servers.json (env: MCP_PROXY_CONFIG)
  --daemon-dir <path>  State directory (env: MCP_DAEMON_BASE_DIR)
  --clear-cache        Forget all saved descriptions, then exit
  --version, -v        Show the version
  --help, -h           Show this help
`.trim();

/** `--version`, as either program understands it. */
export function asksForVersion(argument: string | undefined): boolean {
  return argument === '--version' || argument === '-v' || argument === '-V';
}

export function asksForHelp(argument: string | undefined): boolean {
  return argument === '--help' || argument === '-h';
}

/** What to print instead of starting the proxy; undefined when it should start. */
export function answerInsteadOfStarting(args: string[]): string | undefined {
  if (args.some(asksForHelp)) return USAGE;
  if (args.some(asksForVersion)) return VERSION;
  return undefined;
}

/**
 * The options we do not know, without their values, which may be secret. A
 * mistyped `--config` would otherwise go unnoticed while another file is read.
 */
export function unknownOptions(args: string[]): string[] {
  return args
    .filter((argument) => argument.startsWith('-') && argument !== '--clear-cache')
    .map((argument) => argument.split('=')[0]);
}
