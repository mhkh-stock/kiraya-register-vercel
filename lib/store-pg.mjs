// Postgres store (Netlify Database). Core holds parameterised SQL;
// this adapter normalises driver types: BIGINT may arrive as string,
// BYTEA as Buffer. query(text, params) must resolve to { rows }.
export function createPgStore(query) {
  return {
    async query(text, params) {
      const res = await query(text, params || []);
      for (const row of res.rows) {
        for (const k of Object.keys(row)) {
          const v = row[k];
          if (typeof v === 'bigint') row[k] = Number(v);
        }
      }
      return res;
    },
  };
}
