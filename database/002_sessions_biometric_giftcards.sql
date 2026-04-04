-- ══════════════════════════════════════════════════════════
--   SENDLY — MIGRATION 002
--   Sessions, Biometric Keys, TOTP Backup Codes,
--   Gift Card Tables, Admin Login Tracking
-- ══════════════════════════════════════════════════════════

-- ─────────────────────────────────────────────────────────
-- USER SESSIONS
-- Track all active login sessions per device
-- ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS user_sessions (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id       VARCHAR(255),
  device_name     VARCHAR(255),
  access_jti      VARCHAR(100),               -- JWT ID of the latest access token
  refresh_token   TEXT,                        -- hashed refresh token
  auth_method     VARCHAR(30) DEFAULT 'pin',   -- pin | biometric | 2fa | otp
  ip_address      INET,
  user_agent      TEXT,
  is_active       BOOLEAN DEFAULT TRUE,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  last_active_at  TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  expires_at      TIMESTAMP WITH TIME ZONE,
  revoked_at      TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id   ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_device_id ON user_sessions(device_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_active    ON user_sessions(user_id, is_active);

-- ─────────────────────────────────────────────────────────
-- BIOMETRIC KEYS
-- Stores device public keys for biometric sign-in
-- Private key stays in device Secure Enclave — never transmitted
-- ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS biometric_keys (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id   VARCHAR(255) NOT NULL,
  device_name VARCHAR(255),
  public_key  TEXT NOT NULL,           -- PEM-encoded ECDSA public key (P-256)
  key_type    VARCHAR(20) DEFAULT 'ecdsa-p256',
  is_active   BOOLEAN DEFAULT TRUE,
  created_at  TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  last_used_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_biometric_user_device ON biometric_keys(user_id, device_id);

-- Add biometric_enabled column to users if not present
DO $$ BEGIN
  ALTER TABLE users ADD COLUMN IF NOT EXISTS biometric_enabled BOOLEAN DEFAULT FALSE;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS is_flagged BOOLEAN DEFAULT FALSE;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

-- ─────────────────────────────────────────────────────────
-- TOTP BACKUP CODES
-- 10 single-use recovery codes for 2FA
-- Stored as SHA-256 hashes — never in plaintext
-- ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS totp_backup_codes (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   VARCHAR(64) NOT NULL,      -- SHA-256 hex of the code (without dash)
  created_at  TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  used_at     TIMESTAMP WITH TIME ZONE   -- NULL = unused
);

CREATE INDEX IF NOT EXISTS idx_totp_backup_user ON totp_backup_codes(user_id);

-- ─────────────────────────────────────────────────────────
-- GIFT CARD TABLES
-- ─────────────────────────────────────────────────────────

CREATE TYPE IF NOT EXISTS gc_status AS ENUM (
  'pending', 'completed', 'failed', 'manual_review', 'flagged', 'cancelled'
);

-- Supported card types (synced from provider)
CREATE TABLE IF NOT EXISTS gc_supported_cards (
  id          VARCHAR(50) PRIMARY KEY,   -- e.g. 'amazon-us'
  name        VARCHAR(100) NOT NULL,
  logo_url    VARCHAR(500),
  currencies  TEXT[],                    -- ['USD', 'GBP', 'EUR']
  is_active   BOOLEAN DEFAULT TRUE,
  sort_order  INTEGER DEFAULT 0,
  created_at  TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Rate cache (30-min TTL enforced in application layer)
CREATE TABLE IF NOT EXISTS gc_rate_cache (
  card_type   VARCHAR(50),
  currency    VARCHAR(10),
  base_rate   INTEGER NOT NULL,    -- kobo per unit (e.g. 160000 = ₦1600 per $1)
  sendly_rate INTEGER NOT NULL,    -- after margin
  fetched_at  TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  PRIMARY KEY (card_type, currency)
);

-- Gift card transactions
CREATE TABLE IF NOT EXISTS giftcard_transactions (
  id                      UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_type               VARCHAR(50) NOT NULL,
  card_amount             DECIMAL(12,2) NOT NULL,  -- face value in foreign currency
  currency                VARCHAR(10)  NOT NULL,   -- USD, GBP, EUR etc.
  rate                    INTEGER      NOT NULL,    -- kobo per unit at time of trade
  payout_amount           BIGINT       NOT NULL,   -- kobo (₦ payout to user wallet)
  status                  gc_status    NOT NULL DEFAULT 'pending',
  risk_score              INTEGER      DEFAULT 0,
  provider_reference      VARCHAR(100) UNIQUE,
  provider_verification_id VARCHAR(100),
  image_metadata          JSONB        DEFAULT '{}',
  device_fingerprint      VARCHAR(255),
  failed_reason           TEXT,
  requires_manual_review  BOOLEAN      DEFAULT FALSE,
  provider_confirmed_at   TIMESTAMP WITH TIME ZONE,
  created_at              TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at              TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gc_tx_user_id    ON giftcard_transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_gc_tx_status     ON giftcard_transactions(status);
CREATE INDEX IF NOT EXISTS idx_gc_tx_created_at ON giftcard_transactions(created_at);
CREATE INDEX IF NOT EXISTS idx_gc_tx_provider   ON giftcard_transactions(provider_reference);

-- Device fingerprints for fraud detection
CREATE TABLE IF NOT EXISTS gc_device_fingerprints (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fingerprint  VARCHAR(255) NOT NULL,
  first_seen   TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  last_seen    TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (user_id, fingerprint)
);

-- ─────────────────────────────────────────────────────────
-- ADMIN LOGIN TRACKING
-- ─────────────────────────────────────────────────────────

-- Add last_login_ip to admin_staff if not present
DO $$ BEGIN
  ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS last_login_ip INET;
  ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS totp_secret   TEXT;     -- encrypted
  ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS two_fa_enabled BOOLEAN DEFAULT FALSE;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

-- ─────────────────────────────────────────────────────────
-- AUDIT LOGS — ensure ip_address column exists
-- ─────────────────────────────────────────────────────────

DO $$ BEGIN
  ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS ip_address INET;
EXCEPTION WHEN duplicate_column THEN NULL;
END $$;

-- ─────────────────────────────────────────────────────────
-- CONFIG TABLE
-- Key-value store for runtime configuration (margins, limits etc.)
-- ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS app_config (
  key         VARCHAR(100) PRIMARY KEY,
  value       TEXT NOT NULL,
  description TEXT,
  updated_by  UUID REFERENCES admin_staff(id),
  updated_at  TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Default configuration values
INSERT INTO app_config (key, value, description) VALUES
  ('gc_margin_pct',           '2.0',    'Gift card trading margin percentage (0.5–5.0)'),
  ('gc_daily_limit_kobo',     '50000000',  'User daily gift card payout limit in kobo (₦500k)'),
  ('gc_monthly_limit_kobo',   '200000000', 'User monthly gift card payout limit in kobo (₦2M)'),
  ('gc_manual_review_kobo',   '10000000',  'Manual review threshold in kobo (₦100k)'),
  ('gc_fraud_threshold',      '75',     'Risk score threshold for auto-block'),
  ('transfer_daily_limit_t2', '50000000',  'Tier 2 daily transfer limit in kobo (₦500k)'),
  ('transfer_daily_limit_t3', '500000000', 'Tier 3 daily transfer limit in kobo (₦5M)'),
  ('loan_max_amount_t2',      '10000000',  'Max loan for Tier 2 in kobo (₦100k)'),
  ('loan_max_amount_t3',      '500000000', 'Max loan for Tier 3 in kobo (₦5M)'),
  ('maintenance_mode',        'false',   'Enable to block all API traffic with 503')
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────
-- FUNCTION: auto-update updated_at timestamps
-- ─────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply to giftcard_transactions
DROP TRIGGER IF EXISTS set_gc_tx_updated_at ON giftcard_transactions;
CREATE TRIGGER set_gc_tx_updated_at
  BEFORE UPDATE ON giftcard_transactions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ─────────────────────────────────────────────────────────
-- FUNCTION: auto-generate sendly_id for new users
-- e.g. SND-A1B2C3
-- ─────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION generate_sendly_id()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.sendly_id IS NULL OR NEW.sendly_id = '' THEN
    NEW.sendly_id := 'SND-' || UPPER(SUBSTRING(MD5(RANDOM()::TEXT) FROM 1 FOR 6));
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS set_sendly_id ON users;
CREATE TRIGGER set_sendly_id
  BEFORE INSERT ON users
  FOR EACH ROW EXECUTE FUNCTION generate_sendly_id();

-- ─── SCHEDULED TRANSFERS ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS scheduled_transfers (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_id        UUID NOT NULL,
  recipient_name   VARCHAR(100) NOT NULL,
  account_number   VARCHAR(20) NOT NULL,
  bank             VARCHAR(100),
  bank_code        VARCHAR(20),
  amount           BIGINT NOT NULL,          -- kobo
  frequency        VARCHAR(20) NOT NULL,     -- daily | weekly | monthly
  next_execution   TIMESTAMP WITH TIME ZONE NOT NULL,
  last_executed    TIMESTAMP WITH TIME ZONE,
  note             TEXT,
  status           VARCHAR(20) DEFAULT 'active', -- active | paused | cancelled
  execution_count  INTEGER DEFAULT 0,
  created_at       TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at       TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─── STATEMENT REQUESTS ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS statement_requests (
  id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_date  DATE NOT NULL,
  to_date    DATE NOT NULL,
  format     VARCHAR(10) DEFAULT 'pdf',
  status     VARCHAR(20) DEFAULT 'completed',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─── PUSH TOKENS ──────────────────────────────────────────────────────────────
ALTER TABLE users ADD COLUMN IF NOT EXISTS fcm_token VARCHAR(255);
ALTER TABLE users ADD COLUMN IF NOT EXISTS pin_locked_until TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_scheduled_user  ON scheduled_transfers(user_id);
CREATE INDEX IF NOT EXISTS idx_scheduled_next  ON scheduled_transfers(next_execution) WHERE status = 'active';
