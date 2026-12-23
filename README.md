# Night Shift — Row 103

[**Watch the 2:59 Night Shift demo**](https://youtu.be/-m45XVIwc3c) · [Tirion build log](runs/dashboard-tirion-edits.jsonl) · [Crash recovery](https://youtu.be/-m45XVIwc3c?t=121) · [SonarQube on main](https://sonarcloud.io/summary/overall?id=labishbardiya_row-103&branch=main)

**Overnight result** — In [6 hours and 10 minutes](runs/night-20261223-0005/night-shift.log), the original exporter failed 1,356 of 3,700 synthetic SQLite cases. The monitored repair passed all 3,700. The [morning report](runs/night-20261223-0005/morning-report.md) separates that result from the fresh repair and lists what still needed review.

**Try it: https://row-103.vercel.app/** — scan a public GitHub file, inspect the proposed diff, or play the synthetic export replay without signing in.

An export can report success while silently skipping records. Timestamps are not unique: batch inserts, transaction timestamps, and limited clock precision can give different rows the same value. In the local fixture, rows 102 and 103 tie; resuming by timestamp alone returns `101 102 | 104`. Ordering **and continuing** by timestamp plus unique ID returns `101 102 | 103 104`. Verification checks page boundaries, not just final counts.

## Choose your path

- **Demo:** open the hosted app, run the LeverageAI preset, then compare Original/Repaired in the browser replay. These are separate demonstrations.
- **Reproduce recorded evidence:** use the Node 24 quickstart below; no AI or GitHub authentication, no six-hour wait.
- **Build / run a fresh repair:** use the local workflow below. Hosted code is in [`hosted/`](hosted/); the local dashboard is a different, trusted-exporter workflow.

### Hosted scope: top-one is not pagination

The real follow-up is [LeverageAI PR #6](https://github.com/labishbardiya/LeverageAI/pull/6), separate from the overnight candidate. Its timestamp-only `LIMIT 1` can select different tied rows. Adding `id DESC` makes that choice deterministic; it does **not** establish which row is newer or prove production data loss. In the recorded disposable PostgreSQL 17 test, reversing insertion order changed line 220’s result from `101` to `103`; the tie-break returned `103` both times. The local exporter repair additionally fixes exclusive cursor continuation across pages and independently mixed timestamp/ID directions.

The hosted scanner reads UTF-8 `.js`, `.cjs`, `.mjs`, `.ts`, `.tsx`, `.sql`, and `.py` files up to **96 KiB** from public, nonarchived GitHub repositories. It recognizes limited SQL timestamp-only `LIMIT`, `OFFSET`, and keyset patterns, not arbitrary ORM/application behavior. Proposals are conservative: the known exporter template and select simple top-N queries with ID evidence. A sibling `schema.sql` at the pinned commit can supply schema evidence; unknown schema is not a guarantee of unique, non-null IDs. No supported finding does not mean an app is safe.

- Source is text, never executed. Omega orchestrates scans. Guests use `worker_threads` for heap isolation (**not** a security sandbox); signed-in scans use a fresh deny-all Vercel Sandbox. Optional Tirion inference runs separately with tools disabled, no personal tokens, and only normalized simple SQL; its edit must exactly match the static proposal.
- The read-only public LeverageAI preset pins `src/lib/db/postgres.ts` at `15ff1a557015cada58ca7cb39c7aa934013cc187`. It permits one live attempt per minute per function instance; throttled or unverified attempts remain static previews. Other live repairs require a signed-in repository owner. Guests cannot publish.
- **Publishing is not static-only:** an owner of a public non-fork repository must review the exact edit and confirm the ID/tie policy. The server requires live Tirion verification, non-unsafe schema evidence, a passing independent synthetic SQLite challenge, and an expiring proof bound to the account, repository, path, base and exact source/edit. It revalidates the current base and proposal before publishing. Draft recovery is read-only; matching drafts can be reused. Nothing merges automatically. Sonar status must belong to the exact draft SHA.
- The hosted challenge uses trusted synthetic fixtures and a restricted query grammar, not repository SQL execution. It checks ties, insertion orders, limits, filters and no-tie controls; unsupported edits cannot earn a publishing proof. It is not a production database test or a general correctness proof.
- Owner scans sample the current file plus at most six prior revisions. History is bounded, may be incomplete, and does not follow renames or pagination. “Affected” means a supported text pattern matched a sampled revision—not lost rows, affected users, or the true introduction date.

## Reproduce the archive (Node.js 24)

Clone the default branch; only if `reproduce.mjs` or `portable-night.mjs` is absent from `main`, use the PR fallback below:

```sh
git clone https://github.com/labishbardiya/row-103.git
cd row-103
# Fallback only if either release script is absent from main:
if [ ! -f reproduce.mjs ] || [ ! -f portable-night.mjs ]; then
  git fetch origin refs/pull/2/head
  git switch --detach FETCH_HEAD
fi
npm ci --ignore-scripts
npm run reproduce
npm run dashboard
```

Open [the local dashboard](http://127.0.0.1:4103/) for recorded evidence. [GitHub Pages](https://labishbardiya.github.io/row-103/) is static history only. `npm run reproduce` validates archived artifact bytes and reruns deterministic SQLite cases; it needs no Tirion, Ollama, AI authentication or GitHub authentication and does not rerun live CI.

**Recorded run:** December 23, 2026, 00:05–06:15 IST. Across 37 cycles, the original failed **1,356/3,700** synthetic cases and the monitored candidate failed **0/3,700**. The separate fresh repair worker recorded **four handoffs and eight checkpoints**.

Evidence: [night-shift.log](runs/night-20261223-0005/night-shift.log) · [morning-report.md](runs/night-20261223-0005/morning-report.md) · [post-run-verification.json](runs/night-20261223-0005/post-run-verification.json) · [interruption and resume](runs/validation-01-interruption.txt).

[PR #1](https://github.com/labishbardiya/row-103/pull/1) supplied the monitored artifact. The fresh worker produced a byte-identical repair but did not replace PR #1 in overnight checks; it was verified afterward on [PR #2](https://github.com/labishbardiya/row-103/pull/2). Initial CI failed because a regression test assumed the live exporter was broken. Tirion isolated that baseline in [`fixtures/original.mjs`](fixtures/original.mjs), leaving [`sample/exporter.mjs`](sample/exporter.mjs) unchanged; subsequent CI and SonarQube Cloud gate passed. `npm run probe` now probes the repaired sample and passes by default. All replay and challenge records are synthetic; none is generated production data.

## Build and run fresh local evidence

Use Node 24, Git, and `npm ci --ignore-scripts`; run `npm test` and `npm run probe`. `npm run probe -- fixtures/original.mjs` demonstrates the original failure (expected exit 1). Current release additions may remain unintegrated on the clone branch above; these commands describe the files in this checkout, not a claim that every addition is published.

Live repair needs Sonar Tirion on `PATH` with a configured provider (default `openai-codex`, model `gpt-6.2-sol`; override with `ROW103_PROFILE` / `ROW103_MODEL`), local Ollama with `qwen2.5vl:3b`, and macOS `sandbox-exec` or working Linux `bwrap` for candidate execution. Keep secrets out of source and task inputs. Configure credentials in Tirion, not the sample.

```sh
# One fresh repair; choose a new task ID each time.
node shift.mjs start sample-repair
# Events/report: .row103/sample-repair/events.jsonl and report.json

# New six-hour monitoring evidence, independent of historical PR pins.
node portable-night.mjs start sample-night
# Short plumbing check instead; NOT a qualifying six-hour run.
node portable-night.mjs start sample-smoke --smoke
# After a crash, resume the same task and saved mode (no --smoke here).
node portable-night.mjs resume sample-night
```

The portable full run schedules **37 passes at least ten minutes apart**, spanning at least six hours between first and last starts; smoke runs two immediate distinct passes. It first verifies a separate fresh repair worker, then monitors the tracked sample against the broken fixture and reads public `main` Sonar checks. A fresh worker pass is **not** Sonar approval for that candidate. Reports and atomic slot evidence live in `.row103/portable-night/TASK/`; these are new evidence, not replacements for `runs/`. Failed/unknown gates, interrupted slots or excessive gaps prevent qualification; resumes never backfill elapsed time. No push, PR or merge is performed.

**Crash recovery:** keep HEAD, tracked files and saved inputs unchanged. Resume only after the old runner and worker have exited; receipts/checkpoints must agree. Ambiguous launches, partial edits or changed evidence hold rather than silently retrying. For a single repair use `node shift.mjs resume sample-repair`. To drill interruption, start a fresh task with `ROW103_DRILL_PAUSE_MS=60000 node shift.mjs start sample-drill`; at `verify_started`, stop only the recorded child PID, wait for exit, then run `node shift.mjs resume sample-drill`. State stays under Git-ignored `.row103/`; the workflow does not commit or push. [Recovery trace](runs/release-recovery.jsonl): frozen pre-release working tree at base `0bb890a`, start PID `2965`, resume PID `3511`; local verification passed, Sonar still required.

**Independent challenger:** Omega’s investigator diagnoses the baseline; its reviewer chooses a mixed-direction priority, not which checks run. The historical matrix and no-tie control still run. [`challenger.mjs`](challenger.mjs) separately judges sandbox observation transcripts against a parent-side oracle, exercising dense ties, large IDs, negative timestamps, tenant boundaries and all sort directions. A reproducible failure can be reduced to a counterexample and sent to Tirion for **one bounded revision**. The original is retained, both checks rerun, and an interrupted revision is not repeated blindly. A local pass still requires human review and a new SHA-bound Sonar gate before promotion.

<details>
<summary>Optional live dashboard and promotion</summary>

The loopback dashboard’s live path needs authenticated GitHub CLI access, Tirion, the execution sandbox and SonarQube Cloud PR analysis. It reads the target’s GitHub default branch, not this checkout. Only personally owned, non-fork repositories and trusted standalone UTF-8 `.mjs` exporters (≤64 KB; only `node:sqlite` static import) are supported—not arbitrary apps. It executes exporter code locally and sends repair source to the configured model; keep the dashboard unexposed.

Contract: synchronous `createExporter(records)` accepts `{id, timestamp, tenant}` records with unique integer IDs, integer timestamps and string tenants, returning `{page, close}`. `page({tenant, timeDirection = 'asc', idDirection = 'asc', pageSize, cursor = null})` uses a positive safe-integer page size, returns `{rows, nextCursor}`, and resumes strictly after both sort keys. The cursor is the last row’s `{timestamp, id}` or `null` at EOF. Call `close()` when done.

Review the diff before explicitly approving a draft; writes happen only after approval and nothing merges automatically. A reused draft’s PASS revalidates its existing exact-head Sonar check, not a new scan. The runner holds one job in memory, polls for up to five minutes, then supports manual recheck.

For a manually promoted repair, run `node gate.mjs 123` with your PR number and authenticated access, then `node handover.mjs sample-drill 123 > morning.md` from the unchanged base checkout. Gate requires current passing Sonar results on PR and `main`, candidate Actions evidence on the PR head or verified merge commit, and the harness on `main`. Handover binds candidate bytes, receipt, PR base and check results. Missing/stale evidence blocks; a new patch needs new verification.

</details>

## Historical Sonar rehearsal (not a new gate)

```sh
node sonar-rehearsal.mjs
# Optional, if authenticated in Tirion:
ROW103_PROFILE=openai-codex ROW103_MODEL=gpt-6.1-sol node sonar-rehearsal.mjs
```

[Sonar rehearsal](runs/release-sonar-rehearsal.json): the first candidate was rejected; the retry reproduced the exact historical edit, not a fresh gate.

Requires Node 24, Tirion on `PATH`, local Ollama **`qwen2.5-coder:7b`** (the rehearsal’s fixed local default), historical Git objects, and public read-only evidence access. Omega reads the pinned failure/pass evidence, Tirion repairs an isolated copy, and an independent byte comparison checks the exact historical edit; repaired source is not executed. Reports go under `.row103/sonar-rehearsal-*/report.json`. No PR, upload or new Sonar scan/gate is created.

Historical evidence: [SonarQube Cloud `main` summary](https://sonarcloud.io/summary/overall?id=labishbardiya_row-103&branch=main) · [failed scan at `ef35a848d9887aedcfc42294b2359d9963957cec`](https://github.com/labishbardiya/row-103/runs/157892825717) (`S4036`) · [corrected scan at `485dd3e`](https://github.com/labishbardiya/row-103/runs/157895120365). Tirion fixed executable lookup by invoking `/usr/bin/git` with a fixed `PATH`. Rehearsing this does not approve a new revision.

<details>
<summary>Historical NightWatch CLI limits</summary>

[`nightwatch.mjs`](nightwatch.mjs) is not the portable runner or judge replay. It requires private local `.row103/validation-02/` evidence (`events.jsonl`, `report.json`, `candidate/exporter.mjs`), PR #1 at `1544568271201fe1ad9db06b78f500fcc461d2e5`, and `main` at `77fce82d7232424e95e7e5b053bf921a643d951d`, plus authenticated GitHub CLI and the live Tirion/Ollama prerequisites. It cannot reproduce that live run on an arbitrary fresh clone.

Historical invocations: `node nightwatch.mjs fresh-smoke-id --smoke` or `node nightwatch.mjs fresh-full-id`. Full mode schedules 37 ten-minute slots over 370 real minutes, 100 fresh synthetic cases per slot, and a separate fresh Omega/Tirion repair. Redacted outputs are `runs/ID/night-shift.log` and `morning-report.md`; nothing pushes or merges. An allowlisted exact-revision failed Sonar annotation can trigger isolated repair with one verifier retry and a verified local patch; optional `SONAR_TOKEN` supports missing-rule lookup. Missing/stale evidence holds. A local candidate needs full tests and fresh Sonar results.

</details>

## Tools and authorship disclosure

**Sonar Tirion implemented the product changes. Codex and subagents directed tasks, reviewed, tested and handled release.** Future AGI Omega orchestrates workflows, checkpoints and verification tools; local Qwen via Ollama investigates/reviews, and SonarQube Cloud supplies the separate static-analysis gate. Demo production used o11, HyperFrames and ElevenLabs narration. The video includes a replay of timestamped Tirion edits, a condensed recovery recording and illustrated Telegram messages. No generated production data was used.

Existing edit trails: [Tirion](runs/tirion-edits.jsonl) · [hosted](runs/hosted-tirion-edits.jsonl) · [dashboard](runs/dashboard-tirion-edits.jsonl) · [live](runs/live-tirion-edits.jsonl) · [NightWatch](runs/nightwatch-tirion-edits.jsonl). Release edit trail: [release edits](runs/release-tirion-edits.jsonl).

MIT License.
