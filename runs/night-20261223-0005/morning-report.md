# NightWatch morning report

Run: `night-20261223-0005`. Integration commit: `e21f29081449869274ea27caf1aa763119d48d6e`.
Mode: unattended (6h 10m target). State: complete.
Started: 2026-12-22T18:35:07.977Z. Updated: 2026-12-23T00:45:07.948Z. Elapsed: 6h 10m 0s.
Completed 37 of 37 started cycles. Baseline SQLite failures: 1356/3700. Monitored PR #1 SQLite failures: 0/3700.
Gate failures: 0. Blocked validations: 0. Gaps over 15 min: 0. Missed slots: 0. Stress exceptions: 0.

## Monitored [PR #1](https://github.com/labishbardiya/row-103/pull/1) — validation-02 artifact
Only the approved PR artifact is eligible for candidate stress tests. The fresh worker is never a substitute.
Cycle 37: gate passed (passed). Artifact verified against main 77fce82d7232424e95e7e5b053bf921a643d951d, PR 1544568271201fe1ad9db06b78f500fcc461d2e5, and SHA-256 2aefefac84ef05956cfd96a17f03b086bc1facc1c608cb36a74befbf5af2f809.
[prSonar](https://github.com/labishbardiya/row-103/commit/1544568271201fe1ad9db06b78f500fcc461d2e5/checks?check_run_id=157902551381): passed (passed, conclusion success). Expected 1544568271201fe1ad9db06b78f500fcc461d2e5. Checked 1544568271201fe1ad9db06b78f500fcc461d2e5.
[mainSonar](https://github.com/labishbardiya/row-103/commit/77fce82d7232424e95e7e5b053bf921a643d951d/checks?check_run_id=157901881053): passed (passed, conclusion success). Expected 77fce82d7232424e95e7e5b053bf921a643d951d. Checked 77fce82d7232424e95e7e5b053bf921a643d951d.
[mainHarness](https://github.com/labishbardiya/row-103/actions/runs/51131064248/job/157901621265): passed (passed, conclusion success). Expected 77fce82d7232424e95e7e5b053bf921a643d951d. Checked 77fce82d7232424e95e7e5b053bf921a643d951d.
[prCandidate](https://github.com/labishbardiya/row-103/actions/runs/51131254702/job/157902277037): passed (passed, conclusion success). Expected 1544568271201fe1ad9db06b78f500fcc461d2e5. Checked 1544568271201fe1ad9db06b78f500fcc461d2e5.
Latest sweep (seed 2353774732): 100 baseline cases, 100 PR candidate cases. Triage: not invoked.
Reproducible synthetic example: `{"label":"original","seed":3430428296,"case":2,"size":23,"ties":10,"tenant":"night","timeDirection":"asc","idDirection":"desc","pageSize":7,"missing":2,"unexpected":0,"duplicates":0,"misordered":false,"loop":null}`.

## Fresh run worker — separate integration artifact
- fresh worker: completed. Decision: local-verification-passed-sonar-required. Repair SHA-256: 2aefefac84ef05956cfd96a17f03b086bc1facc1c608cb36a74befbf5af2f809. Worker base: e21f29081449869274ea27caf1aa763119d48d6e.

## Gaps, errors, and triage history
None recorded.

See [structured log](./night-shift.log) for all cycle evidence.

**Recommendation (human signoff only):** Review PR #1 and the run evidence, then explicitly sign off before any promotion.
