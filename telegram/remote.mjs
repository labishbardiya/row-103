import { scanSignature } from '../hosted/lib/telegram-link.mjs';
import { consumeScan } from '../hosted/public/scan-stream.js';
import { isSha } from '../hosted/lib/impact.mjs';

export function remoteScan(origin, key) {
  return async (repo, path, _account, emit, { chatLogin: login }) => {
    const body = { action: 'scan', repo, path, login, issued: Date.now() };
    const response = await fetch(origin + '/api/telegram', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(245000),
      headers: { 'Content-Type': 'application/json', 'X-Row103-Signature': scanSignature(body, key) },
      body: JSON.stringify(body),
    });
    const result = await consumeScan(response, emit);
    if (
      result.repo !== repo ||
      result.path !== path ||
      !isSha(result.base) ||
      result.canPublish ||
      result.proof
    ) {
      throw new Error('Unexpected chat scan result');
    }
    return result;
  };
}
