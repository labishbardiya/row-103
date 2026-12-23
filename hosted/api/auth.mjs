import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const SESSION = '__Host-row-session';
const CSRF = '__Host-row-csrf';
const STATE_TTL = 300;
const SESSION_TTL = 3600;
const b64url = bytes => bytes.toString('base64url');
const nonce = () => b64url(randomBytes(32));
const now = () => Math.floor(Date.now() / 1000);

function origin() {
  const value = process.env.ROW_ORIGIN;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

function config() {
  const base = origin();
  const { GH_CLIENT_ID: id, GH_CLIENT_SECRET: secret, ROW_SECRET: encoded, GH_APP_SLUG: slug } = process.env;
  if (!base || !id || !secret || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(slug ?? '') || !encoded) return null;
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) return null;
  return { base, id, secret, slug, key, callback: `${base}/api/auth?action=callback` };
}

export function sameOrigin(req) {
  const expected = origin();
  return expected !== null && req.headers?.origin === expected;
}

function cookie(name, value, age) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
}

function seal(cfg, name, data, ttl) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cfg.key, iv);
  cipher.setAAD(Buffer.from(`${cfg.base}/${name}`));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({ ...data, exp: now() + ttl })), cipher.final()]);
  const value = b64url(Buffer.concat([iv, cipher.getAuthTag(), ciphertext]));
  if (value.length > 3800) throw new Error('Cookie too large');
  return cookie(name, value, ttl);
}

function open(req, cfg, name) {
  const prefix = `${name}=`;
  const header = req.headers?.cookie;
  if (typeof header !== 'string') return null;
  const matches = header.split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
  if (matches.length !== 1) return null;
  const value = matches[0].slice(prefix.length);
  if (value.length > 3800 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.length <= 28 || b64url(bytes) !== value) return null;
    const decipher = createDecipheriv('aes-256-gcm', cfg.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${cfg.base}/${name}`));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const data = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
    return Number.isSafeInteger(data?.exp) && data.exp > now() ? data : null;
  } catch {
    return null;
  }
}

function readSession(req, cfg) {
  const data = cfg && open(req, cfg, SESSION);
  return data && typeof data.login === 'string' && data.login && typeof data.token === 'string' && data.token
    ? { login: data.login, token: data.token } : null;
}

export async function session(req) {
  return readSession(req, config());
}

function json(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

const error = (res, status) => json(res, status, { error: 'Authentication request failed' });

function redirect(res, location) {
  res.statusCode = 302;
  res.setHeader('Location', location);
  res.end();
}

async function github(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error('GitHub request failed');
  return response.json();
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    const query = new URL(req.url, 'https://localhost').searchParams;
    const single = key => query.getAll(key).length === 1 ? query.get(key) : null;
    const action = single('action');
    if (!['login', 'callback', 'me', 'logout'].includes(action)) return error(res, 400);
    const method = action === 'logout' ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return error(res, 405);
    }
    const clearCsrf = cookie(CSRF, '', 0);
    if (action === 'logout') {
      if (!sameOrigin(req)) return error(res, 403);
      res.setHeader('Set-Cookie', [cookie(SESSION, '', 0), clearCsrf]);
      res.statusCode = 204;
      return res.end();
    }
    const cfg = config();
    if (action === 'me') {
      return json(res, 200, {
        login: readSession(req, cfg)?.login ?? null,
        configured: Boolean(cfg),
        installUrl: cfg ? `https://github.com/apps/${cfg.slug}/installations/new` : null,
      });
    }
    // Consume browser state even when the callback is rejected. GitHub also consumes the authorization code.
    if (action === 'callback') res.setHeader('Set-Cookie', clearCsrf);
    if (!cfg) return error(res, 503);
    if (action === 'login') {
      const state = nonce();
      const verifier = nonce();
      const url = new URL('https://github.com/login/oauth/authorize');
      // GitHub Apps do not use OAuth scopes. Repository APIs must independently enforce public visibility.
      url.search = new URLSearchParams({ client_id: cfg.id, redirect_uri: cfg.callback, state,
        code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' });
      res.setHeader('Set-Cookie', seal(cfg, CSRF, { state, verifier, telegram: single('from') === 'telegram' }, STATE_TTL));
      return redirect(res, url.href);
    }
    const pending = open(req, cfg, CSRF);
    const state = single('state');
    const code = single('code');
    if (!code || !pending || !state || !/^[A-Za-z0-9_-]{43}$/.test(state) ||
        !timingSafeEqual(Buffer.from(state), Buffer.from(pending.state))) return error(res, 400);

    const exchange = await github('https://github.com/login/oauth/access_token', {
      method: 'POST', headers: { Accept: 'application/json' },
      body: new URLSearchParams({ client_id: cfg.id, client_secret: cfg.secret, code,
        redirect_uri: cfg.callback, code_verifier: pending.verifier }),
    });
    const token = exchange?.access_token;
    const lifetime = exchange?.expires_in ?? SESSION_TTL;
    if (exchange?.error || typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
        !Number.isSafeInteger(lifetime) || lifetime <= 0) return error(res, 502);
    const user = await github('https://api.github.com/user', {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
    });
    if (typeof user?.login !== 'string' || !/^[A-Za-z0-9-]+$/.test(user.login)) return error(res, 502);
    res.setHeader('Set-Cookie', [clearCsrf, seal(cfg, SESSION, { login: user.login, token }, Math.min(lifetime, SESSION_TTL))]);
    return redirect(res, pending.telegram ? '/telegram.html#pair' : '/');
  } catch {
    return error(res, 502);
  }
}
