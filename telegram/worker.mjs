import { runScan } from '../hosted/api/run.mjs';
import { changedFiles } from './changes.mjs';

export function brief(r) {
  const first = r.findings[0];
  const summary = first
    ? r.findings.length +
      (r.findings.length === 1 ? ' finding. Line ' : ' findings. Line ') +
      first.line +
      ': ' +
      first.message.slice(0, 260)
    : 'No supported timestamp issue detected. Other query patterns may be missed.';
  const result = { path: r.path, base: r.base, summary };
  if (typeof r.proposed === 'string' && typeof r.original === 'string') {
    const previous = r.original.split('\n'),
      next = r.proposed.split('\n');
    const index = previous.findIndex((line, i) => next[i] !== line);
    // Avoid forwarding source lines, literals, or unrelated comments into chat.
    result.diff =
      r.path +
      ' — first edit near line ' +
      (index < 0 ? previous.length + 1 : index + 1) +
      '. Review the proposed tie-breaker and cursor policy in the dashboard.';
    result.check =
      'Tirion: ' +
      r.repairStatus +
      '. ' +
      (r.challenge?.cases
        ? 'Synthetic failures: ' +
          r.challenge.before +
          ' → ' +
          r.challenge.after +
          ' across ' +
          r.challenge.cases +
          ' tests. ' +
          (r.challenge.ok ? 'Passed.' : 'Review required.')
        : 'No independent test result.');
  }
  return result;
}

export async function work(store, task, { scan = runScan, discover = changedFiles } = {}) {
  const { login, job } = task;
  try {
    const selection = job.paths
      ? job
      : job.scope === 'changes'
        ? await discover(job.repo, login, job.started)
        : { paths: [job.path] };
    if (
      !store.change(task, (j) => {
        j.paths = selection.paths;
        j.limited = !!selection.limited;
      })
    )
      return;
    for (const path of selection.paths.slice(job.results.length)) {
      if (
        !store.change(task, (j) => {
          j.step = 'Checking ' + path;
        })
      )
        return;
      let result;
      try {
        const update = (message) =>
          store.change(task, (j) => {
            if (j.state === 'running') j.step = message;
          });
        result = brief(await scan(job.repo, path, null, update, { chatLogin: login }));
      } catch {
        result = { path, error: true };
      }
      if (!store.change(task, (j) => j.results.push(result))) return;
    }
    store.change(task, (j) => {
      j.state = j.results.some((r) => r.error) ? 'incomplete' : 'complete';
      if (!j.results.length) j.problem = 'No supported files in the sampled changes.';
    });
  } catch {
    store.change(task, (j) => {
      j.state = 'failed';
      j.problem = 'Could not inspect GitHub changes. Try again with /scan.';
    });
  }
}
