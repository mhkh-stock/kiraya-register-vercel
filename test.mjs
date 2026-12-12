// Kiraya Register (Netlify) tests — real migration + real handler on
// pg-mem. No Netlify account, no real secrets (key generated per run).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createHandler, encryptCnicWith, decryptCnicWith, loadCnicKey, nextPollDelay } from './lib/core.mjs';
import { createPgStore } from './lib/store-pg.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
let passed = 0; const failures = [];
function check(name, cond, extra) {
  if (cond) passed++;
  else failures.push(name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''));
}

const { newDb } = await import('pg-mem');
const db = newDb();
const pg = db.adapters.createPg();
const pool = new pg.Pool();
const migration = fs.readFileSync(
  path.join(DIR, 'db/migrations/20261211220000_init.sql'), 'utf8');
await pool.query(migration);
const store = createPgStore((t, p) => pool.query(t, p));

const KEY = crypto.randomBytes(32).toString('hex');
const ADMIN = 'test-admin-code-123456';
let nowMs = Date.parse('2026-12-11T05:00:00Z'); // 10:00 PKT
const env = { KIRAYA_CNIC_KEY: KEY, ADMIN_CODE: ADMIN };
const handler = createHandler({ store, env, now: () => nowMs });

let ipN = 0;
function client(ip) {
  const myIp = ip || ('10.2.0.' + (++ipN));
  let cookie = '';
  async function call(method, p, body, headers) {
    const h = { 'x-nf-client-connection-ip': myIp, ...(headers || {}) };
    if (cookie) h.Cookie = cookie;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await handler(new Request('https://example.test' + p, { method, headers: h, body: payload }));
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { _text: text }; }
    return { status: res.status, data, headers: res.headers, text };
  }
  return { call, get cookie() { return cookie; }, setCookie(c) { cookie = c; } };
}
const jpeg = () => new File([Buffer.concat([
  Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(64, 7)])], 'photo.jpg', { type: 'image/jpeg' });

// ---- fail-closed secrets ----
{
  const noKey = createHandler({ store, env: { ADMIN_CODE: ADMIN }, now: () => nowMs });
  const c = client();
  const orig = handler;
  const res = await noKey(new Request('https://example.test/health'));
  const health = await res.json();
  check('health: cnic_configured false without key', health.cnic_configured === false, health);
  const res2 = await noKey(new Request('https://example.test/api/auth/me'));
  check('no CNIC key: api 503 fail-closed', res2.status === 503, res2.status);
  const badKey = createHandler({ store, env: { KIRAYA_CNIC_KEY: 'short', ADMIN_CODE: ADMIN }, now: () => nowMs });
  const res3 = await badKey(new Request('https://example.test/api/auth/me'));
  check('short CNIC key: api 503 fail-closed', res3.status === 503, res3.status);
  const noAdmin = createHandler({ store, env: { KIRAYA_CNIC_KEY: KEY }, now: () => nowMs });
  const res4 = await noAdmin(new Request('https://example.test/api/master/stats',
    { headers: { 'x-master-code': ADMIN } }));
  check('no ADMIN_CODE: master 503 fail-closed', res4.status === 503, res4.status);
  void c; void orig;
}
// ---- CNIC crypto unit ----
{
  const key = loadCnicKey(env);
  const enc = encryptCnicWith(key, '3520212345671');
  check('cnic ciphertext form', enc.startsWith('enc:v1:') && !enc.includes('3520212345671'));
  check('cnic decrypt roundtrip', decryptCnicWith(key, enc) === '3520212345671');
  let threw = false;
  try { decryptCnicWith(crypto.randomBytes(32), enc); } catch { threw = true; }
  check('cnic wrong key throws (fail-closed)', threw);
  threw = false;
  try { decryptCnicWith(key, '3520212345671'); } catch { threw = true; }
  check('cnic plaintext stored form refused', threw);
}
// ---- polling backoff unit ----
check('poll delay active 5s', nextPollDelay(0) === 5000);
check('poll delay backoff 10/20/40', nextPollDelay(1) === 10000 && nextPollDelay(2) === 20000 && nextPollDelay(3) === 40000);
check('poll delay caps 60s', nextPollDelay(4) === 60000 && nextPollDelay(20) === 60000);

// ---- registration + roles ----
const owner = client(); const tenant = client(); const tenant2 = client(); const owner2 = client();
let r = await owner.call('POST', '/api/auth/register',
  { gmail: 'owner@example.com', password: 'password123', display_name: 'Owner One', phone: '0300-1234567', role: 'owner' });
check('owner registers 201', r.status === 201, r.data);
r = await tenant.call('POST', '/api/auth/register',
  { gmail: 'tenant@example.com', password: 'password123', display_name: 'Tenant One', phone: '0301-1234567', role: 'tenant', cnic: '35202-1234567-1' });
check('tenant registers 201', r.status === 201, r.data);
r = await tenant2.call('POST', '/api/auth/register',
  { gmail: 'tenant2@example.com', password: 'password123', display_name: 'Tenant Two', phone: '0302-1234567', role: 'tenant', cnic: '3520298765432' });
check('tenant2 registers 201', r.status === 201, r.data);
r = await owner2.call('POST', '/api/auth/register',
  { gmail: 'owner2@example.com', password: 'password123', display_name: 'Owner Two', phone: '0303-1234567', role: 'owner' });
check('owner2 registers 201', r.status === 201, r.data);
{
  const row = (await pool.query("SELECT cnic,cnic_last4 FROM users WHERE gmail='tenant@example.com'")).rows[0];
  check('cnic encrypted at rest in DB', row.cnic.startsWith('enc:v1:') && !row.cnic.includes('352021234567'), row.cnic.slice(0, 12));
  check('cnic last4 stored for lists', row.cnic_last4 === '5671', row);
}
r = await client().call('POST', '/api/auth/register',
  { gmail: 'nocnic@example.com', password: 'password123', display_name: 'No Cnic', phone: '0304-1234567', role: 'tenant' });
check('tenant without CNIC rejected', r.status === 400, r.data);
r = await tenant.call('GET', '/api/owner/houses');
check('tenant cannot use owner routes 403', r.status === 403, r.status);
r = await client().call('GET', '/api/auth/me');
check('anonymous me 401', r.status === 401);

// ---- house + link + approve (backfill from start month) ----
r = await owner.call('POST', '/api/owner/houses',
  { title: 'House A', kind: 'house', address: '1 Street', city: 'Lahore', rent_pkr: 30000, advance_pkr: 60000 });
check('house created with code', r.status === 201 && /^KRY-/.test(r.data.code), r.data);
const houseId = r.data.house.id; const code = r.data.code;
{
  const fd = new FormData(); fd.append('photo', jpeg());
  r = await owner.call('POST', '/api/owner/houses/' + houseId + '/photos', fd);
  check('house photo upload 201', r.status === 201, r.data);
  const photoUrl = r.data.file_url;
  r = await owner.call('GET', photoUrl);
  check('owner can fetch own house photo', r.status === 200 && r.headers.get('content-type') === 'image/jpeg', r.status);
  const etag = r.headers.get('etag');
  r = await owner.call('GET', photoUrl, undefined, { 'If-None-Match': etag });
  check('photo etag 304', r.status === 304, r.status);
  r = await owner2.call('GET', photoUrl);
  check('other owner photo 403', r.status === 403, r.status);
}
r = await tenant.call('POST', '/api/tenant/link', { code: 'KRY-WRONG1' });
check('wrong code generic 400', r.status === 400 && r.data.error === 'code not recognised', r.data);
r = await tenant.call('POST', '/api/tenant/link', { code });
check('tenant link request 201', r.status === 201, r.data);
const tenancyId = r.data.tenancy.id;
r = await owner.call('GET', '/api/owner/link-requests');
check('owner sees request with last4 only',
  r.data.requests.length === 1 && r.data.requests[0].tenant.cnic_last4 === '5671'
  && !JSON.stringify(r.data).includes('3520212345671'), r.data.requests);
r = await owner.call('POST', '/api/owner/link-requests/decide',
  { tenancy_id: tenancyId, decision: 'approve', rent_pkr: 30000, due_day: 5, start_date: '2026-10-15' });
check('approve 200', r.status === 200, r.data);
check('owner detail decrypts full CNIC for linked owner', r.data.tenancy.tenant.cnic === '3520212345671', r.data.tenancy.tenant);
{
  const rentBills = r.data.tenancy.bills.filter((b) => b.schedule_kind === 'rent');
  check('rent backfill Oct+Nov+Dec', rentBills.map((b) => b.month).join(',') === '2026-10,2026-11,2026-12', rentBills);
  check('rent bills fixed amount', rentBills.every((b) => b.amount_pkr === 30000));
  check('past-due rent overdue', rentBills[0].status === 'overdue' && rentBills[2].status === 'overdue', rentBills.map((b) => b.status));
}
// gas schedule added in Dec bills only from Dec, amount null until entered
r = await owner.call('POST', '/api/owner/schedules',
  { tenancy_id: tenancyId, kind: 'gas', label: 'Gas', amount_pkr: null, due_day: 10 });
check('gas schedule created', r.status === 201, r.data);
r = await tenant.call('GET', '/api/tenant/bills');
{
  const gas = r.data.bills.filter((b) => b.schedule_kind === 'gas');
  check('late schedule: no invented past bills', gas.length === 1 && gas[0].month === '2026-12', gas);
  check('variable bill amount null (not invented)', gas[0].amount_pkr === null);
  var gasBillId = gas[0].id;
  var decRent = r.data.bills.find((b) => b.schedule_kind === 'rent' && b.month === '2026-12');
}
r = await owner.call('POST', '/api/owner/bills/' + gasBillId + '/amount', { amount_pkr: 4500 });
check('owner enters gas amount', r.status === 200 && r.data.bill.amount_pkr === 4500, r.data);
r = await owner.call('POST', '/api/owner/bills/' + gasBillId + '/amount', { amount_pkr: 9999 });
check('amount cannot be overwritten', r.status === 400, r.status);

// ---- payment proof -> approve -> receipt + ledger ----
{
  const fd = new FormData();
  fd.append('photo', jpeg());
  fd.append('bill_id', String(decRent.id));
  fd.append('amount_pkr', '30000');
  fd.append('method', 'jazzcash');
  fd.append('txn_ref', 'TXN1');
  r = await tenant.call('POST', '/api/tenant/payments', fd);
  check('payment proof submitted', r.status === 201 && r.data.bill.status === 'paid_pending', r.data);
  var paymentId = r.data.payment.id;
  var proofUrl = r.data.payment.proof_file_url;
}
r = await tenant2.call('GET', proofUrl);
check('stranger cannot fetch proof photo 403', r.status === 403, r.status);
r = await owner.call('GET', '/api/owner/payments/pending');
check('pending queue shows bill amount beside paid amount',
  r.data.payments.length === 1 && r.data.payments[0].bill_amount_pkr === 30000, r.data.payments);
r = await owner.call('POST', '/api/owner/payments/decide', { payment_id: paymentId, decision: 'approve' });
check('payment approved + receipt number', r.status === 200 && r.data.receipt.receipt_number === 'RCP-' + tenancyId + '-1', r.data);
check('bill paid after approval', r.data.bill.status === 'paid', r.data.bill);
r = await owner.call('POST', '/api/owner/payments/decide', { payment_id: paymentId, decision: 'approve' });
check('double approve rejected', r.status === 400, r.status);
r = await owner.call('GET', '/api/owner/ledger.csv');
check('owner ledger csv has receipt', r.text.includes('RCP-' + tenancyId + '-1') && r.text.includes('30000'), r.text);
r = await tenant.call('GET', '/api/tenant/receipts');
check('tenant receipts list', r.data.receipts.length === 1, r.data);

// ---- chat: cursor poll, ticks, etag, isolation ----
r = await tenant.call('POST', '/api/chat/' + tenancyId + '/messages', { body: 'Assalam o alaikum, rent sent.' });
check('chat send 201 sent tick', r.status === 201 && r.data.message.ticks === 'sent', r.data);
const msg1 = r.data.message.id;
r = await owner.call('GET', '/api/chat/threads');
check('threads: unread 1 + batched counts', r.data.unread_total === 1 && typeof r.data.notifications_unread === 'number', r.data);
r = await tenant.call('GET', '/api/chat/' + tenancyId + '/messages?after_id=' + msg1 + '&status_after=0');
check('delivered tick via status_updates', r.data.status_updates.some((u) => u.id === msg1 && u.ticks === 'delivered'), r.data.status_updates);
const statusCursor = r.data.status_cursor;
r = await owner.call('GET', '/api/chat/' + tenancyId + '/messages?initial=1');
check('owner initial load sees message', r.data.messages.some((m) => m.id === msg1), r.data.messages);
const ownerCursor = r.data.cursor;
r = await tenant.call('GET', '/api/chat/' + tenancyId + '/messages?after_id=' + msg1 + '&status_after=' + statusCursor);
check('read tick via status_updates', r.data.status_updates.some((u) => u.id === msg1 && u.ticks === 'read'), r.data.status_updates);
r = await owner.call('POST', '/api/chat/' + tenancyId + '/messages', { body: 'Walaikum assalam, received.' });
check('owner reply 201', r.status === 201, r.data);
r = await tenant.call('GET', '/api/chat/' + tenancyId + '/messages?after_id=' + msg1 + '&status_after=' + statusCursor);
check('cursor poll returns only new message', r.data.messages.length === 1 && r.data.messages[0].body.includes('received'), r.data.messages);
const etag = r.headers.get('etag');
const cursor2 = r.data.cursor;
r = await tenant.call('GET', '/api/chat/' + tenancyId + '/messages?after_id=' + cursor2 + '&status_after=' + r.data.status_cursor,
  undefined, { 'If-None-Match': etag });
check('empty poll etag 304 tiny', r.status === 304 && r.text === '', r.status);
r = await tenant2.call('GET', '/api/chat/' + tenancyId + '/messages?initial=1');
check('stranger chat 403', r.status === 403, r.status);
r = await tenant.call('POST', '/api/chat/' + tenancyId + '/messages', { body: 'x'.repeat(2001) });
check('oversize message rejected', r.status === 400, r.status);

// ---- future start: no bills invented ----
r = await owner2.call('POST', '/api/owner/houses',
  { title: 'House B', kind: 'flat', address: '2 Street', rent_pkr: 20000 });
const code2 = r.data.code;
r = await tenant2.call('POST', '/api/tenant/link', { code: code2 });
const tenancy2 = r.data.tenancy.id;
r = await owner2.call('POST', '/api/owner/link-requests/decide',
  { tenancy_id: tenancy2, decision: 'approve', rent_pkr: 20000, due_day: 1, start_date: '2027-02-01' });
check('future start approves with zero bills', r.status === 200 && r.data.tenancy.bills.length === 0, r.data.tenancy && r.data.tenancy.bills);


// ---- chat photo + notifications + change password ----
{
  const fd = new FormData(); fd.append('photo', jpeg());
  r = await owner.call('POST', '/api/chat/' + tenancyId + '/messages/photo', fd);
  check('chat photo message 201', r.status === 201 && !!r.data.message.photo_url, r.data);
  r = await tenant2.call('GET', r.data.message.photo_url);
  check('stranger chat photo 403', r.status === 403, r.status);
}
r = await tenant.call('GET', '/api/notifications');
check('notifications listed with unread count', r.data.notifications.length > 0 && r.data.unread_count > 0, r.data.unread_count);
r = await tenant.call('POST', '/api/notifications/read-all', {});
check('notifications read-all', r.status === 200 && r.data.unread_count === 0, r.data);
{
  const other = client();
  r = await other.call('POST', '/api/auth/login', { gmail: 'tenant2@example.com', password: 'password123' });
  check('second session login', r.status === 200, r.status);
  r = await tenant2.call('POST', '/api/auth/change-password', { current: 'password123', next: 'newpassword456' });
  check('change password ok', r.status === 200, r.data);
  r = await other.call('GET', '/api/auth/me');
  check('change password kills other sessions', r.status === 401, r.status);
  r = await tenant2.call('GET', '/api/auth/me');
  check('changing browser stays logged in', r.status === 200, r.status);
}
// ---- end tenancy: history readable, chat closed ----
r = await owner2.call('POST', '/api/owner/tenancies/' + tenancy2 + '/end', { reason: 'test end' });
check('owner ends tenancy', r.status === 200 && r.data.tenancy.status === 'ended', r.data);
r = await tenant2.call('GET', '/api/tenant/history');
check('tenant history readable after end', r.data.tenancies.length === 1, r.data.tenancies.length);
r = await tenant2.call('POST', '/api/chat/' + tenancy2 + '/messages', { body: 'hello?' });
check('chat blocked after end', r.status === 400, r.status);

// ---- master: metadata only, suspend kills session ----
r = await client().call('GET', '/api/master/users', undefined, { 'x-master-code': 'wrong-code-wrong-code' });
check('master wrong code 403', r.status === 403, r.status);
r = await client().call('GET', '/api/master/users', undefined, { 'x-master-code': ADMIN });
check('master users last4 only, no full CNIC',
  r.status === 200 && !JSON.stringify(r.data).includes('3520212345671')
  && r.data.users.some((u) => u.cnic_last4 === '5671'), r.status);
const tenantRow = r.data.users.find((u) => u.gmail === 'tenant@example.com');
r = await client().call('POST', '/api/master/users/suspend', { user_id: tenantRow.id }, { 'x-master-code': ADMIN });
check('master suspend ok', r.status === 200, r.data);
r = await tenant.call('GET', '/api/auth/me');
check('suspended session dead', r.status === 401, r.status);
r = await client().call('POST', '/api/master/users/reinstate', { user_id: tenantRow.id }, { 'x-master-code': ADMIN });
check('master reinstate ok', r.status === 200, r.data);

// ---- throttling: register + master guessing ----
{
  const ip = '10.9.9.9';
  let last;
  for (let i = 0; i < 4; i++) {
    last = await client(ip).call('POST', '/api/auth/register',
      { gmail: 'spam' + i + '@example.com', password: 'password123', display_name: 'Spam', phone: '0305-1234567', role: 'owner' });
  }
  check('register throttle 4th from same IP 429', last.status === 429, last.status);
}
{
  const ip = '10.9.9.10';
  let last;
  for (let i = 0; i < 11; i++) {
    last = await client(ip).call('GET', '/api/master/stats', undefined, { 'x-master-code': 'guess-guess-guess' });
  }
  check('master guessing throttle 429', last.status === 429, last.status);
}
// login lockout (account)
{
  const c = client();
  let last;
  for (let i = 0; i < 5; i++) {
    last = await client().call('POST', '/api/auth/login', { gmail: 'owner@example.com', password: 'wrong-password' });
  }
  check('wrong password generic 401', last.status === 401, last.status);
  last = await c.call('POST', '/api/auth/login', { gmail: 'owner@example.com', password: 'password123' });
  check('account locked after 5 fails', last.status === 429, last.status);
  nowMs += 16 * 60 * 1000; // lock expires
  last = await c.call('POST', '/api/auth/login', { gmail: 'owner@example.com', password: 'password123' });
  check('login works after lock expiry', last.status === 200, last.data);
}

await pool.end();
// Auto-migrate: ensureSchema on a fresh DB creates all tables (no seed:
// zero users/houses by design), is idempotent, and is a no-op on a
// hand-migrated DB.
{
  const { ensureSchema } = await import('./lib/db.mjs');
  const { newDb } = await import('pg-mem');
  const count = async (pool, t) => Number((await pool.query(`SELECT COUNT(*)::int AS c FROM ${t}`)).rows[0].c);
  const db1 = newDb(); const { Pool: P1 } = db1.adapters.createPg(); const pool1 = new P1();
  await ensureSchema((t, q) => pool1.query(t, q));
  check('automigrate: tables created, zero users', await count(pool1, 'users') === 0 && await count(pool1, 'houses') === 0);
  await ensureSchema((t, q) => pool1.query(t, q));
  check('automigrate: re-run idempotent', await count(pool1, 'users') === 0);
  await pool1.end();
  const db2 = newDb(); const { Pool: P2 } = db2.adapters.createPg(); const pool2 = new P2();
  await pool2.query(fs.readFileSync(path.join(DIR, 'db/migrations/20261211220000_init.sql'), 'utf8'));
  await ensureSchema((t, q) => pool2.query(t, q));
  check('automigrate: hand-migrated DB ok', await count(pool2, 'users') === 0);
  await pool2.end();
}

console.log('\n' + passed + ' passed, ' + failures.length + ' failed.');
if (failures.length) { for (const f of failures) console.log(' - ' + f); process.exit(1); }
console.log('ALL TESTS PASS');
