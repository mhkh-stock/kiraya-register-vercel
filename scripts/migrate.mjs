// Run once after creating Neon DB: DATABASE_URL=... node scripts/migrate.mjs
import fs from 'node:fs'; import path from 'node:path';
import pg from 'pg';
const dir=new URL('../db/migrations/',import.meta.url).pathname;
const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,
  ssl:{rejectUnauthorized:false}});
for(const f of fs.readdirSync(dir).sort()){
  console.log('applying',f);
  await pool.query(fs.readFileSync(path.join(dir,f),'utf8'));
}
await pool.end(); console.log('migrations done');
