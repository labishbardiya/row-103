import { readFile } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';

const scanner = new URL('./scan.mjs', import.meta.url);

function scanInThread(source, schemaText, signal) {
  signal?.throwIfAborted();
  // The bootstrap and module path are trusted; the repository file is only data.
  const entry = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort, workerData } from 'node:worker_threads';
    const { scan } = await import(workerData.scanner);
    parentPort.postMessage(scan(workerData.source, workerData.schemaText));
  `)}`);
  return new Promise((resolveResult, reject) => {
    const worker = new Worker(entry, {
      workerData: { scanner: scanner.href, source, schemaText },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    let finishing = false;
    const finish = async (ok, value) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      try {
        await worker.terminate();
        if (ok) resolveResult(value);
        else reject(new Error('Static scan failed.'));
      } catch {
        reject(new Error('Static scan failed.'));
      }
    };
    const abort = () => finish(false);
    const timer = setTimeout(abort, 5_000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) void abort();
    worker.once('message', value => finish(true, value));
    worker.on('error', () => finish(false));
    worker.once('exit', () => finish(false));
  });
}

async function scanInSandbox(source, schemaText) {
  const script = await readFile(scanner);
  const { Sandbox } = await import('@vercel/sandbox');
  const sandbox = await Sandbox.create({ runtime: 'node24', networkPolicy: 'deny-all', timeout: 30_000, persistent: false });
  try {
    await sandbox.writeFiles([
      { path: 'scan.mjs', content: script },
      { path: 'input.json', content: Buffer.from(JSON.stringify({ source, schemaText }), 'utf8') },
      { path: 'runner.mjs', content: Buffer.from(`
        import { readFileSync } from 'node:fs';
        import { scan } from './scan.mjs';
        const { source, schemaText } = JSON.parse(readFileSync('input.json', 'utf8'));
        process.stdout.write(JSON.stringify(scan(source, schemaText)));
      `) },
    ]);
    const cmd = await sandbox.runCommand('node', ['runner.mjs']);
    if (cmd.exitCode !== 0) throw new Error('Static scan failed.');
    return JSON.parse(await cmd.stdout());
  } finally {
    await sandbox.stop();
  }
}

export async function isolatedScan(source, signedIn, schemaText, { signal } = {}) {
  if (signedIn) return { scan: await scanInSandbox(source, schemaText), worker: 'vercel-sandbox' };
  return { scan: await scanInThread(source, schemaText, signal), worker: 'worker_threads' };
}
