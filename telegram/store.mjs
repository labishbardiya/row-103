import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readLink } from '../hosted/lib/telegram-link.mjs';
import { respond, queue, report, active } from './chat.mjs';

export function openStore(path, { key, origin }) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS chats(id INTEGER PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS redeemed(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS cursor(id INTEGER PRIMARY KEY, last INTEGER);
    CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY, chat INTEGER, payload TEXT, attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS outbox_chat_order ON outbox(chat, id);`);
  const get = (chat) => JSON.parse(db.prepare('SELECT state FROM chats WHERE id=?').get(chat)?.state ?? '{}');
  // A single poller owns the database. Avoid parsing every idle chat twice a second.
  let wakeAt = 0;
  const save = (chat, s) => {
    wakeAt = 0;
    db.prepare('INSERT OR REPLACE INTO chats VALUES(?,?)').run(chat, JSON.stringify(s));
  };
  const send = (chat, msg) =>
    db.prepare('INSERT INTO outbox(chat,payload) VALUES(?,?)').run(chat, JSON.stringify(msg));
  const offset = () => db.prepare('SELECT last FROM cursor WHERE id=1').get()?.last ?? 0;
  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function processUpdate(update, now = Date.now()) {
    return atomic(() => {
      if (!Number.isSafeInteger(update.update_id) || update.update_id < offset()) return;
      db.prepare('INSERT OR REPLACE INTO cursor VALUES(1,?)').run(update.update_id + 1);
      const cb = update.callback_query;
      const message = cb?.message ?? update.message;
      const chat = message?.chat?.id;
      if (
        message?.chat?.type !== 'private' ||
        !Number.isSafeInteger(chat) ||
        chat !== (cb?.from ?? message.from)?.id
      )
        return;
      if (!cb && typeof message.text !== 'string') return;
      const input = { text: cb ? '' : message.text, callback: cb?.data };
      let s = get(chat);
      const match = /^\/start\s+(\S+)$/i.exec(input.text.trim());
      if (match) {
        const info = readLink(match[1], key, now);
        db.prepare('DELETE FROM redeemed WHERE expires<=?').run(now);
        const digest = createHash('sha256').update(match[1]).digest('hex');
        if (
          !info ||
          !db.prepare('INSERT OR IGNORE INTO redeemed VALUES(?,?)').run(digest, now + 300000).changes
        ) {
          send(chat, {
            reply_markup: {
              inline_keyboard: [[{ text: 'Connect Telegram', url: origin + '/telegram.html' }]],
            },
            text: 'That link expired or was used. Sign in, select Connect Telegram and use the new Open Telegram link.',
          });
          return;
        }
        db.prepare('DELETE FROM outbox WHERE chat=?').run(chat);
        s = { ...info };
        send(chat, {
          text:
            'Connected as @' +
            s.login +
            '. ' +
            (s.target
              ? 'Ask me to check ' + s.target.repo + ' or choose /settings.'
              : 'Send /scan owner/repo path/to/file.sql to select a file.'),
        });
      } else {
        const reply = respond(s, input, now, origin);
        if (!s.login) db.prepare('DELETE FROM outbox WHERE chat=?').run(chat);
        send(chat, reply);
      }
      if (s.login) save(chat, s);
      else db.prepare('DELETE FROM chats WHERE id=?').run(chat);
    });
  }
  function tick(now = Date.now()) {
    if (now < wakeAt) return;
    return atomic(() => {
      let task;
      let next = now + 60000;
      for (const { id: chat, state } of db.prepare('SELECT id,state FROM chats').all()) {
        const s = JSON.parse(state);
        const j = s.job;
        if (j && !active(j) && !j.sent && now >= j.due) {
          send(chat, report(j, origin));
          j.sent = true;
          save(chat, s);
        }
        if (s.daily?.next <= now && (!j || j.sent)) {
          queue(s, { ...s.daily, morning: true }, now);
          s.daily.next += (1 + Math.floor((now - s.daily.next) / 86400000)) * 86400000;
          save(chat, s);
        }
        if (s.daily?.next > now) next = Math.min(next, s.daily.next);
        if (s.job && !active(s.job) && !s.job.sent) next = Math.min(next, s.job.due);
        if (!task && s.job?.state === 'queued') {
          s.job.state = 'running';
          s.job.step = 'Reading public GitHub metadata';
          save(chat, s);
          task = { chat, login: s.login, job: s.job };
        }
      }
      if (!task) wakeAt = next;
      return task;
    });
  }
  // Worker callbacks must never resurrect a cancelled or replaced investigation.
  function change(task, fn) {
    return atomic(() => {
      const s = get(task.chat);
      if (s.job?.key !== task.job.key || !['running', 'paused', 'queued'].includes(s.job.state)) return false;
      fn(s.job);
      save(task.chat, s);
      return s.job.state === 'running';
    });
  }
  function recover() {
    for (const { id, state } of db.prepare('SELECT * FROM chats').all()) {
      const s = JSON.parse(state);
      if (s.job?.state === 'running') {
        s.job.state = 'queued';
        save(id, s);
      }
    }
  }
  async function flush(deliver, now = Date.now()) {
    // A retry must not let a result overtake its confirmation in the same chat.
    const row = db
      .prepare(
        `SELECT * FROM outbox AS o WHERE due<=?
      AND NOT EXISTS (SELECT 1 FROM outbox AS prior WHERE prior.chat=o.chat AND prior.id<o.id)
      ORDER BY id LIMIT 1`,
      )
      .get(now);
    if (!row) return false;
    try {
      await deliver(row.chat, JSON.parse(row.payload));
      db.prepare('DELETE FROM outbox WHERE id=?').run(row.id);
    } catch {
      if (row.attempts >= 6) {
        console.warn('Telegram exhausted delivery retries.');
        db.prepare('DELETE FROM outbox WHERE id=?').run(row.id);
      } else
        db.prepare('UPDATE outbox SET attempts=attempts+1,due=? WHERE id=?').run(
          now + 2000 * 2 ** row.attempts,
          row.id,
        );
    }
    return true;
  }
  return { get, offset, processUpdate, tick, change, recover, flush, close: () => db.close() };
}
