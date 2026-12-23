import { mkdirSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { commands } from './chat.mjs';
import { openStore } from './store.mjs';
import { remoteScan } from './remote.mjs';
import { work } from './worker.mjs';

process.umask(0o077);
const {
  TELEGRAM_BOT_TOKEN: token,
  TELEGRAM_LINK_SECRET: key,
  TELEGRAM_BOT_USERNAME: username,
  ROW_ORIGIN: origin,
} = process.env;
if (
  !/^\d+:[\w-]+$/.test(token ?? '') ||
  !key ||
  key.length < 32 ||
  !origin?.startsWith('https://') ||
  new URL(origin).origin !== origin
) {
  console.error('Telegram is not configured. See telegram/README.md. No messages were sent.');
  process.exit(1);
}
// No secrets in errors. Telegram uses the bot token in the request URL.
async function api(method, body, timeout = 25000) {
  const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error('Telegram request failed');
  return data.result;
}
let stopping = false;
process.on('SIGTERM', () => {
  stopping = true;
});
process.on('SIGINT', () => {
  stopping = true;
});

async function poll(store) {
  while (!stopping) {
    try {
      const updates = await api(
        'getUpdates',
        { offset: store.offset(), timeout: 20, limit: 25, allowed_updates: ['message', 'callback_query'] },
        30000,
      );
      for (const update of updates) {
        store.processUpdate(update);
        if (update.callback_query)
          await api('answerCallbackQuery', { callback_query_id: update.callback_query.id }, 3000).catch(
            () => {},
          );
      }
    } catch {
      console.warn('Update polling failed. Retrying in five seconds.');
      await wait(5000);
    }
  }
}
async function deliver(store) {
  while (!stopping) {
    const sent = await store.flush(async (chat_id, body) => {
      const receipt = await api('sendMessage', {
        chat_id,
        ...body,
        link_preview_options: { is_disabled: true },
      });
      if (receipt?.chat?.id !== chat_id || !Number.isSafeInteger(receipt.message_id)) {
        throw new Error('Unexpected Telegram receipt');
      }
      const isReport = body.reply_markup?.inline_keyboard?.some((row) =>
        row.some((b) => b.url?.endsWith('#scan')),
      );
      console.log(new Date().toISOString(), 'Telegram accepted', isReport ? 'report' : 'reply');
    });
    await wait(sent ? 1050 : 500);
  }
}
async function processQueue(store) {
  while (!stopping) {
    const task = store.tick();
    if (task) await work(store, task, { scan: remoteScan(origin, key) });
    else await wait(500);
  }
}
async function start() {
  const bot = await api('getMe', {});
  if (username && bot.username !== username) throw new Error('Wrong bot');
  const webhook = await api('getWebhookInfo', {});
  if (webhook.url) throw new Error('Webhook configured');
  if (process.argv.includes('--check')) {
    console.log('Verified @' + bot.username + ' and polling mode.');
    return;
  }
  await api('setMyCommands', { commands, scope: { type: 'all_private_chats' } });
  mkdirSync('.row103', { recursive: true, mode: 0o700 });
  const store = openStore('.row103/telegram.sqlite', { origin, key });
  store.recover();
  console.log('Row 103 is listening for private Telegram chats.');
  await Promise.all([poll(store), deliver(store), processQueue(store)]);
  store.close();
}
start().catch(() => {
  console.error('Telegram stopped. Check identity, webhook status, connectivity and local storage.');
  process.exit(1);
});
