const model = 'Qwen2.5-Coder 1.5B';
const alias = 'qwen2.5-coder-1.5b';
const chatTemplate = `<|im_start|>system
You are an offline SQL formatter. Do not call tools. Return one SQL clause, never explanations.<|im_end|>
<|im_start|>user
{% for m in messages %}{% if m.role == 'user' %}{% if m.content is string %}{% set texts=[m.content] %}{% else %}{% set texts=m.content|map(attribute='text')|list %}{% endif %}{% for t in texts %}{% if 'SQL repair only.' in t %}SQL repair only.{{ t.split('SQL repair only.')[-1].split('same direction.')[0] }}same direction.{% endif %}{% endfor %}{% endif %}{% endfor %}<|im_end|>
<|im_start|>assistant
`;
const simpleName = /^[a-z_][a-z0-9_]*$/i;
const integer = /^\d+$/;
const sameInteger = (a, b) => a.replace(/^0+(?=\d)/, '') === b.replace(/^0+(?=\d)/, '');

function originalOrder(source) {
  // Tokenize once, retaining offsets so the edit preserves the original formatting.
  const tokens = [...source.matchAll(/[a-z0-9_$]+|[^\s]/gi)];
  const word = i => tokens[i]?.[0].toUpperCase();
  let found;
  let table = 'records';
  for (let i = 0; i < tokens.length; i++) {
    if (word(i) === ';') table = 'records';
    if (word(i) === 'SELECT') {
      const name = tokens[i + 3]?.[0];
      table = word(i + 1) === '*' && word(i + 2) === 'FROM' && simpleName.test(name ?? '') &&
        ['WHERE', 'ORDER'].includes(word(i + 4)) ? name : 'records';
    }
    if (word(i) !== 'ORDER' || word(i + 1) !== 'BY') continue;
    const column = tokens[i + 2]?.[0];
    const direction = word(i + 3);
    const count = tokens[i + 5]?.[0];
    const end = word(i + 6);
    if (!simpleName.test(column ?? '') || !['ASC', 'DESC'].includes(direction) ||
        word(i + 4) !== 'LIMIT' || !integer.test(count ?? '') ||
        ![undefined, ';', '"', "'", '`'].includes(end)) continue;
    if (found) return null;
    found = { table, column, direction, count, at: tokens[i + 3].index + direction.length };
  }
  return found;
}

function proposedEdit(stdout, source, order) {
  const text = stdout.trim();
  const fenced = text.match(/^```(?:sql)?[^\S\r\n]*\r?\n([\s\S]*)\r?\n```$/i);
  const clause = (fenced ? fenced[1].trim() : text).match(
    /^ORDER\s+BY\s+([a-z_][a-z0-9_]*)\s+(ASC|DESC)\s*,\s*(id)\s+(ASC|DESC)(?:\s+LIMIT\s+(\d+))?$/i,
  );
  if (!clause) return null;
  const [, column, direction, id, tieDirection, count] = clause;
  if (column.toLowerCase() !== order.column.toLowerCase() || direction.toUpperCase() !== order.direction ||
      tieDirection.toUpperCase() !== order.direction || (count !== undefined && !sameInteger(count, order.count))) return null;
  return `${source.slice(0, order.at)}, ${id.toLowerCase()} ${tieDirection.toUpperCase()}${source.slice(order.at)}`;
}

async function createSandbox(options) {
  const { Sandbox } = await import('@vercel/sandbox');
  return Sandbox.create(options);
}

async function waitForHealth(sandbox) {
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 500));
    const health = await sandbox.runCommand({
      cmd: 'curl', args: ['--fail', '--silent', '--show-error', '--max-time', '1', 'http://localhost:9931/health'],
    });
    if (health.exitCode === 0) return true;
  }
  return false;
}

// The optional factory is a test seam; callers do not pass request data into it.
export async function repair(source, scan, emit, factory = createSandbox) {
  if (scan?.kind !== 'sql-timestamp-ties' || scan.after !== 0 || !(scan.before > 0) ||
      !Array.isArray(scan.findings) || scan.findings.length !== 1 ||
      typeof scan.proposed !== 'string') return { status: 'unsupported' };
  const order = originalOrder(source);
  if (!order || order.table.length > 63 || order.column.length > 63 || order.count.length > 10) {
    return { status: 'unsupported' };
  }
  const snapshotId = process.env.TIRION_SNAPSHOT;
  if (!snapshotId) return { status: 'unavailable' };

  const prompt = 'SQL repair only. Return ONLY a replacement ORDER BY clause (no markdown, no LIMIT). ' +
    `Query: SELECT * FROM ${order.table} ORDER BY ${order.column} ${order.direction} LIMIT ${order.count}. ` +
    `Preserve timestamp direction, break ties by unique id ${order.direction === 'DESC' ? 'descending' : 'ascending'} in the same direction.`;
  try {
    const sandbox = await factory({ source: { type: 'snapshot', snapshotId }, networkPolicy: 'deny-all', timeout: 205000, persistent: false });
    try {
      emit('Started the Tirion snapshot sandbox.');
      await sandbox.runCommand({
        cmd: './llama-b13642/llama-server',
        args: ['-m', 'model.gguf', '--alias', alias, '--port', '9931', '--ctx-size', '16384', '--parallel', '1',
          '--threads', '2', '--temp', '0', '--jinja', '--chat-template', chatTemplate],
        detached: true,
      });
      if (!await waitForHealth(sandbox)) return { status: 'unavailable' };
      emit('The local model is ready.');
      const cmd = await sandbox.runCommand({
        cmd: './tirion', env: { TIRION_BUILD_PROVIDER_PROFILE: 'llamacpp' },
        args: ['--build-base-model', alias, '--mode', 'build', '--access', 'manual', '--deny-tool', '*',
          '--prompt-permission-mode', 'fail-on-ask', '--no-subagents', '--no-memory-auto-save',
          '--max-model-requests', '1', '--timeout', '180', '--format', 'text', '--prompt', prompt],
      });
      if (cmd.exitCode !== 0) return { status: 'unavailable' };
      const stdout = await cmd.stdout();
      emit('Received the Tirion response.');
      const proposed = proposedEdit(stdout, source, order);
      return proposed === scan.proposed ? { status: 'verified', proposed, model } : { status: 'rejected' };
    } finally {
      await sandbox.stop();
    }
  } catch {
    return { status: 'unavailable' };
  }
}
