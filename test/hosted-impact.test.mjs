import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { analyzeImpact, isSha, loadSiblingSchema, MAX_FILE, validLocation } from '../hosted/lib/impact.mjs';
import { isolatedScan } from '../hosted/lib/worker.mjs';

const repo = 'octocat/example';
const path = 'src/query.sql';
const base = 'a'.repeat(40);
const older = 'b'.repeat(40);
const query = 'SELECT * FROM events ORDER BY created_at DESC LIMIT 1;';
const schema = 'CREATE TABLE events (id INTEGER PRIMARY KEY, created_at INTEGER);';
const raw = (sha, file = path) => `https://raw.githubusercontent.com/${repo}/${sha}/${file}`;
const history = revisions => Response.json(revisions.map(sha => ({ sha })));
const input = { repo, path, base, source: query, currentMatch: true };

function mockFetch(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers?.Authorization, undefined);
    assert.ok(options.signal);
    return respond(url, options);
  });
  return calls;
}

test('strict public locations and pinned SHA validation reject traversal and URL injection', () => {
  assert.equal(validLocation(repo, path), true);
  assert.equal(isSha(base), true);
  for (const value of ['', null, 'a'.repeat(39), 'A'.repeat(40), `${base}\n`]) assert.equal(isSha(value), false);
  for (const value of ['../query.sql', '/query.sql', 'src//query.sql', 'src/%2e.sql', 'src/query.sql?x', 'src/../query.sql', 'query.txt']) {
    assert.equal(validLocation(repo, value), false, value);
  }
  for (const value of ['a/b/c', 'a/..', 'a/b?x', '-a/b', 'a/b\n']) assert.equal(validLocation(value, path), false, value);
});

test('sibling schema is optional, anonymous, same-directory and pinned', async t => {
  const calls = mockFetch(t, url => {
    assert.equal(url, raw(base, 'src/schema.sql'));
    return new Response(schema);
  });
  assert.equal(await loadSiblingSchema(repo, path, base, query), schema);
  assert.equal(await loadSiblingSchema(repo, 'schema.sql', base, query), null);
  assert.equal(await loadSiblingSchema(repo, path, 'main', query), null);
  assert.equal(await loadSiblingSchema(repo, path, base, 'throw new Error()'), null);
  assert.equal(calls.length, 1);
});

test('missing, failed, oversized and non-UTF8 schemas degrade to source-only scanning', async t => {
  for (const response of [() => new Response('', { status: 404 }), () => new Response('', { status: 403 }),
    () => new Response('x', { headers: { 'content-length': String(MAX_FILE + 1) } }),
    () => new Response('x'.repeat(MAX_FILE + 1)), () => new Response(new Uint8Array([255])),
    () => { throw new Error('offline'); }]) {
    t.mock.method(globalThis, 'fetch', response);
    assert.equal(await loadSiblingSchema(repo, path, base, query), null);
    t.mock.restoreAll();
  }
});

test('isolated worker treats source as data and receives separate schema', async () => {
  const source = `throw new Error('never execute');\nconst query = \`${query}\`;`;
  const result = await isolatedScan(source, false, schema);
  assert.equal(result.worker, 'worker_threads');
  assert.equal(result.scan.schemaStatus, 'verified');
  assert.match(result.scan.proposed, /created_at DESC, id DESC/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(isolatedScan(source, false, schema, { signal: controller.signal }));
});

test('history includes current, scans pinned older data with its own schema and never executes source', async t => {
  const calls = mockFetch(t, url => {
    if (url.startsWith('https://api.github.com/')) {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('path'), path);
      assert.equal(parsed.searchParams.get('sha'), base);
      assert.equal(parsed.searchParams.get('per_page'), '7');
      return history([base, older]);
    }
    if (url === raw(older)) return new Response(`throw new Error('data only');\n${query}`);
    if (url === raw(older, 'src/schema.sql')) return new Response(schema);
    throw new Error(`Unexpected URL ${url}`);
  });
  assert.deepEqual(await analyzeImpact(input), { checked: 2, affected: 2, oldestMatch: older, limited: false });
  assert.equal(calls.length, 3);
});

test('historical timestamp uniqueness uses that revision schema rather than inferring exposure', async t => {
  mockFetch(t, url => {
    if (url.startsWith('https://api.github.com/')) return history([base, older]);
    return new Response(url === raw(older) ? query : 'CREATE TABLE events (created_at INTEGER PRIMARY KEY);');
  });
  assert.deepEqual(await analyzeImpact(input), { checked: 2, affected: 1, oldestMatch: base, limited: false });
});

test('history bounds samples to six prior revisions and reports pagination as limited', async t => {
  const revisions = Array.from({ length: 8 }, (_, index) => (index + 1).toString(16).repeat(40));
  const calls = mockFetch(t, url => {
    if (url.startsWith('https://api.github.com/')) return Response.json(revisions.map(sha => ({ sha })), {
      headers: { link: '<https://api.github.com/next>; rel="next"' },
    });
    return new Response('no supported pattern');
  });
  const result = await analyzeImpact(input);
  assert.deepEqual(result, { checked: 7, affected: 1, oldestMatch: base, limited: true });
  assert.equal(calls.length, 7);
});

test('history deduplicates current content, rejects malformed SHAs and tolerates missing files', async t => {
  const missing = 'c'.repeat(40);
  mockFetch(t, url => {
    if (url.startsWith('https://api.github.com/')) return history([older, older, '../bad', missing]);
    if (url === raw(older)) return new Response(query);
    if (url === raw(missing)) return new Response('', { status: 404 });
    throw new Error(`Unexpected URL ${url}`);
  });
  assert.deepEqual(await analyzeImpact(input), { checked: 1, affected: 1, oldestMatch: base, limited: true });
});

test('history failures preserve the current sample and invalid locations never fetch', async t => {
  const calls = mockFetch(t, () => { throw new Error('rate limited'); });
  assert.deepEqual(await analyzeImpact({ ...input, currentMatch: false }), {
    checked: 1, affected: 0, oldestMatch: null, limited: true,
  });
  assert.deepEqual(await analyzeImpact({ ...input, base: 'main' }), {
    checked: 0, affected: 0, oldestMatch: null, limited: true,
  });
  assert.equal(calls.length, 1);
});

// Exercise the real endpoint and workflow orchestration without optional hosted
// dependencies, credentials, a model call, or any external network access.
function workflow(config) {
  const script = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    const config = ${JSON.stringify(config)};
    const steps = [];
    const requests = [];
    globalThis.__steps = steps;
    globalThis.__config = config;
    const modules = {
      framework: \`export const toolStep = (id, tool) => ({id, tool});
        export const defineWorkflow = value => value;
        export const createOmega = () => ({runWorkflow: async workflow => {
          let output;
          for (const {id, tool} of workflow.steps) {
            globalThis.__steps.push(id);
            output = await tool.execute();
          }
          return {status: 'succeeded', output};
        }});\`,
      auth: \`export const sameOrigin = () => true;
        export const session = async () => globalThis.__config.anonymous ? null :
          ({login: globalThis.__config.otherOwner ? 'someone-else' : 'octocat', token: 'synthetic-session'});\`,
      worker: \`export const isolatedScan = async () => ({worker: 'test-isolation', scan: {
        kind: globalThis.__config.exporter ? 'row-103-exporter' : 'sql-timestamp-ties',
        summary: 'Static preview', findings: [{line: 1, message: 'Tie pattern'}],
        before: 1, after: 0, cases: 1, proposed: 'fixed source',
        schemaStatus: globalThis.__config.unsafe ? 'unsafe' : 'verified'
      }});\`,
      tirion: \`export const repair = async () => ({
        status: globalThis.__config.repair ?? 'verified', proposed: 'fixed source'
      });\`,
      proof: \`export const challengeEdit = async (source, proposed) => {
        if (source !== 'source data' || proposed !== 'fixed source') throw Error('wrong edit');
        return {ok: !globalThis.__config.challengeFails, cases: 12, before: 6, after: 0,
          example: null, reason: 'Synthetic cases'};
      };
      export const issueProof = async value => {
        if (value.login !== 'octocat' || value.repairStatus !== 'verified' ||
            !value.challenge.ok || value.schemaStatus === 'unsafe' || value.original !== 'source data' ||
            value.proposed !== 'fixed source' || !value.impact) throw Error('invalid proof');
        return globalThis.__config.emptyProof ? '' : 'synthetic-proof';
      };\`,
    };
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier === '@future-agi/omega-core/framework') return {url: 'mock:framework', shortCircuit: true};
        return next(specifier, context);
      },
      load(url, context, next) {
        const name = url === 'mock:framework' ? 'framework' :
          Object.keys(modules).find(name => url.endsWith('/' + name + '.mjs'));
        if (name && !(name === 'proof' && config.proofMissing)) {
          return {format: 'module', source: modules[name], shortCircuit: true};
        }
        if (name === 'proof') throw Error('Optional proof unavailable');
        return next(url, context);
      }
    });
    globalThis.fetch = async (url, options) => {
      requests.push(url);
      const prefix = 'https://api.github.com/repos/octocat/example';
      if (url === prefix) return Response.json({private: false, archived: false, fork: false,
        full_name: 'octocat/example', owner: {login: 'octocat'}, default_branch: 'main'});
      if (url.includes('/commits/')) return Response.json({sha: '${base}'});
      if (url.includes('/contents/')) return Response.json({type: 'file', path: 'query.sql',
        sha: '${older}', size: 11, encoding: 'base64', content: Buffer.from('source data').toString('base64')});
      if (url.includes('/commits?')) {
        assert.equal(options.headers.Authorization, undefined);
        if (config.historyFails) throw Error('History unavailable');
        return Response.json([]);
      }
      throw Error('Unexpected fetch ' + url);
    };
    const {default: handler} = await import(${JSON.stringify(new URL('../hosted/api/run.mjs', import.meta.url).href)});
    let body = '';
    await handler({method: 'POST', headers: {'content-type': 'application/json'},
      body: {repo: 'octocat/example', path: 'query.sql'}}, {
      setHeader() {}, write(value) {body += value;}, end(value) {body += value ?? '';}
    });
    console.log(JSON.stringify({events: body.trim().split('\\n').map(JSON.parse), steps, requests}));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  const output = JSON.parse(child.stdout);
  assert.equal(output.events.at(-1).error, undefined, child.stdout);
  return { ...output, result: output.events.at(-1).result };
}

test('hosted workflow explicitly challenges after repair, samples impact and requires proof to publish', () => {
  const { result, steps, events } = workflow({});
  assert.deepEqual(steps, ['fetch', 'scan', 'repair', 'challenge', 'impact']);
  assert.equal(result.canPublish, true);
  assert.equal(result.proof, 'synthetic-proof');
  assert.equal(result.challenge.ok, true);
  assert.equal(result.schemaStatus, 'verified');
  assert.deepEqual(result.impact, { checked: 1, affected: 1, oldestMatch: base, limited: false });
  assert.ok(events.some(event => /do not establish that any rows were lost/.test(event.message)));
});

test('unverified repairs, unsafe schemas, failed challenges and missing proofs cannot publish, including exporter', () => {
  for (const config of [{repair: 'unavailable', exporter: true}, {repair: 'rejected'}, {unsafe: true},
    {challengeFails: true}, {proofMissing: true}, {emptyProof: true}]) {
    const { result } = workflow(config);
    assert.equal(result.canPublish, false, JSON.stringify(config));
    assert.equal(result.proof, null);
    assert.ok(result.challenge);
  }
});

test('history failure is best effort and only a signed-in owner samples history', () => {
  assert.equal(workflow({historyFails: true}).result.impact.limited, true);
  for (const config of [{anonymous: true}, {otherOwner: true}]) {
    const { result, requests } = workflow(config);
    assert.equal(result.impact, null);
    assert.equal(result.proof, null);
    assert.equal(result.canPublish, false);
    assert.equal(requests.some(url => url.includes('/commits?')), false);
  }
});
