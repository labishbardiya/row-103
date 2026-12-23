# Night Shift — Row 103

Row 103 catches paginated exports that finish successfully but silently skip records.

Rows 102 and 103 share a timestamp. The original exporter resumes by timestamp alone and returns `101 102 | 104`; the repair resumes by timestamp and ID and returns `101 102 | 103 104`. The replay checks the page boundary as well as the final output. All records are synthetic.

## Judge quickstart: replay the recorded run

Use **Node.js 24** and Git:

```sh
git clone --branch review/night-20261223-0005 https://github.com/labishbardiya/row-103.git
cd row-103
npm ci --ignore-scripts
npm run reproduce
npm run dashboard
```

Open [the local dashboard](http://127.0.0.1:4103/) or the hosted [live report](https://labishbardiya.github.io/row-103/). Both show recorded evidence. `npm run reproduce` checks the archived artifacts and reruns the deterministic SQLite cases locally. It needs no AI authentication, Tirion, Ollama, or GitHub authentication; it neither waits six hours nor reruns live CI checks.

**Recorded run:** December 23, 2026, 00:05–06:15 IST. Across 37 cycles, the original failed **1,356/3,700** synthetic cases and the monitored candidate failed **0/3,700**. The separate fresh repair worker recorded **four handoffs and eight checkpoints**.

Evidence: [night-shift.log](runs/night-20261223-0005/night-shift.log) · [morning-report.md](runs/night-20261223-0005/morning-report.md) · [post-run-verification.json](runs/night-20261223-0005/post-run-verification.json) · [interruption and resume](runs/validation-01-interruption.txt).

[PR #1](https://github.com/labishbardiya/row-103/pull/1) supplied the monitored artifact; the fresh worker produced a byte-identical repair, but its output did not substitute for PR #1 in the overnight checks. The fresh repair was verified afterward on [PR #2](https://github.com/labishbardiya/row-103/pull/2). Its initial CI failure came from a regression test that assumed the live exporter was still broken. Tirion moved the broken baseline into [`fixtures/original.mjs`](fixtures/original.mjs) without changing the repaired [`sample/exporter.mjs`](sample/exporter.mjs); the subsequent CI and SonarQube Cloud gate passed. `npm run probe` now passes by default because it probes the repaired exporter.

**Sponsor tools and AI disclosure:** Codex designed the project, directed Tirion, and verified the results. Tirion authored the code and performs the live repair. Future AGI Omega orchestrates the workflow, checkpoints, and verification tools; local Qwen via Ollama investigates and reviews. SonarQube Cloud provides static analysis for the separate promotion gate.

## Hosted preview

Open the [Vercel preview](https://row-103.vercel.app/) to scan source files from public GitHub repositories. It accepts only `.js`, `.cjs`, `.mjs`, `.ts`, `.tsx`, `.sql`, and `.py` files up to 96 KiB. Source is always treated as text, never executed. The scanner matches a limited set of SQL patterns: timestamp-only ordering with `LIMIT`, `OFFSET`, or keyset pagination. The synthetic tie model illustrates the matched pattern; it does not test the target app. The preview offers conservative, deterministic proposals only for the known exporter template and select top-N cases.

Omega orchestrates scans. Guest scans use `worker_threads` for heap isolation, not as a security sandbox; signed-in scans use a fresh deny-all Vercel Sandbox. When configured, Tirion runs inference in a separate deny-all sandbox with no personal tokens and all tools disabled. It sends only normalized simple SQL to the local model and accepts a single `ORDER BY` repair only if it exactly matches the static rule’s edit. The legacy exporter remains a separate static-only draft PR route for owners, not a Tirion-verified repair. Nothing merges automatically.

Live verification is limited to signed-in repository owners, except for the read-only public **LeverageAI preset**: `labishbardiya/LeverageAI`, `src/lib/db/postgres.ts`, at the exact pinned default-branch SHA `15ff1a557015cada58ca7cb39c7aa934013cc187`. It allows one live attempt per function instance per minute and falls back to a static preview if throttled or not verified. Guests have no write access. In a disposable PostgreSQL 17 test, reversing insertion order changed the row returned by the timestamp-only `LIMIT 1` at line 220 from `101` to `103`; adding `id DESC` returned `103` both times. That shows deterministic selection, not which row is newer or whether production lost data.

### Deploy the hosted preview

1. Create a Vercel project with `hosted/` as its root directory and Node.js 24 as its runtime. Set `ROW_ORIGIN` to the HTTPS deployment origin without a trailing slash and `ROW_SECRET` to a base64-encoded 32-byte secret.
2. To enable the optional login and draft PR flow, configure a GitHub App with the callback URL `$ROW_ORIGIN/api/auth?action=callback` and repository permissions **Contents: read and write**, **Pull requests: read and write**, and **Checks: read**. Set `GH_CLIENT_ID` and `GH_CLIENT_SECRET` to the app’s OAuth credentials and `GH_APP_SLUG` to its slug in Vercel. These are setup instructions, not a claim that login is active on the public preview.
3. Install the app on the selected personally owned repositories and enable SonarQube Cloud PR analysis there. Review the proposed diff before explicitly authorizing a draft PR, then review the PR and its checks before merging manually. Usage caps are per instance, not global.
4. To reproduce the inference snapshot, run these commands from `hosted/` with an authenticated Vercel CLI and link to the preview project:

   ```sh
   npm ci --ignore-scripts
   vercel link
   vercel env pull .env.local
   node --env-file=.env.local build-snapshot.mjs
   ```

   The [builder](hosted/build-snapshot.mjs) verifies pinned SHA-256 checksums for official Tirion **0.6.0.998**, llama.cpp **b13642**, and **Qwen2.5-Coder 1.5B Instruct GGUF Q4_K_M** in Vercel Sandbox. Set `TIRION_SNAPSHOT` to the returned snapshot ID in the Vercel Production environment and redeploy. The snapshot does not expire and consumes storage until deleted.

## Run against your GitHub repository

[GitHub Pages](https://labishbardiya.github.io/row-103/) shows static run history only. For live runs, set up the local runner with Node.js 24:

```sh
git clone --branch review/night-20261223-0005 --single-branch https://github.com/labishbardiya/row-103.git
cd row-103
npm ci --ignore-scripts
```

Install Git (`git` on `PATH`) for live blob verification. Run `gh auth login` (repository Contents and Pull requests write access), then `npm run dashboard` and open [127.0.0.1:4103](http://127.0.0.1:4103). Put the Sonar Tirion CLI on `PATH` with the `openai-codex` profile (`gpt-6.2-sol` default). Replay needs macOS `sandbox-exec` or Linux `bwrap`. Local Ollama `qwen2.5vl:3b` is optional for separate investigation/review, not required by the dashboard. Install the SonarQube Cloud GitHub app and enable PR analysis for the repository: PASS requires a successful check on the exact draft head.

Use only a personally owned, non-fork repository and a trusted standalone UTF-8 `.mjs` file (≤64 KB); this is not for arbitrary apps. The only allowed static import is `node:sqlite`. The named synchronous export `createExporter(records)` takes `{id, timestamp, tenant}` records (unique integer `id`, integer `timestamp`, string `tenant`) and returns `{page, close}`. `page({tenant, timeDirection = 'asc', idDirection = 'asc', pageSize, cursor = null})` filters by tenant and sorts by timestamp then ID, each independently `asc` or `desc`. Use a positive safe integer `pageSize` and resume strictly after both keys. It returns `{rows, nextCursor}`: rows have the same fields, and the cursor is the last row’s `{timestamp, id}` or `null` at EOF. Call `close()` when done.

Connect `owner/repo` and the relative exporter path. The live runner reads the target repository’s GitHub default branch, not your local checkout. If you own `labishbardiya/row-103`, try `sample/exporter.mjs`: it is still broken on the default branch, `main`, while the review branch you cloned contains the repaired sample.

Start the run, watch live events, review any proposed diff, then explicitly approve publishing a draft PR. A clean replay needs no draft. After approval, the runner reuses a matching open draft if its only change from the reviewed base is the exact same exporter repair; otherwise it creates a new draft. When a reused draft shows PASS, the runner has revalidated the existing successful SonarQube Cloud check on that exact draft head, not started a fresh scan.

GitHub writes happen only after approval; the runner never merges. It holds one job in memory and polls Sonar for up to five minutes; use manual recheck afterward.

The runner executes exporter code locally and sends source to the configured Tirion model when repairing. Use trusted code only, keep secrets out of inputs, and keep the loopback dashboard unexposed.

## Set up a new live repair

Unlike the replay, this runs the workflow in real time and needs a configured AI provider. The workflow and recovery steps are unchanged; `shift.mjs` starts from the archived broken fixture and edits a separate candidate, not the tracked exporter.

- Use Node.js 24 and Git in a checkout of this repository.
- Put Tirion on `PATH` and configure it for your chosen provider. The defaults are `openai-codex` and `gpt-6.2-sol`. Set `ROW103_PROFILE` and `ROW103_MODEL` before starting to override them. Resume uses the saved choices.
- Run Ollama with `qwen2.5vl:3b` available locally. Candidate verification needs `/usr/bin/sandbox-exec` on macOS or a working `bwrap` on Linux.
- Install dependencies if needed, run the tests, and probe the repaired sample. To see the original failure, run `npm run probe -- fixtures/original.mjs` (expected exit 1).

```sh
node --version
git --version
npm ci --ignore-scripts
npm test
npm run probe
```

## Start a repair

- Use a fresh task ID. Read the event stream from another terminal and open the report after the run.

```sh
node shift.mjs start sample-repair
```

```sh
tail -f .row103/sample-repair/events.jsonl
```

```sh
cat .row103/sample-repair/report.json
```

- The Omega investigator diagnoses the replay evidence. Tirion edits a separate copy of the exporter. The Omega reviewer picks a mixed timestamp and ID sort order to prioritize when showing a failure. Once verification starts, the probe runs the full matrix and no-tie control regardless of that choice.
- For an already reviewed candidate, you can rerun the same probe directly. This command imports the candidate **without** the sandbox used by `shift.mjs`. Use it only on code you trust.

```sh
npm run probe -- .row103/sample-repair/candidate/exporter.mjs
```

- We used built-in workflow checkpoints created locally. Task state, checkpoints, the candidate, events, and the report stay under the Git-ignored `.row103/` directory. Dependencies, `.env*`, traces, and logs are also ignored. Keep secrets out of the checkout and task inputs. Configure provider credentials in Tirion, not in the sample. The shift leaves Git unchanged and does not commit or push.

## Drill an interruption separately

- Start a fresh task with a 60-second pause after `verify_started` and before the candidate probe.

```sh
ROW103_DRILL_PAUSE_MS=60000 node shift.mjs start sample-drill
```

- Watch from a second terminal once the event file exists.

```sh
tail -f .row103/sample-drill/events.jsonl
```

- When `verify_started` appears, confirm that its `pid` belongs to the `node shift.mjs start sample-drill` child. Use your system process monitor to stop only that PID, not its parent shell or process group. Wait for the child to exit.
- Resume the same task without the pause and read its report. Keep Git HEAD and the workflow inputs unchanged. Resume requires a valid checkpoint and checks the saved repair receipt and candidate when a repair has started.

```sh
node shift.mjs resume sample-drill
cat .row103/sample-drill/report.json
```

## Review before promoting

- Inspect the candidate diff yourself. Check tenant isolation, SQLite parameter binding, and exclusive continuation by both timestamp and ID in all sort orders. A local pass is not code review or Cloud approval.
- If the diff is sound, manually apply it to a branch and open a PR. Run the separate read-only pre-check with an authenticated `gh` that can access `labishbardiya/row-103`. Replace `123` with your PR number.

```sh
node gate.mjs 123
```

- The pre-check requires current successful SonarQube Cloud results on the PR and `main`, the candidate Actions check on the PR head or verified merge commit, and the harness check on `main`. Missing, stale, or non-passing evidence blocks it. Review any findings and rerun before deciding whether to merge manually.
- After opening a draft PR containing only the exporter fix, run the handover from the unchanged base checkout. Replace `123` with the draft PR number.

```sh
node handover.mjs sample-drill 123 > morning.md
```

The handover checks the candidate file bytes against the repair receipt, confirms that the PR base SHA matches the checkout, and checks the GitHub check results. A new patch needs new verification.

## NightWatch: historical live CLI (restricted)

This is not the judge replay and cannot reproduce the historical live run on an arbitrary repository or fresh clone. It requires the private local `.row103/validation-02/` evidence (`events.jsonl`, `report.json`, and `candidate/exporter.mjs`), [PR #1](https://github.com/labishbardiya/row-103/pull/1) at `1544568271201fe1ad9db06b78f500fcc461d2e5`, and `main` at `77fce82d7232424e95e7e5b053bf921a643d951d`. The gate and handover check the pinned GitHub revisions and the artifact.

With those prerequisites, use Node.js 24, authenticated `gh` on `PATH`, and the live Tirion and Ollama setup above. Choose a fresh ID for each invocation:

```sh
node nightwatch.mjs fresh-smoke-id --smoke
node nightwatch.mjs fresh-full-id
```

The full shift schedules 37 ten-minute slots over 370 real minutes, with 100 fresh synthetic cases per slot and a separate fresh Omega/Tirion repair. Redacted output goes to `runs/ID/night-shift.log` and `runs/ID/morning-report.md`. NightWatch does not push or merge.

A failed Sonar check on the exact revision with an allowlisted annotation triggers an isolated Tirion repair, with one verifier retry and a local patch if verified. `SONAR_TOKEN` can be used to look up a missing rule. The workflow holds if evidence is missing or the gate is stale. A local candidate needs a new full test run and fresh Sonar results.

## SonarQube Cloud evidence

See the [SonarQube Cloud summary for `main`](https://sonarcloud.io/summary/overall?id=labishbardiya_row-103&branch=main). The [scan of `ef35a848d9887aedcfc42294b2359d9963957cec`](https://github.com/labishbardiya/row-103/runs/157892825717) failed on rule `S4036`. Tirion fixed it by invoking Git as `/usr/bin/git` and setting a fixed `PATH`. See the [scan of the corrected commit `485dd3e`](https://github.com/labishbardiya/row-103/runs/157895120365).

MIT License.
