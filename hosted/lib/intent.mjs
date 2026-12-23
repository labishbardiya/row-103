import { validLocation } from './impact.mjs';

const unknown = () => ({ action: 'unknown' });
const commands = new Set(['start', 'scan', 'status', 'report', 'settings']);
const file = /\.(?:js|mjs|cjs|ts|tsx|py|sql)$/;
const command = /^\/(\w+)(?:@\w+)?(?: (.+))?$/;

function trimEnding(text, punctuation) {
  let end = text.length;
  while (end && punctuation.includes(text[end - 1])) end--;
  return text.slice(0, end);
}

function target(text) {
  const result = {};
  for (const token of text.split(/\s+/)) {
    const word = trimEnding(token.replace(/^[("`']+/, ''), ")\"`',.!?;:");
    const value = word.replace(/^https:\/\/github\.com\//i, '');
    if (value === word && file.test(word)) {
      if (result.path || !validLocation('a/b', word)) return null;
      result.path = word;
    } else if (word.includes('/')) {
      const repo = value.replace(/\/$/, '').replace(/\.git$/, '');
      if (result.repo || !validLocation(repo, 'a.js')) return null;
      result.repo = repo;
    }
  }
  return result;
}

function scopeOf(text) {
  if (/\b(changes|pushed|commits?|diffs?)\b/.test(text)) return 'changes';
  if (/\bsessions?\b/.test(text)) return 'sessions';
  if (/\b(export\w*|csv|cursor|pagination|duplicates?|skipped|missing)\b/.test(text)) return 'exports';
}

function investigation(action, text, context) {
  const fields = target(text);
  if (!fields) return unknown();
  const lower = text.toLowerCase();
  const repo = fields.repo ?? context.repo;
  const same = repo && repo.toLowerCase() === context.repo?.toLowerCase();
  const path = fields.path ?? (same ? context.path : undefined);
  const followUp = action === 'confirm' || /\b(again|same|retry)\b/.test(lower);
  const scope = scopeOf(lower) ?? (followUp && same ? context.scope : undefined);
  const morning = /\bmorning\b/.test(lower) || (followUp && same && context.morning === true);
  return { action, ...(repo && { repo }), ...(path && { path }), ...(scope && { scope }), ...(morning && { morning }) };
}

const direct = [
  ['pause', /^(?:pause|hold)(?: the (?:scan|run)| it| for now)?$/],
  ['cancel', /^(?:stop|cancel|abort)(?: the (?:scan|run)| it| for now)?$/],
  ['resume', /^(?:resume|continue)(?: the (?:scan|run)| it)?$/],
  ['unlink', /^(?:unlink|disconnect)(?: my account| telegram)?$/],
  ['approve', /^(?:approve|(?:create|open|prepare) (?:a |the )?draft (?:pr|pull request))$/],
  ['settings', /^(?:settings|preferences|change repo(?:sitory)?)$/],
  ['status', /^(?:status|progress|view progress|how(?:'s| is) it going|are (?:you|we) done|what's happening)$/],
  ['report', /^(?:what did you find|(?:show me |get |send )?(?:the |my )?(?:last |latest )?(?:results?|report|findings)|anything wrong)$/],
  ['explain', /^(?:why\b|explain\b)/],
  ['diff', /^(?:show|view|review|see)(?: me)? (?:the |your )?(?:fix|patch|changes|diff|repair)$/],
];

const positive = /^(?:yes|yeah|yep|sure|ok(?:ay)?|confirm|go ahead)(?:,? (?:go ahead|especially (?:the )?session quer(?:y|ies)))?$/;
const request = /\b(scan|check|investigate|look into|take a look|make sure|try that again|retry|what about duplicate records)\b/;

function refused(phrase) {
  // A "don't merge" instruction limits the work to a scan, which is always read-only.
  return /\b(no|not|never|don't|dont|stop|avoid)\b/.test(phrase.replace(/don't merge\b/g, ''));
}

function parseCommand(raw, context) {
  const [, name, args] = command.exec(raw) ?? [];
  if (!commands.has(name) || (args && !['start', 'scan'].includes(name))) return unknown();
  if (name !== 'scan') return { action: name };
  if (args && refused(args.toLowerCase())) return unknown();
  return investigation('scan', args ?? '', context);
}

// An intent is only a suggestion. The controller binds confirmations to a pending
// scan and must require a separate, authenticated review for a draft PR.
export function interpret(text, context = {}) {
  if (typeof text !== 'string' || text.length > 4096) return unknown();
  const raw = text.trim().replace(/\s+/g, ' ').replaceAll('’', "'");
  if (raw.startsWith('/')) return parseCommand(raw, context);
  const phrase = trimEnding(raw.toLowerCase(), '.!?').replace(/^(?:please |can you |could you )/, '');
  if (!phrase) return unknown();
  for (const [action, pattern] of direct) {
    if (pattern.test(phrase)) return { action };
  }
  if (refused(phrase)) return unknown();
  if (positive.test(phrase)) return investigation('confirm', raw, context);
  if (/\b(?:other|different|another) repo(?:sitory)?\b/.test(phrase) && !raw.includes('/')) return unknown();
  if (request.test(phrase)) return investigation('scan', raw, context);
  return unknown();
}
