// Build-time verification: required files, JS syntax, no secrets,
// credit-safe polling guards present. Runs as `npm run build`.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const required = [
  'public/index.html', 'public/login.html', 'public/owner.html', 'public/tenant.html',
  'public/tenancy.html', 'public/chat.html', 'public/notifications.html',
  'public/chat.js', 'public/styles.css', 'public/bg.jpg', 'public/favicon.ico',
  'lib/core.mjs', 'lib/store-pg.mjs', 'lib/db.mjs',
  'netlify/functions/api.mjs', 'netlify/functions/health.mjs',
  'netlify.toml', 'package.json', 'README.md', 'CREDIT-MATH.md',
];
let failed = false;
for (const f of required) {
  if (!fs.existsSync(path.join(DIR, f))) { console.error('MISSING ' + f); failed = true; }
}
const migrations = fs.readdirSync(path.join(DIR, 'netlify/database/migrations'))
  .filter((f) => f.endsWith('.sql'));
if (!migrations.length) { console.error('MISSING database migration'); failed = true; }

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.netlify') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}
const files = walk(DIR, []);
for (const f of files.filter((x) => /\.(mjs|js)$/.test(x))) {
  try { execFileSync(process.execPath, ['--check', f]); }
  catch { console.error('SYNTAX ERROR ' + path.relative(DIR, f)); failed = true; }
}
// Secret scan: assigned secret values / connection strings / raw 64-hex keys.
for (const f of files.filter((x) => /\.(mjs|js|json|toml|html|md|sql)$/.test(x)
  && !x.endsWith('package-lock.json'))) {
  const text = fs.readFileSync(f, 'utf8');
  const rel = path.relative(DIR, f);
  if (/(ADMIN_CODE|KIRAYA_CNIC_KEY|CNIC_ENCRYPTION_KEY)\s*=\s*['"][^'"]+['"]/.test(text)) {
    console.error('POSSIBLE SECRET (env assignment) in ' + rel); failed = true;
  }
  if (/postgres(ql)?:\/\/[^\s'"]+:[^\s'"]+@/.test(text)) {
    console.error('POSSIBLE SECRET (DB connection string) in ' + rel); failed = true;
  }
  if (/['"][0-9a-f]{64}['"]/.test(text)) {
    console.error('POSSIBLE SECRET (64-hex key literal) in ' + rel); failed = true;
  }
}
// Credit guards: chat must stop when hidden and back off when idle;
// no fixed-interval polling anywhere in the frontend.
const chatJs = fs.readFileSync(path.join(DIR, 'public/chat.js'), 'utf8');
for (const needle of ['visibilitychange', 'document.hidden', 'POLL_MAX_MS', 'IDLE_STOP_MS']) {
  if (!chatJs.includes(needle)) { console.error('CREDIT GUARD MISSING in public/chat.js: ' + needle); failed = true; }
}
for (const f of files.filter((x) => x.includes('/public/') && x.endsWith('.js'))) {
  if (/setInterval\s*\(/.test(fs.readFileSync(f, 'utf8'))) {
    console.error('FIXED-INTERVAL POLLING in ' + path.relative(DIR, f) + ' — use adaptive setTimeout'); failed = true;
  }
}
const pkg = JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8'));
if (!pkg.dependencies || !pkg.dependencies['@netlify/database']) {
  console.error('@netlify/database dependency missing — database will NOT be provisioned');
  failed = true;
}
if (failed) process.exit(1);
console.log('verify: OK (' + migrations.length + ' migration(s), no secrets, credit guards present)');
