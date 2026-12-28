# Tests

```bash
npm test                       # everything below but e2e-real; builds first
npm run test:unit              # tests/unit
npm run test:integration       # tests/integration
npm run test:e2e               # tests/e2e
npm run test:e2e:real-llm      # tests/e2e-real, needs Ollama; docker:e2e brings its own
npm run test:watch
npm run test:coverage

npx jest tests/unit/compression-cache.test.ts
npx jest -t 'part of a test name'
npx jest --shard=1/3           # a third of it; run the parts side by side to save time
```

Before a pull request, run the patch coverage gate that
[CONTRIBUTING.md](../CONTRIBUTING.md#required-patch-coverage) describes: every
changed line and branch has to be covered, not only 80% of everything.

## Where a test goes

| Directory | What it holds |
| --- | --- |
| `unit/` | One module at a time, named like the module or like what it is about. Many run a real `Server`, `Client`, socket or child process: what counts is that one module is in question |
| `integration/` | The built programs, `dist/index.js` and `dist/cli/index.js`, as real processes over stdio and sockets, and flows through several modules |
| `e2e/` | Whole workflows against mocked MCP clients |
| `e2e-real/` | A real Ollama and, when `NEEDLE_PYTHON` names an interpreter with `cactus-needle`, the real Needle 3 model. Never part of `npm test`; see [its README](e2e-real/README.md) |

`src/index.ts`, `src/cli/index.ts` and `src/cli/daemon.ts` need a process of
their own, so they are left out of the coverage figures and tested through
`integration/`. Those suites run what was built: `npm test` builds first, but
`npx jest` does not, and after a change to `src/` it tests the old program.

Two suites hold numbers rather than behaviour: `unit/discovery-benchmark.test.ts`
keeps search from getting worse and `unit/context-benchmark.test.ts` keeps the
proxy's own tools from growing. [`benchmarks/`](../benchmarks) says what is
measured, and how to record a change.

## Stand-ins

Look here before writing another one.

| In `__mocks__/` | What it stands for |
| --- | --- |
| `single-tool-server.js` | The smallest real MCP server |
| `multi-tool-server.js` | A server with any number of tools, which paginates, has annotations, echoes JSON and can answer late |
| `growing-server.js` | A server that gains a tool per call and announces it |
| `stubborn-server.js` | A server that does not stop when its input ends, or not even when told to |
| `nested-proxy.js` | The proxy as one of its own servers. The only way to test that: it stops after three |
| `own-client.js` | A client in a process of its own, to be killed |
| `fake-model-bridge.js` | `python/needle_bridge.py`, without Python or model weights |
| `fake-router.js` | A tool router for the discovery benchmark |
| `mcp-mocks.ts` | MCP clients and a logger without any process |

| In `helpers/` | What it does |
| --- | --- |
| `fake-backends.ts` | Backends in memory, for a `ProxySession` |
| `daemon-fixture.ts`, `daemon-profile.ts` | A daemon's pool, services and directories |
| `stream-transport.ts` | MCP over any pair of streams |
| `pipe-requests.ts` | What the built proxy answers to requests piped in at once |
| `process-tree.ts` | A process and all below it |
| `test-process-env.ts` | An environment for child processes that keeps them out of the real home directory. Always use it |

## Rules

- **Test what a user or an agent notices**, not how the code goes about it.
- **See it fail.** A test that passes without the fix proves nothing. Take the
  fix out, watch the test fail for the right reason, and put it back.
- **Wait for a condition, not for a time**, and give every wait an end. A test
  that hangs says nothing about what went wrong.
- **Leave nothing behind**: no process, no open handle, no file outside a
  temporary directory. The suite runs without `--forceExit`.
- **Never assert the exact words of a model.** Assert that a useful answer came
  back, and log the rest.
- **Do not count on the order of files or the precision of their times.** Set
  the times with `utimesSync` where the order matters.
