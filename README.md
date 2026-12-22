# Night Shift — Row 103

Row 103 catches paginated exports that finish successfully but silently skip records.

The sample returns `101 102 | 104` instead of `101 102 | 103 104` (`|` marks the page break). Rows 102 and 103 share a timestamp, so continuing by timestamp alone skips 103. The replay checks first-page evidence as well as the final output, so it can check where pagination resumes, not just which records came back. Night Shift asks Tirion for a repair and checks it without changing the tracked exporter. All records are synthetic.

Sonar Tirion authored the project code, tests and documentation and edits the exporter at runtime. Codex handled research, design, prompts, review, test execution and Git operations. Future AGI Omega coordinates two local Qwen agents via Ollama and runs the verification tools.

## Set up and reproduce

- Use Node.js 24 and Git in a checkout of this repository.
- Put Tirion on `PATH` and configure it for your chosen provider. The defaults are `openai-codex` and `gpt-6.2-sol`. Set `ROW103_PROFILE` and `ROW103_MODEL` before starting to override them. Resume uses the saved choices.
- Run Ollama with `qwen2.5vl:3b` available locally. Candidate verification needs `/usr/bin/sandbox-exec` on macOS or a working `bwrap` on Linux.
- Install dependencies, run the tests, and probe the baseline. The unchanged probe outputs JSON and intentionally exits 1 on the baseline.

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

## NightWatch

Use Node.js 24, an authenticated `gh` on `PATH`, and the Tirion and Ollama setup above. Use a different fresh ID for each invocation.

```sh
node nightwatch.mjs <fresh-id> --smoke
node nightwatch.mjs <fresh-id>
```

The full shift schedules 37 ten-minute slots over 370 real minutes, with 100 fresh synthetic cases per slot and a separate fresh Omega/Tirion repair. The gate and handover inspect GitHub Sonar checks and PR content. Redacted output goes to `runs/ID/night-shift.log` and `runs/ID/morning-report.md`. NightWatch does not push or merge.

The private implementation is bound to reviewed PR1 and its `validation-02` evidence in `.row103`. The files `events.jsonl`, `report.json`, and `candidate/exporter.mjs` under `.row103/validation-02/` are required only for pinned evidence. You cannot reproduce the live check without access.

A failed Sonar check on the exact revision with an allowlisted annotation triggers an isolated Tirion repair, with one verifier retry and a local patch if verified. `SONAR_TOKEN` can be used to look up a missing rule. The workflow holds if evidence is missing or the gate is stale. A local candidate needs a new full test run and fresh Sonar results.

## SonarQube Cloud evidence

See the [SonarQube Cloud summary for `main`](https://sonarcloud.io/summary/overall?id=labishbardiya_row-103&branch=main). The [scan of `ef35a848d9887aedcfc42294b2359d9963957cec`](https://github.com/labishbardiya/row-103/runs/157892825717) failed on rule `S4036`. Tirion fixed it by invoking Git as `/usr/bin/git` and setting a fixed `PATH`. See the [scan of the corrected commit `485dd3e`](https://github.com/labishbardiya/row-103/runs/157895120365).

MIT License.
