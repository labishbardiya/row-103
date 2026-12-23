// Test-only regression fixture: sort on both keys but intentionally resume on timestamp alone.
function timestampOnlyRegression(records) {
  return {
    page({ tenant, timeDirection = 'asc', idDirection = 'asc', pageSize, cursor = null }) {
      const time = timeDirection === 'asc' ? 1 : -1;
      const id = idDirection === 'asc' ? 1 : -1;
      const rows = records.filter(row => row.tenant === tenant &&
        (cursor === null || time * (row.timestamp - cursor.timestamp) > 0))
        .sort((a, b) => time * (a.timestamp - b.timestamp) || id * (a.id - b.id))
        .slice(0, pageSize);
      const last = rows.at(-1);
      return { rows, nextCursor: rows.length === pageSize ? { timestamp: last.timestamp, id: last.id } : null };
    },
    close() {},
  };
}

export { timestampOnlyRegression };
