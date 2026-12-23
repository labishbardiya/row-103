import { createHmac, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const MAX_SOURCE = 96 * 1024;
const MAX_PROOF = 8192;
const TTL = 60 * 60 * 1000;
const DOMAIN = 'row-hosted:sql-repair-proof:v1\0';
const fits = (text, max) => typeof text === 'string' && text.length > 0 &&
  text.length <= max && text.isWellFormed() && Buffer.byteLength(text) <= max;

function key() {
  const encoded = process.env.ROW_SECRET;
  if (encoded?.length !== 44) return null;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === encoded ? bytes : null;
}

function binding({ login, repo, path, base, original, proposed }) {
  if (!fits(login, 39) || !fits(repo, 140) || !fits(path, 240) || !fits(base, 64) ||
      !fits(original, MAX_SOURCE) || !fits(proposed, MAX_SOURCE + 16)) return null;
  return [login.toLowerCase(), repo.toLowerCase(), path, base, original, proposed];
}

// Length-framed UTF-8, with a fixed field order. Context is MAC input only; it
// is not present in the wire receipt, even as an unkeyed digest.
function sign(secret, context, payload) {
  const mac = createHmac('sha256', secret).update(DOMAIN);
  for (const value of [...context, payload]) {
    const bytes = Buffer.from(value, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    mac.update(length).update(bytes);
  }
  return mac.digest();
}

// The issuer takes public review metadata, not a request, session or source
// object. Copy bounded data only; do not invoke accessors or custom serializers.
function metadata(value, context) {
  let budget = 512;
  function copy(item, depth) {
    if (--budget < 0 || depth > 6) throw new Error();
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return item;
    if (typeof item === 'string' && (item === '' || fits(item, 1024))) {
      if (context.slice(-2).some(source => source.length >= 8 && item.includes(source))) throw new Error();
      return item;
    }
    const array = Array.isArray(item);
    if (!item || typeof item !== 'object' || (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(item)))) {
      throw new Error();
    }
    const keys = Object.keys(item);
    if (keys.length > 64 || (array && keys.length !== item.length)) throw new Error();
    const result = array ? [] : Object.create(null);
    for (const [index, name] of keys.entries()) {
      if (array ? name !== String(index) : !/^[a-z][a-z0-9_-]{0,47}$/i.test(name) ||
          /^(?:.*(?:source|token|secret|password|credential|authorization|cookie).*|original|proposed|__proto__|constructor|prototype)$/i.test(name)) {
        throw new Error();
      }
      const property = Object.getOwnPropertyDescriptor(item, name);
      if (!property || !Object.hasOwn(property, 'value')) throw new Error();
      result[name] = copy(property.value, depth + 1);
    }
    return result;
  }
  return copy(value, 0);
}

function review({ repairStatus, schemaStatus, challenge, impact }, context) {
  if (repairStatus !== 'verified' || typeof schemaStatus !== 'string' ||
      !/^[a-z][a-z0-9-]{0,31}$/.test(schemaStatus) || schemaStatus === 'unsafe') return null;
  const checked = metadata(challenge, context);
  if (checked?.ok !== true) return null;
  return { schemaStatus, challenge: checked, impact: metadata(impact, context), repairStatus };
}

export function issueProof(input) {
  try {
    const secret = key();
    const context = secret && binding(input);
    const data = context && review(input, context);
    if (!data) return null;
    const payload = JSON.stringify([Date.now() + TTL, data]);
    const encoded = Buffer.from(payload).toString('base64url');
    if (encoded.length + 44 > MAX_PROOF) return null;
    return `${encoded}.${sign(secret, context, payload).toString('base64url')}`;
  } catch {
    return null;
  }
}

export function verifyProof(proof, input) {
  try {
    if (typeof proof !== 'string' || proof.length > MAX_PROOF || !/^[\w-]+\.[\w-]{43}$/.test(proof)) return null;
    const secret = key();
    const context = secret && binding(input);
    if (!context) return null;
    const [encoded, tag] = proof.split('.');
    const bytes = Buffer.from(encoded, 'base64url');
    const signature = Buffer.from(tag, 'base64url');
    if (bytes.toString('base64url') !== encoded || signature.toString('base64url') !== tag) return null;
    const payload = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!timingSafeEqual(signature, sign(secret, context, payload))) return null;
    const [expiry, data] = JSON.parse(payload);
    const now = Date.now();
    if (!Number.isSafeInteger(expiry) || expiry <= now || expiry > now + TTL || !review(data, context)) return null;
    return { schemaStatus: data.schemaStatus, challenge: data.challenge, impact: data.impact, repairStatus: data.repairStatus };
  } catch {
    return null;
  }
}

// Closed text grammar, independent of the scanner. No capture is ever SQL
// input to SQLite: captures select a fixture shape, a direction and a limit.
const ident = '[a-z_][a-z0-9_]*';
const qualified = `${ident}(?:\\.${ident})?`;
const timestamp = /^(?:timestamp|ts|last_seen|(?:created|updated|modified|inserted|deleted|published|occurred|recorded|event|sent|received|started|finished|completed|processed|logged|last_seen)_?(?:at|on|time|timestamp)|(?:creation|update)_?time)$/i;
const param = String.raw`(?:\?\d*|\$[1-9]\d*|[:@][a-z_]\w*|%s|%\([a-z_]\w*\)s)`;
const scalar = `${param}|-?\\d+|'(?:[^'\\r\\n]|'')*'`;
const query = new RegExp(
  `^\\s*(?<head>SELECT\\s+\\*\\s+FROM\\s+(?<table>${qualified})` +
  `(?:\\s+WHERE\\s+(?<left>${ident})\\s*=\\s*(?:${scalar})(?:\\s+OR\\s+(?<right>${ident})\\s*=\\s*(?:${scalar}))?)?` +
  `\\s+ORDER\\s+BY\\s+(?<sort>${qualified})(?:\\s+(?<direction>ASC|DESC))?)` +
  `\\s+LIMIT\\s+(?<limit>[1-9]\\d*|${param})\\s*;?\\s*$`, 'id',
);

function parseQuery(text, offset, at) {
  if (text.length > 4096) return null;
  const match = query.exec(text);
  if (!match || offset + match.indices.groups.head[1] !== at) return null;
  const { table, sort, direction = 'ASC', limit, left, right } = match.groups;
  const parts = sort.toLowerCase().split('.');
  const column = parts.pop();
  if (!timestamp.test(column) || (parts.length && parts[0] !== table.toLowerCase().split('.').at(-1)) ||
      [left, right].some(field => field && ['id', column].includes(field.toLowerCase())) ||
      (right && left.toLowerCase() === right.toLowerCase())) return null;
  const limits = /^\d/.test(limit) ? [Number(limit)] : [1, 2, 5, 20, 32];
  if (limits.some(size => size > 32)) return null;
  return { direction: direction.toUpperCase(), limits, mode: right ? 2 : left ? 1 : 0 };
}

// Locate whole raw statements or whole static string literals, not SQL-shaped
// substrings in larger queries, interpolated strings, cursors or comments.
function locate(source, at) {
  const tokens = /\/\*[\s\S]*?(?:\*\/|$)|(?:\/\/|--|#)[^\r\n]*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[;"'`]/g;
  const rawPrelude = new RegExp(`^(?:CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${qualified}\\s*\\([^;]*\\)|SELECT\\s+id\\s+FROM\\s+${qualified})$`, 'i');
  let start = 0;
  let raw = true;
  for (const { 0: token, index } of source.matchAll(tokens)) {
    const end = index + token.length;
    if (token === ';') {
      if (raw && at < index && at >= start) return parseQuery(source.slice(start, index), start, at);
      const statement = source.slice(start, index).trim();
      raw &&= !statement || rawPrelude.test(statement) || query.test(statement);
      start = end;
    } else if (/^(?:\/\*|\/\/|--|#)/.test(token)) {
      if (index <= at && at < end) return null;
      if (raw && !source.slice(start, index).trim()) start = end;
    } else if (index < at && at < end) {
      const delimiter = /^(['"]{3}|['"`])/.exec(token)?.[0];
      if (!delimiter || token.length < delimiter.length * 2 || !token.endsWith(delimiter)) return null;
      const left = source.slice(0, index).trimEnd().at(-1);
      const right = source.slice(end).trimStart()[0];
      if (!left || !'=(:,'.includes(left) || (right && !';,)]}'.includes(right))) return null;
      return parseQuery(token.slice(delimiter.length, -delimiter.length), index + delimiter.length, at);
    }
    if (index > at && !raw) break;
  }
  return raw && start <= at ? parseQuery(source.slice(start), start, at) : null;
}

const ASC = [
  'SELECT id FROM events WHERE (? = 0 OR tenant = 1 OR (? = 2 AND peer = 1)) ORDER BY timestamp ASC LIMIT ?',
  'SELECT id FROM events WHERE (? = 0 OR tenant = 1 OR (? = 2 AND peer = 1)) ORDER BY timestamp ASC, id ASC LIMIT ?',
];
const DESC = [
  'SELECT id FROM events WHERE (? = 0 OR tenant = 1 OR (? = 2 AND peer = 1)) ORDER BY timestamp DESC LIMIT ?',
  'SELECT id FROM events WHERE (? = 0 OR tenant = 1 OR (? = 2 AND peer = 1)) ORDER BY timestamp DESC, id DESC LIMIT ?',
];

function experiment({ direction, limits, mode }) {
  const db = new DatabaseSync(':memory:');
  const result = { ok: false, cases: 0, before: 0, after: 0, example: null, reason: null };
  try {
    // Use a separate rowid so the ID constraint does not sort the physical input.
    db.exec('CREATE TABLE events (id INTEGER NOT NULL UNIQUE, timestamp INTEGER NOT NULL, tenant INTEGER NOT NULL, peer INTEGER NOT NULL)');
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)');
    const [before, after] = (direction === 'DESC' ? DESC : ASC).map(sql => db.prepare(sql));
    const sign = direction === 'DESC' ? -1 : 1;
    let controls = true;
    for (const ties of [true, false]) {
      const rows = Array.from({ length: 61 }, (_, i) => ({
        // Eleven rows per bucket leaves six at the upper endpoint: both
        // ASC and DESC top-one cases must encounter timestamp collisions.
        id: (i * 37) % 61 + 1, timestamp: ties ? Math.floor(i / 11) : i,
        tenant: (i % 2) + 1, peer: (i % 3) + 1,
      }));
      // 61 is prime: every nonzero stride visits every fixture row exactly once.
      for (const stride of [1, 60, 7, 54, 13, 48, 23, 38, 29, 32, 31, 30]) {
        db.exec('DELETE FROM events');
        for (let i = 0; i < rows.length; i++) {
          // Rotate as well as stride: never pin the smallest ID as the
          // first inserted row in every ASC control.
          const { id, timestamp, tenant, peer } = rows[((i + 1) * stride) % rows.length];
          insert.run(id, timestamp, tenant, peer);
        }
        for (const shape of [mode, mode === 0 ? 1 : 0]) {
          const expectedOrder = rows.filter(row => shape === 0 || row.tenant === 1 || (shape === 2 && row.peer === 1))
            .sort((a, b) => sign * ((a.timestamp - b.timestamp) || (a.id - b.id)));
          for (const limit of limits) {
            const expected = expectedOrder.slice(0, limit).map(row => row.id);
            const oldIds = before.all(shape, shape, limit).map(row => row.id);
            const newIds = after.all(shape, shape, limit).map(row => row.id);
            const differs = ids => ids.length !== expected.length || ids.some((id, i) => id !== expected[i]);
            const oldFailure = differs(oldIds);
            const newFailure = differs(newIds);
            result.cases++;
            result.before += Number(oldFailure);
            result.after += Number(newFailure);
            if (!ties && oldFailure) controls = false;
            if (ties && shape === mode && oldFailure && !newFailure && !result.example) {
              const offset = expected.findIndex((id, i) => id !== oldIds[i]);
              const window = ids => ids.slice(Math.max(0, offset), Math.max(0, offset) + 4);
              result.example = { limit, offset: Math.max(0, offset), expected: window(expected), before: window(oldIds), after: window(newIds) };
            }
          }
        }
      }
    }
    result.ok = controls && result.example !== null && result.after === 0;
    result.reason = result.ok
      ? 'Synthetic SQLite only: generated integer timestamps and unique non-null IDs, bounded limits and insertion orders. Does not verify the repository schema, production data or application behavior.'
      : 'The bounded synthetic SQLite fixture did not demonstrate the required behavior.';
    return result;
  } finally {
    db.close();
  }
}

export function challengeEdit(source, proposed) {
  const fail = reason => ({ ok: false, cases: 0, before: 0, after: 0, example: null, reason });
  if (!fits(source, MAX_SOURCE) || !fits(proposed, MAX_SOURCE + 16)) return fail('Missing or oversized edit.');
  const added = proposed.length - source.length;
  if (added !== 8 && added !== 9) return fail('Expected exactly one id sort-key insertion.');
  let at = 0;
  while (at < source.length && source[at] === proposed[at]) at++;
  if (source.slice(at) !== proposed.slice(at + added)) return fail('Expected exactly one id sort-key insertion.');
  const model = locate(source, at);
  if (!model || proposed.slice(at, at + added) !== `, id ${model.direction}`) {
    return fail('Unsupported edit: expected a simple single-table timestamp ORDER BY with a bounded LIMIT and a same-direction id tie-break.');
  }
  try {
    return experiment(model);
  } catch {
    return fail('The synthetic SQLite fixture could not run.');
  }
}
