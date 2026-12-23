import { session, sameOrigin } from './auth.mjs';
import { validLocation } from '../lib/impact.mjs';
import { runScan } from './run.mjs';
import { createLink, validScanRequest } from '../lib/telegram-link.mjs';

export default async function link(req, res) {
  function reply(code, body) {
    res.statusCode = code;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
  }
  if (req.method !== 'POST') return reply(405, { error: 'Use POST.' });
  if (req.body?.action === 'scan') {
    const { repo, path, login } = req.body;
    if (
      !validLocation(repo, path) ||
      !validScanRequest(req.body, req.headers?.['x-row103-signature'], process.env.TELEGRAM_LINK_SECRET)
    ) {
      return reply(403, { error: 'Invalid scan authorization.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    const emit = (message) => res.write(JSON.stringify({ message }) + '\n');
    emit('Reading the current public GitHub file.');
    try {
      const result = await runScan(repo, path, null, emit, { chatLogin: login });
      res.end(JSON.stringify({ result }) + '\n');
    } catch {
      res.end(JSON.stringify({ error: 'Could not check this public target.' }) + '\n');
    }
    return;
  }
  if (!sameOrigin(req)) return reply(403, { error: 'Use the Row 103 dashboard.' });
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
    return reply(415, { error: 'Expected JSON.' });
  const { TELEGRAM_BOT_USERNAME: bot, TELEGRAM_LINK_SECRET: key } = process.env;
  if (!/^[a-z0-9_]{2,29}bot$/i.test(bot ?? '') || !key || key.length < 32)
    return reply(503, { error: 'Telegram pairing is not configured on this deployment.' });
  const account = await session(req);
  if (!account) return reply(401, { error: 'Sign in with GitHub before connecting Telegram.' });
  const { action, repo, path } = req.body ?? {};
  if (action !== 'link' || !validLocation(repo, path))
    return reply(400, { error: 'Select a repository and supported file.' });
  const token = createLink(account.login, repo, path, key);
  return reply(200, { url: 'https://t.me/' + bot + '?start=' + token });
}
