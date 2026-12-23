import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const files = new Map([
  ['/index.html', ['dashboard/index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['dashboard/style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['dashboard/app.js', 'text/javascript; charset=utf-8']],
  ['/live.js', ['dashboard/live.js', 'text/javascript; charset=utf-8']],
  ['/live.css', ['dashboard/live.css', 'text/css; charset=utf-8']],
  ['/dawn.svg', ['dashboard/dawn.svg', 'image/svg+xml']],
  ['/night-shift.log', ['runs/night-20261223-0005/night-shift.log', 'text/plain; charset=utf-8']],
  ['/morning-report.md', ['runs/night-20261223-0005/morning-report.md', 'text/markdown; charset=utf-8']],
  ['/post-run-verification.json', ['runs/night-20261223-0005/post-run-verification.json', 'application/json']],
]);
const source = (path) => new URL(path, import.meta.url);
const INPUT_LIMIT = 2048;
const CHECK_INTERVAL = 10_000;
const CHECK_WINDOW = 300_000;
const GENERIC_FAILURE = 'Request failed.';
const failures = {
  connect: 'Connection failed. Check local gh auth and access to the repository and exporter path.',
  run: 'Run failed. Check the local Tirion configuration and exporter contract, then try again.',
  publish: 'Draft could not be confirmed. Retry to create or reuse it.',
};

function makeLiveApi(host) {
  const state = {
    version: randomUUID(), phase: 'idle', busy: false, target: null,
    proposed: null, review: null, pr: null, sonar: null, events: [],
  };
  let timer;
  let deadline = 0;
  let eventId = 0;
  const bump = () => { state.version = randomUUID(); };
  const emit = (message) => {
    if (typeof message !== 'string' || !message.trim()) return;
    state.events.push({ id: ++eventId, at: new Date().toISOString(), message: message.slice(0, 500) });
    if (state.events.length > 200) state.events.shift();
  };
  const snapshot = (review) => ({
    version: state.version, phase: state.phase, busy: state.busy,
    target: state.target && { repo: state.target.repo, path: state.target.path, base: state.target.base },
    review: state.review,
    diff: state.review && review !== state.review
      ? { original: state.target.original, proposed: state.proposed } : null,
    pr: state.pr && { number: state.pr.number, url: state.pr.url, sha: state.pr.sha },
    sonar: state.sonar, events: state.events,
  });

  function scheduleCheck() {
    clearTimeout(timer);
    if (Date.now() + CHECK_INTERVAL > deadline || state.sonar.status !== 'pending') return;
    const draft = state.pr;
    timer = setTimeout(() => {
      if (!state.busy && state.pr === draft) {
        void verifyDraft().catch(() => emit(GENERIC_FAILURE));
      }
    }, CHECK_INTERVAL);
  }

  async function verifyDraft(manual = false) {
    clearTimeout(timer);
    state.busy = true;
    bump();
    if (manual) emit('Rechecking Sonar on the draft commit.');
    const previous = state.sonar;
    try {
      const { verify } = await import('./live-core.mjs');
      const evidence = await verify(state.target, state.pr);
      if (evidence.ok && evidence.sha === state.pr.sha) {
        state.sonar = { status: 'pass', message: `Sonar passed on the draft commit. (${evidence.sha.slice(0, 7)})` };
        const { checkId } = evidence;
        if (Number.isSafeInteger(checkId) && checkId > 0) {
          state.sonar.checkId = checkId;
          state.sonar.checkUrl = `https://github.com/${state.target.repo}/runs/${checkId}`;
        }
      } else if (evidence.ok || (evidence.sha && evidence.sha !== state.pr.sha)) {
        state.sonar = { status: 'blocked', message: 'Sonar evidence does not match the draft commit.' };
      } else if (evidence.reason === 'missing' || evidence.reason === 'not-completed') {
        state.sonar = { status: 'pending', message: 'Waiting for a completed Sonar check.' };
      } else {
        state.sonar = { status: 'blocked', message: 'Sonar did not confirm a pass for the draft commit.' };
      }
    } catch {
      state.sonar = { status: previous.status === 'pending' ? 'pending' : 'blocked', message: 'Could not check Sonar. You can recheck manually.' };
    } finally {
      if (state.sonar.status === 'pending' && Date.now() + CHECK_INTERVAL > deadline) {
        state.sonar = { status: 'pending', message: 'Automatic checks ended after the five-minute window. Recheck manually.' };
      }
      if (manual || previous.message !== state.sonar.message) emit(state.sonar.message);
      state.busy = false;
      bump();
      scheduleCheck();
    }
  }

  async function work(action, input) {
    const previousPhase = state.phase;
    state.busy = true;
    bump();
    if (action === 'connect') {
      clearTimeout(timer);
      Object.assign(state, { phase: 'connecting', target: null, proposed: null, review: null, pr: null, sonar: null, events: [] });
      emit('Connecting with local GitHub credentials.');
    } else if (action === 'run') {
      state.phase = 'running';
      emit('Starting the read-only repair run.');
    } else {
      state.phase = 'publishing';
      emit('Creating or reusing the explicitly approved draft PR.');
    }
    try {
      const { connect, run, publish } = await import('./live-core.mjs');
      if (action === 'connect') {
        state.target = await connect(input.repo, input.path);
        state.phase = 'connected';
        emit('Connected. Ready to run the exporter checks.');
      } else if (action === 'run') {
        state.proposed = await run(state.target, emit);
        if (state.proposed === null) {
          state.phase = 'clean';
          emit('Exporter is clean. No draft is needed.');
        } else {
          state.review = randomUUID();
          state.phase = 'review';
          emit('Proposal ready. Review the diff before publishing.');
        }
      } else {
        const pr = await publish(state.target, state.proposed, emit);
        const expected = `https://github.com/${state.target.repo}/pull/${pr.number}`;
        if (!Number.isSafeInteger(pr.number) || pr.number < 1 || typeof pr.sha !== 'string' ||
            typeof pr.url !== 'string' || pr.url.toLowerCase() !== expected.toLowerCase()) throw new Error();
        state.pr = pr;
        state.phase = 'published';
        state.sonar = { status: 'pending', message: 'Waiting for Sonar on the draft commit.' };
        deadline = Date.now() + CHECK_WINDOW;
        emit(`Draft PR #${pr.number} confirmed. Waiting for Sonar.`);
        scheduleCheck();
      }
    } catch {
      state.phase = action === 'connect' ? 'idle' : previousPhase;
      emit(failures[action]);
    } finally {
      state.busy = false;
      bump();
    }
  }

  return async (req, res, pathname) => {
    res.setHeader('Cache-Control', 'no-store');
    const reply = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
    if (req.headers.host !== host || req.headers.origin !== `http://${host}` || req.headers['x-row103'] !== '1') {
      return reply(403, { error: 'Local dashboard requests only.' });
    }
    if (req.method !== 'POST') return reply(405, { error: 'Use POST.' });
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
      return reply(415, { error: 'Use application/json.' });
    }
    const action = pathname.slice('/api/'.length);
    if (!['state', 'connect', 'run', 'publish', 'recheck'].includes(action)) return reply(404, { error: 'Unknown action.' });
    let input;
    try {
      input = JSON.parse(await readInput(req));
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    } catch (error) {
      return error instanceof RangeError
        ? reply(413, { error: 'Request is too large.' })
        : reply(400, { error: 'Invalid JSON request.' });
    }
    if (action === 'state') return reply(200, snapshot(input.review));
    if (state.busy || input.version !== state.version) return reply(409, { error: 'The dashboard changed or is busy. Wait for the next update and try again.' });
    if (action === 'connect') {
      if (!validTarget(input.repo, input.path)) return reply(400, { error: 'Enter owner/repo and a relative .mjs path.' });
    } else if ((action === 'run' && state.phase !== 'connected') ||
               (action === 'publish' && (state.phase !== 'review' || input.review !== state.review)) ||
               (action === 'recheck' && state.phase !== 'published')) {
      return reply(409, { error: 'This action is not available in the current state.' });
    }
    const job = action === 'recheck' ? verifyDraft(true) : work(action, input);
    void job.catch(() => emit(GENERIC_FAILURE));
    return reply(202, { accepted: true });
  };
}

function readInput(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('error', reject);
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= INPUT_LIMIT) chunks.push(chunk);
      else reject(new RangeError());
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    if (Number(req.headers['content-length']) > INPUT_LIMIT) reject(new RangeError());
  });
}

function validTarget(repo, path) {
  return typeof repo === 'string' && repo.length <= 150 && /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) &&
    !/\/(?:\.|\.\.)$/.test(repo) && typeof path === 'string' && path.length <= 512 && path.endsWith('.mjs') &&
    path.split('/').every((part) => part && part !== '.' && part !== '..' && /^[a-z\d_. -]+$/i.test(part));
}

async function serve(req, res, liveApi) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; " +
    "style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'");
  const pathname = req.url.split('?', 1)[0];
  if (pathname.startsWith('/api/')) return liveApi(req, res, pathname);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
  }
  const file = files.get(pathname === '/' ? '/index.html' : pathname);
  if (!file) return res.writeHead(404).end();

  const [path, type] = file;
  let body;
  try {
    body = await readFile(source(path));
  } catch (error) {
    return res.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length });
  res.end(req.method === 'HEAD' ? undefined : body);
}

const args = process.argv.slice(2);
if (args.length === 0) {
  const value = process.env.PORT ?? '4103';
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    console.error('PORT must be an integer from 1 to 65535.');
    process.exitCode = 1;
  } else {
    const liveApi = makeLiveApi(`127.0.0.1:${port}`);
    createServer((req, res) => {
      void serve(req, res, liveApi).catch(() => {
        if (res.headersSent) return res.destroy();
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ error: GENERIC_FAILURE }));
      });
    }).listen(port, '127.0.0.1', () => {
      console.log(`Dashboard: http://127.0.0.1:${port}/`);
    });
  }
} else if (args.length === 2 && args[0] === '--export' && args[1]) {
  const directory = args[1];
  await mkdir(directory);
  for (const [route, [path]] of files) {
    await copyFile(source(path), join(directory, route.slice(1)));
  }
} else {
  console.error('Usage: node dashboard-server.mjs [--export <new-directory>]');
  process.exitCode = 1;
}
