# Night Shift — Row 103

The sample exporter loses records when rows with the same timestamp land on opposite sides of a page break. Night Shift finds the missing row, asks Tirion for a repair, and checks the result without changing the tracked exporter. All records are synthetic.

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

- Task state, checkpoints, the candidate, events, and the report stay under the Git-ignored `.row103/` directory. Dependencies, `.env*`, traces, and logs are also ignored. Keep secrets out of the checkout and task inputs. Configure provider credentials in Tirion, not in the sample. The shift leaves Git unchanged and does not commit or push.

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

- The pre-check requires current successful SonarQube Cloud results on the PR and `main`, the candidate Actions check on the PR head or verified merge commit, and the harness check on `main`. Missing, stale, or non-passing evidence blocks it. Review any findings and rerun before deciding whether to merge manually. No Cloud gate pass or six-hour run is claimed.

MIT License.
