-- ============================================================
-- PDF Platform — D1 Schema
-- Uygula: wrangler d1 execute pdf-platform-db --file=schema.sql --remote
-- ============================================================

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ── Jobs tablosu ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT    PRIMARY KEY,        -- crypto.randomUUID()
  idempotency_key TEXT    UNIQUE NOT NULL,    -- client opId — iki kez çalışmasın
  client_id       TEXT    NOT NULL,           -- HMAC-signed cookie kimliği
  tool            TEXT    NOT NULL,           -- "compress-strong"
  status          TEXT    NOT NULL DEFAULT 'pending',
  --              pending | processing | done | failed
  input_r2_key    TEXT,                       -- jobs/input/{id}/file.pdf
  output_r2_key   TEXT,                       -- jobs/output/{id}/result.pdf
  input_bytes     INTEGER DEFAULT 0,
  output_bytes    INTEGER DEFAULT 0,
  options         TEXT    DEFAULT '{}',       -- JSON: { compression_level }
  error_message   TEXT,
  processor_ack   INTEGER DEFAULT 0,          -- 1 = processor aldı (idempotent dispatch)
  created_at      INTEGER NOT NULL,           -- Unix ms
  updated_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,           -- Unix ms — cleanup için
  CONSTRAINT chk_status CHECK (
    status IN ('pending','processing','done','failed')
  )
);

CREATE INDEX IF NOT EXISTS idx_jobs_client  ON jobs (client_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status  ON jobs (status);
CREATE INDEX IF NOT EXISTS idx_jobs_expires ON jobs (expires_at);

-- ── Pro planlar (Stripe webhook buraya yazar) ─────────────────
CREATE TABLE IF NOT EXISTS pro_plans (
  client_id       TEXT PRIMARY KEY,
  stripe_customer TEXT,
  stripe_sub      TEXT,
  active          INTEGER NOT NULL DEFAULT 0,  -- 1 = aktif
  activated_at    INTEGER,
  renewed_at      INTEGER,
  cancelled_at    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_pro_customer ON pro_plans (stripe_customer);

-- ── Stripe event idempotency ──────────────────────────────────
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id    TEXT PRIMARY KEY,
  processed   INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);

-- ── KVKK cleanup log ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cleanup_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     TEXT    NOT NULL,
  deleted_at INTEGER NOT NULL,
  reason     TEXT    NOT NULL DEFAULT 'expired'  -- expired | manual
);
