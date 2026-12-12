// Regenerate lib/schema-sql.mjs from db/migrations/*.sql (idempotent DDL +
// once-only seed). Run after any migration change: node scripts/gen-schema-sql.mjs
// NOTE: seed inserts into tables without a unique constraint need a
// NOT EXISTS guard; check the generated SEED_SQL after regenerating.
import fs from 'node:fs'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
const DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const migDir = path.join(DIR, 'db/migrations');
const files = fs.readdirSync(migDir).filter(f => f.endsWith('.sql')).sort();
let sql = files.map(f => fs.readFileSync(path.join(migDir, f), 'utf8')).join('\n');
const at = sql.search(/^INSERT INTO /m);
let ddl = at >= 0 ? sql.slice(0, at) : sql;
let seed = at >= 0 ? sql.slice(at) : '';
ddl = ddl.replace(/^CREATE TABLE /gm, 'CREATE TABLE IF NOT EXISTS ')
         .replace(/^CREATE UNIQUE INDEX /gm, 'CREATE UNIQUE INDEX IF NOT EXISTS ')
         .replace(/^CREATE INDEX /gm, 'CREATE INDEX IF NOT EXISTS ')
         .replace(/^CREATE SEQUENCE /gm, 'CREATE SEQUENCE IF NOT EXISTS ');
let inIns = false;
seed = seed.split('\n').map(line => {
  if (line.startsWith('INSERT INTO ')) inIns = true;
  if (inIns && line.trimEnd().endsWith(';')) { inIns = false; return line.trimEnd().slice(0, -1).trimEnd() + ' ON CONFLICT DO NOTHING;'; }
  return line;
}).join('\n');
const js = s => '`' + s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${') + '`';
const hdr = `// GENERATED from db/migrations/ (${files.join(', ')}) by scripts/gen-schema-sql.mjs.\n// Do not hand-edit except seed guards noted below; regenerate after any\n// migration change. DDL is idempotent (IF NOT EXISTS); SEED runs once,\n// guarded by the _schema_seed marker in lib/db.mjs, and every insert also\n// carries ON CONFLICT DO NOTHING / NOT EXISTS so a pre-migrated database\n// is not duplicated.\n`;
fs.writeFileSync(path.join(DIR, 'lib/schema-sql.mjs'),
  hdr + `export const DDL_SQL = ${js(ddl.trim())};\n\nexport const SEED_SQL = ${js(seed.trim())};\n`);
console.log('lib/schema-sql.mjs regenerated from', files.join(', '));
