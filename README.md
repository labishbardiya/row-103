# Row 103

[**Try to break Row 103**](https://row-103.vercel.app/#break) · No account or API keys needed. Reverse the ID order, interrupt a browser worker or remove the archived SonarQube check. Open **Run evidence** to trace the overnight decisions and upstream contributions.

[**Watch the 2:59 Night Shift demo**](https://youtu.be/-m45XVIwc3c) · [Tirion build log](runs/dashboard-tirion-edits.jsonl) · [Crash recovery](https://youtu.be/-m45XVIwc3c?t=121) · [SonarQube on main](https://sonarcloud.io/summary/overall?id=labishbardiya_row-103&branch=main)

**Overnight result** — In [6 hours and 10 minutes](runs/night-20261223-0005/night-shift.log), the original exporter failed 1,356 of 3,700 synthetic SQLite cases. The monitored repair passed all 3,700. The [morning report](runs/night-20261223-0005/morning-report.md) separates that result from the fresh repair and lists what still needed review.

[Open the scanner](https://row-103.vercel.app/) · [Open the morning report](https://row-103.vercel.app/#report) · [Reproduce the results](#reproduce-the-archive-nodejs-24)

An export can finish successfully and leave records behind. In our SQLite example, rows 102 and 103 have the same timestamp. The first page ends at row 102. Asking for a *later* timestamp skips row 103.

| How the next page starts | Page 1 | Page 2 |
| --- | --- | --- |
| After the last timestamp | 101, 102 | 104 |
| After the last timestamp and ID | 101, 102 | **103**, 104 |

Row 103 looks for these mistakes, tests proposed repairs on synthetic records and lets you review the change before opening a draft pull request. The original already sorts by timestamp and ID. The repair uses both values to resume in the correct direction.

The playground models up to 50,000 synthetic rows in your tab. Its default descending case loses 30,000 rows with the partial fix. Switch to ascending and that same fix appears to work. [Regression tests](test/lab.test.mjs) compare the model with SQLite. The browser drill holds a checkpoint in memory and terminates a Web Worker. For process recovery with Omega, run `npm run demo:recovery`.

## What actually ran for six hours?

[Inspect the decisions](https://row-103.vercel.app/#decisions) · [Read the worker trace](runs/night-20261223-0005/night-shift.log#L1-L44)

The agent workflow ran once. The investigator identified the missing ID comparison. Tirion produced one repair (39,196 input tokens, 377 output). The reviewer prioritized descending timestamps with ascending IDs. The verifier held the fresh repair for [separate SonarQube verification](runs/night-20261223-0005/post-run-verification.json).

NightWatch checked PR #1 every ten minutes. Each cycle verified the pinned artifact and gate, then tested a different seed. All 37 cycles saw the same PR Sonar check ID, so failure triage stayed idle. The final 100 cases alone exposed 42 baseline failures. You can rerun the SQLite tests immediately. The schedule let the monitor detect changes to the gate or artifact over time.

`npm run reproduce` also checks the timing. The worker window (22.051 seconds) overlaps the first cycle. All cycle windows together cover 514.712 seconds. Their union with the worker covers 522.559 seconds of the 22,200.012 elapsed seconds. The remaining time falls outside recorded windows. These intervals include I/O and do not measure model inference time.

### Change the failure and watch the reviewer adapt

In a [separate local experiment](runs/reviewer-drill.jsonl), two deliberately incomplete exporters each failed 10 of 92 cases. The Omega reviewer received aggregate counts split by direction. It tried descending IDs first for one exporter and ascending IDs first for the other. Both first checks found 329 missing rows out of 429. A healthy control needed no model call. The model only sets priority. Every check still runs, even if the model is unavailable.

With Node 24, dependencies installed and Ollama serving `qwen2.5vl:3b`, run `node decision-drill.mjs`. Model choices may vary. The [local scanner](live-core.mjs) uses the same prioritization for 16 independent cases before the 92-case replay.

## Verify Row 103 in 90 seconds

No sign-in required. The browser replay, LeverageAI scan and overnight run are three separate checks.

| Time | What to open | What to look for |
| --- | --- | --- |
| 0–15s | [Export replay](https://row-103.vercel.app/#replay) | Set page size to 100 with all timestamps tied. **Original** returns 100 of 429 records. |
| 15–30s | Select **Partial fix** | It passes with ascending IDs. Under **Ties and sort directions**, set **ID order** to **Descending**. The partial fix fails. **Repaired** returns all 429 in either direction. |
| 30–45s | [GitHub scanner](https://row-103.vercel.app/#scan) | Select **LeverageAI** and run the guest example. Failures drop from 15 to 0 across 48 synthetic cases. |
| 45–60s | [LeverageAI draft PR #6](https://github.com/labishbardiya/LeverageAI/pull/6/files) | Inspect the one-line change. A human still needs to decide whether the higher ID should win. |
| 60–75s | [Recovery trace](runs/release-recovery.jsonl) | Worker 2965 starts verification. Worker 3511 resumes it. Find the single `repair_completed` event. |
| 75–90s | [Morning report](https://row-103.vercel.app/#report) | NightWatch rechecked one repair across 37 cycles of 100 fresh SQLite cases each. [Read the timestamped log](runs/night-20261223-0005/night-shift.log). |

### What blocked a merge?

On [Telegram PR #4](https://github.com/labishbardiya/row-103/pull/4), SonarQube [failed the first check with five findings](https://github.com/labishbardiya/row-103/runs/158694506059). After we corrected the code, [the next check passed with zero annotations](https://github.com/labishbardiya/row-103/runs/158695338748). The [live GitHub rules for main](https://api.github.com/repos/labishbardiya/row-103/rules/branches/main) require a pull request and both **SonarCloud Code Analysis** and **Row 103 candidate**.

In a [separate S4036 rehearsal](runs/release-sonar-rehearsal.json), Omega coordinated the repair and an independent verifier rejected Tirion’s first edit. The retry matched the historical fix byte for byte. That replay did not run a fresh SonarQube scan or authorize a merge.

### Run two controlled checks locally

From a fresh clone with Node.js 24, run these without model credentials.

```sh
npm ci --ignore-scripts
npm run demo:challenge
npm run demo:recovery
```

The challenge catches a partial repair that only handles ascending IDs. The recovery drill terminates a worker and resumes verification from an Omega checkpoint. Both use controlled inputs. To rerun the recorded sweeps, [reproduce the archive](#reproduce-the-archive-nodejs-24). For a new Tirion repair, [run the live workflow](#build-and-run-fresh-local-evidence).

For live scans, see [hosted setup and permissions](hosted/README.md). For a trusted standalone exporter, see [the local workflow](#run-against-your-github-repository).

## Check a change from Telegram

[Open the phone walkthrough](https://row-103.vercel.app/telegram.html) and choose **Switch to cursor pagination**. Reply about the session queries, then select **Run live scan** to check LeverageAI. The other examples show how a launch check and a morning review work.

For a private conversation with [@row103bot](https://t.me/row103bot), sign in with GitHub, open **Telegram** in the dashboard and tap **Connect Telegram → Open Telegram → Start**. Chat scans are read-only. [Commands, coverage, scheduling and worker setup](telegram/README.md).

## What a scan can tell you

[LeverageAI PR #6](https://github.com/labishbardiya/LeverageAI/pull/6) shows a related issue. Its timestamp-only `LIMIT 1` query can pick either session when two sessions tie. In a disposable PostgreSQL 17 test, reversing insertion order changed the result on line 220 from `101` to `103`. Adding `id DESC` returned `103` both times. A random ID can settle a tie, but it cannot tell you which session happened last. That policy decision belongs to the reviewer.

The hosted scanner reads a single UTF-8 source file up to **96 KiB** from a public, nonarchived GitHub repository. It supports `.js`, `.cjs`, `.mjs`, `.ts`, `.tsx`, `.sql` and `.py`. It recognizes a limited set of SQL timestamp patterns involving `LIMIT`, `OFFSET` and keyset pagination. It cannot evaluate arbitrary ORM logic or measure production data loss. An empty result only means no supported pattern matched.

- Future AGI Omega coordinates the scan. The worker reads repository source as text. It never executes the application.
- Sonar Tirion can propose a supported edit in isolation. An independent rule must reproduce it. A separate synthetic SQLite challenge checks ties, insertion orders, limits, filters and controls. A static preview alone cannot authorize a draft.
- The owner reviews the exact diff and confirms the tie policy. Row 103 checks that the source and branch still match before publishing. SonarQube status must match the draft commit. Nothing merges automatically.

## Reproduce the archive (Node.js 24)

Use the default branch. No model credentials, GitHub login or overnight wait are needed for this replay.

```sh
git clone https://github.com/labishbardiya/row-103.git
cd row-103
npm ci --ignore-scripts
npm run reproduce
npm run dashboard
```

Open [the local dashboard](http://127.0.0.1:4103/) to inspect the run. `npm run reproduce` verifies four pinned files and reruns each deterministic SQLite sweep. It reads the archived check results without contacting live CI. [GitHub Pages](https://labishbardiya.github.io/row-103/) serves the static report.

The recorded run lasted from 00:05 to 06:15 IST on December 23, 2026. A separate repair worker recorded **four handoffs and eight checkpoints**.

[Run log](runs/night-20261223-0005/night-shift.log) · [Morning report](runs/night-20261223-0005/morning-report.md) · [Verification receipt](runs/night-20261223-0005/post-run-verification.json) · [Interruption and resume](runs/validation-01-interruption.txt)

The overnight workflow monitored the candidate from [PR #1](https://github.com/labishbardiya/row-103/pull/1). The fresh worker produced an identical repair. [PR #2](https://github.com/labishbardiya/row-103/pull/2) verified and merged the repair into `main`. The original regression test assumed the sample would always fail, so Tirion moved the broken baseline to [a separate fixture](fixtures/original.mjs). The [sample exporter](sample/exporter.mjs) now contains the repair. Keep both files byte-for-byte intact when reproducing the archive.

## Build and run fresh local evidence

Use Node.js 24 and Git. After installing the dependencies above, run `npm test` and `npm run probe`. To see the original failure, run `npm run probe -- fixtures/original.mjs` and expect exit code 1.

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

## Run against your GitHub repository

The loopback dashboard’s live path needs authenticated GitHub CLI access, Tirion, the execution sandbox and SonarQube Cloud PR analysis. It reads the target’s GitHub default branch, not this checkout. Only personally owned, non-fork repositories and trusted standalone UTF-8 `.mjs` exporters (≤64 KB; only `node:sqlite` static import) are supported—not arbitrary apps. It executes exporter code locally and sends repair source to the configured model; keep the dashboard unexposed.

Contract: synchronous `createExporter(records)` accepts `{id, timestamp, tenant}` records with unique integer IDs, integer timestamps and string tenants, returning `{page, close}`. `page({tenant, timeDirection = 'asc', idDirection = 'asc', pageSize, cursor = null})` uses a positive safe-integer page size, returns `{rows, nextCursor}`, and resumes strictly after both sort keys. The cursor is the last row’s `{timestamp, id}` or `null` at EOF. Call `close()` when done.

Review the diff before explicitly approving a draft; writes happen only after approval and nothing merges automatically. A reused draft’s PASS revalidates its existing exact-head Sonar check, not a new scan. The runner holds one job in memory, polls for up to five minutes, then supports manual recheck.

For a manually promoted repair, run `node gate.mjs 123` with your PR number and authenticated access, then `node handover.mjs sample-drill 123 > morning.md` from the unchanged base checkout. Gate requires current passing Sonar results on PR and `main`, candidate Actions evidence on the PR head or verified merge commit, and the harness on `main`. Handover binds candidate bytes, receipt, PR base and check results. Missing/stale evidence blocks; a new patch needs new verification.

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

## What we found upstream

We tested two failure modes separately from the overnight run.

- [Tirion issue #9](https://github.com/tirioncode/tirion/issues/9) — A parent process wrote a line and left stdin open. With a one-second deadline, Tirion was still waiting after four seconds. We filed a runnable reproduction. Closing stdin after writing worked around the delay.
- [Omega issue #851](https://github.com/future-agi/omega/issues/851) and [our proposed fix in PR #852](https://github.com/future-agi/omega/pull/852) — A constructed checkpoint history restored a removed input after compression. Our patch starts a full snapshot when input disappears. All 26 targeted tests passed locally, including seven with PGlite. The full workspace check stopped at the format step because the shallow clone lacked the merge base. Row 103 still uses the published Omega 1.9.0 release.

## Tools and authorship disclosure

Sonar Tirion authored the recorded exporter repairs and implementation work documented in the edit trails. Codex and subagents directed tasks, reviewed code, tested the workflows, implemented the Telegram integration and contributed to the dashboard and documentation. Future AGI Omega coordinates agents and checkpoints. Local Qwen via Ollama investigates and reviews the exporter, and SonarQube Cloud provides static analysis. Demo production used o11, HyperFrames and ElevenLabs narration. The video includes a replay of timestamped Tirion edits, a condensed recovery recording and illustrated Telegram messages.

[Tirion edits](runs/tirion-edits.jsonl) · [Hosted scanner](runs/hosted-tirion-edits.jsonl) · [Dashboard](runs/dashboard-tirion-edits.jsonl) · [Local workflow](runs/live-tirion-edits.jsonl) · [NightWatch](runs/nightwatch-tirion-edits.jsonl) · [Release](runs/release-tirion-edits.jsonl)

## License

[MIT](LICENSE). The dashboard includes [Inter](hosted/public/inter-LICENSE.txt) and [Lucide icons](hosted/public/lucide-LICENSE.txt) under their respective licenses.
