// ── AML / COMPLIANCE MIDDLEWARE ──
const { query } = require('../config/database');
const logger    = require('../utils/logger');

const SINGLE_FLAG  = parseInt(process.env.AML_SINGLE_TXN_FLAG) || 100000000;  // ₦1M kobo
const DAILY_FLAG   = parseInt(process.env.AML_DAILY_VELOCITY)  || 500000000;  // ₦5M kobo
const CTR_THRESH   = parseInt(process.env.AML_CTR_THRESHOLD)   || 500000000;  // ₦5M kobo
const RT_WINDOW    = parseInt(process.env.AML_ROUND_TRIP_WINDOW)|| 21600;      // 6 hours

async function amlCheck(req, res, next) {
  const { amount } = req.body;
  const amountKobo = Math.round(parseFloat(amount) * 100);
  const userId     = req.user.id;

  try {
    const flags = [];

    // 1. Single transaction high-value
    if (amountKobo >= SINGLE_FLAG) {
      flags.push({
        type: 'high_value',
        severity: amountKobo >= CTR_THRESH ? 'critical' : 'high',
        description: `Single transaction of ₦${(amountKobo/100).toLocaleString()} exceeds threshold`
      });
    }

    // 2. Daily velocity check
    const daily = await query(
      `SELECT COALESCE(SUM(total_debited), 0) AS total
       FROM transactions
       WHERE sender_wallet_id = (SELECT id FROM wallets WHERE user_id = $1)
       AND initiated_at >= NOW() - INTERVAL '24 hours'
       AND status IN ('completed', 'processing')`,
      [userId]
    );
    const dailyTotal = parseInt(daily.rows[0].total);
    if (dailyTotal + amountKobo >= DAILY_FLAG) {
      flags.push({
        type: 'velocity',
        severity: 'high',
        description: `Daily total would reach ₦${((dailyTotal + amountKobo)/100).toLocaleString()}`
      });
    }

    // 3. Round-trip pattern (send and receive similar amount in window)
    const roundTrip = await query(
      `SELECT COUNT(*) AS cnt FROM transactions
       WHERE receiver_wallet_id = (SELECT id FROM wallets WHERE user_id = $1)
       AND amount BETWEEN $2 * 0.9 AND $2 * 1.1
       AND initiated_at >= NOW() - INTERVAL '${RT_WINDOW} seconds'
       AND status = 'completed'`,
      [userId, amountKobo]
    );
    if (parseInt(roundTrip.rows[0].cnt) >= 3) {
      flags.push({
        type: 'round_trip',
        severity: 'medium',
        description: 'Suspicious round-trip pattern detected'
      });
    }

    // 4. Structuring (multiple txns just below threshold)
    const structuring = await query(
      `SELECT COUNT(*) AS cnt FROM transactions
       WHERE sender_wallet_id = (SELECT id FROM wallets WHERE user_id = $1)
       AND amount BETWEEN $2 * 0.85 AND $2 * 0.99
       AND initiated_at >= NOW() - INTERVAL '1 hour'`,
      [userId, SINGLE_FLAG]
    );
    if (parseInt(structuring.rows[0].cnt) >= 3) {
      flags.push({
        type: 'structuring',
        severity: 'high',
        description: 'Possible structuring: multiple transactions just below reporting threshold'
      });
    }

    // Store flags and attach to request
    req.amlFlags = flags;
    req.amountKobo = amountKobo;

    // Critical flag = block transaction
    const critical = flags.find(f => f.severity === 'critical');
    if (critical && req.user.kyc_tier < '3') {
      // Log the attempt
      await logAMLFlag(userId, null, critical);
      return res.status(403).json({
        success: false,
        error: 'Transaction blocked for compliance review. Contact support.',
        code: 'AML_BLOCKED'
      });
    }

    next();

  } catch (err) {
    logger.error('AML check error:', err);
    next(); // Don't block on AML error — log and continue
  }
}

async function logAMLFlag(userId, transactionId, flag) {
  try {
    await query(
      `INSERT INTO aml_flags (user_id, transaction_id, flag_type, severity, description)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, transactionId, flag.type, flag.severity, flag.description]
    );
  } catch (err) {
    logger.error('AML flag log error:', err);
  }
}

// Check daily transfer limit by tier
async function checkTransferLimits(req, res, next) {
  const amountKobo = req.amountKobo || Math.round(parseFloat(req.body.amount) * 100);
  const tier       = parseInt(req.user.kyc_tier);

  const singleLimits = { 1: 5000000, 2: 20000000, 3: 100000000 }; // ₦50K, ₦200K, ₦1M
  const dailyLimits  = { 1: 5000000, 2: 50000000, 3: Infinity  }; // ₦50K, ₦500K, Unlimited

  if (amountKobo > singleLimits[tier]) {
    return res.status(400).json({
      success: false,
      error: `Single transfer limit is ₦${(singleLimits[tier]/100).toLocaleString()} for your tier`,
      code: 'LIMIT_EXCEEDED',
      upgradeRequired: true
    });
  }

  // Check daily limit
  const spent = await query(
    `SELECT COALESCE(SUM(total_debited), 0) AS total
     FROM transactions
     WHERE sender_wallet_id = (SELECT id FROM wallets WHERE user_id = $1)
     AND initiated_at::date = CURRENT_DATE
     AND status IN ('completed', 'processing')`,
    [req.user.id]
  );

  const dailySpent = parseInt(spent.rows[0].total);
  if (dailyLimits[tier] !== Infinity && dailySpent + amountKobo > dailyLimits[tier]) {
    return res.status(400).json({
      success: false,
      error: `Daily transfer limit reached. Limit: ₦${(dailyLimits[tier]/100).toLocaleString()}`,
      code: 'DAILY_LIMIT_EXCEEDED',
      upgradeRequired: true
    });
  }

  req.amountKobo = amountKobo;
  next();
}

module.exports = { amlCheck, checkTransferLimits, logAMLFlag };
