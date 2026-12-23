export async function consumeScan(response, addEvent) {
  if (!response.body) throw new Error('The scan did not return a response stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result;
  let buffer = '';
  function readLine(line) {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error(`Unexpected scan response (HTTP ${response.status}).`);
    }
    if (typeof event?.error === 'string') throw new Error(event.error);
    if (typeof event?.message === 'string') addEvent(event.message);
    if (event?.result) result = event.result;
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) readLine(line);
      if (done) break;
    }
    readLine(buffer);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!response.ok) throw new Error(`Scan request failed (HTTP ${response.status}).`);
  if (!result) throw new Error('The scan ended without evidence. Try again.');
  return result;
}
