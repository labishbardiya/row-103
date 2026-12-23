import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const runId = 'night-20261223-0005';
const base = 'e21f29081449869274ea27caf1aa763119d48d6e';
const originalHash = '58610a7b69d28b1ab6a159c30c690c5809377b32123093a2ee3e59d57575a7c1';
const fixedHash = '2aefefac84ef05956cfd96a17f03b086bc1facc1c608cb36a74befbf5af2f809';
const logHash = '15f2831d87d7369bc111edc496d57a525a345978a831ec33b76af074c4460131';
const receiptHash = '6db41dc0cdaa1f0e0c47434602d33940c12972e8f7aaa228871dd66b88293b9d';
const cycleCount = 37;
const sixHours = 6 * 60 * 60 * 1000;
const stages = ['cycle.start', 'gate.result', 'validation.result', 'stress.result', 'cycle.result'];
const stressKeys = ['cases', 'originalFailures', 'newFailures', 'candidateCases', 'exceptions'];

function requireMatch(ok, message) {
  if (!ok) throw new Error(message);
}

function readPinned(path, expected) {
  const data = readFileSync(new URL(path, import.meta.url));
  requireMatch(createHash('sha256').update(data).digest('hex') === expected, `SHA-256 mismatch: ${path}`);
  return data.toString('utf8');
}

function payload({ at, elapsedMs, event, runId, integrationSha, cycle, ...data }) {
  return data;
}

function gatePassed(gate, prHead, mainHead) {
  return gate?.ok === true && gate.reason === 'passed' &&
    Object.entries({ prSonar: prHead, prCandidate: prHead, mainSonar: mainHead, mainHarness: mainHead })
      .every(([key, head]) => {
        const check = gate.checks?.[key];
        return typeof head === 'string' && check?.ok === true && check.conclusion === 'success' &&
          check.expectedSha === head && check.sha === head;
      });
}

function workload(rows) {
  const events = name => rows.filter(row => row.event === name);
  const responses = events('model_response');
  const starts = events('cycle.start');
  const ends = events('cycle.result');
  const workerEnd = events('worker.result')[0].elapsedMs;
  const workerMs = workerEnd - events('worker.start')[0].elapsedMs;
  // The first cycle ran concurrently with the worker. Count its overlap only once.
  const cyclesMs = ends.reduce((sum, row, i) => sum + row.elapsedMs - starts[i].elapsedMs, 0);
  const unionMs = workerMs + ends.slice(1).reduce((sum, row, i) => sum + row.elapsedMs - starts[i + 1].elapsedMs, 0);
  requireMatch(starts[0].elapsedMs >= events('worker.start')[0].elapsedMs &&
    ends[0].elapsedMs <= workerEnd && workerEnd < starts[1].elapsedMs &&
    starts.slice(1).every((row, i) => row.elapsedMs >= ends[i].elapsedMs), 'Unexpected interval overlap');
  const repair = events('repair_completed');
  const scans = new Set(events('gate.result').map(row => row.checks.prSonar.checkId));
  requireMatch(responses.length === 2 && responses.every(row => row.accepted) &&
    responses[1].response === events('verify_started')[0].priority &&
    repair.length === 1 && scans.size === 1, 'Decision trail mismatch');
  console.log(`Investigator: ${responses[0].response} Reviewer priority: ${responses[1].response}. Tirion usage: ${JSON.stringify(repair[0].repair.usage)}.`);
  console.log(`Worker window ${workerMs} ms, cycle windows ${cyclesMs} ms, combined without overlap ${unionMs} ms. Outside recorded windows ${rows.at(-1).elapsedMs - unionMs} ms.`);
  console.log(`PR Sonar check IDs across ${ends.length} gate reads: ${[...scans].join(', ')}. Failed-gate triage calls: 0.`);
}

async function reproduce() {
  requireMatch(process.versions.node.split('.')[0] === '24', 'Node.js 24 is required');
  readPinned('fixtures/original.mjs', originalHash);
  readPinned('sample/exporter.mjs', fixedHash);
  const rows = readPinned(`runs/${runId}/night-shift.log`, logHash).trimEnd().split('\n').map(line => JSON.parse(line));
  const receipt = JSON.parse(readPinned(`runs/${runId}/post-run-verification.json`, receiptHash));
  const [start] = rows;
  const end = rows.at(-1);
  const wallMs = Date.parse(end.at) - Date.parse(start.at);
  requireMatch(start.event === 'run.start' && start.mode === 'unattended' && end.event === 'run.end' &&
    end.phase === 'complete' && end.lastCompletedCycle === cycleCount, 'Historical run did not complete');
  requireMatch(wallMs >= sixHours && end.elapsedMs - start.elapsedMs >= sixHours, 'Historical run lasted less than six hours');
  requireMatch(rows.every((row, i) => {
    const previous = rows[i - 1];
    return row.runId === runId && row.integrationSha === base && Number.isFinite(Date.parse(row.at)) &&
      Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0 &&
      (!previous || (Date.parse(row.at) >= Date.parse(previous.at) && row.elapsedMs >= previous.elapsedMs));
  }), 'Historical run identity or event chronology mismatch');
  requireMatch(receipt.run === runId && receipt.base === base && receipt.runLogSHA256 === logHash &&
    receipt.exporterSHA256 === fixedHash && Date.parse(receipt.verifiedAt) >= Date.parse(end.at) &&
    receipt.reviewGate?.ok === true, 'Post-run verification receipt mismatch');

  const handoffs = rows.filter(row => row.event === 'handoff');
  const checkpoints = rows.filter(row => row.event === 'workflow.checkpointed');
  const workerResults = rows.filter(row => row.event === 'worker.result');
  const nodes = ['input', 'scan', 'investigate', 'repair', 'review', 'verify', 'output'];
  const worker = 'fresh worker';
  requireMatch(handoffs.length === 4 && handoffs.every((row, i) => row.worker === worker &&
    row.from === nodes[i + 1] && row.to === nodes[i + 2]), 'Historical worker handoffs mismatch');
  requireMatch(checkpoints.length === 8 && new Set(checkpoints.map(row => row.checkpointId)).size === 8 &&
    checkpoints.every((row, i) => row.worker === worker && typeof row.checkpointId === 'string' &&
      isDeepStrictEqual(row.completedNodeIds, nodes.slice(0, i + 1))), 'Historical worker checkpoints mismatch');
  requireMatch(workerResults.length === 1 && workerResults[0].label === worker &&
    workerResults[0].status === 'completed' && workerResults[0].hash === fixedHash &&
    workerResults[0].baseHead === base, 'Historical worker did not complete with the pinned repair');

  // Import the executable fixtures only after checking their bytes.
  const { createExporter: original } = await import('./fixtures/original.mjs');
  const { createExporter: fixed } = await import('./sample/exporter.mjs');
  const { FIXTURE, replay } = await import('./replay.mjs');
  const { sweep } = await import('./nightwatch.mjs');
  const options = { tenant: 'night', pageSize: 2 };
  const before = replay(original, FIXTURE, options);
  const after = replay(fixed, FIXTURE, options);
  requireMatch(!before.ok && isDeepStrictEqual(before.pages, [[101, 102], [104]]) &&
    isDeepStrictEqual(before.missing, [103]), 'Original SQLite fixture replay mismatch');
  // The full second page advertises a cursor; the next SQLite read discovers EOF.
  requireMatch(after.ok && isDeepStrictEqual(after.pages, [[101, 102], [103, 104], []]), 'Repaired SQLite fixture replay mismatch');

  const cycleRows = rows.filter(row => row.cycle !== undefined);
  requireMatch(cycleRows.length === cycleCount * stages.length, 'Historical cycle event count mismatch');
  const totals = Object.fromEntries(stressKeys.map(key => [key, 0]));
  for (let cycle = 1; cycle <= cycleCount; cycle++) {
    const offset = (cycle - 1) * stages.length;
    const events = cycleRows.slice(offset, offset + stages.length);
    requireMatch(events.every((row, i) => row.cycle === cycle && row.event === stages[i]), `Cycle ${cycle}: event sequence mismatch`);
    const [, gate, validation, stress, result] = events.map(payload);
    requireMatch(validation.ok === true && validation.sha256 === fixedHash && validation.pr === start.pr &&
      gatePassed(gate, validation.prHead, validation.baseHead) && isDeepStrictEqual(result.gate, gate) &&
      isDeepStrictEqual(result.validation, validation) && result.triage === null &&
      isDeepStrictEqual(result.errors, []), `Cycle ${cycle}: historical gate or validation failed`);
    const actual = sweep(cycle, fixed);
    requireMatch(actual.cases === 100 && actual.candidateCases === 100 && actual.newFailures === 0 &&
      actual.exceptions === 0 && isDeepStrictEqual(actual, stress) && isDeepStrictEqual(actual, result.stress),
      `Cycle ${cycle}: SQLite sweep mismatch (counts, example, or seed)`);
    for (const key of stressKeys) totals[key] += actual[key];
  }
  requireMatch(isDeepStrictEqual(end.totals, {
    ...totals, gateFailures: 0, blockedCycles: 0, gaps: 0, missedSlots: 0,
  }), 'Historical run totals mismatch');

  workload(rows);
  const formatPages = result => result.pages.filter(page => page.length).map(page => page.join(' ')).join(' | ');
  console.log(`Verified ${runId}: four SHA-256 pins matched (original, repair, log, receipt).`);
  console.log(`Historical run: ${start.at} to ${end.at}; ${(wallMs / 3600000).toFixed(2)}h wall time, ${end.elapsedMs} ms recorded elapsed.`);
  console.log(`Historical evidence: ${cycleCount} successful cycles with gate and artifact validation, ${handoffs.length} handoffs, ${checkpoints.length} checkpoints.`);
  console.log(`Local SQLite replay (tenant night, pageSize 2):\n  Original: ${formatPages(before)}\n  Repaired: ${formatPages(after)}`);
  console.log(`Local deterministic sweep: ${cycleCount} cycles matched recorded counts, examples, and seeds.`);
  console.log(`Totals: ${totals.originalFailures}/${totals.cases} original failures; ${totals.newFailures}/${totals.candidateCases} repaired failures; ${totals.exceptions} exceptions.`);
}

try {
  await reproduce();
} catch (error) {
  console.error(`Reproduction failed: ${error.message}`);
  process.exitCode = 1;
}
