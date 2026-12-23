import { createHmac, timingSafeEqual } from 'node:crypto';

export const targets = [
  { repo: 'labishbardiya/LeverageAI', path: 'src/lib/db/postgres.ts' },
  { repo: 'labishbardiya/row-103', path: 'sample/exporter.mjs' },
];
const name = /^[a-z\d-]{1,39}$/i;
const mac = (key, login, body) =>
  createHmac('sha256', key).update('row103/telegram/v1/').update(login).update(body).digest().subarray(0, 13);

// 39 ASCII login characters + 24 base64url characters fit Telegram's start payload.
// This signs a display identity and preset only. It never authorizes GitHub writes.
export function createLink(login, repo, path, key, now = Date.now()) {
  if (!name.test(login) || !key || key.length < 32) throw new Error('Invalid link settings');
  const body = Buffer.alloc(5);
  body.writeUInt32BE(Math.floor(now / 1000));
  body[4] = targets.findIndex((t) => t.repo === repo && t.path === path) + 1;
  return login + Buffer.concat([body, mac(key, login, body)]).toString('base64url');
}

export function readLink(token, key, now = Date.now()) {
  if (typeof token !== 'string' || !key || key.length < 32) return null;
  const login = token.slice(0, -24);
  const data = Buffer.from(token.slice(-24), 'base64url');
  if (!name.test(login) || data.length !== 18 || data.toString('base64url') !== token.slice(-24)) return null;
  const age = Math.floor(now / 1000) - data.readUInt32BE();
  if (age < 0 || age >= 300 || !timingSafeEqual(mac(key, login, data.subarray(0, 5)), data.subarray(5)))
    return null;
  return { login, target: targets[data[4] - 1] ?? null };
}

export function scanSignature({ repo, path, login, issued }, key) {
  return createHmac('sha256', key)
    .update('row103/read-only/v1/')
    .update(JSON.stringify([repo, path, login, issued]))
    .digest('hex');
}

export function validScanRequest(body, signature, key, now = Date.now()) {
  if (
    !key ||
    key.length < 32 ||
    !body ||
    !Number.isSafeInteger(body.issued) ||
    typeof body.login !== 'string' ||
    !name.test(body.login) ||
    Math.abs(body.issued - now) > 30000 ||
    typeof signature !== 'string' ||
    !/^[a-f0-9]{64}$/.test(signature)
  )
    return false;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(scanSignature(body, key)));
}
