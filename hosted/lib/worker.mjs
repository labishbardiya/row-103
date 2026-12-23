import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

function scanInThread(scanner, source) {
  // The bootstrap and module path are trusted; the repository file is only data.
  const entry = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort, workerData } from 'node:worker_threads';
    const { scan } = await import(workerData.scanner);
    parentPort.postMessage(scan(workerData.source));
  `)}`);
  return new Promise((resolveResult, reject) => {
    const worker = new Worker(entry, {
      workerData: { scanner: pathToFileURL(scanner).href, source },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    let finishing = false;
    const finish = async (ok, value) => {
      if (finishing) return;
      finishing = true;
      clearTimeout(timer);
      try {
        await worker.terminate();
        if (ok) resolveResult(value);
        else reject(new Error('Static scan failed.'));
      } catch {
        reject(new Error('Static scan failed.'));
      }
    };
    const timer = setTimeout(() => finish(false), 5_000);
    worker.once('message', value => finish(true, value));
    worker.on('error', () => finish(false));
    worker.once('exit', () => finish(false));
  });
}

async function scanInSandbox(scanner, source) {
  const script = await readFile(scanner);
  const { Sandbox } = await import('@vercel/sandbox');
  const sandbox = await Sandbox.create({ runtime: 'node24', networkPolicy: 'deny-all', timeout: 30_000, persistent: false });
  try {
    await sandbox.writeFiles([
      { path: 'scan.mjs', content: script },
      { path: 'input.txt', content: Buffer.from(source, 'utf8') },
    ]);
    const cmd = await sandbox.runCommand('node', ['scan.mjs', 'input.txt']);
    if (cmd.exitCode !== 0) throw new Error('Static scan failed.');
    return JSON.parse(await cmd.stdout());
  } finally {
    await sandbox.stop();
  }
}

export async function isolatedScan(source, signedIn) {
  const scanner = resolve(process.cwd(), 'lib', 'scan.mjs');
  if (signedIn) return { scan: await scanInSandbox(scanner, source), worker: 'vercel-sandbox' };
  return { scan: await scanInThread(scanner, source), worker: 'worker_threads' };
}
