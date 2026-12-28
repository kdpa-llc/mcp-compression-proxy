# CLAUDE.md

Guidance for Claude Code and other coding agents working in this repository.

## What this is

An MCP server that aggregates tools from several backend MCP servers behind
one connection, and compresses their descriptions to cut context use.

Two binaries ship:

- `mcp-compression-proxy` (`src/index.ts`) — the MCP server itself
- `mcp-cli` (`src/cli/`) — progressive tool discovery backed by a daemon that
  holds warm connections to the backends

The MCP server's handlers live in `src/proxy/session.ts` (`ProxySession`),
built from one client's view (`src/proxy/client-view.ts`: its config, backends
and tool catalog) and shared services; `src/index.ts` only wires a session to
stdio, or attaches to the daemon with `backendMode: "daemon"`. The daemon
(`src/cli/daemon.ts`) hosts one session per attached proxy
(`src/daemon/session-host.ts`) and answers mcp-cli from the view of the shell
each request came from (`src/daemon/cli-requests.ts`). On the client's side
`src/daemon/connector.ts` finds a session, and another one when the daemon goes
away, and `src/daemon/relay.ts` passes the messages on. Backend connections are
pooled in `src/mcp/backend-pool.ts`, keyed by what a backend runs rather than
its name, over `src/mcp/client-manager.ts`; the shared, exclusion-filtered tool
list is `src/mcp/tool-catalog.ts`; compression state,
output shaping (`--want`/`--where`), call suggestions and the compression
audit in `src/services/`; ranked search and usage learning in `src/search/`;
the optional local model (Cactus Needle 3 through `python/needle_bridge.py`)
in `src/models/`; the native proxy's discovery tools in `src/native/`; config
loading and `${VAR}` expansion in `src/config/`.

## Commands

```bash
npm run build          # tsc
npm test               # full suite (builds first via pretest)
npm run test:unit      # unit only
npm run test:coverage  # global coverage floors
npm run test:coverage:patch -- --base origin/main --head HEAD # exact committed patch gate
npm run bench:discovery # compare ways of finding a tool, on a frozen catalog
npm run bench:context  # what the tool list and stored answers cost an agent, on frozen catalogs
npm run lint           # eslint, must be 0 problems
npm run typecheck      # tsc --noEmit
npm run sync-version   # align src/version.ts with package.json
```

`pretest` builds before testing on purpose: three integration suites spawn
`dist/index.js` and `dist/cli/index.js` as real subprocesses, so a stale or
missing build fails them with `MODULE_NOT_FOUND`.

## Testing

| Location | Covers |
|---|---|
| `tests/unit/` | modules in isolation |
| `tests/integration/` | spawns the built binaries over stdio |
| `tests/e2e/` | full workflows against mocked clients |
| `tests/e2e-real/` | real Ollama, and real Needle when `NEEDLE_PYTHON` is set; excluded from the default run |

`src/index.ts`, `src/cli/index.ts` and `src/cli/daemon.ts` are excluded from
coverage — they need a real process, and are covered by the subprocess
suites instead.

Before handing off a PR, follow CONTRIBUTING.md's required patch coverage procedure.
Global coverage and a successful Codecov upload do not prove the changed lines or
branch arms are covered. Include the exact head/base, patch JSON evidence and any
uncovered outcomes in the handoff; keep real model tests outside this default suite.

### Rules learned from real failures here

**Do not assert an LLM's exact wording.** `tests/e2e-real` talks to a 1B
model; asserting its phrasing contained specific keywords blocked a
docs-only PR. Assert the round-trip produced a substantive answer, and log
the rest.

**Never leave a timer or listener holding the event loop.** Housekeeping
should never be the reason a process cannot exit — `unref()` intervals, clear
timeouts in a `finally`, and remove signal listeners on close. The suite runs
with no open-handle warning and no `--forceExit`; keep it that way, because
`--forceExit` would only hide a real production leak.

**Treat the local model as advisory.** Needle 3 picked wrong tools while
reporting 0.95-1.0 confidence, and misread both auth-error test cases. Its
output may rank, propose or extract, labelled as such; it must never be the
only gate on an action. `suggest --run` also requires `readOnlyHint`,
grounded arguments and a single call. Tests use
`tests/__mocks__/fake-model-bridge.js`, never real weights.

**Measure ranking changes, do not guess.** `benchmarks/discovery/catalog.json`
holds labelled requests; `npm run bench:discovery` measures every mode on them,
`tool-search.test.ts` and `discovery-benchmark.test.ts` pin floors for lexical
search and `e2e-real/needle-model.test.ts` logs the numbers with the model. The
catalog is frozen: a test holds it to its hash, and `results.json` keeps the
misses as well as the hits. After a ranking change, run it with
`--json benchmarks/discovery/results.json` and update its README. Two
tuning mistakes it caught: equal-weight fusion with Needle cost top-one
accuracy, and centering embeddings on the mean of a two-item list inverts
their scores (so `centerFor` needs at least 8 vectors).

**Green CI does not mean a release will work.** Nothing here exercises
semantic-release's note generation, so release-path breakage passes every
check. See below.

## The release path

semantic-release publishes from `main` over OIDC trusted publishing — no
stored npm token. Conventional commit types decide the version: `feat` minor,
`fix`/`perf`/`docs` patch, `chore`/`ci`/`test`/`style` no release.

Three constraints that are load-bearing and not obvious:

- **`conventional-changelog-conventionalcommits` is pinned to `^9`.** Preset
  10 needs `conventional-changelog-writer@9`+, but
  `@semantic-release/release-notes-generator` pins writer `^8`, and
  semantic-release resolves the preset *by name* at runtime. A hoisted preset
  10 makes `generateNotes` fail with `Missing helper` — which broke the first
  1.0.0 release *after* `npm publish` had already succeeded. Dependabot is
  told to skip that major.
- **`release.yml` pins Node 24 and gates on npm >= 11.5.1.** Trusted
  publishing needs that npm floor, and Node 22 still ships npm 10 — on which
  the OIDC exchange fails and semantic-release quietly falls back to token
  auth.
- **Release assets are `CHANGELOG.md` only.** A `dist/**` glob uploads every
  file flattened to its basename, so `dist/index.js` and `dist/cli/index.js`
  collide and the release is left as a draft.

Do not bump versions or edit `CHANGELOG.md` by hand. `src/version.ts` is
synced automatically; `tests/unit/version.test.ts` fails CI if it drifts.

## Conventions

- **`npm` is pinned to 11 in CI.** Node 22 bundles npm 10 and Node 24 bundles
  npm 11, and they resolve lockfiles differently. After changing
  dependencies, run `npm install` and commit the lockfile — a desync npm 11
  installs silently makes npm 10 fail with `EUSAGE`.
- **Backend servers inherit the proxy's full environment by default.** The
  stdio transport only passes a six-variable safe list on its own, so
  anything else the user exported never reaches the child. `inheritEnv`
  narrows it per server.
- **Anything per client goes through the view, never process state.** A
  daemon serves many clients from one process: config comes from
  `view.config()` (read from the client's directory and environment), backends
  from `view.backends`, relative paths resolve against `view.cwd`, and cache
  display settings are passed as a `DisplayPolicy`. `process.cwd()`,
  `process.env` or `loadJSONServersCached()` inside a session is a bug.
- **The daemon is nobody's child.** Hosts clean up after a client by walking from
  parent to child, and a daemon found that way takes every other client's tools
  with it. Start it only through `launchDaemon`, which has a shell start it and
  exit. Clients that lose a daemon all start one at the same moment, so change
  its PID file only through `claimPidFile` and `removeDaemonFiles`.
- **A client outlives its daemon.** MCP clients do not restart a server that
  exits, so the connector stays and moves to the next daemon. Whatever a session
  comes to know must reach the one after it: `Relay` replays what the client had
  said, `Resume` carries the rest. Only what runs nothing (`REPEATABLE`) is asked
  again; a tool call never is. A client that waits for nothing starts no daemon,
  or `daemon stop` would be undone at once. After an upgrade the next daemon is of
  a later release than the client, and serves it all the same: what the two say to
  each other (`src/daemon/protocol.ts`) may only change with `ATTACH_PROTOCOL`.
- **A client of the daemon loads only what passes messages on.** Each one keeps a
  process like that running, so `src/index.ts` imports whatever runs backends -
  the SDK, the loader and its validator, the session - with `import()`, once it
  has to. `start-cost.test.ts` lists what a static import may bring in.
- **The daemon's log is read weeks later.** What happens for every client is
  debug there: give code that serves one client a `quieter` logger. At info a
  client gets one entry when it comes and one when it goes, which
  `daemon-log.test.ts` counts. `logFile` (`src/daemon/log-file.ts`) writes in this
  process, so that the last entry of a killed daemon is on disk, and keeps two
  small files. Only the daemon that holds the PID file may write to them.
- **A backend's identity is what it runs, not its name.** `backendSpec`
  hashes command, args, cwd, environment (less `VOLATILE_ENV`), URL, headers
  and lifecycle settings; anything that changes a backend's behaviour must be
  in that hash, or two clients will share a backend they should not.
- **A proxy must not start itself.** `servers.json` may list the proxy, and each
  one would start the next. Spawned servers are told which files configured the
  proxies above them, and where another program such as an agent came in between
  (`src/config/config-chain.ts`). `refuseOwnProxy` turns away a proxy whose files
  were all read directly above, and anyone once it keeps repeating, before any
  server starts. Test it only through `tests/__mocks__/nested-proxy.js`, which
  stops after three.
- **A server's name may hold the separator.** Other clients' files have names like
  `github.com/owner/name` and `my__server`, and tools may contain `__` and `/`
  too. Read `<server>/<tool>` and `<server>__<tool>` with `ToolCatalog.locate`,
  which knows the servers, not with `split`; compressions are kept by `cacheKey`.
- **Every backend call goes through `callToolWithAuthRecovery`.** It refuses
  `excludeTools` matches; a call path that bypasses it would let a hidden
  tool run again. List tools through `ToolCatalog`, which follows
  `tools/list` cursors; a bare `client.listTools()` reads only page one.
- **No server may hold up another.** Connections start in the background
  (`MCPClientManager.install`); only work on a server waits for it. Code that
  asks every server needs a limit per server, like `ToolCatalog.list()`, and
  should name the ones it left out (`ToolCatalog.unavailable()`).
- **Tell a client about changed tools only when what it lists differs.** Listing
  again rebuilds the client's cached prompt, so `ProxySession` compares first
  and ignores compression state and servers that are merely out of reach.
- **A tool result is reduced to text only by `src/services/result-content.ts`.**
  Picking out `type: 'text'` items by hand silently drops embedded files,
  images and structured content. Shape or store a `TextResult` with
  `shapeCallResult` and `captureCallResult` (`src/services/shaped-call.ts`),
  which keep its data apart from the text around it.
- **What stands in for an answer says how to get the rest**, in `content` and in
  `structuredContent`: a client shows its model only one of them. A stored
  output is given by `storedOutput` (its beginning, its size, the next call),
  written for the `OutputReader` of whoever reads it. An id alone is a dead end.
- **The proxy's own tool definitions are in every session.** One says only what
  a model needs to use it: `npm run bench:context` measures the lists, and
  `context-benchmark.test.ts` holds them to ceilings. A tool an exposure does
  not list stays within reach through `call_tool`, as a tool of the server
  `mcp-compression-proxy` (`OwnTools`).
- **An error from a connection or a config file may quote a credential.**
  `connectionError` (`src/utils/connection-error.ts`) and `describeJsonError`
  clean those at the source; do not log or attach the original as `cause`. The
  former also adds the reason that `fetch` keeps below its "fetch failed".
- **Write files that proxies share with `replacePrivateFile`.** Another process
  may be reading, and a full disk leaves a file written in place cut short.
- **Log a thrown value as `error`.** `loggerOptions` (`src/utils/logger.ts`)
  serializes that key; a bare pino logger prints an `Error` there as `{}`.
- **Pass `CallOptions` down every call path.** It carries the caller's
  `AbortSignal`, progress and time limit; a path that drops it leaves the
  backend working for a client that has gone. A `CallCancelledError` is not a
  backend failure and must not be recorded or retried as one.
- **A client gives us four seconds to stop.** The SDK's closes our input, sends
  SIGTERM after two seconds and SIGKILL after four; a backend still running
  then is left behind. `MCPClientManager.hurry` skips the usual grace period.
- **A client may close its input right after its last request** and still read the
  answers (`mcp-compression-proxy < requests`). End a session through
  `ProxySession.answered`, and exit through `flushedWithin`, or a slow reader gets
  half an answer. A connector tells the daemon with `INPUT_ENDED` and keeps its
  socket open: a socket that closes means the client is gone, and cancels.
- **Never run a call whose arguments may be missing.** A quiet pipe is not an empty
  one: see `takeCallPayload`.
- **The SDK's stdio transports stop at 10 MB unless told otherwise**, and close
  without a word. Pass `MAX_MESSAGE_BYTES`, and mind their `onclose`.
- **Clamp every configured time to `LONGEST_TIMEOUT_MS`.** `setTimeout` fires at
  once for anything longer.
- **Decode sockets with `LineSplitter`, not `chunk.toString()`.** A character
  cut by a chunk boundary turns into U+FFFD.
- **Cut text that an agent or a model reads with `wholeCut` or `beginning`**
  (`src/utils/whole-cut.ts`). An emoji takes two code units, and an API may refuse
  the whole conversation that holds half of one.
- **`skills/mcp-cli/` is shipped and user-facing.** It must match the real
  CLI: a renamed command or flag is a broken skill. `mcp-cli install-skill`
  copies it; `describe` is the no-API-key path for compressing and rewriting
  descriptions (`src/services/description-rewrite.ts`). Rewrites change
  description text only, never tool names or schema types.
- **Modules under test cannot use `import.meta`.** Jest runs them as CommonJS.
  Paths relative to the package (the bundled Needle bridge) are resolved in
  the entry points (`src/index.ts`, `src/cli/daemon.ts`) and passed in.
- **Needle telemetry is forced off** in both the bridge script and the
  environment the bridge is spawned with; the README promises nothing leaves
  the machine.
