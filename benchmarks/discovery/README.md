# Finding the right tool: a comparison

How well do different ways of searching a tool catalog find what a request
needs, and what do they cost the client in context? Every mode gets the same
frozen catalog and the same requests, and results are reported whatever they
say. Asked for in [issue #73](https://github.com/kdpa-llc/mcp-compression-proxy/issues/73).

```bash
npm run bench:discovery
npm run bench:discovery -- --json benchmarks/discovery/results.json   # keep the numbers
NEEDLE_PYTHON=/path/to/python npm run bench:discovery                  # with the local model
npm run bench:discovery -- --router <command> [args...]                # with another router
```

## Results

Measured on 27 December 2026 with five tools listed per request
([`results.json`](results.json) has every miss):

| | Every tool listed | BM25, names and descriptions | BM25 with result fields (default) |
| --- | --- | --- | --- |
| Right tool first | – | 21 / 44 | **31 / 44** |
| Needed tools found | 60 / 60 | 41 / 60 | **50 / 60** |
| Needed arguments readable | 107 / 107 | 79 / 107 | 88 / 107 |
| Needed result fields readable | 53 / 53 | 38 / 53 | 47 / 53 |
| Unsupported requests rejected | 0 / 16 | 8 / 16 | 8 / 16 |
| Supported requests rejected | 0 / 52 | 4 / 52 | 1 / 52 |
| Tools listed per request | 43 | 2.9 | 3.6 |
| Bytes read, schemas on demand | – | 822 | 995 |
| Bytes read, whole contracts | 32084 | 2155 | 2732 |
| Median time per search | – | 0.01 ms | 0.02 ms |

What came of it:

- **Search now reads the fields a tool returns**, when its server declares an
  `outputSchema`. A request often names what it wants back ("email address of a
  teammate") and the description does not.
- **`get_tool` and `mcp-cli info` now show `outputSchema`.** Before, not one of
  the 53 needed result fields could be read through them.
- **The discovery tools answer in JSON without indentation**, which took a
  third off the bytes read per request (1512 to 1005 when that was changed).

What it does badly:

- **An empty answer is no proof that nothing fits, nor a list that something
  does.** Requests with nothing in common with the catalog are mostly rejected
  (8 of 10). Those that only sound like it never are (0 of 6): "delete a GitHub
  repository" lists GitHub tools, none of which can.
- Paraphrases that share no word with a tool are still missed ("save text to
  disk", "remember a fact about a person").
- When a request needs two tools, one of them was missing in 5 of 8, with or
  without result fields.

## Not measured yet

- **SchemaRouter**, which the issue proposes to compare with, alone and beside
  BM25. The runner takes any router through `--router`; no adapter for it has
  been written or run here, so nothing is claimed about it.
- **The local model on this catalog.** `cactus-needle` 3.2.10 downloads its
  engine on first use, and that file is no longer published, so a new
  installation cannot start (checked on 27 December 2026).

## Method

[`catalog.json`](catalog.json) holds 43 tools of nine servers, paraphrased from
common MCP servers, and 68 requests:

| Kind | Requests | |
| --- | --- | --- |
| `task` | 30 | Say what to do, often without the tool's own words |
| `field` | 14 | Name the data wanted back |
| `several-tools` | 8 | Need two tools |
| `unsupported` | 10 | Nothing here can do it |
| `unsupported-near-miss` | 6 | Sound like a tool here, which cannot do it |

Each request names the tools it needs, and the arguments and result fields that
matter. A test holds the file to its hash: changing it means raising `version`
and measuring every mode again.

- **Found** means among the tools listed. **Rejected** means nothing was listed.
- **Readable** counts a field if the client can see it after opening the needed
  tools that were listed.
- **Schemas on demand** is what the proxy's `search_tools` really returns, then
  `get_tool` for each needed tool in it. **Whole contracts** is every listed
  tool with both schemas, as a router that hands over contracts would send them.
  Both are averages over all 68 requests.
- Which of the listed tools a model would pick is not measured.
- A mode with a signal that fails to answer stops the run, instead of passing
  for a poorer ranking.

Read the numbers with this in mind:

- The labels were written and committed before any mode was run on them, but by
  the same hand that maintains the proxy.
- Every tool here declares its result fields; few real servers do. One that does
  not is found a little less often once the others do: with each server in turn
  left without, its own tools came first for 19 requests instead of 21, and were
  found for 40 instead of 41.
- Some `field` requests use words close to the schemas'. On the 30 older `task`
  requests alone, result fields took the needed tools found from 23 to 25, and
  the right tool first from 17 to 18.
- Several ways of adding argument and result fields to the search were tried on
  these requests, so the figures flatter the one that was kept a little.
  Arguments on top of results found no more tools. Result fields do not count
  towards a tool's length, by which BM25 marks it down: that finds one tool
  fewer here than counting them, but a server with very large schemas keeps its
  place (50 of its tools found instead of 42, summed over the servers).

## Adding a router

A router is any program that reads and writes one JSON object per line; the
protocol is described in [`router-process.ts`](router-process.ts). It is given
names, descriptions and schemas and answers with a ranking. It is measured alone,
and as a second signal beside BM25 in the place the local model takes. It never
runs a tool: calls, exclusions and limits stay with the proxy.
