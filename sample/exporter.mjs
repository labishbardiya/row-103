// Standalone teaching sample. Within a tenant, sort by timestamp, then ID;
// each direction is independently asc or desc (default asc).
// Start with a null cursor. Pass back the last row's { timestamp, id } to
// resume strictly after that row in the same order; stop at a null nextCursor.
import { DatabaseSync } from 'node:sqlite';

const DIRECTIONS = new Map([['asc', 'ASC'], ['desc', 'DESC']]);

export function createExporter(records) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE events (
      id INTEGER PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      tenant TEXT NOT NULL
    ) STRICT`);
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?)');
    for (const { id, timestamp, tenant } of records) {
      insert.run(id, timestamp, tenant);
    }
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    page({ tenant, timeDirection = 'asc', idDirection = 'asc', pageSize, cursor = null }) {
      const time = DIRECTIONS.get(timeDirection);
      const id = DIRECTIONS.get(idDirection);
      if (!time || !id) throw new RangeError('Directions must be asc or desc');
      if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
        throw new RangeError('pageSize must be a positive safe integer');
      }

      const afterTime = time === 'ASC' ? '>' : '<';
      const afterId = id === 'ASC' ? '>' : '<';
      const continuation = cursor === null ? ''
        : `AND (timestamp ${afterTime} ? OR (timestamp = ? AND id ${afterId} ?))`;
      const params = cursor === null ? [tenant]
        : [tenant, cursor.timestamp, cursor.timestamp, cursor.id];
      const rows = db.prepare(`
        SELECT id, timestamp, tenant FROM events
        WHERE tenant = ? ${continuation}
        ORDER BY timestamp ${time}, id ${id}
        LIMIT ?
      `).all(...params, pageSize);
      const last = rows.at(-1);
      const nextCursor = rows.length === pageSize
        ? { timestamp: last.timestamp, id: last.id }
        : null;
      return { rows, nextCursor };
    },
    close() {
      db.close();
    },
  };
}
