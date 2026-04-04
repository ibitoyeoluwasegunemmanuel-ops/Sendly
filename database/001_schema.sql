-- ══════════════════════════════════════════════════════════
--         SENDLY — COMPLETE DATABASE SCHEMA
--         Nigerian Mobile Banking Platform
-- ══════════════════════════════════════════════════════════

-- Enable extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─────────────────────────────────────────────────────────
-- ENUMS
-- ─────────────────────────────────────────────────────────

CREATE TYPE user_status    AS ENUM ('active', 'suspended', 'frozen', 'deactivated', 'pending');
CREATE TYPE kyc_tier       AS ENUM ('0', '1', '2', '3');
CREATE TYPE kyc_status     AS ENUM ('pending', 'under_review', 'approved', 'rejected');
CREATE TYPE account_type   AS ENUM ('personal', 'business', 'agent', 'merchant');
CREATE TYPE tx_type        AS ENUM ('sendly_transfer', 'nip_transfer', 'bill_payment', 'airtime',
                                    'data', 'electricity', 'tv', 'water', 'international',
                                    'savings_credit', 'savings_debit', 'loan_disbursement',
                                    'loan_repayment', 'card_payment', 'nfc_payment',
                                    'topup', 'referral_bonus', 'investment', 'reversal');
CREATE TYPE tx_status      AS ENUM ('pending', 'processing', 'completed', 'failed', 'reversed', 'flagged');
CREATE TYPE card_type      AS ENUM ('virtual', 'physical');
CREATE TYPE card_status    AS ENUM ('active', 'frozen', 'cancelled', 'pending_activation', 'not_issued');
CREATE TYPE loan_status    AS ENUM ('pending', 'approved', 'active', 'overdue', 'paid', 'rejected');
CREATE TYPE savings_type   AS ENUM ('flex', 'locked', 'target');
CREATE TYPE dispute_status AS ENUM ('open', 'under_review', 'resolved', 'rejected');
CREATE TYPE notif_type     AS ENUM ('credit', 'debit', 'otp', 'promo', 'kyc', 'loan', 'security', 'system');
CREATE TYPE schedule_freq  AS ENUM ('once', 'daily', 'weekly', 'monthly', 'quarterly', 'annually');
CREATE TYPE nfc_mode       AS ENUM ('tap_to_pay', 'tap_to_receive');

-- ─────────────────────────────────────────────────────────
-- USERS
-- ─────────────────────────────────────────────────────────

CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  sendly_id       VARCHAR(12) UNIQUE NOT NULL,  -- e.g. SND-A1B2C3
  phone           VARCHAR(15) UNIQUE NOT NULL,
  email           VARCHAR(255) UNIQUE,
  first_name      VARCHAR(100),
  last_name       VARCHAR(100),
  gender          VARCHAR(10),
  date_of_birth   DATE,
  address         TEXT,
  state           VARCHAR(50),
  lga             VARCHAR(100),
  account_type    account_type NOT NULL DEFAULT 'personal',
  status          user_status  NOT NULL DEFAULT 'pending',
  kyc_tier        kyc_tier     NOT NULL DEFAULT '1',
  pin_hash        VARCHAR(255),             -- bcrypt hashed 4-digit PIN
  biometric_key   VARCHAR(500),             -- encrypted biometric token
  totp_secret     VARCHAR(100),             -- 2FA TOTP secret
  two_fa_enabled  BOOLEAN DEFAULT FALSE,
  push_token      VARCHAR(500),             -- Firebase FCM token
  referral_code   VARCHAR(10) UNIQUE,
  referred_by     UUID REFERENCES users(id),
  last_login_at   TIMESTAMP WITH TIME ZONE,
  last_login_ip   INET,
  device_ids      TEXT[],                   -- array of trusted device IDs
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_users_phone   ON users(phone);
CREATE INDEX idx_users_email   ON users(email);
CREATE INDEX idx_users_sendly_id ON users(sendly_id);

-- ─────────────────────────────────────────────────────────
-- KYC RECORDS
-- ─────────────────────────────────────────────────────────

CREATE TABLE kyc_records (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tier_requested  kyc_tier NOT NULL,
  status          kyc_status NOT NULL DEFAULT 'pending',

  -- Identity Numbers (encrypted at rest)
  bvn_encrypted   BYTEA,
  nin_encrypted   BYTEA,
  bvn_verified    BOOLEAN DEFAULT FALSE,
  nin_verified    BOOLEAN DEFAULT FALSE,

  -- Document
  id_type         VARCHAR(50),   -- passport, drivers_license, nin_slip, voters_card
  id_doc_url      TEXT,
  id_verified     BOOLEAN DEFAULT FALSE,

  -- Selfie / Liveness
  selfie_url      TEXT,
  face_match_score DECIMAL(5,2),  -- 0-100 from AI
  liveness_passed  BOOLEAN DEFAULT FALSE,

  -- External verification refs
  dojah_ref       VARCHAR(100),
  smile_ref       VARCHAR(100),

  -- Review
  reviewed_by     UUID,          -- admin user id
  rejection_reason TEXT,
  reviewed_at     TIMESTAMP WITH TIME ZONE,
  submitted_at    TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_kyc_user_id ON kyc_records(user_id);
CREATE INDEX idx_kyc_status  ON kyc_records(status);

-- ─────────────────────────────────────────────────────────
-- WALLETS (Double-Entry Ledger)
-- ─────────────────────────────────────────────────────────

CREATE TABLE wallets (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_number  VARCHAR(10) UNIQUE NOT NULL,    -- NUBAN
  balance         BIGINT NOT NULL DEFAULT 0,      -- in kobo (₦1 = 100 kobo)
  ledger_balance  BIGINT NOT NULL DEFAULT 0,      -- includes pending credits
  locked_amount   BIGINT NOT NULL DEFAULT 0,      -- locked for pending debits
  currency        VARCHAR(3) DEFAULT 'NGN',
  daily_debit     BIGINT NOT NULL DEFAULT 0,      -- resets midnight
  daily_debit_date DATE,
  is_frozen       BOOLEAN DEFAULT FALSE,
  freeze_reason   TEXT,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  CONSTRAINT balance_non_negative CHECK (balance >= 0)
);

CREATE INDEX idx_wallets_user_id ON wallets(user_id);
CREATE INDEX idx_wallets_account_number ON wallets(account_number);

-- ─────────────────────────────────────────────────────────
-- TRANSACTIONS (Immutable Ledger)
-- ─────────────────────────────────────────────────────────

CREATE TABLE transactions (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  reference       VARCHAR(50) UNIQUE NOT NULL,    -- SND-YYYYMMDD-XXXXX
  session_id      VARCHAR(50),                    -- NIP session ID
  type            tx_type NOT NULL,
  status          tx_status NOT NULL DEFAULT 'pending',

  -- Parties
  sender_wallet_id   UUID REFERENCES wallets(id),
  receiver_wallet_id UUID REFERENCES wallets(id),
  sender_name        VARCHAR(200),
  receiver_name      VARCHAR(200),
  receiver_bank      VARCHAR(100),
  receiver_account   VARCHAR(20),
  receiver_bank_code VARCHAR(10),

  -- Amounts (in kobo)
  amount          BIGINT NOT NULL,
  fee             BIGINT NOT NULL DEFAULT 0,
  total_debited   BIGINT NOT NULL,
  exchange_rate   DECIMAL(12,4),               -- for international transfers

  -- Metadata
  narration       TEXT,
  currency        VARCHAR(3) DEFAULT 'NGN',
  channel         VARCHAR(30),                 -- app, nfc, api, ussd
  device_id       VARCHAR(200),
  ip_address      INET,
  location        VARCHAR(100),

  -- NIP specific
  nip_reference   VARCHAR(100),
  nip_response    JSONB,

  -- Bill specific
  bill_provider   VARCHAR(100),
  bill_customer_id VARCHAR(100),
  bill_token      VARCHAR(200),               -- electricity token

  -- Flags
  is_flagged      BOOLEAN DEFAULT FALSE,
  flag_reason     TEXT,
  aml_checked     BOOLEAN DEFAULT FALSE,

  -- Timestamps
  initiated_at    TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  completed_at    TIMESTAMP WITH TIME ZONE,
  failed_at       TIMESTAMP WITH TIME ZONE,
  reversed_at     TIMESTAMP WITH TIME ZONE,
  reversal_ref    VARCHAR(50)
);

CREATE INDEX idx_tx_reference     ON transactions(reference);
CREATE INDEX idx_tx_sender        ON transactions(sender_wallet_id);
CREATE INDEX idx_tx_receiver      ON transactions(receiver_wallet_id);
CREATE INDEX idx_tx_status        ON transactions(status);
CREATE INDEX idx_tx_type          ON transactions(type);
CREATE INDEX idx_tx_initiated_at  ON transactions(initiated_at DESC);
CREATE INDEX idx_tx_flagged       ON transactions(is_flagged) WHERE is_flagged = TRUE;

-- ─────────────────────────────────────────────────────────
-- CARDS (Virtual + Physical NFC)
-- ─────────────────────────────────────────────────────────

CREATE TABLE cards (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_id       UUID NOT NULL REFERENCES wallets(id),
  card_type       card_type NOT NULL,
  status          card_status NOT NULL DEFAULT 'pending_activation',

  -- Card details (encrypted)
  pan_encrypted   BYTEA,                     -- Full PAN encrypted
  pan_last4       VARCHAR(4),
  expiry_month    INTEGER,
  expiry_year     INTEGER,
  cvv_hash        VARCHAR(255),

  -- NFC specific
  nfc_enabled     BOOLEAN DEFAULT TRUE,
  nfc_token       VARCHAR(500),              -- HCE token for NFC payments
  contactless_limit BIGINT DEFAULT 500000,   -- ₦5,000 without PIN

  -- Physical card NFC details
  card_number_physical VARCHAR(20),          -- Masked card number for printing
  design          VARCHAR(50) DEFAULT 'classic_blue',
  delivery_address TEXT,
  delivery_status VARCHAR(50),               -- ordered, printing, shipped, delivered
  tracking_number VARCHAR(100),
  issued_at       TIMESTAMP WITH TIME ZONE,

  -- Limits
  daily_limit     BIGINT DEFAULT 100000000,  -- ₦1M in kobo
  single_limit    BIGINT DEFAULT 100000000,  -- ₦1M in kobo

  -- External refs
  flutterwave_card_id VARCHAR(100),
  bureau_order_id     VARCHAR(100),          -- Physical card print order

  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_cards_user_id ON cards(user_id);

-- ─────────────────────────────────────────────────────────
-- SAVINGS POTS
-- ─────────────────────────────────────────────────────────

CREATE TABLE savings_pots (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_id       UUID NOT NULL REFERENCES wallets(id),
  name            VARCHAR(100) NOT NULL,
  emoji           VARCHAR(10),
  type            savings_type NOT NULL DEFAULT 'flex',
  balance         BIGINT NOT NULL DEFAULT 0,     -- in kobo
  target_amount   BIGINT,
  interest_rate   DECIMAL(5,4) DEFAULT 0.12,     -- 12% p.a.
  lock_until      TIMESTAMP WITH TIME ZONE,      -- for locked savings
  auto_save       BOOLEAN DEFAULT FALSE,
  auto_save_amount BIGINT,
  auto_save_freq  schedule_freq,
  matured         BOOLEAN DEFAULT FALSE,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- LOANS
-- ─────────────────────────────────────────────────────────

CREATE TABLE loans (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_id       UUID NOT NULL REFERENCES wallets(id),
  loan_type       VARCHAR(30) NOT NULL,          -- quick, salary_advance, business
  status          loan_status NOT NULL DEFAULT 'pending',

  -- Amounts (kobo)
  principal       BIGINT NOT NULL,
  interest_rate   DECIMAL(5,4) NOT NULL,
  tenure_months   INTEGER NOT NULL,
  total_payable   BIGINT NOT NULL,
  amount_paid     BIGINT NOT NULL DEFAULT 0,
  outstanding     BIGINT NOT NULL,

  -- Dates
  disbursed_at    TIMESTAMP WITH TIME ZONE,
  due_date        DATE,
  paid_at         TIMESTAMP WITH TIME ZONE,

  -- Credit scoring
  credit_score    INTEGER,
  risk_level      VARCHAR(20),

  -- External
  loan_reference  VARCHAR(50) UNIQUE,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- SCHEDULED TRANSFERS
-- ─────────────────────────────────────────────────────────

CREATE TABLE scheduled_transfers (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id),
  wallet_id       UUID NOT NULL REFERENCES wallets(id),

  -- Recipient
  receiver_name   VARCHAR(200),
  receiver_account VARCHAR(20),
  receiver_bank_code VARCHAR(10),
  is_sendly       BOOLEAN DEFAULT FALSE,
  sendly_id       VARCHAR(20),

  -- Transfer details
  amount          BIGINT NOT NULL,
  narration       TEXT,
  frequency       schedule_freq NOT NULL,
  next_run_at     TIMESTAMP WITH TIME ZONE NOT NULL,
  last_run_at     TIMESTAMP WITH TIME ZONE,
  runs_completed  INTEGER DEFAULT 0,
  is_active       BOOLEAN DEFAULT TRUE,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- BENEFICIARIES (Saved Recipients)
-- ─────────────────────────────────────────────────────────

CREATE TABLE beneficiaries (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            VARCHAR(200) NOT NULL,
  account_number  VARCHAR(20),
  bank_code       VARCHAR(10),
  bank_name       VARCHAR(100),
  is_sendly       BOOLEAN DEFAULT FALSE,
  sendly_id       VARCHAR(20),
  is_starred      BOOLEAN DEFAULT FALSE,
  usage_count     INTEGER DEFAULT 0,
  last_used_at    TIMESTAMP WITH TIME ZONE,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(user_id, account_number, bank_code)
);

-- ─────────────────────────────────────────────────────────
-- NFC PAYMENTS
-- ─────────────────────────────────────────────────────────

CREATE TABLE nfc_payments (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  transaction_id  UUID REFERENCES transactions(id),
  card_id         UUID REFERENCES cards(id),
  mode            nfc_mode NOT NULL,
  merchant_name   VARCHAR(200),
  merchant_id     VARCHAR(100),
  terminal_id     VARCHAR(100),
  amount          BIGINT NOT NULL,
  pin_required    BOOLEAN DEFAULT FALSE,
  status          VARCHAR(20),
  nfc_data        JSONB,             -- raw NFC transaction data
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- QR PAYMENTS
-- ─────────────────────────────────────────────────────────

CREATE TABLE qr_codes (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id),
  wallet_id       UUID NOT NULL REFERENCES wallets(id),
  qr_token        VARCHAR(100) UNIQUE NOT NULL,
  requested_amount BIGINT,
  expires_at      TIMESTAMP WITH TIME ZONE,
  used_at         TIMESTAMP WITH TIME ZONE,
  transaction_id  UUID REFERENCES transactions(id),
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- INVESTMENTS
-- ─────────────────────────────────────────────────────────

CREATE TABLE investments (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id),
  wallet_id       UUID NOT NULL REFERENCES wallets(id),
  product         VARCHAR(50) NOT NULL,    -- money_market, fixed_deposit, tbills
  principal       BIGINT NOT NULL,
  interest_rate   DECIMAL(5,4) NOT NULL,
  tenor_days      INTEGER,
  maturity_amount BIGINT,
  maturity_date   DATE,
  is_rolled_over  BOOLEAN DEFAULT FALSE,
  status          VARCHAR(20) DEFAULT 'active',
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- DISPUTES
-- ─────────────────────────────────────────────────────────

CREATE TABLE disputes (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id),
  transaction_id  UUID REFERENCES transactions(id),
  ticket_number   VARCHAR(20) UNIQUE,
  issue_type      VARCHAR(50) NOT NULL,
  description     TEXT,
  status          dispute_status DEFAULT 'open',
  resolution      TEXT,
  resolved_by     UUID,
  nip_query_sent  BOOLEAN DEFAULT FALSE,
  refund_amount   BIGINT,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  resolved_at     TIMESTAMP WITH TIME ZONE
);

-- ─────────────────────────────────────────────────────────
-- NOTIFICATIONS
-- ─────────────────────────────────────────────────────────

CREATE TABLE notifications (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type            notif_type NOT NULL,
  title           VARCHAR(200) NOT NULL,
  body            TEXT NOT NULL,
  data            JSONB,
  is_read         BOOLEAN DEFAULT FALSE,
  sent_sms        BOOLEAN DEFAULT FALSE,
  sent_email      BOOLEAN DEFAULT FALSE,
  sent_push       BOOLEAN DEFAULT FALSE,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_notif_user_id ON notifications(user_id);
CREATE INDEX idx_notif_unread  ON notifications(user_id, is_read) WHERE is_read = FALSE;

-- ─────────────────────────────────────────────────────────
-- REFERRALS
-- ─────────────────────────────────────────────────────────

CREATE TABLE referrals (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  referrer_id     UUID NOT NULL REFERENCES users(id),
  referred_id     UUID NOT NULL REFERENCES users(id),
  bonus_amount    BIGINT DEFAULT 50000,      -- ₦500 in kobo
  is_paid         BOOLEAN DEFAULT FALSE,
  qualifying_tx   UUID REFERENCES transactions(id),  -- first txn that qualifies
  paid_at         TIMESTAMP WITH TIME ZONE,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- AML / COMPLIANCE FLAGS
-- ─────────────────────────────────────────────────────────

CREATE TABLE aml_flags (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID REFERENCES users(id),
  transaction_id  UUID REFERENCES transactions(id),
  flag_type       VARCHAR(50),     -- high_value, velocity, round_trip, structuring, kyc_mismatch
  severity        VARCHAR(20),     -- low, medium, high, critical
  description     TEXT,
  is_resolved     BOOLEAN DEFAULT FALSE,
  str_filed       BOOLEAN DEFAULT FALSE,
  str_reference   VARCHAR(100),
  reviewed_by     UUID,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  resolved_at     TIMESTAMP WITH TIME ZONE
);

-- ─────────────────────────────────────────────────────────
-- AUDIT LOGS (Immutable)
-- ─────────────────────────────────────────────────────────

CREATE TABLE audit_logs (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID,
  admin_id        UUID,
  action          VARCHAR(100) NOT NULL,
  entity_type     VARCHAR(50),
  entity_id       UUID,
  old_values      JSONB,
  new_values      JSONB,
  ip_address      INET,
  device_id       VARCHAR(200),
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX idx_audit_user_id ON audit_logs(user_id);
CREATE INDEX idx_audit_created ON audit_logs(created_at DESC);

-- ─────────────────────────────────────────────────────────
-- BUSINESS ACCOUNTS
-- ─────────────────────────────────────────────────────────

CREATE TABLE businesses (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID UNIQUE NOT NULL REFERENCES users(id),
  business_name   VARCHAR(200) NOT NULL,
  rc_number       VARCHAR(50),
  tin             VARCHAR(50),
  business_type   VARCHAR(100),
  category        VARCHAR(100),
  cac_verified    BOOLEAN DEFAULT FALSE,
  address         TEXT,
  website         VARCHAR(255),
  logo_url        TEXT,
  kyc_status      kyc_status DEFAULT 'pending',
  is_agent        BOOLEAN DEFAULT FALSE,
  agent_code      VARCHAR(20) UNIQUE,
  daily_volume    BIGINT DEFAULT 0,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- ADMIN STAFF
-- ─────────────────────────────────────────────────────────

CREATE TABLE admin_staff (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name            VARCHAR(200) NOT NULL,
  email           VARCHAR(255) UNIQUE NOT NULL,
  password_hash   VARCHAR(255) NOT NULL,
  role            VARCHAR(50) NOT NULL,    -- ceo, compliance, operations, business_manager, support
  is_active       BOOLEAN DEFAULT TRUE,
  permissions     JSONB DEFAULT '{}',
  last_login_at   TIMESTAMP WITH TIME ZONE,
  created_at      TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- ─────────────────────────────────────────────────────────
-- BANK CACHE (NIP bank list + account lookup cache)
-- ─────────────────────────────────────────────────────────

CREATE TABLE bank_accounts_cache (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  account_number  VARCHAR(10) NOT NULL,
  bank_code       VARCHAR(10) NOT NULL,
  account_name    VARCHAR(200) NOT NULL,
  cached_at       TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(account_number, bank_code)
);

-- ─────────────────────────────────────────────────────────
-- TRIGGERS — Auto update timestamps
-- ─────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_users_updated_at    BEFORE UPDATE ON users    FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_wallets_updated_at  BEFORE UPDATE ON wallets  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_cards_updated_at    BEFORE UPDATE ON cards    FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- Auto-generate Sendly ID for new users
CREATE OR REPLACE FUNCTION generate_sendly_id()
RETURNS TRIGGER AS $$
BEGIN
  NEW.sendly_id := 'SND-' || UPPER(SUBSTRING(encode(gen_random_bytes(4), 'hex') FROM 1 FOR 6));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_sendly_id BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION generate_sendly_id();

-- Auto-generate NUBAN account number for new wallets
CREATE OR REPLACE FUNCTION generate_nuban()
RETURNS TRIGGER AS $$
DECLARE nuban VARCHAR(10);
BEGIN
  LOOP
    nuban := LPAD(FLOOR(RANDOM() * 9000000000 + 1000000000)::TEXT, 10, '0');
    EXIT WHEN NOT EXISTS (SELECT 1 FROM wallets WHERE account_number = nuban);
  END LOOP;
  NEW.account_number := nuban;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_nuban BEFORE INSERT ON wallets FOR EACH ROW EXECUTE FUNCTION generate_nuban();
