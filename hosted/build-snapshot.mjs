import { Sandbox } from '@vercel/sandbox';

const artifacts = [
  {
    url: 'https://github.com/tirioncode/tirion/releases/download/v0.6.0.998/tirion-x86_64-unknown-linux-musl.tar.gz',
    file: 'tirion-x86_64-unknown-linux-musl.tar.gz',
    sha256: '969034cf976495e94c11c7002a63bd29dd73b06be72c6cf5c3603996d15c5943',
    archive: true,
  },
  {
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13642/llama-b13642-bin-ubuntu-x64.tar.gz',
    file: 'llama-b13642-bin-ubuntu-x64.tar.gz',
    sha256: '2facaca94bc20f10f734bfdc1d27b031cb1f9b1f7d07b996392d109edcd4e36a',
    archive: true,
  },
  {
    url: 'https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf',
    file: 'model.gguf',
    sha256: 'cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046',
  },
];

const sandbox = await Sandbox.create({ runtime: 'node24', timeout: 600000 });

async function run(cmd, args) {
  const result = await sandbox.runCommand(cmd, args);
  if (result.exitCode !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited with code ${result.exitCode}\n${await result.stderr()}`);
  }
}

let snapshot;
try {
  await run('/usr/bin/sudo', ['/usr/bin/apt-get', 'update', '-qq']);
  await run('/usr/bin/sudo', ['/usr/bin/apt-get', 'install', '-y', '-qq', 'libgomp1']);

  for (const { url, file, sha256, archive } of artifacts) {
    await run('/usr/bin/curl', ['-fsSL', '--retry', '2', '-o', file, url]);
    await run('/bin/bash', [
      '-o', 'pipefail', '-c',
      'printf "%s  %s\\n" "$1" "$2" | /usr/bin/sha256sum -c -',
      'verify-artifact', sha256, file,
    ]);
    if (archive) {
      await run('/usr/bin/tar', ['xzf', file]);
      await run('/usr/bin/rm', ['--', file]);
    }
  }

  await run('./tirion', ['--version']);
  await run('./llama-b13642/llama-server', ['--version']);
  await sandbox.updateNetworkPolicy('deny-all');
  snapshot = await sandbox.snapshot({ expiration: 0 });
} catch (error) {
  try {
    await sandbox.stop();
  } catch (stopError) {
    throw new AggregateError([error, stopError], 'Snapshot build and sandbox cleanup both failed');
  }
  throw error;
}

console.log(snapshot.snapshotId);
