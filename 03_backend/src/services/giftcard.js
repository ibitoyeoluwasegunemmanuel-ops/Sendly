/**
 * giftcard.service.js
 * Sendly Gift Card Trading Service — Option C Model
 * Connects to external Gift Card Liquidity Provider API
 */

const { query } = require('../config/database');
const crypto = require('crypto');
const axios = require('axios').default;

// ─────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────
const GC_API_BASE     = process.env.GC_PROVIDER_BASE_URL;
const GC_API_KEY      = process.env.GC_PROVIDER_API_KEY;
const GC_WEBHOOK_SECRET = process.env.GC_WEBHOOK_SECRET;

const DAILY_LIMIT_KOBO    = 50_000_000;   // ₦500,000 in kobo
const MONTHLY_LIMIT_KOBO  = 200_000_000;  // ₦2,000,000 in kobo
const MANUAL_REVIEW_KOBO  = 10_000_000;   // ₦100,000 — above this goes to manual review
const FRAUD_SCORE_BLOCK   = 75;           // risk score threshold for auto-block
const ACCOUNT_AGE_DAYS    = 7;            // minimum account age post-verification

// High-risk country codes (ISO 3166-1 alpha-2)
const BLOCKED_COUNTRIES = ['KP', 'IR', 'SY', 'CU', 'VE', 'MM', 'BY', 'RU'];

// Sendly margin config (pulled from config table, default 2%)
let _marginPct = 2.0;

// ─────────────────────────────────────────────────────────
// SUPPORTED CARDS
// ─────────────────────────────────────────────────────────
async function getSupportedCards() {
  try {
    const response = await axios.get(`${GC_API_BASE}/cards/supported`, {
      headers: { 'X-API-Key': GC_API_KEY },
      timeout: 8000,
    });
    return { success: true, cards: response.data.cards };
  } catch (err) {
    // Fallback to local list if provider is unavailable
    const fallback = await query('SELECT * FROM gc_supported_cards WHERE is_active = TRUE ORDER BY sort_order');
    return { success: true, cards: fallback.rows, source: 'cache' };
  }
}

// ─────────────────────────────────────────────────────────
// LIVE RATES
// ─────────────────────────────────────────────────────────
async function getLiveRates(cardType, currency) {
  try {
    // Fetch from provider
    const response = await axios.get(`${GC_API_BASE}/rates`, {
      params: { card_type: cardType, currency },
      headers: { 'X-API-Key': GC_API_KEY },
      timeout: 6000,
    });

    const baseRate = response.data.rate_per_unit; // rate in kobo per 1 USD/GBP etc.
    const marginFactor = 1 - (_marginPct / 100);
    const sendlyRate = Math.floor(baseRate * marginFactor);

    // Cache rate in DB for monitoring
    await query(
      `INSERT INTO gc_rate_cache (card_type, currency, base_rate, sendly_rate, fetched_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (card_type, currency)
       DO UPDATE SET base_rate=$3, sendly_rate=$4, fetched_at=NOW()`,
      [cardType, currency, baseRate, sendlyRate]
    );

    return {
      success: true,
      cardType, currency,
      baseRate,
      sendlyRate,
      marginPct: _marginPct,
      validUntilSeconds: 300, // rates valid 5 min
    };
  } catch (err) {
    // Serve cached rate if available
    const cached = await query(
      `SELECT * FROM gc_rate_cache WHERE card_type=$1 AND currency=$2
       AND fetched_at > NOW() - INTERVAL '30 minutes'`,
      [cardType, currency]
    );
    if (cached.rows[0]) {
      return { success: true, ...cached.rows[0], source: 'cache' };
    }
    throw new Error('Rate unavailable for this card / currency combination');
  }
}

// ─────────────────────────────────────────────────────────
// ACCESS CONTROL CHECKS
// ─────────────────────────────────────────────────────────
async function checkUserEligibility(userId) {
  const result = await query(
    `SELECT u.id, u.kyc_tier, u.status, u.is_flagged, u.account_type,
            u.nin_verified, u.kyc_verified_at,
            EXTRACT(EPOCH FROM (NOW() - u.kyc_verified_at))/86400 AS account_age_days
     FROM users u WHERE u.id = $1`,
    [userId]
  );

  if (!result.rows[0]) throw new Error('User not found');
  const user = result.rows[0];

  if (user.status === 'frozen' || user.status === 'suspended')
    return { eligible: false, reason: 'account_restricted', message: 'Your account is currently restricted.' };

  if (user.is_flagged)
    return { eligible: false, reason: 'flagged', message: 'Account has pending compliance review.' };

  if (user.kyc_tier < 2)
    return { eligible: false, reason: 'kyc_level', message: 'KYC Level 2 required for gift card trading.' };

  if (!user.nin_verified)
    return { eligible: false, reason: 'nin_required', message: 'NIN verification required.' };

  if (user.account_type === 'business')
    return { eligible: false, reason: 'business_account', message: 'Gift cards only available for personal accounts.' };

  if (user.account_age_days < ACCOUNT_AGE_DAYS)
    return { eligible: false, reason: 'account_too_new', message: `Account must be ${ACCOUNT_AGE_DAYS} days old after KYC verification.` };

  return { eligible: true, user };
}

async function checkTradingLimits(userId, payoutAmountKobo) {
  const result = await query(
    `SELECT
       COALESCE(SUM(payout_amount) FILTER (WHERE created_at >= CURRENT_DATE), 0) AS daily_total,
       COALESCE(SUM(payout_amount) FILTER (WHERE created_at >= DATE_TRUNC('month', CURRENT_DATE)), 0) AS monthly_total
     FROM giftcard_transactions
     WHERE user_id = $1 AND status NOT IN ('failed', 'cancelled')`,
    [userId]
  );

  const { daily_total, monthly_total } = result.rows[0];

  if (daily_total + payoutAmountKobo > DAILY_LIMIT_KOBO)
    return { allowed: false, reason: 'daily_limit', message: 'Daily trading limit (₦500,000) reached.' };

  if (monthly_total + payoutAmountKobo > MONTHLY_LIMIT_KOBO)
    return { allowed: false, reason: 'monthly_limit', message: 'Monthly trading limit (₦2,000,000) reached.' };

  return { allowed: true, dailyUsed: daily_total, monthlyUsed: monthly_total };
}

function checkCountryBlock(ipAddress) {
  // In production: use MaxMind GeoIP2 or ip-api.com
  // Here we do a stub check
  const geoCountry = _getGeoCountry(ipAddress); // stub
  if (BLOCKED_COUNTRIES.includes(geoCountry)) {
    return { blocked: true, country: geoCountry };
  }
  return { blocked: false };
}

function _getGeoCountry(ip) {
  // Stub: in production integrate MaxMind or ip-api
  return 'NG'; // Nigeria — not blocked
}

// ─────────────────────────────────────────────────────────
// VERIFY CARD (Step 2 API call)
// ─────────────────────────────────────────────────────────
async function verifyCard({ userId, cardType, cardAmount, currency, imageUrl, cardCode, deviceFingerprint, ipAddress }) {
  // 1. Eligibility check
  const eligibility = await checkUserEligibility(userId);
  if (!eligibility.eligible) return { success: false, ...eligibility };

  // 2. Country block check
  const geoCheck = checkCountryBlock(ipAddress);
  if (geoCheck.blocked) return { success: false, reason: 'geo_blocked', message: 'Service unavailable in your region.' };

  // 3. Get rate
  const rateData = await getLiveRates(cardType, currency);
  const payoutAmountKobo = Math.floor(cardAmount * rateData.sendlyRate);

  // 4. Limit check
  const limitCheck = await checkTradingLimits(userId, payoutAmountKobo);
  if (!limitCheck.allowed) return { success: false, ...limitCheck };

  // 5. Call provider verification API
  let providerResult;
  try {
    const providerRes = await axios.post(`${GC_API_BASE}/verify`, {
      card_type:    cardType,
      currency:     currency,
      amount:       cardAmount,
      image_url:    imageUrl,
      card_code:    cardCode || null,
    }, {
      headers: { 'X-API-Key': GC_API_KEY, 'Content-Type': 'application/json' },
      timeout: 15000,
    });
    providerResult = providerRes.data;
  } catch (err) {
    throw new Error('Provider verification failed: ' + err.message);
  }

  // 6. Compute Sendly risk score (combine provider score + internal signals)
  const riskScore = _computeRiskScore({
    providerScore:    providerResult.risk_score || 0,
    userId,
    cardType,
    cardAmount,
    payoutAmountKobo,
    deviceFingerprint,
  });

  // 7. Auto-block if risk score too high
  if (riskScore >= FRAUD_SCORE_BLOCK) {
    await flagSuspiciousTrade({ userId, cardType, cardAmount, currency, riskScore, reason: 'fraud_score_threshold', ipAddress });
    return { success: false, reason: 'fraud_blocked', message: 'Card failed our security check.' };
  }

  // 8. Determine if manual review needed
  const requiresManualReview = payoutAmountKobo >= MANUAL_REVIEW_KOBO || riskScore >= 50;

  return {
    success:              true,
    valid:                providerResult.valid,
    rate:                 rateData.sendlyRate,
    baseRate:             rateData.baseRate,
    payoutAmountKobo,
    payoutAmountNaira:    payoutAmountKobo / 100,
    riskScore,
    requiresManualReview,
    processingTime:       requiresManualReview ? '24–48 hours' : '5–15 minutes',
    providerVerificationId: providerResult.verification_id,
  };
}

// ─────────────────────────────────────────────────────────
// RISK SCORING ENGINE
// ─────────────────────────────────────────────────────────
async function _computeRiskScore({ providerScore, userId, cardType, cardAmount, payoutAmountKobo, deviceFingerprint }) {
  let score = providerScore;

  // Signal: rapid trades (3+ trades in last hour)
  const rapidTrades = await query(
    `SELECT COUNT(*) FROM giftcard_transactions WHERE user_id=$1 AND created_at > NOW() - INTERVAL '1 hour'`,
    [userId]
  );
  if (rapidTrades.rows[0].count >= 3) score += 20;

  // Signal: same card type repeated (3+ same type in last 24h)
  const sameType = await query(
    `SELECT COUNT(*) FROM giftcard_transactions WHERE user_id=$1 AND card_type=$2 AND created_at > NOW() - INTERVAL '24 hours'`,
    [userId, cardType]
  );
  if (sameType.rows[0].count >= 3) score += 15;

  // Signal: high value abnormal (above ₦200k in a single trade)
  if (payoutAmountKobo > 20_000_000) score += 10;

  // Signal: new device fingerprint for large trade
  if (payoutAmountKobo > 5_000_000 && deviceFingerprint) {
    const knownDevice = await query(
      `SELECT 1 FROM gc_device_fingerprints WHERE user_id=$1 AND fingerprint=$2`,
      [userId, deviceFingerprint]
    );
    if (!knownDevice.rows[0]) score += 12;
  }

  return Math.min(100, score);
}

// ─────────────────────────────────────────────────────────
// CREATE TRADE (Step 3 confirm)
// ─────────────────────────────────────────────────────────
async function createTrade({ userId, cardType, cardAmount, currency, rate, payoutAmountKobo, riskScore, providerVerificationId, requiresManualReview, imageMetadata, deviceFingerprint }) {
  const tradeRef = 'GC-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const status = requiresManualReview ? 'manual_review' : 'pending';

  const result = await query(
    `INSERT INTO giftcard_transactions
       (user_id, card_type, card_amount, currency, rate, payout_amount, status, risk_score,
        provider_reference, provider_verification_id, image_metadata, device_fingerprint, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
     RETURNING *`,
    [userId, cardType, cardAmount, currency, rate, payoutAmountKobo, status, riskScore,
     tradeRef, providerVerificationId, JSON.stringify(imageMetadata||{}), deviceFingerprint]
  );

  return { success: true, trade: result.rows[0], tradeRef, status };
}

// ─────────────────────────────────────────────────────────
// CONFIRM TRADE (calls provider to execute)
// ─────────────────────────────────────────────────────────
async function confirmTrade(tradeId) {
  const tradeResult = await query('SELECT * FROM giftcard_transactions WHERE id=$1', [tradeId]);
  if (!tradeResult.rows[0]) throw new Error('Trade not found');
  const trade = tradeResult.rows[0];

  if (trade.status === 'manual_review') {
    return { success: true, message: 'Trade is under manual review', status: 'manual_review' };
  }

  try {
    const providerRes = await axios.post(`${GC_API_BASE}/trades/confirm`, {
      trade_ref:          trade.provider_reference,
      verification_id:    trade.provider_verification_id,
      amount_kobo:        trade.payout_amount,
    }, {
      headers: { 'X-API-Key': GC_API_KEY },
      timeout: 20000,
    });

    if (providerRes.data.status === 'confirmed') {
      // Credit wallet
      await query('UPDATE wallets SET balance = balance + $1 WHERE user_id = $2', [trade.payout_amount, trade.user_id]);
      await query(`UPDATE giftcard_transactions SET status='completed', provider_confirmed_at=NOW() WHERE id=$1`, [tradeId]);

      // Create wallet transaction record
      await query(
        `INSERT INTO transactions (user_id, type, amount, description, reference, status, initiated_at)
         VALUES ($1, 'gc_payout', $2, $3, $4, 'completed', NOW())`,
        [trade.user_id, trade.payout_amount, `Gift card sale: ${trade.card_type} ${trade.currency}${trade.card_amount}`, trade.provider_reference]
      );

      return { success: true, status: 'completed', payoutAmount: trade.payout_amount };
    } else {
      await query(`UPDATE giftcard_transactions SET status='failed', failed_reason=$1 WHERE id=$2`, [providerRes.data.reason||'Provider declined', tradeId]);
      return { success: false, status: 'failed', reason: providerRes.data.reason };
    }
  } catch (err) {
    await query(`UPDATE giftcard_transactions SET status='failed', failed_reason=$1 WHERE id=$2`, [err.message, tradeId]);
    throw err;
  }
}

// ─────────────────────────────────────────────────────────
// WEBHOOK HANDLER (provider sends confirmation async)
// ─────────────────────────────────────────────────────────
async function handleWebhook(req) {
  const signature = req.headers['x-gc-signature'];
  const payload   = JSON.stringify(req.body);

  // Verify HMAC signature
  const expectedSig = crypto
    .createHmac('sha256', GC_WEBHOOK_SECRET)
    .update(payload)
    .digest('hex');

  if (signature !== `sha256=${expectedSig}`) {
    throw new Error('Invalid webhook signature');
  }

  const { event, trade_ref, status, payout_amount_kobo, reason } = req.body;

  if (event === 'trade.confirmed') {
    const trade = await query('SELECT * FROM giftcard_transactions WHERE provider_reference=$1', [trade_ref]);
    if (!trade.rows[0]) return { handled: false };

    if (status === 'success') {
      await query('UPDATE wallets SET balance = balance + $1 WHERE user_id = $2', [payout_amount_kobo, trade.rows[0].user_id]);
      await query(`UPDATE giftcard_transactions SET status='completed', payout_amount=$1, provider_confirmed_at=NOW() WHERE provider_reference=$2`, [payout_amount_kobo, trade_ref]);

      // Notify user via push/SMS
      await _notifyUser(trade.rows[0].user_id, 'gift_card_success', {
        amount: payout_amount_kobo / 100,
        ref: trade_ref,
      });
    } else {
      await query(`UPDATE giftcard_transactions SET status='failed', failed_reason=$1 WHERE provider_reference=$2`, [reason||'Declined', trade_ref]);
      await _notifyUser(trade.rows[0].user_id, 'gift_card_failed', { ref: trade_ref, reason });
    }
    return { handled: true };
  }

  if (event === 'trade.flagged') {
    await query(`UPDATE giftcard_transactions SET status='flagged', risk_score=GREATEST(risk_score, $1) WHERE provider_reference=$2`, [req.body.risk_score||80, trade_ref]);
    return { handled: true };
  }

  return { handled: false };
}

// ─────────────────────────────────────────────────────────
// FLAG SUSPICIOUS TRADE
// ─────────────────────────────────────────────────────────
async function flagSuspiciousTrade({ userId, cardType, cardAmount, currency, riskScore, reason, ipAddress }) {
  // Log AML flag
  await query(
    `INSERT INTO aml_flags (user_id, flag_type, severity, description, created_at)
     VALUES ($1, 'gc_suspicious', $2, $3, NOW())`,
    [userId,
     riskScore >= 85 ? 'critical' : riskScore >= 70 ? 'high' : 'medium',
     `Gift card fraud signal: ${reason}. Card: ${cardType} ${currency}${cardAmount}. Risk: ${riskScore}. IP: ${ipAddress}`]
  );

  // Detect rapid pattern → auto-suspend
  const recentFlags = await query(
    `SELECT COUNT(*) FROM aml_flags WHERE user_id=$1 AND flag_type='gc_suspicious' AND created_at > NOW() - INTERVAL '24 hours'`,
    [userId]
  );
  if (recentFlags.rows[0].count >= 3) {
    await query(`UPDATE users SET is_flagged=TRUE WHERE id=$1`, [userId]);
  }
}

// ─────────────────────────────────────────────────────────
// ADMIN: GET MONITORING DATA
// ─────────────────────────────────────────────────────────
async function getAdminMonitoringData() {
  const [todayStats, volumeStats, flagged, queue] = await Promise.all([
    query(`SELECT
      COUNT(*) FILTER (WHERE status='completed') AS completed_today,
      COUNT(*) FILTER (WHERE status='failed') AS failed_today,
      COUNT(*) FILTER (WHERE status='manual_review') AS pending_review,
      COUNT(*) FILTER (WHERE status='flagged') AS flagged_today,
      COALESCE(SUM(payout_amount) FILTER (WHERE status='completed'), 0) AS payout_volume
     FROM giftcard_transactions WHERE created_at >= CURRENT_DATE`),
    query(`SELECT card_type, COUNT(*) AS trades, SUM(payout_amount) AS volume
           FROM giftcard_transactions WHERE status='completed' AND created_at >= NOW() - INTERVAL '7 days'
           GROUP BY card_type ORDER BY volume DESC LIMIT 10`),
    query(`SELECT gt.*, u.first_name, u.last_name, u.phone FROM giftcard_transactions gt
           JOIN users u ON u.id=gt.user_id WHERE gt.status='flagged' ORDER BY gt.created_at DESC LIMIT 20`),
    query(`SELECT gt.*, u.first_name, u.last_name, u.phone FROM giftcard_transactions gt
           JOIN users u ON u.id=gt.user_id WHERE gt.status='manual_review' ORDER BY gt.created_at ASC`),
  ]);

  return {
    today:        todayStats.rows[0],
    topCards:     volumeStats.rows,
    flaggedTrades: flagged.rows,
    reviewQueue:  queue.rows,
  };
}

async function updateMarginPct(newMargin, adminId) {
  if (newMargin < 0 || newMargin > 5) throw new Error('Margin must be between 0% and 5%');
  _marginPct = newMargin;
  await query(`INSERT INTO config (key, value, updated_by, updated_at) VALUES ('gc_margin_pct', $1, $2, NOW())
               ON CONFLICT (key) DO UPDATE SET value=$1, updated_by=$2, updated_at=NOW()`,
    [newMargin, adminId]);
  await query(`INSERT INTO audit_logs (admin_id, action, resource, details, created_at) VALUES ($1,'config_update','gc_margin',jsonb_build_object('margin_pct',$2,'previous',$3),NOW())`,
    [adminId, newMargin, _marginPct]);
  return { success: true, margin: newMargin };
}

// ─────────────────────────────────────────────────────────
// INTERNAL HELPERS
// ─────────────────────────────────────────────────────────
async function _notifyUser(userId, type, data) {
  // Integrate with push notification service (Firebase, Termii, etc.)
  await query(
    `INSERT INTO notifications (user_id, type, title, body, data, created_at)
     VALUES ($1, $2, $3, $4, $5, NOW())`,
    [userId,
     type,
     type === 'gift_card_success' ? 'Gift Card Sold! 🎉' : 'Gift Card Trade Failed',
     type === 'gift_card_success'
       ? `₦${Number(data.amount).toLocaleString()} has been credited to your wallet.`
       : `Your trade ${data.ref} could not be processed. ${data.reason||''}`,
     JSON.stringify(data)]
  );
}

// ─────────────────────────────────────────────────────────
// DB MIGRATION SQL (run once)
// ─────────────────────────────────────────────────────────
const MIGRATION_SQL = `
-- Gift card transactions
CREATE TABLE IF NOT EXISTS giftcard_transactions (
  id                      UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id                 UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_type               VARCHAR(50) NOT NULL,
  card_amount             DECIMAL(10,2) NOT NULL,
  currency                VARCHAR(10) NOT NULL DEFAULT 'USD',
  rate                    BIGINT NOT NULL,          -- kobo per 1 unit of foreign currency
  payout_amount           BIGINT NOT NULL,          -- in kobo
  status                  VARCHAR(30) NOT NULL DEFAULT 'pending',
    -- pending | completed | failed | manual_review | flagged | cancelled
  risk_score              INTEGER NOT NULL DEFAULT 0,
  provider_reference      VARCHAR(100) UNIQUE,
  provider_verification_id VARCHAR(100),
  image_metadata          JSONB DEFAULT '{}',       -- filename, size, hash, upload_ts
  device_fingerprint      VARCHAR(255),
  failed_reason           TEXT,
  provider_confirmed_at   TIMESTAMP WITH TIME ZONE,
  created_at              TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at              TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Live rate cache
CREATE TABLE IF NOT EXISTS gc_rate_cache (
  card_type   VARCHAR(50) NOT NULL,
  currency    VARCHAR(10) NOT NULL,
  base_rate   BIGINT NOT NULL,
  sendly_rate BIGINT NOT NULL,
  fetched_at  TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  PRIMARY KEY (card_type, currency)
);

-- Supported cards catalogue (populated from provider + admin)
CREATE TABLE IF NOT EXISTS gc_supported_cards (
  id          VARCHAR(50) PRIMARY KEY,
  name        VARCHAR(100) NOT NULL,
  logo_url    TEXT,
  currencies  TEXT[] NOT NULL,
  is_active   BOOLEAN DEFAULT TRUE,
  sort_order  INTEGER DEFAULT 99
);

-- Device fingerprints for known devices
CREATE TABLE IF NOT EXISTS gc_device_fingerprints (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fingerprint  VARCHAR(255) NOT NULL,
  first_seen   TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  last_seen    TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (user_id, fingerprint)
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_gc_tx_user_id ON giftcard_transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_gc_tx_status ON giftcard_transactions(status);
CREATE INDEX IF NOT EXISTS idx_gc_tx_created ON giftcard_transactions(created_at);
CREATE INDEX IF NOT EXISTS idx_gc_tx_provider_ref ON giftcard_transactions(provider_reference);
`;

module.exports = {
  getSupportedCards,
  getLiveRates,
  verifyCard,
  createTrade,
  confirmTrade,
  handleWebhook,
  flagSuspiciousTrade,
  checkUserEligibility,
  checkTradingLimits,
  getAdminMonitoringData,
  updateMarginPct,
  MIGRATION_SQL,
};
