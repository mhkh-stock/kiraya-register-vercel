// Vercel + Neon Postgres wiring. DATABASE_URL set in Vercel env (Neon pooled URL).
// Schema is ensured on first DB use per cold start (idempotent DDL from
// lib/schema-sql.mjs, generated from db/migrations/; seed runs once behind
// the _schema_seed marker), so a fresh Neon database works without anyone
// running scripts/migrate.mjs by hand. That manual step was the live 500:
// every DB-backed endpoint hit missing tables while /health (no DB) was 200.
import pg from 'pg';
import { createPgStore } from './store-pg.mjs';
import { DDL_SQL, SEED_SQL } from './schema-sql.mjs';

export function connectionString(env = process.env) {
  // Neon/Vercel integrations have used several names; accept them all.
  return env.DATABASE_URL || env.POSTGRES_URL || env.POSTGRES_PRISMA_URL
    || env.NEON_DATABASE_URL || '';
}

// Idempotent: safe on an empty DB, on a hand-migrated DB (seed inserts are
// conflict/NOT EXISTS guarded), and on every cold start. Seed is exactly
// the package design seed (SAMPLE/EXAMPLE labelled where applicable);
// nothing is invented here.
export async function ensureSchema(query) {
  // Existence first: create only what is missing (also avoids re-running
  // DDL on every cold start once the schema is in place).
  const { rows: existing } = await query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema='public' AND table_name IN ('users','_schema_seed','uploads_blob')`);
  const have = new Set(existing.map(r => r.table_name));
  if (!have.has('uploads_blob')) await query(`CREATE TABLE uploads_blob(
    key TEXT PRIMARY KEY, mime TEXT, kind TEXT, data BYTEA NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now())`);
  if (!have.has('_schema_seed')) await query(`CREATE TABLE _schema_seed(
    name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const { rows } = await query(`SELECT name FROM _schema_seed WHERE name='init'`);
  const seeded = rows.length > 0;
  // Sentinel table present => schema already applied (by us or by hand);
  // skip DDL. Seed still runs once if the marker is absent, guarded
  // against duplicates. A partially-dropped schema is not healed here;
  // scripts/migrate.mjs remains the manual repair path.
  if (!have.has('users')) await query(DDL_SQL);
  if (!seeded) {
    if (SEED_SQL.trim()) await query(SEED_SQL);
    await query(`INSERT INTO _schema_seed(name) VALUES('init') ON CONFLICT DO NOTHING`);
  }
}

let pool = null, store = null, ready = null;
function getPool() {
  if (!pool) {
    const url = connectionString();
    if (!url) throw new Error('DATABASE_URL not set');
    pool = new pg.Pool({
      connectionString: url, max: 3,
      connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
      ssl: url.includes('sslmode=disable') ? false : { rejectUnauthorized: false },
    });
    pool.on('error', (e) => console.error('pg pool error', e.code || e.message));
  }
  return pool;
}

// Run ensureSchema once per instance, under an advisory lock so concurrent
// cold starts on other instances cannot race the DDL/seed. A failure clears
// the cached promise so the next request retries instead of staying poisoned.
function ensureOnce() {
  if (!ready) {
    ready = (async () => {
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(741852966)');
        await ensureSchema((t, p) => client.query(t, p));
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* already closed */ }
        throw e;
      } finally {
        client.release();
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function query(text, params) {
  await ensureOnce();
  return getPool().query(text, params);
}

export function getStore() {
  if (!store) store = createPgStore(query);
  return store;
}

// Upload bytes in Postgres (replaces Netlify Blobs; same set/get interface).
export async function getBlobStore() {
  await ensureOnce();
  return {
    async set(key, bytes, opts = {}) {
      await query(`INSERT INTO uploads_blob(key,mime,kind,data) VALUES($1,$2,$3,$4)
        ON CONFLICT(key) DO UPDATE SET mime=EXCLUDED.mime,kind=EXCLUDED.kind,data=EXCLUDED.data`,
        [key, opts.metadata?.mime || null, opts.metadata?.kind || null, Buffer.from(bytes)]);
    },
    async get(key) {
      const r = await query('SELECT data FROM uploads_blob WHERE key=$1', [key]);
      if (!r.rows.length) return null;
      const d = r.rows[0].data;
      return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
    },
    async delete(key) { await query('DELETE FROM uploads_blob WHERE key=$1', [key]); },
  };
}
