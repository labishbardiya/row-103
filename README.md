# Night Shift — Row 103

`sample/exporter.mjs` is a standalone SQLite teaching sample. The fixtures are synthetic; there is no real customer data. The baseline intentionally skips timestamp ties split across pages. For example, for tenant `night`, with both directions ascending and a page size of 2, it returns `[101, 102]` then `[104]`; the second page should be `[103, 104]`.

## Local checks

Use Node.js 24:

```sh
npm ci --ignore-scripts
npm test
npm run probe
```

The tests cover the replay and gate. The independent probe compares the exporter against a reference sort and reports paging failures as JSON. It exits 1 on the intentional baseline.

## Cursor contract

`createExporter(records)` is synchronous and returns `{ page, close }`. Records have a unique integer `id`, an integer `timestamp`, and a string `tenant`. `page({ tenant, timeDirection, idDirection, pageSize, cursor })` filters by tenant and sorts by timestamp, then ID. Each direction is independently `asc` or `desc`, defaulting to `asc`. `pageSize` must be a positive safe integer.

Start with `cursor: null`. Pass the returned `nextCursor` (`{ timestamp, id }` from the last row) unchanged with the same tenant and sort order to resume strictly after that row. Stop when `nextCursor` is `null`; a full final page may require an empty fetch. Call `close()` when done.

## Review gate

`node gate.mjs 1` requires an authenticated GitHub CLI (`gh`) with access to `labishbardiya/row-103`. The gate relies on external SonarQube Cloud setup and GitHub Actions runs. It requires current successful `SonarCloud Code Analysis` checks on the PR head and on `main`, the Actions candidate check on the PR head or its verified merge commit, and the Actions harness check on `main`. The candidate job runs the tests and probe; the main harness runs the tests.

Missing results block the gate, as do stale or non-passing results. A pass is for manual review only. The gate does not merge or change GitHub settings. No successful cloud analysis is claimed here.

## Authorship and tools

Sonar Tirion was the primary author. Codex handled research, planning, prompts, coordination, reviews, test execution, and Git operations. Omega coordination with local Ollama Qwen agents is in progress; the planned agent roles are repair and review.

Licensed under the MIT License.
