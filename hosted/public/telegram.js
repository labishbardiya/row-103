import {consumeScan} from './scan-stream.js';
let pending;
const byId = id => document.getElementById(id);
const chat = byId('conversation');
const stories = {
  launch: "We're launching tomorrow and just imported 50k users. Can you check if our exports are going to miss anyone?",
  migration: "Just switched from offset to cursor pagination because the API was getting slow. Make sure we didn't break anything.",
  morning: 'Check the changes I pushed today. Let me know in the morning if anything looks off.',
};
let story;
const actions = document.createElement('div');
actions.className = 'replies';

function bubble(text, mine = false) {
  const node = document.createElement('p');
  if (mine) node.className = 'mine';
  node.textContent = text;
  chat.append(node);
}

function reply(text, choices = []) {
  bubble(text);
  actions.replaceChildren();
  for (const [label, target] of choices) {
    const item = document.createElement(typeof target === 'string' ? 'a' : 'button');
    item.textContent = label;
    if (item.tagName === 'A') item.href = target;
    else item.onclick = () => {
      actions.remove();
      bubble(label, true);
      target();
    };
    actions.append(item);
  }
  chat.append(actions);
  chat.scrollTop = chat.scrollHeight;
}

function exampleReport() {
  if (story === 'migration') {
    reply('Recorded LeverageAI check, line 220\n\nWhen two sessions shared a timestamp, either could win. The query failed 15 of 48 synthetic tests. Adding an ID tie-breaker brought that to zero. You still decide whether that ordering makes sense.', [
      ['Review PR #6', 'https://github.com/labishbardiya/LeverageAI/pull/6'],
      ['Try morning review', () => start('morning')],
    ]);
  } else if (story === 'morning') {
    reply('Archived exporter report, Dec 23\n\n37 cycles over 6h 10m. The original failed 1,356 of 3,700 synthetic cases. The repair passed all 3,700. This archive is separate from your commits.', [
      ['Open report', './#report'], ['See cycle history', './#cycles'],
    ]);
  } else {
    reply('In the 429-row replay, the first page ends at record 100. All the timestamps match, so the old cursor skips 329 records. Using the ID too brings all 429 back.', [
      ['Replay export', './#replay'], ['Try a migration', () => start('migration')],
    ]);
  }
}

async function liveScan() {
  if (pending) return;
  const controller = new AbortController();
  pending = controller;
  const repo = 'labishbardiya/LeverageAI';
  const path = 'src/lib/db/postgres.ts';
  reply('Checking the public LeverageAI example…', [['Stop watching', cancel]]);
  const state = actions.previousElementSibling;
  try {
    const response = await fetch('/api/run', {
      method: 'POST', credentials: 'omit', headers: {'content-type': 'application/json'},
      body: JSON.stringify({repo,path}), signal: controller.signal,
    });
    const result = await consumeScan(response, message => {state.textContent = message;});
    if (pending !== controller) return;
    if (result.repo !== repo || result.path !== path || !/^[a-f0-9]{40}$/.test(result.base)) {
      throw new Error('The response did not match the selected file.');
    }
    const test = result.challenge;
    const first = result.findings?.[0];
    const finding = first ? 'Line ' + first.line + ' — ' + first.message : 'No supported finding.';
    const check = test?.cases ? 'Synthetic failures: ' + test.before + ' → ' + test.after +
      ' across ' + test.cases + ' tests. ' + (test.ok ? 'Passed.' : 'Review required.') : 'No independent test result.';
    state.textContent = 'Live result for ' + repo + ' @ ' + result.base.slice(0,8);
    reply([finding,check,'Tirion: ' + result.repairStatus + '. No PR created.'].join('\n\n'), [
      ['Open scanner', './#scan'], ['Try morning review', () => start('morning')],
    ]);
  } catch (error) {
    if (!controller.signal.aborted) reply(error.message || 'The scan did not finish.', [['Retry', liveScan]]);
  } finally {
    if (pending === controller) pending = null;
  }
}

function sessions() {
  choose('migration');
  reply("Got it. I'll focus on the session query in src/lib/db/postgres.ts and check what happens when two sessions have the same timestamp.", [
    ['Run live scan', liveScan], ['See recorded check', exampleReport], ['Cancel', cancel],
  ]);
}

function cancel() {
  const message = pending ? 'Stopped watching. The server may finish the read-only scan.' : 'Preview stopped. Nothing was sent.';
  pending?.abort();
  pending = null;
  reply(message, [['Restart', () => start(story)]]);
}

function prompt() {
  if (story === 'migration') {
    reply("I'll check for skipped records and unstable ordering. Should I use LeverageAI?", [
      ['yeah, especially the session queries', sessions], ['Change repository', './#scan'], ['Cancel', cancel],
    ]);
  } else if (story === 'morning') {
    reply("Which file changed? I can check a specific query for ordering issues. Here's an example of what the morning report looks like.", [
      ['See archived report', exampleReport], ['Select a file', './#scan'],
    ]);
  } else {
    reply("Let's check what happens when users share a signup time. I can show you how a page boundary drops records using synthetic rows. Your customer data stays out of the chat.", [
      ['Show me', exampleReport], ['Select a file', './#scan'],
    ]);
  }
}

function choose(name) {
  story = name;
  for (const button of document.querySelectorAll('[data-story]')) {
    button.setAttribute('aria-pressed', String(button.dataset.story === story));
  }
}
function start(name) {
  pending?.abort();
  pending = null;
  choose(name);
  chat.replaceChildren();
  byId('text').value = '';
  bubble(stories[name], true);
  prompt();
}
function preview(text) {
  const query = text.toLowerCase();
  if (/\b(stop|cancel|never mind)\b/.test(query)) return cancel();
  if (/\b(session|sessions)\b/.test(query)) {
    return sessions();
  }
  if (/\b(morning|today|changes)\b/.test(query)) choose('morning');
  else if (/\b(cursor|offset|pagination)\b/.test(query)) choose('migration');
  else if (/\b(launch|launching|imported|exports?)\b/.test(query)) choose('launch');
  else if (/\b(yes|yeah|ok|okay|show|report|results?|status)\b/.test(query)) return exampleReport();
  else return reply('Try “show me the results” or pick another example. Connect Telegram to chat with the bot.', [['See example', exampleReport]]);
  prompt();
}

byId('composer').onsubmit = event => {
  event.preventDefault();
  const input = byId('text');
  const text = input.value.trim();
  if (!text) return;
  if (pending && !/^(cancel|stop)$/i.test(text)) {input.value = ''; return;}
  actions.remove();
  bubble(text, true);
  input.value = '';
  preview(text);
};
for (const button of document.querySelectorAll('[data-story]')) {
  button.onclick = () => {
    start(button.dataset.story);
    if (matchMedia('(max-width:740px)').matches) document.querySelector('.phone').scrollIntoView({block:'center'});
  };
}
byId('reset').onclick = () => start(story);
start('launch');

// Only the separate connection form can request a one-time bot link.
const params = new URLSearchParams(location.search);
for (const key of ['repo','path']) {
  const field = byId(key);
  const value = params.get(key);
  if (value && value.length <= field.maxLength) field.value = value;
}
const status = byId('connection');
const form = byId('connect-form');
const connect = byId('connect');
const login = byId('login');
try {
  if (localStorage.getItem('row103-night') === 'true') document.documentElement.classList.add('night');
} catch {}
fetch('/api/auth?action=me', {cache:'no-store'}).then(response => response.json()).then(auth => {
  if (typeof auth.login === 'string' && auth.login) {
    login.textContent = '@' + auth.login;
    login.href = './';
    if (!form.dataset.started) status.textContent = 'Create a one-time link and open it in your private Telegram chat.';
  }
}).catch(() => { /* The preview also works offline. */ });

form.oninput = () => { status.textContent = ''; };
form.onsubmit = async event => {
  event.preventDefault();
  if (connect.disabled) return;
  form.dataset.started = 'true';
  const repo = byId('repo').value.trim();
  const path = byId('path').value.trim();
  status.textContent = 'Creating your private link…';
  for (const field of form.elements) field.disabled = true;
  try {
    const response = await fetch('/api/telegram', {
      method: 'POST', cache: 'no-store', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({action:'link',repo,path}),
    });
    const result = await response.json();
    if (!response.ok || !result.url) {
      status.textContent = result.error || 'Could not connect. Sign in with GitHub and try again.';
      return;
    }
    const url = new URL(result.url);
    if (url.origin !== 'https://t.me' || url.username || url.password || !url.searchParams.has('start')) throw new Error();
    const link = document.createElement('a');
    link.href = url.href;
    link.rel = 'noreferrer noopener';
    link.textContent = 'Open Telegram';
    const fallback = document.createElement('button');
    fallback.type = 'button';
    fallback.textContent = 'Copy private start command';
    fallback.onclick = async () => {
      try {
        await navigator.clipboard.writeText('/start ' + url.searchParams.get('start'));
        fallback.textContent = 'Copied. Paste only in @' + url.pathname.slice(1);
      } catch {
        fallback.textContent = 'Clipboard unavailable. Use Open Telegram above.';
      }
    };
    status.replaceChildren(link, ' and tap Start within five minutes. Wait for “Connected as”. If Telegram only shows a welcome message, paste this command in your private bot chat.', fallback);
    setTimeout(() => {
      if (status.contains(link)) status.textContent = 'Link expired. Choose Connect Telegram for another.';
    }, 300000);
  } catch {
    status.textContent = 'Telegram is unavailable. Try again in a moment.';
  } finally {
    for (const field of form.elements) field.disabled = false;
  }
};
