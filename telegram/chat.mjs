import { randomBytes } from 'node:crypto';
import { interpret } from '../hosted/lib/intent.mjs';
import { validLocation } from '../hosted/lib/impact.mjs';
import { targets } from '../hosted/lib/telegram-link.mjs';

export const commands = [
  ['start', 'Connect your GitHub account'],
  ['scan', 'Check a public SQL source file'],
  ['status', 'See progress or stop a run'],
  ['report', 'Read the latest findings'],
  ['settings', 'Manage target, notifications and connection'],
].map(([command, description]) => ({ command, description }));
export const active = (job) => ['queued', 'running', 'paused'].includes(job?.state);
const id = () => randomBytes(8).toString('hex');
const button = (text, action, key) => ({ text, callback_data: action + ':' + key });
const link = (text, url) => ({ text, url });
const say = (text, ...rows) => ({
  text,
  ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
});
const help =
  'Try “We switched to cursor pagination. Can you check for skipped rows?” Or send /scan owner/repo file.sql.';
const targetName = (t) => t.repo + (t.scope === 'changes' ? ' — today’s authored changes' : ' / ' + t.path);
const day = 86400000;
export function nextMorning(now) {
  const at = Math.floor(now / day) * day + 150 * 60000; // 08:00 Asia/Kolkata
  return at > now ? at : at + day;
}
const repeatTime = (now) => nextMorning(now + 8 * 3600000) - 8 * 3600000;

function propose(s, request, now) {
  if (active(s.job)) return progress(s.job);
  if (s.job && !s.job.sent)
    return say(
      'A report is queued for delivery. Use /report to read it now or cancel the reminder before starting another scan.',
    );
  const { repo, path, scope, morning } = request;
  if (!validLocation(repo, scope === 'changes' ? 'changes.sql' : path)) {
    s.pending = null;
    return say('Which public repository and file? Send /scan owner/repo src/query.sql.');
  }
  const key = id();
  s.pending = { repo, path, scope, morning, requested: now, key, expires: now + 600000 };
  const plan =
    scope === 'changes'
      ? 'I’ll check up to four supported files from your five latest default-branch commits today (IST).'
      : 'I’ll check SQL for timestamp ties and skipped rows. I won’t access customer data.';
  return say(
    targetName(s.pending) +
      '\n' +
      plan +
      (morning ? ' I’ll send the result at 8 AM IST.' : '') +
      '\nStart a read-only scan?',
    [button('Yes, go ahead', 'confirm', key), button('Change target', 'change', key)],
    [button('Cancel', 'cancel', key)],
  );
}

export function progress(j) {
  if (!j) return say('No scans yet. ' + help);
  if (!active(j)) return say('Last run — ' + j.state + '. Use /report for details.');
  return say(
    targetName(j) +
      (j.scope === 'sessions' ? '\nI’ll check the file containing your session queries for timestamp ties.' : '') +
      '\n' +
      j.state +
      ' — ' +
      (j.step || 'Waiting for a worker') +
      '\n' +
      j.results.length +
      ' files checked.',
    [
      button('Refresh', 'status', j.key),
      button(j.state === 'paused' ? 'Resume' : 'Pause', j.state === 'paused' ? 'resume' : 'pause', j.key),
      button('Cancel', 'cancel', j.key),
    ],
  );
}

export function queue(s, request, now) {
  s.pending = null;
  if (request.path) s.target = { repo: request.repo, path: request.path };
  s.job = {
    ...request,
    key: id(),
    started: request.requested ?? now,
    state: 'queued',
    results: [],
    due: request.morning ? nextMorning(now) : now,
  };
  return progress(s.job);
}

export function report(j, origin) {
  if (!j || active(j)) return progress(j);
  const notes = [targetName(j), j.state];
  if (j.problem) notes.push(j.problem);
  if (j.limited) notes.push('Coverage limited. Some changes were outside the scan.');
  const buttons = [];
  for (const r of j.results) {
    if (r.error) {
      notes.push(r.path + ' — could not scan.');
      continue;
    }
    notes.push(r.path + ' @ ' + r.base.slice(0, 8) + '\n' + r.summary);
    if (r.check) notes.push(r.check);
    const url = new URL('/', origin);
    url.search = new URLSearchParams({ repo: j.repo, path: r.path, base: r.base }).toString();
    url.hash = 'scan';
    buttons.push([link('Review ' + r.path.slice(-36), url.href)]);
  }
  if (j.results.some((r) => r.diff))
    buttons.push([button('Show fix', 'diff', j.key), button('Why?', 'explain', j.key)]);
  return say(notes.join('\n').slice(0, 3900), ...buttons);
}

function settings(s) {
  s.menu = id();
  return say(
    'Connected as @' +
      s.login +
      '\n' +
      (s.target?.path ? targetName(s.target) : 'Choose a file with /scan') +
      '\nDaily scan at midnight IST, report at 8 AM IST. ' +
      (s.daily ? 'Enabled.' : 'Off.'),
    [button('LeverageAI', 'leverage', s.menu), button('Row 103', 'sample', s.menu)],
    [
      button(s.daily ? 'Disable daily scan' : 'Enable daily scan', 'daily', s.menu),
      button('Disconnect', 'unlink', s.menu),
    ],
  );
}

function manage(s, action, now) {
  if (action === 'daily') {
    if (!s.daily && !validLocation(s.target?.repo, s.target?.path))
      return say('Choose a file with /scan first.');
    s.daily = s.daily ? null : { ...s.target, next: repeatTime(now) };
  }
  if (['sample', 'leverage'].includes(action)) {
    s.target = targets[Number(action === 'sample')];
    s.pending = null;
    s.daily = null;
  }
  return settings(s);
}

export function respond(s, { text = '', callback }, now, origin) {
  if (!s.login)
    return say('Connect your GitHub account to get started.', [
      link('Connect GitHub', origin + '/telegram.html'),
    ]);
  if (s.pending?.expires <= now) s.pending = null;
  const j = s.job;
  const request = interpret(text, s.pending || s.target || {});
  let action = request.action;
  if (callback) {
    const [verb, key] = callback.split(':');
    const expected = ['daily', 'unlink', 'sample', 'leverage'].includes(verb)
      ? s.menu
      : ['change', 'confirm'].includes(verb) || (verb === 'cancel' && s.pending)
        ? s.pending?.key
        : j?.key;
    if (!expected || key !== expected) return say('That button expired. Use /status or /settings.');
    action = verb;
  }
  if (action === 'unlink') {
    for (const key of Object.keys(s)) delete s[key];
    return say('Disconnected. Your saved target, schedule and results were cleared.');
  }
  if (['settings', 'sample', 'leverage', 'daily'].includes(action)) return manage(s, action, now);
  if (action === 'start') return say('Hi @' + s.login + '. ' + help);
  if (action === 'change') {
    s.pending = null;
    return say('Send /scan owner/repo path/to/file.sql');
  }
  if (action === 'scan') return propose(s, request, now);
  if (action === 'confirm') {
    if (!s.pending || active(j)) return say('No pending request. ' + help);
    if (request.scope === 'sessions' && s.pending.scope !== 'sessions' && s.pending.path !== targets[0].path)
      return say('Which file contains the session queries? Send /scan owner/repo path/to/file.sql');
    if (request.scope === 'sessions') s.pending.scope = 'sessions';
    return queue(s, s.pending, now);
  }
  if (action === 'cancel' && s.pending) {
    s.pending = null;
    return say('Request cancelled.');
  }
  if (action === 'status') return progress(j);
  if (action === 'report') return report(j, origin);
  if (action === 'cancel' && j && !active(j) && !j.sent) {
    j.sent = true;
    return say('Morning reminder cancelled.');
  }
  if (['pause', 'cancel', 'resume'].includes(action)) {
    if (!active(j)) return say('There’s no active scan.');
    if (action === 'cancel') {
      j.state = 'cancelled';
      j.sent = true;
      return say('Cancelled. Any in-flight file will finish read-only and its result will be discarded.');
    }
    if (action === 'pause') {
      j.state = 'paused';
      j.step = 'Paused at the file boundary. An in-flight file may still finish.';
    }
    if (action === 'resume' && j.state === 'paused') {
      j.state = 'queued';
      j.step = 'Resuming';
    }
    return progress(j);
  }
  if (action === 'approve')
    return say(
      'Open /report, then review the exact change in the signed-in dashboard. Only you can authorize a draft there. I never merge.',
    );
  if (action === 'explain')
    return say(
      'A timestamp can belong to several rows. A timestamp-only cursor skips the rest of a tied group. A stable unique ID can break the tie, but it doesn’t prove which row came last.',
    );
  if (action === 'diff')
    return say(
      j?.results
        .map((r) => r.diff)
        .filter(Boolean)
        .join('\n')
        .slice(0, 3800) || 'No proposed change yet. Check /report.',
    );
  return say(help);
}
