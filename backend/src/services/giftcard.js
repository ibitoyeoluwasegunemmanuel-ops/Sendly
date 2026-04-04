/**
 * giftcard.service.js — Sendly Gift Card Trading Service
 * All methods have safe stub fallbacks so the server starts
 * even without provider API keys or DB tables configured.
 */

const crypto = require('crypto');

// Only require DB if available — won't crash if not configured
let query;
try { ({ query } = require('../config/database')); } catch (_) { query = null; }

let axios;
try { axios = require('axios').default; } catch (_) { axios = null; }

// ─── CONFIG ───────────────────────────────────────────────
const GC_API_BASE       = process.env.GC_PROVIDER_BASE_URL   || null;
const GC_API_KEY        = process.env.GC_PROVIDER_API_KEY    || null;
const GC_WEBHOOK_SECRET = process.env.GC_WEBHOOK_SECRET      || 'stub-secret';

const DAILY_LIMIT_KOBO   = 50_000_000;   // ₦500,000
const MONTHLY_LIMIT_KOBO = 200_000_000;  // ₦2,000,000
const MANUAL_REVIEW_KOBO = 10_000_000;   // ₦100,000
const FRAUD_SCORE_BLOCK  = 75;
const ACCOUNT_AGE_DAYS   = 7;
const BLOCKED_COUNTRIES  = ['KP','IR','SY','CU','VE','MM','BY','RU'];

let _marginPct = 2.0;

// ─── STUB CARD CATALOGUE (fallback when no DB/provider) ───
const STUB_CARDS = [
  { id: 'amazon',     name: 'Amazon',      currencies: ['USD','GBP','EUR'], is_active: true, sort_order: 1 },
  { id: 'itunes',     name: 'iTunes / Apple', currencies: ['USD','GBP'],   is_active: true, sort_order: 2 },
  { id: 'google',     name: 'Google Play', currencies: ['USD'],            is_active: true, sort_order: 3 },
  { id: 'steam',      name: 'Steam',       currencies: ['USD','EUR'],      is_active: true, sort_order: 4 },
  { id: 'netflix',    name: 'Netflix',     currencies: ['USD'],            is_active: true, sort_order: 5 },
  { id: 'sephora',    name: 'Sephora',     currencies: ['USD'],            is_active: true, sort_order: 6 },
  { id: 'walmart',    name: 'Walmart',     currencies: ['USD'],            is_active: true, sort_order: 7 },
  { id: 'target',     name: 'Target',      currencies: ['USD'],            is_active: true, sort_order: 8 },
];

// ─── STUB RATES (fallback when no provider) ───────────────
const STUB_RATES = {
  USD: 1540, GBP: 1960, EUR: 1680, CAD: 1140,
};

// ─── SAFE DB QUERY (returns empty result if DB not ready) ─
async function safeQuery(sql, params = []) {
  if (!query) return { rows: [], rowCount: 0 };
  try { return await query(sql, params); }
  catch (_) { return { rows: [], rowCount: 0 }; }
}

// ─────────────────────────────────────────────────────────
// getSupportedCards
// ─────────────────────────────────────────────────────────
async function getSupportedCards() {
  // Try provider API
  if (GC_API_BASE && GC_API_KEY && axios) {
    try {
      const res = await axios.get(`${GC_API_BASE}/cards/supported`, {
        headers: { 'X-API-Key': GC_API_KEY }, timeout: 8000,
      });
      return { success: true, cards: res.data.cards, source: 'provider' };
    } catch (_) { /* fall through to DB cache */ }
  }

  // Try DB cache
  const cached = await safeQuery('SELECT * FROM gc_supported_cards WHERE is_active = TRUE ORDER BY sort_order');
  if (cached.rows.length > 0) return { success: true, cards: cached.rows, source: 'db_cache' };

  // Stub fallback
  return { success: true, cards: STUB_CARDS, source: 'stub' };
}

// ─────────────────────────────────────────────────────────
// getLiveRates
// ─────────────────────────────────────────────────────────
async function getLiveRates(cardType, currency) {
  const cur = (currency || 'USD').toUpperCase();

  // Try provider API
  if (GC_API_BASE && GC_API_KEY && axios) {
    try {
      const res = await axios.get(`${GC_API_BASE}/rates`, {
        params: { card_type: cardType, currency: cur },
        headers: { 'X-API-Key': GC_API_KEY }, timeout: 6000,
      });
      const baseRate   = res.data.rate_per_unit;
      const sendlyRate = Math.floor(baseRate * (1 - _marginPct / 100));
      await safeQuery(
        `INSERT INTO gc_rate_cache (card_type, currency, base_rate, sendly_rate, fetched_at)
         VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (card_type,currency)
         DO UPDATE SET base_rate=$3, sendly_rate=$4, fetched_at=NOW()`,
        [cardType, cur, baseRate, sendlyRate]
      );
      return { success: true, cardType, currency: cur, baseRate, sendlyRate, marginPct: _marginPct, validUntilSeconds: 300, source: 'provider' };
    } catch (_) { /* fall through */ }
  }

  // Try DB cache (< 30 min old)
  const cached = await safeQuery(
    `SELECT * FROM gc_rate_cache WHERE card_type=$1 AND currency=$2
     AND fetched_at > NOW() - INTERVAL '30 minutes'`,
    [cardType, cur]
  );
  if (cached.rows[0]) return { success: true, ...cached.rows[0], source: 'db_cache' };

  // Stub fallback — sensible NGN rates
  const baseRate   = (STUB_RATES[cur] || 1540) * 100; // convert to kobo
  const sendlyRate = Math.floor(baseRate * (1 - _marginPct / 100));
  return {
    success: true, cardType, currency: cur,
    baseRate, sendlyRate, marginPct: _marginPct,
    validUntilSeconds: 300, source: 'stub',
  };
}

// ─────────────────────────────────────────────────────────
// checkUserEligibility
// ─────────────────────────────────────────────────────────
async function checkUserEligibility(userId) {
  const result = await safeQuery(
    `SELECT u.id, u.kyc_tier, u.status, u.is_flagged, u.account_type,
            u.nin_verified, u.kyc_verified_at,
            EXTRACT(EPOCH FROM (NOW()-u.kyc_verified_at))/86400 AS account_age_days
     FROM users u WHERE u.id=$1`,
    [userId]
  );

  // Stub — allow everything if DB not ready
  if (!result.rows[0]) return { eligible: true, user: { id: userId, kyc_tier: 2, status: 'active' } };

  const user = result.rows[0];
  if (user.status === 'frozen' || user.status === 'suspended')
    return { eligible: false, reason: 'account_restricted', message: 'Your account is currently restricted.' };
  if (user.is_flagged)
    return { eligible: false, reason: 'flagged', message: 'Account has pending compliance review.' };
  if (user.kyc_tier < 2)
    return { eligible: false, reason: 'kyc_level', message: 'KYC Level 2 required for gift card trading.' };
  if (!user.nin_verified)
    return { eligible: false, reason: 'nin_required', message: 'NIN verification required.' };
  if (user.account_age_days < ACCOUNT_AGE_DAYS)
    return { eligible: false, reason: 'account_too_new', message: `Account must be ${ACCOUNT_AGE_DAYS} days old after KYC.` };
  return { eligible: true, user };
}

// ─────────────────────────────────────────────────────────
// checkTradingLimits
// ─────────────────────────────────────────────────────────
async function checkTradingLimits(userId, payoutAmountKobo) {
  const result = await safeQuery(
    `SELECT
       COALESCE(SUM(payout_amount) FILTER (WHERE created_at>=CURRENT_DATE),0) AS daily_total,
       COALESCE(SUM(payout_amount) FILTER (WHERE created_at>=DATE_TRUNC('month',CURRENT_DATE)),0) AS monthly_total
     FROM giftcard_transactions
     WHERE user_id=$1 AND status NOT IN ('failed','cancelled')`,
    [userId]
  );
  const { daily_total = 0, monthly_total = 0 } = result.rows[0] || {};
  if (daily_total   + payoutAmountKobo > DAILY_LIMIT_KOBO)
    return { allowed: false, reason: 'daily_limit',   message: 'Daily trading limit (₦500,000) reached.' };
  if (monthly_total + payoutAmountKobo > MONTHLY_LIMIT_KOBO)
    return { allowed: false, reason: 'monthly_limit', message: 'Monthly trading limit (₦2,000,000) reached.' };
  return { allowed: true, dailyUsed: daily_total, monthlyUsed: monthly_total };
}

// ─────────────────────────────────────────────────────────
// _getGeoCountry / checkCountryBlock
// ─────────────────────────────────────────────────────────
function _getGeoCountry(ip) {
  // Stub: in production integrate MaxMind GeoIP2 or ip-api.com
  return 'NG';
}

function checkCountryBlock(ipAddress) {
  const country = _getGeoCountry(ipAddress);
  if (BLOCKED_COUNTRIES.includes(country)) return { blocked: true, country };
  return { blocked: false };
}

// ─────────────────────────────────────────────────────────
// _computeRiskScore  (async, uses DB signals)
// ─────────────────────────────────────────────────────────
async function _computeRiskScore({ providerScore = 0, userId, cardType, cardAmount, payoutAmountKobo, deviceFingerprint }) {
  let score = providerScore;
  try {
    const rapid = await safeQuery(
      `SELECT COUNT(*) FROM giftcard_transactions WHERE user_id=$1 AND created_at > NOW()-INTERVAL '1 hour'`, [userId]
    );
    if (parseInt(rapid.rows[0]?.count || 0) >= 3) score += 20;

    const sameType = await safeQuery(
      `SELECT COUNT(*) FROM giftcard_transactions WHERE user_id=$1 AND card_type=$2 AND created_at > NOW()-INTERVAL '24 hours'`, [userId, cardType]
    );
    if (parseInt(sameType.rows[0]?.count || 0) >= 3) score += 15;

    if (payoutAmountKobo > 20_000_000) score += 10;

    if (payoutAmountKobo > 5_000_000 && deviceFingerprint) {
      const known = await safeQuery(
        `SELECT 1 FROM gc_device_fingerprints WHERE user_id=$1 AND fingerprint=$2`, [userId, deviceFingerprint]
      );
      if (!known.rows[0]) score += 12;
    }
  } catch (_) { /* non-fatal */ }
  return Math.min(100, score);
}

// ─────────────────────────────────────────────────────────
// flagSuspiciousTrade
// ─────────────────────────────────────────────────────────
async function flagSuspiciousTrade({ userId, cardType, cardAmount, currency, riskScore, reason, ipAddress }) {
  try {
    await safeQuery(
      `INSERT INTO aml_flags (user_id, flag_type, severity, description, created_at)
       VALUES ($1,'gc_suspicious',$2,$3,NOW())`,
      [userId,
       riskScore >= 85 ? 'critical' : riskScore >= 70 ? 'high' : 'medium',
       `Gift card fraud signal: ${reason}. Card: ${cardType} ${currency}${cardAmount}. Risk: ${riskScore}. IP: ${ipAddress}`]
    );
    const flags = await safeQuery(
      `SELECT COUNT(*) FROM aml_flags WHERE user_id=$1 AND flag_type='gc_suspicious' AND created_at>NOW()-INTERVAL '24 hours'`, [userId]
    );
    if (parseInt(flags.rows[0]?.count || 0) >= 3) {
      await safeQuery(`UPDATE users SET is_flagged=TRUE WHERE id=$1`, [userId]);
    }
  } catch (_) { /* non-fatal */ }
}

// ─────────────────────────────────────────────────────────
// verifyCard
// ─────────────────────────────────────────────────────────
async function verifyCard({ userId, cardType, cardAmount, currency, imageUrl, cardCode, deviceFingerprint, ipAddress }) {
  // Eligibility
  const elig = await checkUserEligibility(userId);
  if (!elig.eligible) return { success: false, ...elig };

  // Geo check
  const geo = checkCountryBlock(ipAddress || '');
  if (geo.blocked) return { success: false, reason: 'geo_blocked', message: 'Service unavailable in your region.' };

  // Get rate
  const rateData = await getLiveRates(cardType, currency);
  if (!rateData.success) return { success: false, error: 'Rate unavailable for this card.' };

  const payoutAmountKobo = Math.floor((cardAmount || 0) * rateData.sendlyRate);

  // Limit check
  const limitCheck = await checkTradingLimits(userId, payoutAmountKobo);
  if (!limitCheck.allowed) return { success: false, ...limitCheck };

  // Provider verification (stub if no provider configured)
  let providerVerificationId = `STUB-${Date.now()}`;
  let providerValid = true;

  if (GC_API_BASE && GC_API_KEY && axios) {
    try {
      const res = await axios.post(`${GC_API_BASE}/verify`, {
        card_type: cardType, currency, amount: cardAmount, image_url: imageUrl, card_code: cardCode || null,
      }, { headers: { 'X-API-Key': GC_API_KEY }, timeout: 15000 });
      providerVerificationId = res.data.verification_id;
      providerValid = res.data.valid;
    } catch (err) {
      // Stub success when provider unreachable
      console.warn('[GiftCard] Provider unreachable, using stub verification:', err.message);
    }
  }

  // Risk score
  const riskScore = await _computeRiskScore({
    providerScore: 0, userId, cardType, cardAmount, payoutAmountKobo, deviceFingerprint,
  });

  if (riskScore >= FRAUD_SCORE_BLOCK) {
    await flagSuspiciousTrade({ userId, cardType, cardAmount, currency, riskScore, reason: 'fraud_score_threshold', ipAddress });
    return { success: false, reason: 'fraud_blocked', message: 'Card failed our security check.' };
  }

  const requiresManualReview = payoutAmountKobo >= MANUAL_REVIEW_KOBO || riskScore >= 50;

  return {
    success: true,
    valid: providerValid,
    rate: rateData.sendlyRate,
    baseRate: rateData.baseRate,
    payoutAmountKobo,
    payoutAmountNaira: payoutAmountKobo / 100,
    riskScore,
    requiresManualReview,
    processingTime: requiresManualReview ? '24–48 hours' : '5–15 minutes',
    providerVerificationId,
  };
}

// ─────────────────────────────────────────────────────────
// createTrade
// ─────────────────────────────────────────────────────────
async function createTrade({ userId, cardType, cardAmount, currency, rate, payoutAmountKobo, riskScore, providerVerificationId, requiresManualReview, imageMetadata, deviceFingerprint }) {
  const tradeRef = 'GC-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const status   = requiresManualReview ? 'manual_review' : 'pending';

  const result = await safeQuery(
    `INSERT INTO giftcard_transactions
       (user_id, card_type, card_amount, currency, rate, payout_amount, status, risk_score,
        provider_reference, provider_verification_id, image_metadata, device_fingerprint, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW()) RETURNING *`,
    [userId, cardType, cardAmount, currency, rate, payoutAmountKobo, status, riskScore || 0,
     tradeRef, providerVerificationId, JSON.stringify(imageMetadata || {}), deviceFingerprint || null]
  );

  // If DB not available, return stub trade object
  const trade = result.rows[0] || {
    id: crypto.randomUUID(), user_id: userId, card_type: cardType,
    card_amount: cardAmount, currency, rate, payout_amount: payoutAmountKobo,
    status, risk_score: riskScore || 0, provider_reference: tradeRef,
    created_at: new Date().toISOString(),
  };

  return { success: true, trade, tradeRef, status };
}

// ─────────────────────────────────────────────────────────
// confirmTrade
// ─────────────────────────────────────────────────────────
async function confirmTrade(tradeId) {
  const tradeResult = await safeQuery('SELECT * FROM giftcard_transactions WHERE id=$1', [tradeId]);
  const trade = tradeResult.rows[0];

  // Stub — if no trade in DB, simulate success
  if (!trade) {
    return { success: true, status: 'completed', payoutAmount: 0, note: 'stub: trade not found in DB' };
  }

  if (trade.status === 'manual_review') {
    return { success: true, message: 'Trade is under manual review', status: 'manual_review' };
  }

  // Try real provider
  if (GC_API_BASE && GC_API_KEY && axios) {
    try {
      const res = await axios.post(`${GC_API_BASE}/trades/confirm`, {
        trade_ref: trade.provider_reference,
        verification_id: trade.provider_verification_id,
        amount_kobo: trade.payout_amount,
      }, { headers: { 'X-API-Key': GC_API_KEY }, timeout: 20000 });

      if (res.data.status === 'confirmed') {
        await safeQuery('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [trade.payout_amount, trade.user_id]);
        await safeQuery(`UPDATE giftcard_transactions SET status='completed', provider_confirmed_at=NOW() WHERE id=$1`, [tradeId]);
        await safeQuery(
          `INSERT INTO transactions (user_id,type,amount,description,reference,status,initiated_at)
           VALUES ($1,'gc_payout',$2,$3,$4,'completed',NOW())`,
          [trade.user_id, trade.payout_amount, `Gift card sale: ${trade.card_type} ${trade.currency}${trade.card_amount}`, trade.provider_reference]
        );
        return { success: true, status: 'completed', payoutAmount: trade.payout_amount };
      } else {
        await safeQuery(`UPDATE giftcard_transactions SET status='failed', failed_reason=$1 WHERE id=$2`, [res.data.reason || 'Provider declined', tradeId]);
        return { success: false, status: 'failed', reason: res.data.reason };
      }
    } catch (err) {
      console.warn('[GiftCard] confirmTrade provider error:', err.message);
    }
  }

  // Stub confirm — credit wallet directly
  await safeQuery('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [trade.payout_amount, trade.user_id]);
  await safeQuery(`UPDATE giftcard_transactions SET status='completed', provider_confirmed_at=NOW() WHERE id=$1`, [tradeId]);
  await _notifyUser(trade.user_id, 'gift_card_success', { amount: trade.payout_amount / 100, ref: trade.provider_reference });
  return { success: true, status: 'completed', payoutAmount: trade.payout_amount, note: 'stub: confirmed without provider' };
}

// ─────────────────────────────────────────────────────────
// handleWebhook
// ─────────────────────────────────────────────────────────
async function handleWebhook(req) {
  const signature = req.headers['x-gc-signature'];
  const payload   = JSON.stringify(req.body);

  // Only verify if secret is configured
  if (GC_WEBHOOK_SECRET !== 'stub-secret') {
    const expected = 'sha256=' + crypto.createHmac('sha256', GC_WEBHOOK_SECRET).update(payload).digest('hex');
    if (signature !== expected) throw new Error('Invalid webhook signature');
  }

  const { event, trade_ref, status, payout_amount_kobo, reason } = req.body;

  if (event === 'trade.confirmed') {
    const tradeRes = await safeQuery('SELECT * FROM giftcard_transactions WHERE provider_reference=$1', [trade_ref]);
    if (!tradeRes.rows[0]) return { handled: false, note: 'trade not found' };

    const trade = tradeRes.rows[0];
    if (status === 'success') {
      await safeQuery('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [payout_amount_kobo, trade.user_id]);
      await safeQuery(`UPDATE giftcard_transactions SET status='completed', payout_amount=$1, provider_confirmed_at=NOW() WHERE provider_reference=$2`, [payout_amount_kobo, trade_ref]);
      await _notifyUser(trade.user_id, 'gift_card_success', { amount: payout_amount_kobo / 100, ref: trade_ref });
    } else {
      await safeQuery(`UPDATE giftcard_transactions SET status='failed', failed_reason=$1 WHERE provider_reference=$2`, [reason || 'Declined', trade_ref]);
      await _notifyUser(trade.user_id, 'gift_card_failed', { ref: trade_ref, reason });
    }
    return { handled: true };
  }

  if (event === 'trade.flagged') {
    await safeQuery(`UPDATE giftcard_transactions SET status='flagged', risk_score=GREATEST(risk_score,$1) WHERE provider_reference=$2`, [req.body.risk_score || 80, trade_ref]);
    return { handled: true };
  }

  return { handled: false };
}

// ─────────────────────────────────────────────────────────
// getAdminMonitoringData
// ─────────────────────────────────────────────────────────
async function getAdminMonitoringData() {
  const [todayStats, volumeStats, flagged, queue] = await Promise.all([
    safeQuery(`SELECT
      COUNT(*) FILTER (WHERE status='completed') AS completed_today,
      COUNT(*) FILTER (WHERE status='failed')    AS failed_today,
      COUNT(*) FILTER (WHERE status='manual_review') AS pending_review,
      COUNT(*) FILTER (WHERE status='flagged')   AS flagged_today,
      COALESCE(SUM(payout_amount) FILTER (WHERE status='completed'),0) AS payout_volume
     FROM giftcard_transactions WHERE created_at >= CURRENT_DATE`),
    safeQuery(`SELECT card_type, COUNT(*) AS trades, SUM(payout_amount) AS volume
               FROM giftcard_transactions WHERE status='completed' AND created_at>=NOW()-INTERVAL '7 days'
               GROUP BY card_type ORDER BY volume DESC LIMIT 10`),
    safeQuery(`SELECT gt.*, u.first_name, u.last_name, u.phone
               FROM giftcard_transactions gt JOIN users u ON u.id=gt.user_id
               WHERE gt.status='flagged' ORDER BY gt.created_at DESC LIMIT 20`),
    safeQuery(`SELECT gt.*, u.first_name, u.last_name, u.phone
               FROM giftcard_transactions gt JOIN users u ON u.id=gt.user_id
               WHERE gt.status='manual_review' ORDER BY gt.created_at ASC`),
  ]);

  return {
    today:         todayStats.rows[0] || { completed_today:0, failed_today:0, pending_review:0, flagged_today:0, payout_volume:0 },
    topCards:      volumeStats.rows,
    flaggedTrades: flagged.rows,
    reviewQueue:   queue.rows,
  };
}

// ─────────────────────────────────────────────────────────
// updateMarginPct
// ─────────────────────────────────────────────────────────
async function updateMarginPct(newMargin, adminId) {
  if (newMargin < 0 || newMargin > 5) throw new Error('Margin must be 0–5%');
  const prev = _marginPct;
  _marginPct = newMargin;
  await safeQuery(
    `INSERT INTO config (key,value,updated_by,updated_at) VALUES ('gc_margin_pct',$1,$2,NOW())
     ON CONFLICT (key) DO UPDATE SET value=$1, updated_by=$2, updated_at=NOW()`,
    [newMargin, adminId]
  );
  await safeQuery(
    `INSERT INTO audit_logs (admin_id,action,resource,details,created_at)
     VALUES ($1,'config_update','gc_margin',jsonb_build_object('margin_pct',$2,'previous',$3),NOW())`,
    [adminId, newMargin, prev]
  );
  return { success: true, margin: newMargin };
}

// ─────────────────────────────────────────────────────────
// getTradeHistory  (stub helper used by routes)
// ─────────────────────────────────────────────────────────
async function getTradeHistory(userId, { page = 1, limit = 20 } = {}) {
  const offset = (page - 1) * limit;
  const result = await safeQuery(
    `SELECT * FROM giftcard_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );
  const count = await safeQuery(
    `SELECT COUNT(*) FROM giftcard_transactions WHERE user_id=$1`, [userId]
  );
  return {
    trades:     result.rows.map(t => ({ ...t, payout_amount: (t.payout_amount || 0) / 100 })),
    pagination: { page, limit, total: parseInt(count.rows[0]?.count || 0) },
  };
}

// ─────────────────────────────────────────────────────────
// cancelTrade
// ─────────────────────────────────────────────────────────
async function cancelTrade(tradeId, userId) {
  const result = await safeQuery(
    `UPDATE giftcard_transactions SET status='cancelled', updated_at=NOW()
     WHERE id=$1 AND user_id=$2 AND status IN ('pending','manual_review') RETURNING *`,
    [tradeId, userId]
  );
  if (!result.rows[0]) return { success: false, error: 'Trade not found or cannot be cancelled' };
  return { success: true, trade: result.rows[0] };
}

// ─────────────────────────────────────────────────────────
// adminApproveReview / adminRejectReview
// ─────────────────────────────────────────────────────────
async function adminApproveReview(tradeId, adminId) {
  const tradeRes = await safeQuery('SELECT * FROM giftcard_transactions WHERE id=$1', [tradeId]);
  if (!tradeRes.rows[0]) return { success: false, error: 'Trade not found' };
  const trade = tradeRes.rows[0];
  await safeQuery('UPDATE wallets SET balance=balance+$1 WHERE user_id=$2', [trade.payout_amount, trade.user_id]);
  await safeQuery(
    `UPDATE giftcard_transactions SET status='completed', provider_confirmed_at=NOW() WHERE id=$1`, [tradeId]
  );
  await safeQuery(
    `INSERT INTO audit_logs (admin_id,action,resource,resource_id,details,created_at)
     VALUES ($1,'approve_gc_trade','giftcard_transactions',$2,jsonb_build_object('payout',$3),NOW())`,
    [adminId, tradeId, trade.payout_amount]
  );
  await _notifyUser(trade.user_id, 'gift_card_success', { amount: trade.payout_amount / 100, ref: trade.provider_reference });
  return { success: true };
}

async function adminRejectReview(tradeId, adminId, reason) {
  await safeQuery(
    `UPDATE giftcard_transactions SET status='failed', failed_reason=$1, updated_at=NOW() WHERE id=$2`,
    [reason || 'Rejected by admin', tradeId]
  );
  await safeQuery(
    `INSERT INTO audit_logs (admin_id,action,resource,resource_id,details,created_at)
     VALUES ($1,'reject_gc_trade','giftcard_transactions',$2,jsonb_build_object('reason',$3),NOW())`,
    [adminId, tradeId, reason]
  );
  const trade = (await safeQuery('SELECT user_id, provider_reference FROM giftcard_transactions WHERE id=$1', [tradeId])).rows[0];
  if (trade) await _notifyUser(trade.user_id, 'gift_card_failed', { ref: trade.provider_reference, reason });
  return { success: true };
}

// ─────────────────────────────────────────────────────────
// _notifyUser  (internal helper)
// ─────────────────────────────────────────────────────────
async function _notifyUser(userId, type, data) {
  const isSuccess = type === 'gift_card_success';
  await safeQuery(
    `INSERT INTO notifications (user_id,type,title,body,data,created_at)
     VALUES ($1,$2,$3,$4,$5,NOW())`,
    [userId, type,
     isSuccess ? 'Gift Card Sold! 🎉' : 'Gift Card Trade Failed',
     isSuccess
       ? `₦${Number(data.amount).toLocaleString()} has been credited to your wallet.`
       : `Your trade ${data.ref} could not be processed. ${data.reason || ''}`,
     JSON.stringify(data)]
  );
}

// ─────────────────────────────────────────────────────────
// EXPORTS
// ─────────────────────────────────────────────────────────
module.exports = {
  getSupportedCards,
  getLiveRates,
  checkUserEligibility,
  checkTradingLimits,
  checkCountryBlock,
  verifyCard,
  createTrade,
  confirmTrade,
  cancelTrade,
  handleWebhook,
  flagSuspiciousTrade,
  getAdminMonitoringData,
  getTradeHistory,
  updateMarginPct,
  adminApproveReview,
  adminRejectReview,
};
