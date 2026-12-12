// GENERATED from db/migrations/ (20261211220000_init.sql) by scripts/gen-schema-sql.mjs.
// Do not hand-edit except seed guards noted below; regenerate after any
// migration change. DDL is idempotent (IF NOT EXISTS); SEED runs once,
// guarded by the _schema_seed marker in lib/db.mjs, and every insert also
// carries ON CONFLICT DO NOTHING / NOT EXISTS so a pre-migrated database
// is not duplicated.
export const DDL_SQL = `-- Kiraya Register — Netlify Database (Postgres) initial schema.
-- Port of the original SQLite schema (~/workspace/kiraya-register).
-- No seed data: zero users, zero houses. CNICs are stored ONLY as
-- AES-256-GCM ciphertext (enc:v1:...) under KIRAYA_CNIC_KEY, which
-- lives in Netlify env vars, never in this database.
-- Photos live in Postgres bytea (downscaled client-side, 1.5MB cap)
-- so no separate object store is needed; access is pair-scoped in code.

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  gmail TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  cnic TEXT NOT NULL DEFAULT '',
  cnic_last4 TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('owner','tenant')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at TEXT NOT NULL DEFAULT '',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at BIGINT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions (token_hash);
CREATE TABLE IF NOT EXISTS houses (
  id SERIAL PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('house','portion','flat','shop','room')),
  address TEXT NOT NULL, city TEXT NOT NULL DEFAULT '',
  area TEXT NOT NULL DEFAULT '',
  bedrooms INTEGER, bathrooms INTEGER,
  rent_pkr INTEGER NOT NULL,
  advance_pkr INTEGER NOT NULL DEFAULT 0,
  security_deposit_pkr INTEGER NOT NULL DEFAULT 0,
  bills_included TEXT NOT NULL DEFAULT '[]',
  maps_url TEXT NOT NULL DEFAULT '',
  plus_code TEXT NOT NULL DEFAULT '',
  available_from TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'vacant' CHECK (status IN ('vacant','occupied','hidden')),
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS house_codes (
  id SERIAL PRIMARY KEY,
  house_id INTEGER NOT NULL REFERENCES houses(id),
  code TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS tenancies (
  id SERIAL PRIMARY KEY,
  house_id INTEGER NOT NULL REFERENCES houses(id),
  owner_id INTEGER NOT NULL REFERENCES users(id),
  tenant_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'requested'
        CHECK (status IN ('requested','active','ended','rejected')),
  rent_pkr INTEGER NOT NULL,
  advance_pkr INTEGER NOT NULL DEFAULT 0,
  due_day INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 28),
  start_date TEXT NOT NULL DEFAULT '', end_date TEXT NOT NULL DEFAULT '',
  agreement_note TEXT NOT NULL DEFAULT '',
  agreement_registered INTEGER NOT NULL DEFAULT 0,
  police_registered INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '',
  decided_by INTEGER, decided_at TEXT, decide_reason TEXT NOT NULL DEFAULT '',
  UNIQUE (house_id, tenant_id)
);
CREATE TABLE IF NOT EXISTS bill_schedules (
  id SERIAL PRIMARY KEY,
  tenancy_id INTEGER NOT NULL REFERENCES tenancies(id),
  kind TEXT NOT NULL CHECK (kind IN ('rent','gas','electricity','water','internet','maintenance','other')),
  label TEXT NOT NULL DEFAULT '',
  amount_pkr INTEGER,
  due_day INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 28),
  active INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS bills (
  id SERIAL PRIMARY KEY,
  schedule_id INTEGER NOT NULL REFERENCES bill_schedules(id),
  tenancy_id INTEGER NOT NULL REFERENCES tenancies(id),
  month TEXT NOT NULL,
  amount_pkr INTEGER,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'due'
        CHECK (status IN ('due','paid_pending','paid','overdue','waived')),
  created_at TEXT NOT NULL DEFAULT '',
  UNIQUE (schedule_id, month)
);
CREATE INDEX IF NOT EXISTS idx_bills_tenancy ON bills (tenancy_id, due_date);
CREATE TABLE IF NOT EXISTS photos (
  id SERIAL PRIMARY KEY,
  uploader_id INTEGER NOT NULL REFERENCES users(id),
  tenancy_id INTEGER REFERENCES tenancies(id),
  house_id INTEGER REFERENCES houses(id),
  kind TEXT NOT NULL CHECK (kind IN ('house','proof')),
  filename TEXT NOT NULL UNIQUE,
  mime TEXT NOT NULL DEFAULT 'image/jpeg',
  data BYTEA NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  bill_id INTEGER NOT NULL REFERENCES bills(id),
  tenancy_id INTEGER NOT NULL REFERENCES tenancies(id),
  payer_id INTEGER NOT NULL REFERENCES users(id),
  amount_pkr INTEGER NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('cash','jazzcash','easypaisa','bank','other')),
  txn_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  proof_photo_id INTEGER REFERENCES photos(id),
  status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL DEFAULT '',
  decided_by INTEGER, decided_at TEXT, decide_reason TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY,
  tenancy_id INTEGER NOT NULL REFERENCES tenancies(id),
  sender_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL DEFAULT '',
  photo_id INTEGER REFERENCES photos(id),
  created_at BIGINT NOT NULL,
  delivered_at BIGINT,
  read_at BIGINT,
  status_seq BIGINT NOT NULL DEFAULT 0
);
-- Monotonic tick-transition order (ms timestamps can tie within one poll).
CREATE SEQUENCE IF NOT EXISTS message_status_seq;
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (tenancy_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_status ON messages (tenancy_id, sender_id, status_seq);
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('bill_due','bill_overdue','payment_pending','payment_approved','payment_rejected','message','link_request','link_approved','link_rejected','tenancy_ended')),
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  dedup TEXT NOT NULL DEFAULT '',
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS audit (
  id SERIAL PRIMARY KEY,
  actor_id INTEGER, actor_role TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '', target_id INTEGER,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);
-- DB-backed throttling (survives serverless instances). Only salted
-- HMAC hashes of IPs / account ids are stored, pruned after 24h.
CREATE TABLE IF NOT EXISTS throttle_events (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL, key_hash TEXT NOT NULL, created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_throttle ON throttle_events (kind, key_hash, created_at);`;

export const SEED_SQL = ``;
