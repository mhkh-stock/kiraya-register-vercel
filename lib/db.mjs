// Vercel + Neon Postgres wiring. DATABASE_URL set in Vercel env (Neon pooled URL).
import pg from 'pg';
import { createPgStore } from './store-pg.mjs';
let pool=null, store=null;
function getPool(){
  if(!pool){
    if(!process.env.DATABASE_URL) throw new Error('DATABASE_URL not set');
    pool=new pg.Pool({connectionString:process.env.DATABASE_URL, max:3,
      ssl: process.env.DATABASE_URL.includes('sslmode=disable')?false:{rejectUnauthorized:false}});
  }
  return pool;
}
export function getStore(){
  if(!store) store=createPgStore((t,p)=>getPool().query(t,p));
  return store;
}
// Upload bytes in Postgres (replaces Netlify Blobs; same set/get interface).
let blobReady=null;
export async function getBlobStore(){
  const q=(t,p)=>getPool().query(t,p);
  if(!blobReady) blobReady=q(`CREATE TABLE IF NOT EXISTS uploads_blob(
    key TEXT PRIMARY KEY, mime TEXT, kind TEXT, data BYTEA NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now())`);
  await blobReady;
  return {
    async set(key,bytes,opts={}){
      await q(`INSERT INTO uploads_blob(key,mime,kind,data) VALUES($1,$2,$3,$4)
        ON CONFLICT(key) DO UPDATE SET mime=EXCLUDED.mime,kind=EXCLUDED.kind,data=EXCLUDED.data`,
        [key, opts.metadata?.mime||null, opts.metadata?.kind||null, Buffer.from(bytes)]);
    },
    async get(key){
      const r=await q('SELECT data FROM uploads_blob WHERE key=$1',[key]);
      if(!r.rows.length) return null;
      const d=r.rows[0].data;
      return d.buffer.slice(d.byteOffset, d.byteOffset+d.byteLength);
    },
    async delete(key){ await q('DELETE FROM uploads_blob WHERE key=$1',[key]); },
  };
}
