import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const files = new Map([
  ['/index.html', ['dashboard/index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['dashboard/style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['dashboard/app.js', 'text/javascript; charset=utf-8']],
  ['/dawn.svg', ['dashboard/dawn.svg', 'image/svg+xml']],
  ['/night-shift.log', ['runs/night-20261223-0005/night-shift.log', 'text/plain; charset=utf-8']],
  ['/morning-report.md', ['runs/night-20261223-0005/morning-report.md', 'text/markdown; charset=utf-8']],
  ['/post-run-verification.json', ['runs/night-20261223-0005/post-run-verification.json', 'application/json']],
]);
const source = (path) => new URL(path, import.meta.url);

async function serve(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
  }
  const pathname = req.url.split('?', 1)[0];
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
    createServer(serve).listen(port, '127.0.0.1', () => {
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
