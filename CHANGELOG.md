# Changelog

All notable changes to this project will be documented in this file. See [Conventional Commits](https://conventionalcommits.org) for commit guidelines.

## [1.7.0](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.6.1...v1.7.0) (2026-12-28)

### Features

* keep clients connected when the daemon dies, and put less in an agent's context ([#90](https://github.com/kdpa-llc/mcp-compression-proxy/issues/90)) ([dec0fb8](https://github.com/kdpa-llc/mcp-compression-proxy/commit/dec0fb8a5a605cdbde951b0d1f73e57909a792d1))

## [1.6.1](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.6.0...v1.6.1) (2026-12-28)

### Bug Fixes

* **deps:** bump @modelcontextprotocol/sdk ([#85](https://github.com/kdpa-llc/mcp-compression-proxy/issues/85)) ([ebb348f](https://github.com/kdpa-llc/mcp-compression-proxy/commit/ebb348f94dddf3ba3dc61363d37af9db6e1c51b6))

## [1.6.0](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.5.0...v1.6.0) (2026-12-28)

### Features

* easier first setup, and call arguments that are no longer lost ([#88](https://github.com/kdpa-llc/mcp-compression-proxy/issues/88)) ([0f643d2](https://github.com/kdpa-llc/mcp-compression-proxy/commit/0f643d2ef228d23f1bab60c045746db3277fcc77))

## [1.5.0](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.4.0...v1.5.0) (2026-12-28)

### Features

* complete tool results, live tool lists, and servers that cannot block each other ([#87](https://github.com/kdpa-llc/mcp-compression-proxy/issues/87)) ([72c7021](https://github.com/kdpa-llc/mcp-compression-proxy/commit/72c702163773f134aed3d09c3adb18404566caa6)), closes [#73](https://github.com/kdpa-llc/mcp-compression-proxy/issues/73)

## [1.4.0](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.3.5...v1.4.0) (2026-11-30)

### Features

* add --config and --daemon-dir support for isolated proxy and CLI profiles ([#83](https://github.com/kdpa-llc/mcp-compression-proxy/issues/83)) ([ae3b5cb](https://github.com/kdpa-llc/mcp-compression-proxy/commit/ae3b5cb6d19b8f6cf29f5cb22961a1ca6d8cc1a0))

## [1.3.5](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.3.4...v1.3.5) (2026-11-09)

### Bug Fixes

* **deps:** bump @modelcontextprotocol/sdk ([#77](https://github.com/kdpa-llc/mcp-compression-proxy/issues/77)) ([e4eb485](https://github.com/kdpa-llc/mcp-compression-proxy/commit/e4eb485a69bf8f12c3effaa8c7a57b31823de741))

## [1.3.4](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.3.3...v1.3.4) (2026-11-03)

### Bug Fixes

* **deps:** bump the production-dependencies group across 1 directory with 3 updates ([#75](https://github.com/kdpa-llc/mcp-compression-proxy/issues/75)) ([42ca2cc](https://github.com/kdpa-llc/mcp-compression-proxy/commit/42ca2cc8e0c5db59d825809ad3754a9f4e07d5eb))

## [1.3.3](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.3.2...v1.3.3) (2026-10-04)

### Bug Fixes

* **search:** honor configured limits in native discovery ([ae5b2a0](https://github.com/kdpa-llc/mcp-compression-proxy/commit/ae5b2a0f76898d005a21f469039873bd4b11f991))

## [1.3.2](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.3.1...v1.3.2) (2026-09-28)

### Bug Fixes

* refresh tool catalogs when backend configurations change ([df3cc99](https://github.com/kdpa-llc/mcp-compression-proxy/commit/df3cc994d22eb6bb46fc61eaa2f4d0e94cae46ec))
* retire superseded catalog requests before listing backends ([f03e8e3](https://github.com/kdpa-llc/mcp-compression-proxy/commit/f03e8e36a93047e05274897f7b3e73ea426eabbf))

## [1.3.1](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.3.0...v1.3.1) (2026-09-26)

### Bug Fixes

* preserve call policy, completed results and model shutdown ([#67](https://github.com/kdpa-llc/mcp-compression-proxy/issues/67)) ([1d77121](https://github.com/kdpa-llc/mcp-compression-proxy/commit/1d7712108cec5db8ecd7c056dc4a31c4b3475bae))

## [1.3.0](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.2.0...v1.3.0) (2026-09-24)

### Features

* a backend pool that shares servers between clients whose settings match ([b6e1c58](https://github.com/kdpa-llc/mcp-compression-proxy/commit/b6e1c58484fdf85cdb4ea62bd0ac064e9bd17c9b))
* one daemon for every client, each with its own configuration ([3272372](https://github.com/kdpa-llc/mcp-compression-proxy/commit/3272372d3b9b1e59bef8ac72aa75d8feefbe0788))

### Code Refactoring

* move the proxy's MCP handlers into a session class ([f3ead4b](https://github.com/kdpa-llc/mcp-compression-proxy/commit/f3ead4bc19f751aa7c580a8f70e5a2737a5ad986))

## [1.2.0](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.1.2...v1.2.0) (2026-09-23)

### Features

* optional local Needle 3 model for semantic tool search ([f8471c0](https://github.com/kdpa-llc/mcp-compression-proxy/commit/f8471c078613d4b807cc1c51acfe6816c942b751))
* rank tool search with BM25 and learn from what agents use ([3d042f0](https://github.com/kdpa-llc/mcp-compression-proxy/commit/3d042f0dddb3b32b02fc0694dfd1c09ed12b4363))
* shaped calls, call suggestions, lazy native mode, audit, compressor ([f02f6c2](https://github.com/kdpa-llc/mcp-compression-proxy/commit/f02f6c25c427bcfc1411827575c3933fe307032e))
* ship an mcp-cli skill and rewrite descriptions with the agent's own model ([b8f2ac2](https://github.com/kdpa-llc/mcp-compression-proxy/commit/b8f2ac227de297415f36ea13f50d231acc07b6c3))

### Bug Fixes

* enforce excludeTools on calls and read every backend tool page ([6ac641b](https://github.com/kdpa-llc/mcp-compression-proxy/commit/6ac641b3c54abd359881952b8fd514a987bffc3e))
* harden the model bridge, compressor credentials and rewrite saving ([98beb14](https://github.com/kdpa-llc/mcp-compression-proxy/commit/98beb146bc3b4d35ce92a45a70a89a15d1733eaa))
* share the usage log across processes and cache audit embeddings ([04c0ee4](https://github.com/kdpa-llc/mcp-compression-proxy/commit/04c0ee4378883bcaece810d3a025c8740fc78a24))

### Documentation

* document ranked search, shaped calls, lazy mode and the local model ([47d612f](https://github.com/kdpa-llc/mcp-compression-proxy/commit/47d612f30d9373d76a439ce2742da16205bddd76))

## [1.1.2](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.1.1...v1.1.2) (2026-09-13)

### Documentation

* align package description with gateway capabilities ([#59](https://github.com/kdpa-llc/mcp-compression-proxy/issues/59)) ([4365d0d](https://github.com/kdpa-llc/mcp-compression-proxy/commit/4365d0d05362fe643ec709cb6b81c4fed4f3e664))

## [1.1.1](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.1.0...v1.1.1) (2026-09-12)

### Bug Fixes

* **deps:** refresh vulnerable proxy dependencies ([#58](https://github.com/kdpa-llc/mcp-compression-proxy/issues/58)) ([35d1047](https://github.com/kdpa-llc/mcp-compression-proxy/commit/35d1047718c3f38fc117b1c498a1f676c4f3ea08))

## [1.1.0](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.0.3...v1.1.0) (2026-09-04)

### Features

* add managed proxy runtime ([#53](https://github.com/kdpa-llc/mcp-compression-proxy/issues/53)) ([ded1561](https://github.com/kdpa-llc/mcp-compression-proxy/commit/ded1561e287e4204de2c53898dd4e9db8c79e99d))
* remote HTTP servers, reconnect, hot-reload, pagination, staleness, and CLI diagnostics ([#50](https://github.com/kdpa-llc/mcp-compression-proxy/issues/50)) ([dc4fd51](https://github.com/kdpa-llc/mcp-compression-proxy/commit/dc4fd51af2ec0fd11c3c4f94625af5b4f39f1ff1))

### Bug Fixes

* authenticate releases with bypass token ([20746b4](https://github.com/kdpa-llc/mcp-compression-proxy/commit/20746b4a6c8fef2ecd31c35ed958c20abc6e14af))

### Documentation

* document release ruleset bypass ([#55](https://github.com/kdpa-llc/mcp-compression-proxy/issues/55)) ([49bf208](https://github.com/kdpa-llc/mcp-compression-proxy/commit/49bf208f35ea24052ca3a702f5a7bac55c218340))
* rewrite README around progressive discovery ([#54](https://github.com/kdpa-llc/mcp-compression-proxy/issues/54)) ([2e37f57](https://github.com/kdpa-llc/mcp-compression-proxy/commit/2e37f57bf61438ffa3b164276f592967cd930313))

## [1.0.3](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.0.2...v1.0.3) (2026-08-24)

### Bug Fixes

* **deps:** raise SDK floor, and stop Dependabot breaking releases ([#47](https://github.com/kdpa-llc/mcp-compression-proxy/issues/47)) ([78f71f0](https://github.com/kdpa-llc/mcp-compression-proxy/commit/78f71f0722f9094f9a871c946984273fc6695664)), closes [#45](https://github.com/kdpa-llc/mcp-compression-proxy/issues/45) [#45](https://github.com/kdpa-llc/mcp-compression-proxy/issues/45)

## [1.0.2](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.0.1...v1.0.2) (2026-08-23)

### Documentation

* record that trusted publishing cannot be configured from CI ([#42](https://github.com/kdpa-llc/mcp-compression-proxy/issues/42)) ([3f0bfd6](https://github.com/kdpa-llc/mcp-compression-proxy/commit/3f0bfd6c510a1cd0f93cae3c0ad002bc7c2bd247))

## [1.0.1](https://github.com/kdpa-llc/mcp-compression-proxy/compare/v1.0.0...v1.0.1) (2026-08-23)

### Bug Fixes

* **release:** stop uploading dist as flattened GitHub release assets ([#40](https://github.com/kdpa-llc/mcp-compression-proxy/issues/40)) ([d249836](https://github.com/kdpa-llc/mcp-compression-proxy/commit/d249836fa427663cda00bc727a50dcdebbf1c151))

## 1.0.0 (2026-08-23)

### ⚠ BREAKING CHANGES

* Node.js 18 and 20 are no longer supported. The minimum
supported version is now Node.js 22.

### Features

* add comprehensive e2e testing with real LLM ([#11](https://github.com/kdpa-llc/mcp-compression-proxy/issues/11)) ([d123f45](https://github.com/kdpa-llc/mcp-compression-proxy/commit/d123f450d00c65391f97e614cf5b6255e3818ff2))
* Add configurable timeout for MCP server initialization ([#13](https://github.com/kdpa-llc/mcp-compression-proxy/issues/13)) ([6b54407](https://github.com/kdpa-llc/mcp-compression-proxy/commit/6b54407c8a460817f5b19ea11b69ce9735a75d12))
* add JSON-based configuration system with environment variable expansion ([e35e2dd](https://github.com/kdpa-llc/mcp-compression-proxy/commit/e35e2dd36304f6a0d4a4a95e74ad29fba6d882ab)), closes [#3](https://github.com/kdpa-llc/mcp-compression-proxy/issues/3) [#3](https://github.com/kdpa-llc/mcp-compression-proxy/issues/3)
* add mcp-cli lazy loading with progressive tool discovery ([dff1e03](https://github.com/kdpa-llc/mcp-compression-proxy/commit/dff1e0343aa01123f439439b5effbdea8e050f5d))
* add persistent compression storage ([5be2116](https://github.com/kdpa-llc/mcp-compression-proxy/commit/5be21166aee7e5a29f25784697b1e6774998c589)), closes [#2](https://github.com/kdpa-llc/mcp-compression-proxy/issues/2)
* add stats management tool ([d2c6b84](https://github.com/kdpa-llc/mcp-compression-proxy/commit/d2c6b84e59e25b750f9365971daa38d565485d5a))
* add uncompressed-tool fallback behavior and live coverage stats ([0930cab](https://github.com/kdpa-llc/mcp-compression-proxy/commit/0930cabf34e7bf9888c4187eb74d5e0ca19995f6)), closes [#15](https://github.com/kdpa-llc/mcp-compression-proxy/issues/15) [#15](https://github.com/kdpa-llc/mcp-compression-proxy/issues/15) [#16](https://github.com/kdpa-llc/mcp-compression-proxy/issues/16)
* compress tool descriptions using the host LLM via MCP sampling ([6ab69d5](https://github.com/kdpa-llc/mcp-compression-proxy/commit/6ab69d53881972c04f258a85b807d0a6656e1721))
* disambiguate excludeTools and noCompressTools features ([2f1bc3d](https://github.com/kdpa-llc/mcp-compression-proxy/commit/2f1bc3d511d37c1059721fde601a70f8d464e90a))
* implement tool-level ignore patterns with wildcard support ([73b6f47](https://github.com/kdpa-llc/mcp-compression-proxy/commit/73b6f478117898b6b74cdfe08fbfa56bf632f668))
* require Node.js 22 or newer ([8172c9f](https://github.com/kdpa-llc/mcp-compression-proxy/commit/8172c9fde3f38ae3726c06ca970847c5c9c51a59))
* surface live compression stats and fix tool call regressions ([f3f17b0](https://github.com/kdpa-llc/mcp-compression-proxy/commit/f3f17b08686603a46109cbaa8ceef34558a96867)), closes [#16](https://github.com/kdpa-llc/mcp-compression-proxy/issues/16) [#15](https://github.com/kdpa-llc/mcp-compression-proxy/issues/15) [#15](https://github.com/kdpa-llc/mcp-compression-proxy/issues/15) [#16](https://github.com/kdpa-llc/mcp-compression-proxy/issues/16)
* warn on unresolved env vars, cache config reads, add new options ([6e574a5](https://github.com/kdpa-llc/mcp-compression-proxy/commit/6e574a5f5f4c5417792605b3b2a6dcf56ad6b9c2)), closes [#15](https://github.com/kdpa-llc/mcp-compression-proxy/issues/15) [#24](https://github.com/kdpa-llc/mcp-compression-proxy/issues/24)

### Bug Fixes

* correct npm package name to match repository ([96b08a3](https://github.com/kdpa-llc/mcp-compression-proxy/commit/96b08a3272bced8108af1f3756516a7925435c33))
* **deps:** pin the changelog preset so release notes can render ([#39](https://github.com/kdpa-llc/mcp-compression-proxy/issues/39)) ([29b1fe9](https://github.com/kdpa-llc/mcp-compression-proxy/commit/29b1fe95af38bd6373ced6ce6651992bb48341d0))
* **deps:** regenerate the lockfile so npm ci can install it ([a14a9d9](https://github.com/kdpa-llc/mcp-compression-proxy/commit/a14a9d9db66415c7b72e43c4b9cb3942085a1ddd))
* **deps:** resolve all production dependency advisories ([701ddc1](https://github.com/kdpa-llc/mcp-compression-proxy/commit/701ddc189a89ae0479d3233a350d8744ffeff838))
* **deps:** upgrade pino to v10 ([eecf9a6](https://github.com/kdpa-llc/mcp-compression-proxy/commit/eecf9a606cc6b7c04f03109bd8451ec31401d655))
* improve MCP connection closing ([86ef4b2](https://github.com/kdpa-llc/mcp-compression-proxy/commit/86ef4b25084f4979d7ee22bd2a8b9c90e77240c9))
* pass environment variables through to backend MCP servers ([b2fabc1](https://github.com/kdpa-llc/mcp-compression-proxy/commit/b2fabc11b2631bdae7b0808024589386fe206a1b))
* remove legacy 'disabled' field to standardize server configuration ([fb6f826](https://github.com/kdpa-llc/mcp-compression-proxy/commit/fb6f826ef014e73fe461f676ebe0d0a7db2d161e)), closes [#19](https://github.com/kdpa-llc/mcp-compression-proxy/issues/19)
* remove the broken TypeScript config migration path ([c4c7de1](https://github.com/kdpa-llc/mcp-compression-proxy/commit/c4c7de159a464ff2ec5ea15e9aad70ba7cfa7058))
* report the real package version over MCP instead of a stale literal ([2bc4bb0](https://github.com/kdpa-llc/mcp-compression-proxy/commit/2bc4bb0b45ed2d812a51261f03389d4035e868f3))
* stop `mcp-cli daemon start` from hanging, and document the CLI ([94a7f78](https://github.com/kdpa-llc/mcp-compression-proxy/commit/94a7f783dd4a0904c0e6776a5c6a4bbcc10d5238))
* stop the session cleanup timer from holding the event loop open ([68892ed](https://github.com/kdpa-llc/mcp-compression-proxy/commit/68892ed1bcffcc7fca38e14591c5ff4ad8b4b8d2)), closes [#15](https://github.com/kdpa-llc/mcp-compression-proxy/issues/15) [#16](https://github.com/kdpa-llc/mcp-compression-proxy/issues/16)
* stop writing intercepted payloads to predictable temp paths ([2331006](https://github.com/kdpa-llc/mcp-compression-proxy/commit/2331006ec91cb043e0cd9fb01ee51a27f6b5920c))
* update all references from mcp-aggregator to mcp-compression-proxy ([9735e67](https://github.com/kdpa-llc/mcp-compression-proxy/commit/9735e672b595cefdb46039523e8d2de3c61f2192))
* update all references from mcp-tool-aggregator to mcp-compression-proxy ([daf7b53](https://github.com/kdpa-llc/mcp-compression-proxy/commit/daf7b53f191486b7f0fc853ea94b632e115f06f6))

### Documentation

* add complementary projects section for cross-adoption ([cd6b977](https://github.com/kdpa-llc/mcp-compression-proxy/commit/cd6b977b2efed34977ed05216887a84a9b0d80a9))
* add missing badges and support section to README ([334cb97](https://github.com/kdpa-llc/mcp-compression-proxy/commit/334cb97880bc72c853d454f888b8228151e88cb8))
* comprehensive README polish for clarity and accuracy ([#12](https://github.com/kdpa-llc/mcp-compression-proxy/issues/12)) ([c771bd5](https://github.com/kdpa-llc/mcp-compression-proxy/commit/c771bd5cf6b5b29f90f532aa07a197aa46980d6e))
* correct the test documentation, which had drifted badly ([0a5bbf4](https://github.com/kdpa-llc/mcp-compression-proxy/commit/0a5bbf4a02c9d99a61a156120be9b25a0bcd2014))
* document the new config options and fix npm test on a fresh clone ([e604195](https://github.com/kdpa-llc/mcp-compression-proxy/commit/e604195e483f7071b453359aaaea16c08cde7a4e)), closes [#15](https://github.com/kdpa-llc/mcp-compression-proxy/issues/15) [#24](https://github.com/kdpa-llc/mcp-compression-proxy/issues/24)
* improve documentation and add automation infrastructure ([f9a4e92](https://github.com/kdpa-llc/mcp-compression-proxy/commit/f9a4e9235728ca9e6153fcff66d2328528e54141))
* prepare the changelog and publishing guide for the first release ([f6a30fb](https://github.com/kdpa-llc/mcp-compression-proxy/commit/f6a30fb6822523c1a675c23f1e6c3e321e75b32f))
* use the project's actual name consistently ([99fc78c](https://github.com/kdpa-llc/mcp-compression-proxy/commit/99fc78c27ac8f7b364afe8a39983c04cb87cac35))

### Code Refactoring

* eliminate the remaining `any` and non-null assertions ([341ccdb](https://github.com/kdpa-llc/mcp-compression-proxy/commit/341ccdb6b511fc06278f3f04c75b846d25fc866a))
* give the daemon status field a name that matches its value ([77bc8a9](https://github.com/kdpa-llc/mcp-compression-proxy/commit/77bc8a91eb4a2c48d8df47b77d5a07ffd7c9822d))
* simplify cache path to ~/.mcp-compression-proxy/cache.json ([5819a69](https://github.com/kdpa-llc/mcp-compression-proxy/commit/5819a694bab1be181cba634680aa1f2cff8bf87f))
* use repo-specific cache directory ([7c043ae](https://github.com/kdpa-llc/mcp-compression-proxy/commit/7c043aea343d11bd5651a93ff12c10e5657f395f))

### Build System

* add complete automation infrastructure and community files ([e716371](https://github.com/kdpa-llc/mcp-compression-proxy/commit/e716371a0b0fc54b5eafb44471e2f3ae533b9894))
* configure npm publishing setup ([537006b](https://github.com/kdpa-llc/mcp-compression-proxy/commit/537006b5c230ac37044f7d1beef823f5a22c7b9e))

<!--
This file is generated by @semantic-release/changelog from here down.
New releases are inserted directly below this comment. Do not add entries by
hand - write a conventional commit and the release notes follow from it.

Everything below documents the pre-release history, which predates the
automated pipeline and was maintained in Keep a Changelog format.
-->

## 0.1.0 (2025-11-18)

Pre-release development. Never published to npm.

### Added
- Multi-server MCP aggregation with tool name prefixing
- LLM-based tool description compression (50-80% token reduction)
- Session-based expansion state management
- Persistent compression cache with disk storage
- Management tools API for compression workflow
- JSON configuration system with environment variable expansion
- Comprehensive test suite with unit, integration, and E2E tests
- Real LLM integration testing with Ollama
- Tool filtering with exclude and noCompress patterns
- noCompress tool filtering with wildcard pattern support
- File-based tool compression workflow (outputFile/inputFile parameters)
- Display-only bypass for noCompress patterns while maintaining cache efficiency
- Session auto-expiration and cleanup
- Error handling and server health monitoring
- Performance optimization with parallel tool loading
