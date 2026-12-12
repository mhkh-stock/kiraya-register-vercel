// Kiraya Register — Netlify Functions core (credit-safe conversion).
// Port of ~/workspace/kiraya-register/server.js (548/548 suite) to
// static frontend + Functions + Netlify Database Postgres.
// Handler factory: store ({query}) + env + clock injected, so tests run
// the exact production logic against pg-mem with the real migration.
//
// CREDIT-SAFE CHAT (see CREDIT-MATH.md): no held long-poll (a held
// function burns compute credits), no separate badge/presence/typing
// poll loops. One batched cursor poll returns new messages + tick
// updates + unread counts; empty polls are 304/tiny. The client polls
// fast only during recent activity, backs off 5s->60s when idle,
// stops when the tab is hidden, and stops entirely after 30 idle
// minutes. There is no typing indicator / presence (same as original).
//
// FAIL-CLOSED SECRETS: without a valid KIRAYA_CNIC_KEY (64 hex chars)
// every /api/* route returns 503 — CNICs are never stored or served
// unprotected. Without ADMIN_CODE (>=16 chars) master routes 503.
// No default secret exists anywhere in this file.
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
export const PHOTO_MAX_BYTES = 1536 * 1024; // 1.5MB (was 5MB; client downscales first)
export const POLL_ACTIVE_MS = 5000;
export const POLL_MAX_MS = 60000;
const MAX_BODY = 200000;
const SESSION_TTL_SECONDS = 86400;
const LOGIN_LOCK_SECONDS = 900;
const MAX_FAILED_LOGINS = 5;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer-when-downgrade',
  'X-Frame-Options': 'SAMEORIGIN',
  'Cache-Control': 'no-store',
};
function json(status, obj, extra) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...(extra || {}) },
  });
}

// ---------- pure helpers (exported for tests) ----------
export function loadCnicKey(env) {
  const raw = String(env.KIRAYA_CNIC_KEY || env.CNIC_ENCRYPTION_KEY || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  try { const b = Buffer.from(raw, 'base64'); if (raw && b.length === 32) return b; } catch { /* fall through */ }
  return null;
}
export function encryptCnicWith(key, digits) {
  if (!digits) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(digits), 'utf8'), cipher.final()]);
  return 'enc:v1:' + iv.toString('base64') + ':' + cipher.getAuthTag().toString('base64') + ':' + ct.toString('base64');
}
export function decryptCnicWith(key, stored) {
  if (!stored) return '';
  const parts = String(stored).split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
    throw new Error('stored CNIC is not in encrypted form');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[2], 'base64'));
  decipher.setAuthTag(Buffer.from(parts[3], 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64')), decipher.final()]).toString('utf8');
}
export function detectImageKind(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
    && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) return 'png';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'webp';
  return null;
}
// Next client poll delay: fast only with recent activity, exponential
// backoff to a 60s cap when idle. Mirrored in public/chat.js.
export function nextPollDelay(idlePolls) {
  return Math.min(POLL_MAX_MS, POLL_ACTIVE_MS * 2 ** Math.max(0, idlePolls));
}
const validGmail = (g) => typeof g === 'string' && /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(g.trim());
const validPhone = (p) => typeof p === 'string' && /^03\d{2}-?\d{7}$/.test(p.trim());
const normalizeCnic = (raw) => String(raw || '').replace(/[^0-9]/g, '');
function rejectUnknown(body, allowed) {
  for (const k of Object.keys(body || {})) if (!allowed.has(k)) return k;
  return null;
}
function validDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function validMapsUrl(u) {
  if (u === '' || u === null || u === undefined) return true;
  if (typeof u !== 'string') return false;
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' && x.protocol !== 'http:') return false;
    if (!['google.com', 'www.google.com', 'maps.google.com'].includes(x.hostname)) return false;
    return x.pathname.startsWith('/maps') || x.pathname.startsWith('/embed')
      || (x.pathname === '/' && x.search.length > 1);
  } catch { return false; }
}
const HOUSE_KINDS = new Set(['house', 'portion', 'flat', 'shop', 'room']);
const BILL_KINDS = new Set(['rent', 'gas', 'electricity', 'water', 'internet', 'maintenance', 'other']);
const PAYMENT_METHODS = new Set(['cash', 'jazzcash', 'easypaisa', 'bank', 'other']);
const HOUSE_FIELDS = new Set(['title', 'kind', 'address', 'city', 'area', 'bedrooms', 'bathrooms',
  'rent_pkr', 'advance_pkr', 'security_deposit_pkr', 'bills_included', 'maps_url', 'plus_code', 'available_from']);
const SCHEDULE_FIELDS = new Set(['tenancy_id', 'kind', 'label', 'amount_pkr', 'due_day', 'note']);
const SCHEDULE_EDIT_FIELDS = new Set(['label', 'amount_pkr', 'due_day', 'note']);
const PHOTO_EXTS = { '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png', '.webp': 'webp' };
const PHOTO_MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function cleanHouseBody(body, partial) {
  const values = {};
  const need = (k) => !partial || Object.prototype.hasOwnProperty.call(body, k);
  if (need('title')) {
    const v = String(body.title ?? '').trim();
    if (!v || v.length > 150) return { error: 'title is required (max 150 characters)' };
    values.title = v;
  }
  if (need('kind')) {
    if (!HOUSE_KINDS.has(String(body.kind || ''))) return { error: 'kind must be house, portion, flat, shop or room' };
    values.kind = String(body.kind);
  }
  if (need('address')) {
    const v = String(body.address ?? '').trim();
    if (!v || v.length > 300) return { error: 'address is required (max 300 characters)' };
    values.address = v;
  }
  for (const [k, max] of [['city', 100], ['area', 100]]) {
    if (need(k)) {
      const v = String(body[k] ?? '').trim();
      if (v.length > max) return { error: k + ' is too long (max ' + max + ' characters)' };
      values[k] = v;
    }
  }
  for (const k of ['bedrooms', 'bathrooms']) {
    if (need(k)) {
      const v = body[k];
      if (v === null || v === undefined || v === '') { values[k] = null; continue; }
      if (!Number.isInteger(v) || v < 0 || v > 50) return { error: k + ' must be a whole number between 0 and 50' };
      values[k] = v;
    }
  }
  for (const k of ['rent_pkr', 'advance_pkr', 'security_deposit_pkr']) {
    if (need(k)) {
      const v = body[k];
      if (v === null || v === undefined || v === '') {
        if (k === 'rent_pkr') return { error: 'rent_pkr is required' };
        values[k] = 0; continue;
      }
      if (!Number.isInteger(v) || v < (k === 'rent_pkr' ? 1 : 0) || v > 100000000) {
        return { error: k + ' must be a whole number of rupees' + (k === 'rent_pkr' ? ' above 0' : ' of 0 or more') };
      }
      values[k] = v;
    }
  }
  if (need('bills_included')) {
    let arr = body.bills_included;
    if (arr === undefined && !partial) values.bills_included = '[]';
    else {
      if (typeof arr === 'string') { try { arr = JSON.parse(arr); } catch { return { error: 'bills_included must be a JSON array' }; } }
      if (!Array.isArray(arr)) return { error: 'bills_included must be an array' };
      if (arr.length > 10) return { error: 'bills_included has too many entries (max 10)' };
      for (const item of arr) {
        if (typeof item !== 'string' || !BILL_KINDS.has(item)) return { error: 'bills_included entries must be rent, gas, electricity, water, internet, maintenance or other' };
      }
      values.bills_included = JSON.stringify([...new Set(arr)]);
    }
  }
  if (need('maps_url')) {
    const v = String(body.maps_url ?? '').trim();
    if (v.length > 500) return { error: 'maps_url is too long (max 500 characters)' };
    if (!validMapsUrl(v)) return { error: 'maps_url must be a Google Maps share or embed link' };
    values.maps_url = v;
  }
  if (need('plus_code')) {
    const v = String(body.plus_code ?? '').trim();
    if (v.length > 50) return { error: 'plus_code is too long (max 50 characters)' };
    values.plus_code = v;
  }
  if (need('available_from')) {
    const v = String(body.available_from ?? '').trim();
    if (v && !validDateStr(v)) return { error: 'available_from must be a YYYY-MM-DD date' };
    values.available_from = v;
  }
  return { values };
}
function cleanScheduleBody(body, partial) {
  const values = {};
  const need = (k) => !partial || Object.prototype.hasOwnProperty.call(body, k);
  if (need('kind')) {
    if (!BILL_KINDS.has(String(body.kind || ''))) return { error: 'kind must be rent, gas, electricity, water, internet, maintenance or other' };
    values.kind = String(body.kind);
  }
  if (need('label')) {
    const v = String(body.label ?? '').trim();
    if (v.length > 100) return { error: 'label is too long (max 100 characters)' };
    values.label = v;
  }
  if (need('amount_pkr')) {
    const v = body.amount_pkr;
    if (v === null || v === undefined || v === '') values.amount_pkr = null;
    else if (!Number.isInteger(v) || v < 1 || v > 100000000) return { error: 'amount_pkr must be a whole number of rupees above 0, or empty for a variable bill' };
    else values.amount_pkr = v;
  }
  if (need('due_day')) {
    const v = body.due_day;
    if (!Number.isInteger(v) || v < 1 || v > 28) return { error: 'due_day must be a whole number between 1 and 28' };
    values.due_day = v;
  }
  if (need('note')) {
    const v = String(body.note ?? '').trim();
    if (v.length > 500) return { error: 'note is too long (max 500 characters)' };
    values.note = v;
  }
  return { values };
}
const csvEscape = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const monthStr = (y, m) => y + '-' + String(m).padStart(2, '0');
const monthKey = (y, m) => y * 12 + (m - 1);
const monthStrFromKey = (k) => Math.floor(k / 12) + '-' + String((k % 12) + 1).padStart(2, '0');
const daysBetween = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
function waLink(phone, text) {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  const intl = digits.startsWith('92') ? digits : (digits.startsWith('0') ? '92' + digits.slice(1) : digits);
  return 'https://wa.me/' + intl + '?text=' + encodeURIComponent(text);
}

export function createHandler({ store, env, now }) {
  const clock = now || (() => Date.now());
  const cnicKey = loadCnicKey(env);
  const adminCode = env.ADMIN_CODE || '';
  const adminConfigured = adminCode.length >= 16;
  const uploadLimit = Number(env.UPLOAD_LIMIT_PER_HOUR || 30);
  const q = (text, params) => store.query(text, params);
  const one = async (text, params) => (await q(text, params)).rows[0] || null;
  const all = async (text, params) => (await q(text, params)).rows;

  // Pakistan time for bill months/due dates (server clock is UTC).
  function pktParts() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(new Date(clock()));
    const o = {};
    for (const p of parts) o[p.type] = p.value;
    return { y: Number(o.year), m: Number(o.month), d: Number(o.day),
      text: `${o.year}-${o.month}-${o.day} ${o.hour === '24' ? '00' : o.hour}:${o.minute}:${o.second}` };
  }
  const todayStr = () => { const t = pktParts(); return monthStr(t.y, t.m) + '-' + String(t.d).padStart(2, '0'); };
  const nowText = () => pktParts().text;

  function clientIp(req) {
    const nf = req.headers.get('x-nf-client-connection-ip');
    if (nf) return nf.trim();
    const xff = req.headers.get('x-forwarded-for');
    if (xff) return xff.split(',')[0].trim();
    return 'unknown';
  }
  const keyHash = (v) => crypto.createHmac('sha256', env.THROTTLE_SALT || adminCode || 'kiraya-throttle')
    .update(String(v)).digest('hex');
  async function throttleCount(kind, key, windowMs) {
    const r = await one('SELECT COUNT(*)::int AS c FROM throttle_events WHERE kind=$1 AND key_hash=$2 AND created_at>$3',
      [kind, keyHash(key), clock() - windowMs]);
    return r.c;
  }
  async function throttleRecord(kind, key) {
    await q('INSERT INTO throttle_events(kind,key_hash,created_at) VALUES($1,$2,$3)', [kind, keyHash(key), clock()]);
    await q('DELETE FROM throttle_events WHERE created_at<=$1', [clock() - 24 * 3600 * 1000]);
  }
  async function audit(action, actor, targetType, targetId, detail) {
    await q('INSERT INTO audit(actor_id,actor_role,action,target_type,target_id,detail,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [actor ? actor.id : null, actor ? actor.role : 'master', action, targetType || '',
        targetId == null ? null : targetId, detail || '', nowText()]);
  }
  async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(password, salt, 64);
    return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
  }
  async function verifyPassword(password, stored) {
    try {
      const parts = String(stored).split('$');
      if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
      const hash = Buffer.from(parts[2], 'hex');
      const test = await scrypt(password, Buffer.from(parts[1], 'hex'), 64);
      return hash.length === test.length && crypto.timingSafeEqual(hash, test);
    } catch { return false; }
  }
  const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');
  async function sessionUser(req) {
    const cookie = req.headers.get('cookie') || '';
    let token = '';
    for (const part of cookie.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0 && part.slice(0, eq).trim() === 'kiraya_session') {
        try { token = decodeURIComponent(part.slice(eq + 1).trim()); } catch { token = ''; }
      }
    }
    if (!/^[0-9a-f]{64}$/.test(token)) return null;
    const row = await one(`SELECT u.id,u.gmail,u.display_name,u.phone,u.role,u.status,u.created_at,s.expires_at
      FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1`, [tokenHash(token)]);
    if (!row || Number(row.expires_at) <= Math.floor(clock() / 1000) || row.status !== 'active') return null;
    return row;
  }
  async function setSessionCookie(user) {
    const token = crypto.randomBytes(32).toString('hex');
    await q('DELETE FROM sessions WHERE expires_at<=$1', [Math.floor(clock() / 1000)]);
    await q('INSERT INTO sessions(user_id,token_hash,expires_at,created_at) VALUES($1,$2,$3,$4)',
      [user.id, tokenHash(token), Math.floor(clock() / 1000) + SESSION_TTL_SECONDS, nowText()]);
    return 'kiraya_session=' + token + '; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=' + SESSION_TTL_SECONDS;
  }
  async function clearSessionCookie(req) {
    const cookie = req.headers.get('cookie') || '';
    const m = cookie.match(/kiraya_session=([0-9a-f]{64})/);
    if (m) await q('DELETE FROM sessions WHERE token_hash=$1', [tokenHash(m[1])]);
    return 'kiraya_session=; HttpOnly; Secure; Path=/; SameSite=Lax; Max-Age=0';
  }
  const publicUser = (u) => (u ? { id: u.id, display_name: u.display_name, role: u.role, status: u.status } : null);
  function csrfOk(req) {
    const host = new URL(req.url).host;
    for (const h of ['origin', 'referer']) {
      const v = req.headers.get(h);
      if (!v) continue;
      try { if (new URL(v).host !== host) return false; } catch { return false; }
    }
    return true;
  }
  async function readJson(req) {
    const text = await req.text();
    if (text.length > MAX_BODY) return { error: json(413, { error: 'request body too large' }) };
    if (!text) return { body: {} };
    try { const b = JSON.parse(text); return (b && typeof b === 'object') ? { body: b } : { error: json(400, { error: 'body required' }) }; }
    catch { return { error: json(400, { error: 'body required' }) }; }
  }
  // Multipart photo upload via the platform FormData parser.
  async function readPhoto(req, userId) {
    if (await throttleCount('upload', 'user:' + userId, 3600 * 1000) >= uploadLimit) {
      return { error: json(429, { error: 'too many uploads — try again later' }) };
    }
    await throttleRecord('upload', 'user:' + userId);
    const len = Number(req.headers.get('content-length') || 0);
    if (len > PHOTO_MAX_BYTES + 65536) return { error: json(413, { error: 'photo is too large — max 1.5MB (the app shrinks photos before sending)' }) };
    let form;
    try { form = await req.formData(); } catch { return { error: json(400, { error: 'upload must be multipart/form-data with a photo file' }) }; }
    const fields = {};
    let file = null;
    for (const [k, v] of form.entries()) {
      if (typeof v === 'string') fields[k] = v;
      else if ((k === 'photo' || k === 'proof') && v && v.size > 0) file = v;
    }
    if (!file) return { fields, file: null };
    if (file.size > PHOTO_MAX_BYTES) return { error: json(413, { error: 'photo is too large — max 1.5MB (the app shrinks photos before sending)' }) };
    const data = Buffer.from(await file.arrayBuffer());
    const kind = detectImageKind(data);
    if (!kind) return { error: json(400, { error: 'photo must be a JPG, PNG or WebP image' }) };
    const name = String(file.name || '');
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase();
    if (!PHOTO_EXTS[ext] || PHOTO_EXTS[ext] !== kind) {
      return { error: json(400, { error: 'photo file extension must match its contents (JPG, PNG or WebP)' }) };
    }
    return { fields, file: { data, ext, mime: PHOTO_MIME[kind] } };
  }
  async function storePhoto(uploaderId, tenancyId, houseId, kind, file) {
    const filename = 'photo-' + crypto.randomBytes(16).toString('hex') + file.ext;
    const row = await one(`INSERT INTO photos(uploader_id,tenancy_id,house_id,kind,filename,mime,data,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [uploaderId, tenancyId, houseId, kind, filename, file.mime, file.data, nowText()]);
    return { id: row.id, filename };
  }

  // ---------- views (batched queries, no N+1) ----------
  async function houseViews(rows) {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const photos = await all(`SELECT id,house_id,filename,created_at FROM photos
      WHERE kind='house' AND house_id IN (${idList(ids)}) ORDER BY id ASC`);
    const tenants = await all(`SELECT t.id AS tenancy_id,t.house_id,t.status AS tenancy_status,t.tenant_id,u.display_name
      FROM tenancies t JOIN users u ON u.id=t.tenant_id
      WHERE t.house_id IN (${idList(ids)}) AND t.status IN ('requested','active')
      ORDER BY CASE t.status WHEN 'active' THEN 0 ELSE 1 END, t.created_at DESC, t.id DESC`);
    return rows.map((row) => {
      let bills = [];
      try { bills = JSON.parse(row.bills_included || '[]'); } catch { bills = []; }
      const t = tenants.find((x) => x.house_id === row.id);
      return {
        id: row.id, owner_id: row.owner_id, title: row.title, kind: row.kind,
        address: row.address, city: row.city, area: row.area,
        bedrooms: row.bedrooms, bathrooms: row.bathrooms,
        rent_pkr: row.rent_pkr, advance_pkr: row.advance_pkr, security_deposit_pkr: row.security_deposit_pkr,
        bills_included: bills, maps_url: row.maps_url, plus_code: row.plus_code,
        available_from: row.available_from, status: row.status, created_at: row.created_at,
        tenant: t ? { tenancy_id: t.tenancy_id, tenant_id: t.tenant_id, display_name: t.display_name, status: t.tenancy_status } : null,
        photos: photos.filter((p) => p.house_id === row.id)
          .map((p) => ({ id: p.id, file_url: '/api/photos/file/' + p.filename, created_at: p.created_at })),
      };
    });
  }
  const PAYMENT_SELECT = `SELECT p.id,p.bill_id,p.tenancy_id,p.payer_id,p.amount_pkr,p.method,p.txn_ref,p.note,
      p.proof_photo_id,p.status,p.created_at,p.decided_by,p.decided_at,p.decide_reason,
      b.month AS bill_month,b.status AS bill_status,b.amount_pkr AS bill_amount_pkr,
      s.kind AS schedule_kind,s.label AS schedule_label,
      ph.filename AS proof_filename, h.title AS house_title, tu.display_name AS tenant_name
    FROM payments p JOIN bills b ON b.id=p.bill_id
    JOIN bill_schedules s ON s.id=b.schedule_id
    JOIN tenancies t ON t.id=p.tenancy_id JOIN houses h ON h.id=t.house_id
    JOIN users tu ON tu.id=p.payer_id
    LEFT JOIN photos ph ON ph.id=p.proof_photo_id`;
  // Receipt seq = approval order within the tenancy (derived, no table).
  async function attachReceiptSeq(rows) {
    if (!rows.length) return rows;
    const tids = [...new Set(rows.map((r) => r.tenancy_id))];
    const approved = await all(
      `SELECT id,tenancy_id FROM payments WHERE status='approved'
       AND tenancy_id IN (${tids.map(Number).filter(Number.isInteger).join(',') || '0'}) ORDER BY id ASC`);
    for (const r of rows) {
      r.receipt_seq = approved.filter((a) => a.tenancy_id === r.tenancy_id && a.id <= r.id).length;
    }
    return rows;
  }
  function receiptView(pay) {
    return {
      receipt_number: 'RCP-' + pay.tenancy_id + '-' + pay.receipt_seq,
      payment_id: pay.id, bill_id: pay.bill_id, tenancy_id: pay.tenancy_id,
      date: String(pay.decided_at || pay.created_at || '').slice(0, 10),
      amount_pkr: pay.amount_pkr, method: pay.method, txn_ref: pay.txn_ref || '',
      tenant_name: pay.tenant_name || '', house_title: pay.house_title || '',
      month: pay.bill_month || '', schedule_kind: pay.schedule_kind || '', schedule_label: pay.schedule_label || '',
    };
  }
  function paymentView(pay) {
    const v = {
      id: pay.id, bill_id: pay.bill_id, tenancy_id: pay.tenancy_id, payer_id: pay.payer_id,
      amount_pkr: pay.amount_pkr, method: pay.method, txn_ref: pay.txn_ref || '', note: pay.note || '',
      status: pay.status, created_at: pay.created_at, decided_by: pay.decided_by || null,
      decided_at: pay.decided_at || null, decide_reason: pay.decide_reason || '',
      bill_month: pay.bill_month || '', bill_status: pay.bill_status || '',
      schedule_kind: pay.schedule_kind || '', schedule_label: pay.schedule_label || '',
      proof_file_url: pay.proof_filename ? '/api/photos/file/' + pay.proof_filename : null,
    };
    if (pay.status === 'approved') v.receipt = receiptView(pay);
    return v;
  }
  function billView(b, currentPay, otherPhone, prefix) {
    const amt = b.amount_pkr == null ? 'amount not entered yet' : 'Rs ' + b.amount_pkr;
    const text = prefix + ' ' + (b.schedule_kind || 'bill') + ' bill for ' + b.month + ' is due on ' + b.due_date + ' — ' + amt;
    return {
      id: b.id, schedule_id: b.schedule_id, tenancy_id: b.tenancy_id, month: b.month,
      amount_pkr: b.amount_pkr, due_date: b.due_date, status: b.status, created_at: b.created_at,
      schedule_kind: b.schedule_kind, schedule_label: b.schedule_label,
      whatsapp_share_url: otherPhone ? waLink(otherPhone, text) : '',
      current_payment: currentPay || null,
      receipt: currentPay && currentPay.status === 'approved' ? currentPay.receipt : null,
    };
  }
  async function tenancyBundle(t) {
    const schedules = await all(`SELECT id,kind,label,amount_pkr,due_day,active,note
      FROM bill_schedules WHERE tenancy_id=$1 ORDER BY id ASC`, [t.id]);
    const bills = await all(`SELECT b.id,b.schedule_id,b.tenancy_id,b.month,b.amount_pkr,b.due_date,b.status,b.created_at,
        s.kind AS schedule_kind,s.label AS schedule_label
      FROM bills b JOIN bill_schedules s ON s.id=b.schedule_id
      WHERE b.tenancy_id=$1 ORDER BY b.due_date ASC,b.id ASC`, [t.id]);
    const payments = await attachReceiptSeq(await all(PAYMENT_SELECT + ' WHERE p.tenancy_id=$1 ORDER BY p.created_at DESC,p.id DESC', [t.id]));
    return { schedules, bills, payments };
  }
  async function ownerTenancyView(t, withCnic) {
    const tenant = await one('SELECT display_name,phone,cnic,cnic_last4 FROM users WHERE id=$1', [t.tenant_id]) || {};
    const house = await one('SELECT id,title,kind,address,city,area FROM houses WHERE id=$1', [t.house_id]) || {};
    const { schedules, bills, payments } = await tenancyBundle(t);
    const payViews = payments.map(paymentView);
    const currentByBill = new Map();
    for (const pv of payViews) if (!currentByBill.has(pv.bill_id)) currentByBill.set(pv.bill_id, pv);
    const v = {
      id: t.id, house_id: t.house_id, house, owner_id: t.owner_id, tenant_id: t.tenant_id,
      tenant: { display_name: tenant.display_name || '', phone: tenant.phone || '', cnic_last4: tenant.cnic_last4 || '' },
      status: t.status, rent_pkr: t.rent_pkr, advance_pkr: t.advance_pkr, due_day: t.due_day,
      start_date: t.start_date, end_date: t.end_date, agreement_note: t.agreement_note,
      agreement_registered: t.agreement_registered, police_registered: t.police_registered,
      created_at: t.created_at, decided_by: t.decided_by, decided_at: t.decided_at, decide_reason: t.decide_reason,
      schedules,
      bills: bills.map((b) => billView(b, currentByBill.get(b.id), tenant.phone || '', 'Your')),
      payments: payViews,
      receipts: payments.filter((p) => p.status === 'approved').map(receiptView),
    };
    if (withCnic) v.tenant.cnic = decryptCnicWith(cnicKey, tenant.cnic || '');
    return v;
  }
  async function tenantTenancyView(t) {
    const house = await one('SELECT id,title,kind,address,city,area,rent_pkr FROM houses WHERE id=$1', [t.house_id]) || {};
    const owner = await one('SELECT display_name,phone FROM users WHERE id=$1', [t.owner_id]) || {};
    const { schedules, bills, payments } = await tenancyBundle(t);
    const payViews = payments.map(paymentView);
    const currentByBill = new Map();
    for (const pv of payViews) if (!currentByBill.has(pv.bill_id)) currentByBill.set(pv.bill_id, pv);
    return {
      id: t.id, house_id: t.house_id, house, owner_id: t.owner_id,
      owner: { display_name: owner.display_name || '', phone: owner.phone || '' },
      status: t.status, rent_pkr: t.rent_pkr, advance_pkr: t.advance_pkr, due_day: t.due_day,
      start_date: t.start_date, end_date: t.end_date, agreement_note: t.agreement_note,
      agreement_registered: t.agreement_registered, police_registered: t.police_registered,
      created_at: t.created_at, decide_reason: t.decide_reason, schedules,
      bills: bills.map((b) => billView(b, currentByBill.get(b.id), owner.phone || '', 'My')),
      payments: payViews,
      receipts: payments.filter((p) => p.status === 'approved').map(receiptView),
    };
  }
  async function singleBillView(billId, otherPhone, prefix) {
    const b = await one(`SELECT b.*,s.kind AS schedule_kind,s.label AS schedule_label
      FROM bills b JOIN bill_schedules s ON s.id=b.schedule_id WHERE b.id=$1`, [billId]);
    const pay = (await attachReceiptSeq([await one(PAYMENT_SELECT + ' WHERE p.bill_id=$1 ORDER BY p.id DESC LIMIT 1', [billId])].filter(Boolean)))[0] || null;
    return billView(b, pay ? paymentView(pay) : null, otherPhone, prefix);
  }
  function ledgerCsv(rows) {
    const lines = [['month', 'house', 'tenant', 'bill kind', 'amount', 'method', 'status', 'receipt no'].map(csvEscape).join(',')];
    for (const r of rows) {
      lines.push([r.bill_month, r.house_title, r.tenant_name, r.schedule_kind, r.amount_pkr, r.method, r.status,
        r.status === 'approved' ? receiptView(r).receipt_number : ''].map(csvEscape).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }
  function csvResponse(text) {
    return new Response(text, { status: 200, headers: {
      ...SECURITY_HEADERS, 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="kiraya-ledger.csv"' } });
  }

  // ---------- lazy bill generation (same rules as original) ----------
  async function notifyOnce(userId, kind, title, body, link, dedupKey) {
    const ex = await one('SELECT id FROM notifications WHERE user_id=$1 AND kind=$2 AND dedup=$3', [userId, kind, dedupKey]);
    if (ex) return;
    await q('INSERT INTO notifications(user_id,kind,title,body,link,dedup,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [userId, kind, title, body, link, dedupKey, nowText()]);
  }
  async function notify(userId, kind, title, body, link) {
    await q('INSERT INTO notifications(user_id,kind,title,body,link,created_at) VALUES($1,$2,$3,$4,$5,$6)',
      [userId, kind, title, body, link, nowText()]);
  }
  async function generateBillsForTenancy(tenancyId) {
    const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [tenancyId]);
    if (!tenancy || tenancy.status !== 'active') return;
    const t = pktParts();
    const curKey = monthKey(t.y, t.m);
    let startKey = curKey;
    if (tenancy.start_date) {
      const [y, m] = tenancy.start_date.slice(0, 7).split('-').map(Number);
      if (y && m) startKey = monthKey(y, m);
    }
    let endKey = curKey;
    if (tenancy.end_date) {
      const [y, m] = tenancy.end_date.slice(0, 7).split('-').map(Number);
      if (y && m) endKey = Math.min(curKey, monthKey(y, m));
    }
    if (startKey > endKey) return;
    const schedules = await all('SELECT * FROM bill_schedules WHERE tenancy_id=$1 AND active=1', [tenancyId]);
    for (const s of schedules) {
      let sStart = startKey;
      if (s.kind !== 'rent' && s.created_at) {
        const [y, m] = String(s.created_at).slice(0, 7).split('-').map(Number);
        if (y && m) sStart = Math.max(startKey, monthKey(y, m));
      }
      for (let k = sStart; k <= endKey; k++) {
        const month = monthStrFromKey(k);
        if (s.kind === 'rent') {
          const already = await one(`SELECT b.id FROM bills b JOIN bill_schedules s2 ON s2.id=b.schedule_id
            WHERE b.tenancy_id=$1 AND b.month=$2 AND s2.kind='rent' LIMIT 1`, [tenancyId, month]);
          if (already) continue;
        }
        await q(`INSERT INTO bills(schedule_id,tenancy_id,month,amount_pkr,due_date,status,created_at)
          VALUES($1,$2,$3,$4,$5,'due',$6) ON CONFLICT (schedule_id,month) DO NOTHING`,
          [s.id, tenancyId, month, s.amount_pkr, month + '-' + String(s.due_day).padStart(2, '0'), nowText()]);
      }
    }
    const today = todayStr();
    await q("UPDATE bills SET status='overdue' WHERE tenancy_id=$1 AND status='due' AND due_date<$2", [tenancyId, today]);
    const bills = await all(`SELECT b.*,s.kind AS schedule_kind,s.label AS schedule_label
      FROM bills b JOIN bill_schedules s ON s.id=b.schedule_id WHERE b.tenancy_id=$1`, [tenancyId]);
    for (const bill of bills) {
      const link = '/tenancy?id=' + tenancy.id;
      const dedupKey = link + '#bill-' + bill.id;
      const label = bill.schedule_label || bill.schedule_kind || 'Bill';
      const amt = bill.amount_pkr == null ? 'amount not entered yet' : 'Rs ' + bill.amount_pkr;
      const body = label + ' for ' + bill.month + ' — ' + amt + ', due ' + bill.due_date + '.';
      if ((bill.status === 'due' || bill.status === 'overdue') && bill.due_date < today) {
        for (const uid of [tenancy.owner_id, tenancy.tenant_id]) await notifyOnce(uid, 'bill_overdue', 'Bill overdue', body, link, dedupKey);
      } else if (bill.status === 'due') {
        const days = daysBetween(today, bill.due_date);
        if (days >= 0 && days <= 3) {
          const title = days === 0 ? 'Bill due today' : 'Bill due in ' + days + ' day' + (days === 1 ? '' : 's');
          for (const uid of [tenancy.owner_id, tenancy.tenant_id]) await notifyOnce(uid, 'bill_due', title, body, link, dedupKey);
        }
      }
    }
  }
  const requireRole = (u, role) => {
    if (!u) return json(401, { error: 'login required' });
    if (u.role !== role) return json(403, { error: 'this is for ' + (role === 'owner' ? 'house owners' : 'rent takers') + ' only' });
    return null;
  };
  // Integer id list for IN (...) — ids always come from DB rows and are
  // re-validated as integers here, never from request input.
  const idList = (ids) => ids.map(Number).filter(Number.isInteger).join(',') || '0';
  const messageView = (m) => ({
    id: m.id, tenancy_id: m.tenancy_id, sender_id: m.sender_id, sender_name: m.sender_name || '',
    body: m.body || '', photo_url: m.photo_filename ? '/api/photos/file/' + m.photo_filename : null,
    created_at: Number(m.created_at),
    delivered_at: m.delivered_at == null ? null : Number(m.delivered_at),
    read_at: m.read_at == null ? null : Number(m.read_at),
    ticks: m.read_at ? 'read' : (m.delivered_at ? 'delivered' : 'sent'),
  });
  const MESSAGE_SELECT = `SELECT m.*,u.display_name AS sender_name,ph.filename AS photo_filename
    FROM messages m JOIN users u ON u.id=m.sender_id LEFT JOIN photos ph ON ph.id=m.photo_id`;

  return async function handler(req) {
    try {
      const url = new URL(req.url);
      const p = url.pathname;
      const method = req.method;
      if (p === '/health' && method === 'GET') {
        return json(200, { ok: true, service: 'kiraya-register',
          cnic_configured: !!cnicKey, admin_configured: adminConfigured });
      }
      if (!p.startsWith('/api/')) return json(404, { error: 'not found' });
      if (!cnicKey) {
        return json(503, { error: 'this deployment is not configured yet (KIRAYA_CNIC_KEY missing) — accounts and CNICs stay locked until the owner sets it' });
      }

      // ---------- auth ----------
      if (p === '/api/auth/register' && method === 'POST') {
        const ip = clientIp(req);
        if (await throttleCount('register', ip, 3600 * 1000) >= 3) {
          return json(429, { error: 'too many registrations from this connection — try again later' });
        }
        await throttleRecord('register', ip);
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, new Set(['gmail', 'password', 'display_name', 'phone', 'cnic', 'role']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const gmail = String(body.gmail || '').trim().toLowerCase();
        const password = String(body.password || '');
        const displayName = String(body.display_name || '').trim();
        const phone = String(body.phone || '').trim();
        const role = String(body.role || '');
        const cnic = normalizeCnic(body.cnic);
        if (!validGmail(gmail)) return json(400, { error: 'a valid Gmail address is required' });
        if (password.length < 8) return json(400, { error: 'password must be at least 8 characters' });
        if (!displayName || displayName.length > 100) return json(400, { error: 'display name is required (max 100 characters)' });
        if (!validPhone(phone)) return json(400, { error: 'phone must be a Pakistani mobile, 03XX-XXXXXXX' });
        if (role !== 'owner' && role !== 'tenant') return json(400, { error: 'role must be owner or tenant' });
        if (role === 'tenant' && cnic.length !== 13) return json(400, { error: 'CNIC is required for rent takers — 13 digits' });
        if (role === 'owner' && body.cnic !== undefined && body.cnic !== '' && body.cnic !== null && cnic.length !== 13) {
          return json(400, { error: 'CNIC must be 13 digits' });
        }
        if (await one('SELECT id FROM users WHERE gmail=$1', [gmail])) {
          return json(409, { error: 'an account already exists for this Gmail' });
        }
        const storedCnic = role === 'tenant' ? cnic : (cnic || '');
        const user = await one(`INSERT INTO users(gmail,password_hash,display_name,phone,cnic,cnic_last4,role,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,gmail,display_name,phone,role,status,created_at`,
          [gmail, await hashPassword(password), displayName, phone,
            encryptCnicWith(cnicKey, storedCnic), storedCnic ? storedCnic.slice(-4) : '', role, nowText()]);
        await audit('auth.register', user, 'user', user.id, role + ' registered');
        return json(201, { ok: true, user: publicUser(user) }, { 'Set-Cookie': await setSessionCookie(user) });
      }
      if (p === '/api/auth/login' && method === 'POST') {
        const ip = clientIp(req);
        if (await throttleCount('login_fail', ip, 10 * 60 * 1000) >= MAX_FAILED_LOGINS) {
          return json(429, { error: 'too many failed attempts — try again later' });
        }
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, new Set(['gmail', 'password']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const gmail = String(body.gmail || '').trim().toLowerCase();
        const password = String(body.password || '');
        const fail = async () => { await throttleRecord('login_fail', ip); return json(401, { error: 'invalid Gmail or password' }); };
        const user = await one('SELECT * FROM users WHERE gmail=$1', [gmail]);
        if (!user) return fail();
        const nowSec = Math.floor(clock() / 1000);
        if (user.status === 'suspended') return json(403, { error: 'account suspended' });
        if (Number(user.locked_until) > nowSec) {
          return json(429, { error: 'account temporarily locked after too many failed attempts — try again later' });
        }
        if (!(await verifyPassword(password, user.password_hash))) {
          const attempts = (user.failed_attempts || 0) + 1;
          await q('UPDATE users SET failed_attempts=$1,locked_until=$2 WHERE id=$3',
            [attempts, attempts >= MAX_FAILED_LOGINS ? nowSec + LOGIN_LOCK_SECONDS : 0, user.id]);
          return fail();
        }
        await q('UPDATE users SET failed_attempts=0,locked_until=0 WHERE id=$1', [user.id]);
        return json(200, { ok: true, user: publicUser(user) }, { 'Set-Cookie': await setSessionCookie(user) });
      }
      if (p === '/api/auth/logout' && method === 'POST') {
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        return json(200, { ok: true }, { 'Set-Cookie': await clearSessionCookie(req) });
      }
      if (p === '/api/auth/me' && method === 'GET') {
        const u = await sessionUser(req);
        if (!u) return json(401, { error: 'login required' });
        return json(200, { logged_in: true, user: publicUser(u) });
      }
      if (p === '/api/auth/change-password' && method === 'POST') {
        const u = await sessionUser(req);
        if (!u) return json(401, { error: 'login required' });
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, new Set(['current', 'next', 'old_password', 'new_password']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const current = String(body.current ?? body.old_password ?? '');
        const next = String(body.next ?? body.new_password ?? '');
        if (!current || !next) return json(400, { error: 'current and new password required' });
        const row = await one('SELECT password_hash FROM users WHERE id=$1', [u.id]);
        if (!row || !(await verifyPassword(current, row.password_hash))) return json(401, { error: 'current password is wrong' });
        if (next.length < 8) return json(400, { error: 'new password must be at least 8 characters' });
        if (next === current) return json(400, { error: 'new password must be different from the current one' });
        await q('UPDATE users SET password_hash=$1 WHERE id=$2', [await hashPassword(next), u.id]);
        await q('DELETE FROM sessions WHERE user_id=$1', [u.id]);
        await audit('auth.password-change', u, 'user', u.id, 'password changed');
        return json(200, { ok: true }, { 'Set-Cookie': await setSessionCookie(u) });
      }

      // ---------- photos (pair-scoped, cacheable privately) ----------
      if (p.startsWith('/api/photos/file/') && method === 'GET') {
        const u = await sessionUser(req);
        if (!u) return json(401, { error: 'login required' });
        const filename = decodeURIComponent(p.slice('/api/photos/file/'.length));
        if (!/^photo-[0-9a-f]{32}\.(jpg|jpeg|png|webp)$/.test(filename)) return json(404, { error: 'photo not found' });
        const meta = await one(`SELECT ph.id,ph.kind,ph.mime,h.owner_id AS house_owner_id,
            t.owner_id AS tenancy_owner_id,t.tenant_id
          FROM photos ph LEFT JOIN houses h ON h.id=ph.house_id
          LEFT JOIN tenancies t ON t.id=ph.tenancy_id WHERE ph.filename=$1`, [filename]);
        if (!meta) return json(404, { error: 'photo not found' });
        const allowed = meta.kind === 'house'
          ? meta.house_owner_id === u.id
          : (meta.tenancy_owner_id === u.id || meta.tenant_id === u.id);
        if (!allowed) return json(403, { error: 'not your photo' });
        const etag = '"' + filename + '"';
        const cacheHeaders = { ...SECURITY_HEADERS, 'Cache-Control': 'private, max-age=86400', ETag: etag };
        if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: cacheHeaders });
        const row = await one('SELECT data FROM photos WHERE id=$1', [meta.id]);
        const data = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
        return new Response(data, { status: 200, headers: { ...cacheHeaders, 'Content-Type': meta.mime, 'Content-Length': String(data.length) } });
      }

      // ---------- owner houses ----------
      if (p === '/api/owner/houses' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        const rows = await all('SELECT * FROM houses WHERE owner_id=$1 ORDER BY created_at DESC,id DESC', [u.id]);
        return json(200, { houses: await houseViews(rows) });
      }
      if (p === '/api/owner/houses' && method === 'POST') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, HOUSE_FIELDS);
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const cleaned = cleanHouseBody(body, false);
        if (cleaned.error) return json(400, { error: cleaned.error });
        const v = cleaned.values;
        const house = await one(`INSERT INTO houses(owner_id,title,kind,address,city,area,bedrooms,bathrooms,
            rent_pkr,advance_pkr,security_deposit_pkr,bills_included,maps_url,plus_code,available_from,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
          [u.id, v.title, v.kind, v.address, v.city || '', v.area || '', v.bedrooms ?? null, v.bathrooms ?? null,
            v.rent_pkr, v.advance_pkr ?? 0, v.security_deposit_pkr ?? 0, v.bills_included || '[]',
            v.maps_url || '', v.plus_code || '', v.available_from || '', nowText()]);
        let code;
        for (;;) {
          code = 'KRY-';
          for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
          if (!(await one('SELECT id FROM house_codes WHERE code=$1', [code]))) break;
        }
        await q('INSERT INTO house_codes(house_id,code,active,created_at) VALUES($1,$2,1,$3)', [house.id, code, nowText()]);
        await audit('house.created', u, 'house', house.id, v.title + ' (' + v.kind + '), rent ' + v.rent_pkr);
        return json(201, { ok: true, house: (await houseViews([house]))[0], code,
          share_text: 'Your house code is ' + code + ' — open the app and enter it' });
      }
      const houseMatch = p.match(/^\/api\/owner\/houses\/(\d+)(\/photos|\/hide|\/code|\/code\/regenerate)?$/);
      if (houseMatch) {
        const houseId = Number(houseMatch[1]);
        const sub = houseMatch[2] || '';
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        const house = await one('SELECT * FROM houses WHERE id=$1', [houseId]);
        if (!house) return json(404, { error: 'house not found' });
        if (house.owner_id !== u.id) return json(403, { error: 'not your house' });
        if (!sub && method === 'PUT') {
          if (!csrfOk(req)) return json(403, { error: 'bad origin' });
          const { body, error } = await readJson(req);
          if (error) return error;
          const unknown = rejectUnknown(body, HOUSE_FIELDS);
          if (unknown) return json(400, { error: 'unknown field: ' + unknown });
          if (!Object.keys(body).length) return json(400, { error: 'nothing to update' });
          const cleaned = cleanHouseBody(body, true);
          if (cleaned.error) return json(400, { error: cleaned.error });
          const entries = Object.entries(cleaned.values);
          if (!entries.length) return json(400, { error: 'nothing to update' });
          const sets = entries.map(([k], i) => k + '=$' + (i + 1)).join(',');
          await q('UPDATE houses SET ' + sets + ' WHERE id=$' + (entries.length + 1),
            [...entries.map(([, val]) => val), houseId]);
          await audit('house.updated', u, 'house', houseId, 'house ' + houseId + ' updated');
          return json(200, { ok: true, house: (await houseViews([await one('SELECT * FROM houses WHERE id=$1', [houseId])]))[0] });
        }
        if (sub === '/hide' && method === 'POST') {
          if (!csrfOk(req)) return json(403, { error: 'bad origin' });
          await q("UPDATE houses SET status='hidden' WHERE id=$1", [houseId]);
          await audit('house.hidden', u, 'house', houseId, 'house ' + houseId + ' hidden');
          return json(200, { ok: true, house: (await houseViews([await one('SELECT * FROM houses WHERE id=$1', [houseId])]))[0] });
        }
        if (sub === '/code' && method === 'GET') {
          const row = await one('SELECT * FROM house_codes WHERE house_id=$1 ORDER BY id DESC LIMIT 1', [houseId]);
          if (!row) return json(404, { error: 'no code for this house' });
          return json(200, { house_id: houseId, code: row.code, active: row.active === 1,
            share_text: 'Your house code is ' + row.code + ' — open the app and enter it' });
        }
        if (sub === '/code/regenerate' && method === 'POST') {
          if (!csrfOk(req)) return json(403, { error: 'bad origin' });
          await q('UPDATE house_codes SET active=0 WHERE house_id=$1', [houseId]);
          let code;
          for (;;) {
            code = 'KRY-';
            for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
            if (!(await one('SELECT id FROM house_codes WHERE code=$1', [code]))) break;
          }
          await q('INSERT INTO house_codes(house_id,code,active,created_at) VALUES($1,$2,1,$3)', [houseId, code, nowText()]);
          await audit('house.code-regenerated', u, 'house', houseId, 'link code regenerated for house ' + houseId);
          return json(200, { ok: true, house_id: houseId, code, active: true,
            share_text: 'Your house code is ' + code + ' — open the app and enter it' });
        }
        if (sub === '/photos' && method === 'POST') {
          if (!csrfOk(req)) return json(403, { error: 'bad origin' });
          const up = await readPhoto(req, u.id);
          if (up.error) return up.error;
          if (!up.file) return json(400, { error: 'photo file required (field name "photo")' });
          const count = await one("SELECT COUNT(*)::int AS c FROM photos WHERE house_id=$1 AND kind='house'", [houseId]);
          if (count.c >= 8) return json(400, { error: 'this house already has the maximum 8 photos' });
          const stored = await storePhoto(u.id, null, houseId, 'house', up.file);
          await audit('house.photo-added', u, 'house', houseId, 'photo added to house ' + houseId);
          return json(201, { ok: true, id: stored.id, file_url: '/api/photos/file/' + stored.filename });
        }
        return json(404, { error: 'not found' });
      }

      // ---------- owner link requests + tenancies ----------
      if (p === '/api/owner/link-requests' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        const rows = await all(`SELECT t.id,t.house_id,t.tenant_id,t.rent_pkr,t.created_at,
            h.title AS house_title,h.rent_pkr AS house_rent,
            tu.display_name AS tenant_name,tu.phone AS tenant_phone,tu.cnic_last4 AS tenant_cnic_last4
          FROM tenancies t JOIN houses h ON h.id=t.house_id JOIN users tu ON tu.id=t.tenant_id
          WHERE t.owner_id=$1 AND t.status='requested' ORDER BY t.created_at DESC,t.id DESC`, [u.id]);
        return json(200, { requests: rows.map((r) => ({
          tenancy_id: r.id, house_id: r.house_id, house_title: r.house_title, house_rent_pkr: r.house_rent,
          tenant: { id: r.tenant_id, display_name: r.tenant_name, phone: r.tenant_phone, cnic_last4: r.tenant_cnic_last4 || '' },
          rent_pkr: r.rent_pkr, created_at: r.created_at })) });
      }
      if (p === '/api/owner/link-requests/decide' && method === 'POST') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, new Set(['tenancy_id', 'decision', 'reason', 'rent_pkr', 'due_day',
          'start_date', 'end_date', 'agreement_registered', 'police_registered', 'agreement_note', 'advance_pkr']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [Number(body.tenancy_id) || 0]);
        if (!tenancy) return json(404, { error: 'link request not found' });
        if (tenancy.owner_id !== u.id) return json(403, { error: 'not your link request' });
        if (tenancy.status !== 'requested') return json(400, { error: 'this request was already decided' });
        const decision = String(body.decision || '');
        if (decision !== 'approve' && decision !== 'reject') return json(400, { error: 'decision must be approve or reject' });
        const reason = String(body.reason ?? '').trim();
        if (reason.length > 500) return json(400, { error: 'reason is too long (max 500 characters)' });
        if (decision === 'reject') {
          if (!reason) return json(400, { error: 'a reason is required to reject a link request' });
          await q('UPDATE tenancies SET status=$1,decided_by=$2,decided_at=$3,decide_reason=$4 WHERE id=$5',
            ['rejected', u.id, nowText(), reason, tenancy.id]);
          await audit('link.rejected', u, 'tenancy', tenancy.id, 'link request rejected: ' + reason);
          await notify(tenancy.tenant_id, 'link_rejected', 'Link request declined', reason, '/tenant');
          return json(200, { ok: true, tenancy: await ownerTenancyView(await one('SELECT * FROM tenancies WHERE id=$1', [tenancy.id]), false) });
        }
        const rent = body.rent_pkr;
        if (!Number.isInteger(rent) || rent < 1 || rent > 100000000) return json(400, { error: 'rent_pkr must be a whole number of rupees above 0' });
        const dueDay = body.due_day;
        if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28) return json(400, { error: 'due_day must be a whole number between 1 and 28' });
        const startDate = String(body.start_date || '').trim();
        if (!validDateStr(startDate)) return json(400, { error: 'start_date must be a YYYY-MM-DD date' });
        const endDate = String(body.end_date || '').trim();
        if (endDate && !validDateStr(endDate)) return json(400, { error: 'end_date must be a YYYY-MM-DD date' });
        if (endDate && endDate < startDate) return json(400, { error: 'end_date must be on or after start_date' });
        const advance = body.advance_pkr;
        if (advance !== undefined && advance !== null && (!Number.isInteger(advance) || advance < 0 || advance > 100000000)) {
          return json(400, { error: 'advance_pkr must be a whole number of rupees of 0 or more' });
        }
        const agreementNote = String(body.agreement_note ?? '').trim();
        if (agreementNote.length > 500) return json(400, { error: 'agreement_note is too long (max 500 characters)' });
        const house = await one('SELECT * FROM houses WHERE id=$1', [tenancy.house_id]);
        if (!house || house.status !== 'vacant') return json(400, { error: 'this house is no longer vacant' });
        const otherActive = await one("SELECT id FROM tenancies WHERE tenant_id=$1 AND status='active' AND id!=$2", [tenancy.tenant_id, tenancy.id]);
        if (otherActive) return json(409, { error: 'this tenant already has an active tenancy — one at a time' });
        await q(`UPDATE tenancies SET status='active',rent_pkr=$1,advance_pkr=$2,due_day=$3,start_date=$4,end_date=$5,
            agreement_note=$6,agreement_registered=$7,police_registered=$8,decided_by=$9,decided_at=$10,decide_reason=$11
          WHERE id=$12`,
          [rent, advance ?? tenancy.advance_pkr, dueDay, startDate, endDate, agreementNote,
            body.agreement_registered ? 1 : 0, body.police_registered ? 1 : 0, u.id, nowText(), reason, tenancy.id]);
        await q("UPDATE bill_schedules SET active=0 WHERE tenancy_id=$1 AND kind='rent'", [tenancy.id]);
        await q(`INSERT INTO bill_schedules(tenancy_id,kind,label,amount_pkr,due_day,active,note,created_by,created_at)
          VALUES($1,'rent','Monthly rent',$2,$3,1,'',$4,$5)`, [tenancy.id, rent, dueDay, u.id, nowText()]);
        await q("UPDATE houses SET status='occupied' WHERE id=$1", [house.id]);
        await generateBillsForTenancy(tenancy.id);
        await audit('link.approved', u, 'tenancy', tenancy.id, 'link approved: rent ' + rent + ', due day ' + dueDay + ', from ' + startDate);
        await notify(tenancy.tenant_id, 'link_approved', 'Link request approved', 'Your tenancy is active.', '/tenant');
        return json(200, { ok: true, tenancy: await ownerTenancyView(await one('SELECT * FROM tenancies WHERE id=$1', [tenancy.id]), true) });
      }
      if (p === '/api/owner/tenancies' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        const rows = await all('SELECT * FROM tenancies WHERE owner_id=$1 ORDER BY created_at DESC,id DESC', [u.id]);
        for (const t of rows) await generateBillsForTenancy(t.id);
        const views = [];
        for (const t of rows) views.push(await ownerTenancyView(t, false));
        return json(200, { tenancies: views });
      }
      const ownerTenancyMatch = p.match(/^\/api\/owner\/tenancies\/(\d+)(\/end)?$/);
      if (ownerTenancyMatch) {
        const tenancyId = Number(ownerTenancyMatch[1]);
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [tenancyId]);
        if (!tenancy) return json(404, { error: 'tenancy not found' });
        if (tenancy.owner_id !== u.id) return json(403, { error: 'not your tenancy' });
        if (ownerTenancyMatch[2] === '/end' && method === 'POST') {
          if (!csrfOk(req)) return json(403, { error: 'bad origin' });
          const { body, error } = await readJson(req);
          if (error) return error;
          const unknown = rejectUnknown(body, new Set(['reason']));
          if (unknown) return json(400, { error: 'unknown field: ' + unknown });
          const reason = String(body.reason ?? '').trim();
          if (reason.length > 500) return json(400, { error: 'reason is too long (max 500 characters)' });
          if (tenancy.status !== 'active') return json(400, { error: 'only an active tenancy can be ended' });
          await q('UPDATE tenancies SET status=$1,decided_by=$2,decided_at=$3,decide_reason=$4 WHERE id=$5',
            ['ended', u.id, nowText(), reason, tenancy.id]);
          await q("UPDATE houses SET status='vacant' WHERE id=$1", [tenancy.house_id]);
          await q('UPDATE house_codes SET active=0 WHERE house_id=$1', [tenancy.house_id]);
          await audit('tenancy.ended', u, 'tenancy', tenancy.id, 'tenancy ended' + (reason ? ': ' + reason : ''));
          await notify(tenancy.tenant_id, 'tenancy_ended', 'Tenancy ended', reason || 'Your tenancy has ended.', '/tenant');
          return json(200, { ok: true, tenancy: await ownerTenancyView(await one('SELECT * FROM tenancies WHERE id=$1', [tenancy.id]), true) });
        }
        if (!ownerTenancyMatch[2] && method === 'GET') {
          await generateBillsForTenancy(tenancy.id);
          return json(200, { tenancy: await ownerTenancyView(await one('SELECT * FROM tenancies WHERE id=$1', [tenancyId]), true) });
        }
        return json(404, { error: 'not found' });
      }

      // ---------- schedules + bill amount ----------
      if (p === '/api/owner/schedules' && method === 'POST') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, SCHEDULE_FIELDS);
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [Number(body.tenancy_id) || 0]);
        if (!tenancy) return json(404, { error: 'tenancy not found' });
        if (tenancy.owner_id !== u.id) return json(403, { error: 'not your tenancy' });
        if (tenancy.status !== 'active') return json(400, { error: 'schedules can only be kept on an active tenancy' });
        const cleaned = cleanScheduleBody(body, false);
        if (cleaned.error) return json(400, { error: cleaned.error });
        const v = cleaned.values;
        if (v.due_day === undefined) return json(400, { error: 'due_day must be a whole number between 1 and 28' });
        if (v.kind === undefined) return json(400, { error: 'kind must be rent, gas, electricity, water, internet, maintenance or other' });
        if (v.kind === 'rent') {
          const existingRent = await one("SELECT id FROM bill_schedules WHERE tenancy_id=$1 AND kind='rent' AND active=1", [tenancy.id]);
          if (existingRent) return json(400, { error: 'this tenancy already has a rent schedule — rent is set when the owner approves the link' });
        }
        const schedule = await one(`INSERT INTO bill_schedules(tenancy_id,kind,label,amount_pkr,due_day,active,note,created_by,created_at)
          VALUES($1,$2,$3,$4,$5,1,$6,$7,$8) RETURNING id,kind,label,amount_pkr,due_day,active,note`,
          [tenancy.id, v.kind, v.label || '', v.amount_pkr ?? null, v.due_day, v.note || '', u.id, nowText()]);
        await audit('schedule.created', u, 'schedule', schedule.id, v.kind + ' schedule for tenancy ' + tenancy.id + ' (due day ' + v.due_day + ')');
        return json(201, { ok: true, schedule });
      }
      const scheduleMatch = p.match(/^\/api\/owner\/schedules\/(\d+)(\/deactivate)?$/);
      if (scheduleMatch) {
        const scheduleId = Number(scheduleMatch[1]);
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const schedule = await one('SELECT * FROM bill_schedules WHERE id=$1', [scheduleId]);
        if (!schedule) return json(404, { error: 'schedule not found' });
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [schedule.tenancy_id]);
        if (!tenancy || tenancy.owner_id !== u.id) return json(403, { error: 'not your schedule' });
        const view = () => one('SELECT id,kind,label,amount_pkr,due_day,active,note FROM bill_schedules WHERE id=$1', [scheduleId]);
        if (scheduleMatch[2] === '/deactivate' && method === 'POST') {
          if (schedule.active === 1) {
            await q('UPDATE bill_schedules SET active=0 WHERE id=$1', [scheduleId]);
            await audit('schedule.deactivated', u, 'schedule', scheduleId, 'schedule ' + scheduleId + ' deactivated');
          }
          return json(200, { ok: true, schedule: await view() });
        }
        if (!scheduleMatch[2] && method === 'PUT') {
          const { body, error } = await readJson(req);
          if (error) return error;
          const unknown = rejectUnknown(body, SCHEDULE_EDIT_FIELDS);
          if (unknown) return json(400, { error: 'unknown field: ' + unknown });
          if (!Object.keys(body).length) return json(400, { error: 'nothing to update' });
          const cleaned = cleanScheduleBody(body, true);
          if (cleaned.error) return json(400, { error: cleaned.error });
          const v = cleaned.values;
          if (schedule.kind === 'rent' && 'amount_pkr' in v && v.amount_pkr === null) {
            return json(400, { error: 'rent must have a fixed amount — only utility bills can be variable' });
          }
          const entries = Object.entries(v);
          if (!entries.length) return json(400, { error: 'nothing to update' });
          await q('UPDATE bill_schedules SET ' + entries.map(([k], i) => k + '=$' + (i + 1)).join(',')
            + ' WHERE id=$' + (entries.length + 1), [...entries.map(([, val]) => val), scheduleId]);
          if (schedule.kind === 'rent') {
            const tEntries = [];
            if (v.amount_pkr !== undefined && v.amount_pkr !== null) tEntries.push(['rent_pkr', v.amount_pkr]);
            if (v.due_day !== undefined) tEntries.push(['due_day', v.due_day]);
            if (tEntries.length) {
              await q('UPDATE tenancies SET ' + tEntries.map(([k], i) => k + '=$' + (i + 1)).join(',')
                + ' WHERE id=$' + (tEntries.length + 1), [...tEntries.map(([, val]) => val), schedule.tenancy_id]);
            }
          }
          await audit('schedule.updated', u, 'schedule', scheduleId, 'schedule ' + scheduleId + ' updated');
          return json(200, { ok: true, schedule: await view() });
        }
        return json(404, { error: 'not found' });
      }
      const billAmountMatch = p.match(/^\/api\/owner\/bills\/(\d+)\/amount$/);
      if (billAmountMatch && method === 'POST') {
        const billId = Number(billAmountMatch[1]);
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, new Set(['amount_pkr']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const bill = await one('SELECT * FROM bills WHERE id=$1', [billId]);
        if (!bill) return json(404, { error: 'bill not found' });
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [bill.tenancy_id]);
        if (!tenancy || tenancy.owner_id !== u.id) return json(403, { error: 'not your bill' });
        if (bill.amount_pkr !== null && bill.amount_pkr !== undefined) {
          return json(400, { error: 'this bill already has an amount — only a variable bill (amount not entered yet) can take one' });
        }
        const amount = body.amount_pkr;
        if (!Number.isInteger(amount) || amount < 1 || amount > 100000000) {
          return json(400, { error: 'amount_pkr must be a whole number of rupees above 0' });
        }
        await q('UPDATE bills SET amount_pkr=$1 WHERE id=$2', [amount, billId]);
        await audit('bill.amount', u, 'bill', billId, 'amount Rs ' + amount + ' entered for bill ' + billId);
        const tenant = await one('SELECT phone FROM users WHERE id=$1', [tenancy.tenant_id]) || {};
        return json(200, { ok: true, bill: await singleBillView(billId, tenant.phone || '', 'Your') });
      }

      // ---------- owner payment decision / pending / ledger ----------
      if (p === '/api/owner/payments/decide' && method === 'POST') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, new Set(['payment_id', 'decision', 'reason']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const payment = await one('SELECT * FROM payments WHERE id=$1', [Number(body.payment_id) || 0]);
        if (!payment) return json(404, { error: 'payment not found' });
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [payment.tenancy_id]);
        if (!tenancy || tenancy.owner_id !== u.id) return json(403, { error: 'not your payment' });
        const decision = String(body.decision || '');
        if (decision !== 'approve' && decision !== 'reject') return json(400, { error: 'decision must be approve or reject' });
        const reason = String(body.reason ?? '').trim();
        if (reason.length > 500) return json(400, { error: 'reason is too long (max 500 characters)' });
        if (payment.status !== 'pending') return json(400, { error: 'this payment was already decided' });
        const bill = await one('SELECT * FROM bills WHERE id=$1', [payment.bill_id]);
        if (!bill) return json(404, { error: 'bill not found' });
        if (bill.status === 'paid') return json(400, { error: 'this bill is already paid — no double payment' });
        if (decision === 'reject' && !reason) return json(400, { error: 'a reason is required to reject a payment' });
        const link = '/tenancy?id=' + tenancy.id;
        if (decision === 'approve') {
          await q('UPDATE payments SET status=$1,decided_by=$2,decided_at=$3,decide_reason=$4 WHERE id=$5',
            ['approved', u.id, nowText(), reason, payment.id]);
          await q("UPDATE bills SET status='paid' WHERE id=$1", [bill.id]);
          await audit('payment.approved', u, 'payment', payment.id,
            'payment approved: Rs ' + payment.amount_pkr + ' (' + payment.method + ') for bill ' + bill.id);
          const payRow = (await attachReceiptSeq([await one(PAYMENT_SELECT + ' WHERE p.id=$1', [payment.id])]))[0];
          const view = paymentView(payRow);
          await notify(tenancy.tenant_id, 'payment_approved', 'Payment approved',
            'Your Rs ' + payment.amount_pkr + ' payment was approved. Receipt ' + view.receipt.receipt_number + '.', link);
          return json(200, { ok: true, payment: view, receipt: view.receipt, bill: await singleBillView(bill.id, '', 'Your') });
        }
        await q('UPDATE payments SET status=$1,decided_by=$2,decided_at=$3,decide_reason=$4 WHERE id=$5',
          ['rejected', u.id, nowText(), reason, payment.id]);
        const stillPending = await one("SELECT COUNT(*)::int AS c FROM payments WHERE bill_id=$1 AND status='pending' AND id!=$2", [bill.id, payment.id]);
        if (!stillPending.c) {
          await q('UPDATE bills SET status=$1 WHERE id=$2', [bill.due_date < todayStr() ? 'overdue' : 'due', bill.id]);
        }
        await audit('payment.rejected', u, 'payment', payment.id, 'payment rejected: ' + reason);
        await notify(tenancy.tenant_id, 'payment_rejected', 'Payment rejected', reason, link);
        const payRow = (await attachReceiptSeq([await one(PAYMENT_SELECT + ' WHERE p.id=$1', [payment.id])]))[0];
        return json(200, { ok: true, payment: paymentView(payRow), bill: await singleBillView(bill.id, '', 'Your') });
      }
      if (p === '/api/owner/payments/pending' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        const rows = await attachReceiptSeq(await all(PAYMENT_SELECT + " WHERE t.owner_id=$1 AND p.status='pending' ORDER BY p.created_at DESC,p.id DESC", [u.id]));
        return json(200, { payments: rows.map((r) => {
          const v = paymentView(r);
          v.tenant_name = r.tenant_name; v.house_title = r.house_title; v.bill_amount_pkr = r.bill_amount_pkr;
          return v;
        }) });
      }
      if (p === '/api/owner/ledger.csv' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'owner'); if (stop) return stop;
        const rows = await attachReceiptSeq(await all(PAYMENT_SELECT + ' WHERE t.owner_id=$1 ORDER BY p.created_at DESC,p.id DESC', [u.id]));
        return csvResponse(ledgerCsv(rows));
      }

      // ---------- notifications ----------
      if (p === '/api/notifications' && method === 'GET') {
        const u = await sessionUser(req);
        if (!u) return json(401, { error: 'login required' });
        const rows = await all(`SELECT id,kind,title,body,link,is_read,created_at
          FROM notifications WHERE user_id=$1 ORDER BY created_at DESC,id DESC LIMIT 100`, [u.id]);
        const unread = await one('SELECT COUNT(*)::int AS c FROM notifications WHERE user_id=$1 AND is_read=0', [u.id]);
        return json(200, { notifications: rows, unread_count: unread.c });
      }
      if (p === '/api/notifications/read-all' && method === 'POST') {
        const u = await sessionUser(req);
        if (!u) return json(401, { error: 'login required' });
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const before = await one('SELECT COUNT(*)::int AS c FROM notifications WHERE user_id=$1 AND is_read=0', [u.id]);
        await q('UPDATE notifications SET is_read=1 WHERE user_id=$1 AND is_read=0', [u.id]);
        return json(200, { ok: true, read: before.c, unread_count: 0 });
      }
      const notifMatch = p.match(/^\/api\/notifications\/(\d+)\/read$/);
      if (notifMatch && method === 'POST') {
        const u = await sessionUser(req);
        if (!u) return json(401, { error: 'login required' });
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const row = await one('SELECT * FROM notifications WHERE id=$1', [Number(notifMatch[1])]);
        if (!row) return json(404, { error: 'notification not found' });
        if (row.user_id !== u.id) return json(403, { error: 'not your notification' });
        await q('UPDATE notifications SET is_read=1 WHERE id=$1', [row.id]);
        const unread = await one('SELECT COUNT(*)::int AS c FROM notifications WHERE user_id=$1 AND is_read=0', [u.id]);
        return json(200, { ok: true, unread_count: unread.c });
      }

      // ---------- tenant ----------
      if (p === '/api/tenant/link' && method === 'POST') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'tenant'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const ip = clientIp(req);
        if (await throttleCount('link', 'ip:' + ip, 3600 * 1000) >= 5
          || await throttleCount('link', 'user:' + u.id, 3600 * 1000) >= 5) {
          return json(429, { error: 'too many code attempts — try again later' });
        }
        await throttleRecord('link', 'ip:' + ip);
        await throttleRecord('link', 'user:' + u.id);
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, new Set(['code']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const generic = () => json(400, { error: 'code not recognised' });
        const code = String(body.code || '').trim().toUpperCase();
        if (!code) return generic();
        if (await one("SELECT id FROM tenancies WHERE tenant_id=$1 AND status='active'", [u.id])) {
          return json(409, { error: 'you already have an active tenancy — one at a time' });
        }
        const codeRow = await one('SELECT * FROM house_codes WHERE code=$1 AND active=1', [code]);
        if (!codeRow) return generic();
        const house = await one('SELECT * FROM houses WHERE id=$1', [codeRow.house_id]);
        if (!house || house.status === 'hidden' || house.status === 'occupied') return generic();
        const existing = await one('SELECT * FROM tenancies WHERE house_id=$1 AND tenant_id=$2', [house.id, u.id]);
        if (existing && existing.status === 'requested') return json(409, { error: 'you already have a pending request for this house' });
        if (existing && existing.status === 'active') return json(409, { error: 'you already have an active tenancy — one at a time' });
        let tenancyId;
        if (existing) {
          await q(`UPDATE tenancies SET status='requested',rent_pkr=$1,advance_pkr=$2,due_day=1,start_date='',
              end_date='',agreement_note='',agreement_registered=0,police_registered=0,
              decided_by=NULL,decided_at=NULL,decide_reason='' WHERE id=$3`,
            [house.rent_pkr, house.advance_pkr, existing.id]);
          tenancyId = existing.id;
        } else {
          const row = await one(`INSERT INTO tenancies(house_id,owner_id,tenant_id,status,rent_pkr,advance_pkr,due_day,start_date,created_at)
            VALUES($1,$2,$3,'requested',$4,$5,1,'',$6) RETURNING id`,
            [house.id, house.owner_id, u.id, house.rent_pkr, house.advance_pkr, nowText()]);
          tenancyId = row.id;
        }
        await audit('link.requested', u, 'tenancy', tenancyId, 'link requested for house ' + house.id);
        await notify(house.owner_id, 'link_request', 'New link request', u.display_name + ' asked to link to a house.', '/owner');
        return json(201, { ok: true, tenancy: { id: tenancyId, house_id: house.id, status: 'requested' },
          message: 'Request sent — your owner will approve it.' });
      }
      const currentTenancy = (uid) => one(`SELECT * FROM tenancies WHERE tenant_id=$1 AND status IN ('active','requested')
        ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at DESC, id DESC LIMIT 1`, [uid]);
      if (p === '/api/tenant/tenancy' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'tenant'); if (stop) return stop;
        const t = await currentTenancy(u.id);
        if (!t) return json(200, { tenancy: null, message: 'Enter your house code to link with your owner.' });
        await generateBillsForTenancy(t.id);
        return json(200, { tenancy: await tenantTenancyView(await one('SELECT * FROM tenancies WHERE id=$1', [t.id])) });
      }
      if (p === '/api/tenant/bills' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'tenant'); if (stop) return stop;
        const t = await currentTenancy(u.id);
        if (!t) return json(200, { tenancy_id: null, bills: [] });
        await generateBillsForTenancy(t.id);
        const view = await tenantTenancyView(t);
        return json(200, { tenancy_id: t.id, house_id: t.house_id, owner: view.owner, bills: view.bills });
      }
      if (p === '/api/tenant/history' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'tenant'); if (stop) return stop;
        const rows = await all("SELECT * FROM tenancies WHERE tenant_id=$1 AND status='ended' ORDER BY created_at DESC,id DESC", [u.id]);
        const views = [];
        for (const t of rows) views.push(await tenantTenancyView(t));
        return json(200, { tenancies: views });
      }
      if (p === '/api/tenant/payments' && method === 'POST') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'tenant'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const ct = req.headers.get('content-type') || '';
        let fields = {};
        let file = null;
        if (ct.includes('multipart/form-data')) {
          const up = await readPhoto(req, u.id);
          if (up.error) return up.error;
          fields = up.fields; file = up.file;
        } else {
          const { body, error } = await readJson(req);
          if (error) return error;
          for (const [k, v] of Object.entries(body)) fields[k] = String(v ?? '');
        }
        const unknown = rejectUnknown(fields, new Set(['bill_id', 'amount_pkr', 'method', 'txn_ref', 'note']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const billId = Number(fields.bill_id);
        if (!Number.isInteger(billId) || billId < 1) return json(400, { error: 'bill_id must be a whole number' });
        const bill = await one('SELECT * FROM bills WHERE id=$1', [billId]);
        if (!bill) return json(404, { error: 'bill not found' });
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [bill.tenancy_id]);
        if (!tenancy || tenancy.tenant_id !== u.id) return json(403, { error: 'not your bill' });
        if (tenancy.status !== 'active') return json(400, { error: 'this tenancy is not active' });
        const amtRaw = String(fields.amount_pkr ?? '').trim();
        if (!/^\d+$/.test(amtRaw)) return json(400, { error: 'amount_pkr must be a positive whole number of rupees' });
        const amount = Number(amtRaw);
        if (amount < 1 || amount > 100000000) return json(400, { error: 'amount_pkr must be a positive whole number of rupees' });
        const payMethod = String(fields.method || '').trim().toLowerCase();
        if (!PAYMENT_METHODS.has(payMethod)) return json(400, { error: 'method must be cash, jazzcash, easypaisa, bank or other' });
        const txnRef = String(fields.txn_ref ?? '').trim();
        if (txnRef.length > 100) return json(400, { error: 'txn_ref is too long (max 100 characters)' });
        const note = String(fields.note ?? '').trim();
        if (note.length > 500) return json(400, { error: 'note is too long (max 500 characters)' });
        if (bill.amount_pkr == null) return json(400, { error: 'the owner must enter the amount first — this bill shows "Amount not entered yet"' });
        if (bill.status === 'paid') return json(400, { error: 'this bill is already paid — no double payment' });
        if (!file) return json(400, { error: 'proof photo required (field name "photo")' });
        const stored = await storePhoto(u.id, tenancy.id, null, 'proof', file);
        const pay = await one(`INSERT INTO payments(bill_id,tenancy_id,payer_id,amount_pkr,method,txn_ref,note,proof_photo_id,status,created_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9) RETURNING id`,
          [bill.id, tenancy.id, u.id, amount, payMethod, txnRef, note, stored.id, nowText()]);
        await q("UPDATE bills SET status='paid_pending' WHERE id=$1", [bill.id]);
        await audit('payment.submitted', u, 'payment', pay.id,
          'payment proof submitted: Rs ' + amount + ' (' + payMethod + ') for bill ' + bill.id);
        await notify(tenancy.owner_id, 'payment_pending', 'Payment proof uploaded',
          u.display_name + ' uploaded a Rs ' + amount + ' proof (' + payMethod + ').', '/tenancy?id=' + tenancy.id);
        const payRow = (await attachReceiptSeq([await one(PAYMENT_SELECT + ' WHERE p.id=$1', [pay.id])]))[0];
        return json(201, { ok: true, payment: paymentView(payRow), bill: await singleBillView(bill.id, '', 'My') });
      }
      if (p === '/api/tenant/receipts' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'tenant'); if (stop) return stop;
        const rows = await attachReceiptSeq(await all(PAYMENT_SELECT + " WHERE p.payer_id=$1 AND p.status='approved' ORDER BY p.decided_at DESC,p.id DESC", [u.id]));
        return json(200, { receipts: rows.map(receiptView) });
      }
      if (p === '/api/tenant/ledger.csv' && method === 'GET') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'tenant'); if (stop) return stop;
        const rows = await attachReceiptSeq(await all(PAYMENT_SELECT + ' WHERE p.payer_id=$1 ORDER BY p.created_at DESC,p.id DESC', [u.id]));
        return csvResponse(ledgerCsv(rows));
      }
      const tenantTenancyMatch = p.match(/^\/api\/tenant\/tenancies\/(\d+)\/request-end$/);
      if (tenantTenancyMatch && method === 'POST') {
        const u = await sessionUser(req);
        const stop = requireRole(u, 'tenant'); if (stop) return stop;
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [Number(tenantTenancyMatch[1])]);
        if (!tenancy) return json(404, { error: 'tenancy not found' });
        if (tenancy.tenant_id !== u.id) return json(403, { error: 'not your tenancy' });
        const { body, error } = await readJson(req);
        if (error) return error;
        const unknown = rejectUnknown(body, new Set(['reason']));
        if (unknown) return json(400, { error: 'unknown field: ' + unknown });
        const reason = String(body.reason ?? '').trim();
        if (!reason) return json(400, { error: 'a reason is required to ask for the tenancy to end' });
        if (reason.length > 500) return json(400, { error: 'reason is too long (max 500 characters)' });
        if (tenancy.status !== 'active') return json(400, { error: 'only an active tenancy can be asked to end' });
        await audit('tenancy.end-requested', u, 'tenancy', tenancy.id, 'tenant asked to end the tenancy: ' + reason);
        await notify(tenancy.owner_id, 'tenancy_ended', 'Tenant asked to end the tenancy', u.display_name + ': ' + reason, '/owner');
        return json(200, { ok: true, message: 'Your owner has been asked to end the tenancy.' });
      }

      // ---------- chat (credit-safe batched cursor poll) ----------
      if (p === '/api/chat/threads' && method === 'GET') {
        const u = await sessionUser(req);
        if (!u) return json(401, { error: 'login required' });
        const rows = await all(`SELECT t.*,h.title AS house_title,
            ou.display_name AS other_name
          FROM tenancies t JOIN houses h ON h.id=t.house_id
          JOIN users ou ON ou.id = CASE WHEN t.owner_id=$1 THEN t.tenant_id ELSE t.owner_id END
          WHERE t.status='active' AND (t.owner_id=$1 OR t.tenant_id=$1)
          ORDER BY t.created_at DESC,t.id DESC`, [u.id]);
        const nowMs = clock();
        if (rows.length) {
          // Opening the app marks the other party's messages DELIVERED only.
          await q(`UPDATE messages SET delivered_at=$1,status_seq=nextval('message_status_seq')
            WHERE tenancy_id IN (${idList(rows.map((r) => r.id))}) AND sender_id!=$2 AND delivered_at IS NULL`,
            [nowMs, u.id]);
        }
        const lastIds = rows.length ? await all(
          `SELECT tenancy_id,MAX(id) AS mid FROM messages
           WHERE tenancy_id IN (${idList(rows.map((r) => r.id))}) GROUP BY tenancy_id`) : [];
        const lasts = lastIds.length ? await all(
          MESSAGE_SELECT + ` WHERE m.id IN (${idList(lastIds.map((r) => r.mid))})`) : [];
        const unreads = rows.length ? await all(
          `SELECT tenancy_id,COUNT(*)::int AS c FROM messages
           WHERE tenancy_id IN (${idList(rows.map((r) => r.id))}) AND sender_id!=$1 AND read_at IS NULL GROUP BY tenancy_id`,
          [u.id]) : [];
        const threads = rows.map((t) => {
          const last = lasts.find((m) => m.tenancy_id === t.id);
          const un = unreads.find((x) => x.tenancy_id === t.id);
          return {
            tenancy_id: t.id, house_id: t.house_id, house_title: t.house_title,
            other_name: t.other_name || '', other_id: t.owner_id === u.id ? t.tenant_id : t.owner_id,
            tenancy_active_since: String(t.start_date || t.created_at || '').slice(0, 10),
            last_message: last ? messageView(last) : null,
            unread_count: un ? un.c : 0,
          };
        });
        const notif = await one('SELECT COUNT(*)::int AS c FROM notifications WHERE user_id=$1 AND is_read=0', [u.id]);
        return json(200, { threads, notifications_unread: notif.c,
          unread_total: threads.reduce((a, t) => a + t.unread_count, 0) });
      }
      const chatMatch = p.match(/^\/api\/chat\/(\d+)\/messages(\/photo)?$/);
      if (chatMatch) {
        const tenancyId = Number(chatMatch[1]);
        const isPhoto = !!chatMatch[2];
        const u = await sessionUser(req);
        if (!u) return json(401, { error: 'login required' });
        const tenancy = await one('SELECT * FROM tenancies WHERE id=$1', [tenancyId]);
        if (!tenancy) return json(404, { error: 'tenancy not found' });
        if (tenancy.owner_id !== u.id && tenancy.tenant_id !== u.id) return json(403, { error: 'not your chat' });
        if (!isPhoto && method === 'GET') {
          const nowMs = clock();
          // Opening/polling the thread marks the other party's messages READ.
          await q(`UPDATE messages SET delivered_at=COALESCE(delivered_at,$1),read_at=$1,
              status_seq=nextval('message_status_seq')
            WHERE tenancy_id=$2 AND sender_id!=$3 AND read_at IS NULL`, [nowMs, tenancyId, u.id]);
          const initial = url.searchParams.get('initial') === '1';
          const afterId = Math.max(0, Number(url.searchParams.get('after_id')) || 0);
          const statusAfter = Math.max(0, Number(url.searchParams.get('status_after')) || 0);
          const beforeId = Math.max(0, Number(url.searchParams.get('before_id')) || 0);
          let rows; let hasMore = false;
          if (beforeId) {
            rows = await all(MESSAGE_SELECT + ' WHERE m.tenancy_id=$1 AND m.id<$2 ORDER BY m.id DESC LIMIT 51', [tenancyId, beforeId]);
            hasMore = rows.length > 50;
            rows = rows.slice(0, 50).reverse();
          } else if (initial) {
            rows = await all(MESSAGE_SELECT + ' WHERE m.tenancy_id=$1 ORDER BY m.id DESC LIMIT 51', [tenancyId]);
            hasMore = rows.length > 50;
            rows = rows.slice(0, 50).reverse();
          } else {
            rows = await all(MESSAGE_SELECT + ' WHERE m.tenancy_id=$1 AND m.id>$2 ORDER BY m.id ASC LIMIT 100', [tenancyId, afterId]);
          }
          const messages = rows.map(messageView);
          const cursor = messages.length && !beforeId ? messages[messages.length - 1].id : afterId;
          let statusUpdates = [];
          let statusCursor = statusAfter;
          if (!initial && !beforeId) {
            const ups = await all(`SELECT id,delivered_at,read_at,status_seq FROM messages
              WHERE tenancy_id=$1 AND sender_id=$2 AND status_seq>$3 ORDER BY status_seq ASC LIMIT 100`,
              [tenancyId, u.id, statusAfter]);
            statusUpdates = ups.map((m) => ({
              id: m.id, ticks: m.read_at ? 'read' : (m.delivered_at ? 'delivered' : 'sent'),
              delivered_at: m.delivered_at == null ? null : Number(m.delivered_at),
              read_at: m.read_at == null ? null : Number(m.read_at),
            }));
            if (ups.length) statusCursor = Math.max(...ups.map((m) => Number(m.status_seq)));
          } else {
            const mx = await one('SELECT COALESCE(MAX(status_seq),0)::int AS s FROM messages');
            statusCursor = mx.s;
          }
          const unreadRow = await one(`SELECT COUNT(*)::int AS c FROM messages m
            JOIN tenancies t ON t.id=m.tenancy_id
            WHERE t.status='active' AND (t.owner_id=$1 OR t.tenant_id=$1)
              AND m.sender_id!=$1 AND m.read_at IS NULL`, [u.id]);
          const notifRow = await one('SELECT COUNT(*)::int AS c FROM notifications WHERE user_id=$1 AND is_read=0', [u.id]);
          const counts = { unread_total: unreadRow.c, notifications_unread: notifRow.c };
          const payload = { tenancy_id: tenancyId, messages, status_updates: statusUpdates,
            cursor, status_cursor: statusCursor, has_more: hasMore,
            unread_total: counts.unread_total, notifications_unread: counts.notifications_unread,
            active: tenancy.status === 'active' };
          // Empty poll + unchanged counts => 304 with no body (bandwidth ~0).
          const etag = '"' + crypto.createHash('sha256')
            .update([tenancyId, cursor, statusCursor, counts.unread_total, counts.notifications_unread].join(':'))
            .digest('hex').slice(0, 24) + '"';
          if (!initial && !beforeId && !messages.length && !statusUpdates.length
            && req.headers.get('if-none-match') === etag) {
            return new Response(null, { status: 304, headers: { ...SECURITY_HEADERS, ETag: etag } });
          }
          return json(200, payload, { ETag: etag });
        }
        if (method !== 'POST') return json(404, { error: 'not found' });
        if (!csrfOk(req)) return json(403, { error: 'bad origin' });
        if (tenancy.status !== 'active') {
          return json(400, { error: 'this tenancy is not active — chat starts after the owner approves the link' });
        }
        if (await throttleCount('chat_send', 'user:' + u.id, 60 * 1000) >= 60) {
          return json(429, { error: 'too many messages — wait a minute' });
        }
        let messageId;
        if (!isPhoto) {
          const { body, error } = await readJson(req);
          if (error) return error;
          const unknown = rejectUnknown(body, new Set(['body']));
          if (unknown) return json(400, { error: 'unknown field: ' + unknown });
          const text = String(body.body ?? '');
          if (!text.trim()) return json(400, { error: 'message text is required' });
          if (text.length > 2000) return json(400, { error: 'message is too long (max 2000 characters)' });
          const row = await one(`INSERT INTO messages(tenancy_id,sender_id,body,photo_id,created_at,read_at,status_seq)
            VALUES($1,$2,$3,NULL,$4,NULL,nextval('message_status_seq')) RETURNING id`, [tenancyId, u.id, text, clock()]);
          messageId = row.id;
        } else {
          const up = await readPhoto(req, u.id);
          if (up.error) return up.error;
          if (!up.file) return json(400, { error: 'photo file required (field name "photo")' });
          const stored = await storePhoto(u.id, tenancyId, null, 'proof', up.file);
          const row = await one(`INSERT INTO messages(tenancy_id,sender_id,body,photo_id,created_at,read_at,status_seq)
            VALUES($1,$2,'',$3,$4,NULL,nextval('message_status_seq')) RETURNING id`, [tenancyId, u.id, stored.id, clock()]);
          messageId = row.id;
        }
        await throttleRecord('chat_send', 'user:' + u.id);
        const otherId = tenancy.owner_id === u.id ? tenancy.tenant_id : tenancy.owner_id;
        await notify(otherId, 'message', 'New message', u.display_name + ' sent you a message.', '/chat?id=' + tenancy.id);
        const m = await one(MESSAGE_SELECT + ' WHERE m.id=$1', [messageId]);
        return json(201, { ok: true, message: messageView(m) });
      }

      // ---------- master (fail-closed, header only) ----------
      if (p.startsWith('/api/master/')) {
        if (!adminConfigured) {
          return json(503, { error: 'admin is not configured on this deployment (ADMIN_CODE unset or under 16 characters)' });
        }
        const ip = clientIp(req);
        if (await throttleCount('master_fail', ip, 10 * 60 * 1000) >= 10
          || await throttleCount('master_fail_global', 'global', 10 * 60 * 1000) >= 100) {
          return json(429, { error: 'too many failed master-code attempts — try again later' });
        }
        const given = req.headers.get('x-master-code') || '';
        const a = crypto.createHash('sha256').update(given).digest();
        const b = crypto.createHash('sha256').update(adminCode).digest();
        if (!given || !crypto.timingSafeEqual(a, b)) {
          await throttleRecord('master_fail', ip);
          await throttleRecord('master_fail_global', 'global');
          return json(403, { error: 'bad master code' });
        }
        if (p === '/api/master/users' && method === 'GET') {
          const role = String(url.searchParams.get('role') || '');
          const status = String(url.searchParams.get('status') || '');
          if (role && role !== 'owner' && role !== 'tenant') return json(400, { error: 'role must be owner or tenant' });
          if (status && status !== 'active' && status !== 'suspended') return json(400, { error: 'status must be active or suspended' });
          const conds = []; const params = [];
          if (role) { params.push(role); conds.push('role=$' + params.length); }
          if (status) { params.push(status); conds.push('status=$' + params.length); }
          const rows = await all(`SELECT id,gmail,display_name,phone,cnic_last4,role,status,created_at FROM users
            ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''}
            ORDER BY created_at DESC,id DESC LIMIT 200`, params);
          return json(200, { users: rows.map((r) => ({ ...r, cnic_last4: r.cnic_last4 || '' })) });
        }
        if ((p === '/api/master/users/suspend' || p === '/api/master/users/reinstate') && method === 'POST') {
          const { body, error } = await readJson(req);
          if (error) return error;
          const unknown = rejectUnknown(body, new Set(['user_id']));
          if (unknown) return json(400, { error: 'unknown field: ' + unknown });
          const target = await one('SELECT id,gmail,display_name,phone,role,status,created_at FROM users WHERE id=$1', [Number(body.user_id) || 0]);
          if (!target) return json(404, { error: 'account not found' });
          const suspending = p.endsWith('/suspend');
          await q('UPDATE users SET status=$1 WHERE id=$2', [suspending ? 'suspended' : 'active', target.id]);
          await q('DELETE FROM sessions WHERE user_id=$1', [target.id]);
          await audit(suspending ? 'master.suspend' : 'master.reinstate', null, 'user', target.id,
            (suspending ? 'suspended ' : 'reinstated ') + target.gmail);
          return json(200, { ok: true, user: { ...publicUser(target), status: suspending ? 'suspended' : 'active' } });
        }
        if (p === '/api/master/password-reset' && method === 'POST') {
          const { body, error } = await readJson(req);
          if (error) return error;
          const unknown = rejectUnknown(body, new Set(['user_id', 'new_password']));
          if (unknown) return json(400, { error: 'unknown field: ' + unknown });
          const newPassword = String(body.new_password || '');
          if (newPassword.length < 8) return json(400, { error: 'new password must be at least 8 characters' });
          const target = await one('SELECT id,gmail FROM users WHERE id=$1', [Number(body.user_id) || 0]);
          if (!target) return json(404, { error: 'account not found' });
          await q('UPDATE users SET password_hash=$1,failed_attempts=0,locked_until=0 WHERE id=$2',
            [await hashPassword(newPassword), target.id]);
          await q('DELETE FROM sessions WHERE user_id=$1', [target.id]);
          await audit('master.password-reset', null, 'user', target.id, 'password reset by master; all sessions ended');
          return json(200, { ok: true });
        }
        if (p === '/api/master/audit' && method === 'GET') {
          const rows = await all(`SELECT id,actor_id,actor_role,action,target_type,target_id,detail,created_at
            FROM audit ORDER BY created_at DESC,id DESC LIMIT 100`);
          return json(200, { rows });
        }
        if (p === '/api/master/stats' && method === 'GET') {
          const counts = {};
          for (const t of ['users', 'houses', 'tenancies', 'bills', 'payments', 'messages']) {
            counts[t] = (await one('SELECT COUNT(*)::int AS c FROM ' + t)).c;
          }
          const byRole = await all('SELECT role,COUNT(*)::int AS c FROM users GROUP BY role');
          const byStatus = await all('SELECT status,COUNT(*)::int AS c FROM users GROUP BY status');
          return json(200, { ...counts,
            users_by_role: Object.fromEntries(byRole.map((r) => [r.role, r.c])),
            users_by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.c])) });
        }
        return json(404, { error: 'not found' });
      }
      return json(404, { error: 'not found' });
    } catch (e) {
      console.error(e);
      return json(500, { error: 'server error' });
    }
  };
}
