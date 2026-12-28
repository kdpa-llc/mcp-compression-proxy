# What the proxy costs an agent in context

The proxy exists to save an agent's context, so what it adds itself has to be
counted: the definitions of its own tools, which are in every session, and what
it takes to get at an answer it stored instead of returning.

```bash
npm run bench:context
```

It prints the tool list a client is given for a few frozen catalogs, without the
proxy and in each `toolExposure`, and what it takes to read answers over the
payload threshold to their end. Everything is asked of a real `ProxySession`
over backends held in memory, and nothing depends on the machine or the time:
the same code prints the same numbers. `tests/unit/context-benchmark.test.ts`
holds them to ceilings, so the cost cannot creep back unnoticed.

Characters are those of the JSON a model is given: name, description and input
schema of each tool, and the text or the structured content of an answer.
Tokens are estimated at four characters each, which is good enough to compare
by and not to bill by.

## The tool list

Characters, and in brackets the tools listed. Before is 1.6.1.

| Catalog | Without the proxy | `full`, before | `full` | `lazy`, before | `lazy` | `auto` (new) |
| --- | --- | --- | --- | --- | --- | --- |
| The proxy's own tools alone | – | 8,398 (17) | 5,937 (17) | 4,959 (9) | 1,565 (3) | 923 (1) |
| small: 5 tools, 3 pinned | 2,861 (5) | 11,319 (22) | 8,858 (22) | 7,084 (12) | 3,690 (6) | 3,823 (6), every tool |
| several: 20 tools, 1 pinned | 6,538 (20) | 15,144 (37) | 12,683 (37) | 5,366 (10) | 1,972 (4) | 1,972 (4), as lazy |
| large: 43 tools, none pinned | 16,509 (43) | 25,306 (60) | 22,845 (60) | 4,959 (9) | 1,565 (3) | 1,565 (3), as lazy |

- **Lazy exposure lists three tools of the proxy's own instead of nine**, a
  third of the characters. The other tools are called through `call_tool` as
  tools of the server `mcp-compression-proxy`, and the answers that point at
  one name that call.
- **Full exposure keeps its 17 names** with shorter definitions.
- **A small backend still costs more behind the proxy than connected
  directly**: 829 characters more in lazy exposure, with two of its five tools
  hidden, or 962 more in auto exposure, with all five listed. That is
  `call_tool` and the server's name in front of each tool. Descriptions are not
  compressed in this benchmark; in use they are, which takes some of it back.
- **Auto exposure lists a catalog whole while that is the cheaper way.** What
  lazy exposure would hide is 773 characters in the small catalog, and listing
  it costs less than the two discovery tools (642 characters) and the first
  lookup.

## Answers over the limit

Lazy exposure, `cli.payloadThreshold` at its default: 15,000 characters, and
10,000 before. Each cell is what a client reads that shows its model the text
of an answer, then what one reads that shows the structured content.

| Answer | First answer, before | First answer | Calls to read it all, before | Calls | Characters read, before | Characters read |
| --- | --- | --- | --- | --- | --- | --- |
| Document, 13,065 characters | 344 / 357 | 13,065 / 13,065 | 3 | 1 | 14,320 / 14,333 | 13,065 / 13,065 |
| The same, also as structured content | 344 / 357 | 13,065 / 13,642 | 3 | 1 | 14,320 / 14,333 | 13,065 / 13,642 |
| Document, 20,000 characters | 344 / 357 | 2,235 / 2,441 | 3 | 2 | 21,553 / 21,566 | 20,263 / 20,469 |
| List as JSON, 60,078 characters | 344 / 357 | 2,333 / 2,850 | 8 | 6 | 73,377 / 73,390 | 61,372 / 61,889 |

- **Before, the first answer held nothing of the output.** Its text was a file
  path, an id and "Use find_output or read_output to inspect it"; its structured
  content was `{"payload":{"id","path","chars","createdAt","hash"}}` and no
  word on what to do with it. (Its length depended on the path of the store.)
- **Now it is the beginning of the output, its size and the exact call for the
  rest**, the same in both forms. The benchmark makes only the calls the
  answers name, once going by the text and once by the structured content.
- **An answer of up to 15,000 characters comes whole.** That is the document of
  the first two rows: one call instead of three.
- **Reading on costs what is read.** `read_output` used to return a page quoted
  as JSON, which made a page of JSON a fifth longer. With `all: true` the old
  version also returned the rest in one call (14,144, 21,377 and 72,321
  characters in two calls), but nothing told the model so.

## Where the numbers in the code come from

They are estimates, made for a session of thirty calls whose conversation has
grown to 30,000 tokens, with cached input at a tenth of the price. One more
call then costs about 3,000 tokens, or 12,000 characters, for reading the
conversation again.

- **The beginning is 2,000 characters** (`excerptChars`), which show the
  outline of a document or the fields of a list's first items. That is what it
  takes to choose between reading on, searching and shaping. Reading on starts
  where it ends, so nothing is read twice. Whoever sets a limit under 10,000
  gets a fifth of it.
- **An answer is stored from 15,000 characters** (`DEFAULT_PAYLOAD_THRESHOLD`).
  Stored, it costs its beginning and the pointer, and for a reader who wants
  all of it the second call as well. If half the answers are read to the end,
  returning one whole is cheaper up to about 14,600 characters.
- **Auto exposure lists everything up to 4,000 hidden characters**
  (`AUTO_DIRECT_CHARS`). Hiding them costs the two discovery tools, and each
  time one is needed a search, a schema (about 1,000 characters, measured in
  [benchmarks/discovery](../discovery)) and two more calls. If a hidden tool is
  needed in every second session, hiding pays from about 3,800 characters. The
  choice is given up only past 6,000 and never taken back, because a client
  that lists its tools again rebuilds its cached prompt.

## Method

[`catalog.json`](catalog.json) is frozen; the test holds it to its hash.

| Catalog | Tools | Pinned |
| --- | --- | --- |
| `small` | One server of five tools that serves instructions, written out in the file | Three |
| `several` | The `filesystem`, `slack` and `git` servers of the discovery catalog, 20 tools | `filesystem__read_file` |
| `large` | All 43 tools of [the discovery catalog](../discovery/catalog.json) | None |

The answers are generated in `measure.ts`: a document of instructions, the kind
that has to be read to the end, and a list of issues as JSON, the kind an agent
wants a few items or fields of. Reading a list to its end is its worst case;
`find_output` and `shape_output` are there so that it need not be.

To record a change, run the benchmark and put the new numbers in the tables
above and, where a ceiling moved, in the test.
