// Separate local experiment. No hosted calls, GitHub writes or overnight log changes.
import { prioritize } from './challenger.mjs';
import { consult, mixedFailures } from './live-specialists.mjs';
import { createExporter as original } from './fixtures/original.mjs';
import { createExporter as repaired } from './sample/exporter.mjs';
import { replay, runProbe } from './replay.mjs';

function mutation(brokenOrder) {
  return records => {
    const before = original(records);
    const after = repaired(records);
    return {
      page: options => (options.idDirection === brokenOrder ? before : after).page(options),
      close() { before.close(); after.close(); },
    };
  };
}

function challenge(factory, order) {
  const [timeDirection, idDirection] = order.split('/');
  const rows = Array.from({ length: 429 }, (_, index) => ({ tenant: 'night', timestamp: 1, id: index + 1 }));
  const result = replay(factory, rows, { tenant: 'night', timeDirection, idDirection, pageSize: 100 });
  return { order, missing: result.missing.length, firstMissing: result.missing[0] ?? null };
}

async function trial(brokenOrder) {
  const factory = brokenOrder ? mutation(brokenOrder) : repaired;
  const started = new Date().toISOString();
  const probe = runProbe(factory);
  const input = { cases: probe.cases, failures: probe.failures.length, controls: probe.noTieControl.cases,
    missing: probe.witness?.missing.length ?? 0, mixed: mixedFailures(probe.failures) };
  const choices = Object.keys(input.mixed).map(order => {
    const [timeDirection, idDirection] = order.split('/');
    return { order, options: { timeDirection, idDirection } };
  });
  let selected = null;
  if (!probe.ok) {
    await consult('review', input, () => {}, choice => { selected = choice; });
  }
  const checks = prioritize(choices, selected).map(item => challenge(factory, item.order));
  return { started, brokenOrder, input, askedReviewer: !probe.ok, selected, checks,
    verdict: probe.ok && checks.every(check => !check.missing) ? 'pass' : 'reject', ended: new Date().toISOString() };
}

for (const order of ['desc', 'asc', null]) {
  const row = await trial(order);
  console.log(JSON.stringify(row));
  if ((order && !row.selected) || row.verdict !== (order ? 'reject' : 'pass')) process.exitCode = 1;
}
