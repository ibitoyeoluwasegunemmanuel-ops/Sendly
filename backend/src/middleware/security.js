const rateLimit = require('express-rate-limit');
const helmet    = require('helmet');
const { query } = require('../config/database');

// ══════════════════════════════════════════════════════════
// RATE LIMITERS
// ══════════════════════════════════════════════════════════

// Auth endpoints — very strict
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 min
  max: 10,
  skipSuccessfulRequests: false,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip,
  handler: (req, res) => res.status(429).json({
    success: false,
    error: 'Too many attempts. Please wait 15 minutes before trying again.',
    retryAfter: Math.ceil(req.rateLimit.resetTime / 1000),
  }),
});

// OTP — extra strict (prevent SMS flooding)
const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 min
  max: 3,
  keyGenerator: (req) => `${req.ip}:${req.body?.phone || ''}`,
  handler: (req, res) => res.status(429).json({
    success: false,
    error: 'Too many OTP requests. Please wait 10 minutes.',
  }),
});

// PIN attempts — lock after 5 wrong attempts
const pinLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  keyGenerator: (req) => `pin:${req.user?.id || req.ip}`,
  handler: async (req, res) => {
    // Lock account temporarily
    if (req.user?.id) {
      await query(`UPDATE users SET pin_locked_until = NOW() + INTERVAL '1 hour' WHERE id = $1`,
        [req.user.id]).catch(() => {});
    }
    res.status(429).json({
      success: false,
      error: 'Too many wrong PIN attempts. Account locked for 1 hour.',
    });
  },
});

// Transfer endpoints — prevent rapid fire
const transferLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 min
  max: 5,
  keyGenerator: (req) => `transfer:${req.user?.id || req.ip}`,
  handler: (req, res) => res.status(429).json({
    success: false,
    error: 'Transfer rate limit exceeded. Please slow down.',
  }),
});

// General API
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 min
  max: 120,
  keyGenerator: (req) => req.user?.id || req.ip,
  handler: (req, res) => res.status(429).json({
    success: false, error: 'Rate limit exceeded.',
  }),
});

// ══════════════════════════════════════════════════════════
// SECURITY HEADERS (Helmet config)
// ══════════════════════════════════════════════════════════
const securityHeaders = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      connectSrc: ["'self'", 'https://api.flutterwave.com', 'https://api.paystack.co',
                   'https://api.dojah.io', 'https://api-service.vtpass.com'],
      imgSrc: ["'self'", 'data:', 'https:'],
      scriptSrc: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
});

// ══════════════════════════════════════════════════════════
// AML VELOCITY CHECK MIDDLEWARE
// ══════════════════════════════════════════════════════════
const velocityCheck = async (req, res, next) => {
  if (!req.user) return next();
  try {
    const { amount } = req.body;
    const amountKobo = Math.round((parseFloat(amount) || 0) * 100);

    // Count transactions in last 24h
    const result = await query(
      `SELECT COUNT(*) as count, COALESCE(SUM(total_debited),0) as total
       FROM transactions
       WHERE sender_wallet_id = $1
         AND created_at > NOW() - INTERVAL '24 hours'
         AND status NOT IN ('failed','cancelled')`,
      [req.user.wallet_id]
    );

    const { count, total } = result.rows[0];
    const dailyKobo = parseInt(total);
    const txCount   = parseInt(count);

    // Block if daily limit exceeded
    if (dailyKobo + amountKobo > req.user.daily_limit) {
      return res.status(400).json({
        success: false,
        error: `Daily transfer limit of ₦${req.user.daily_limit / 100} reached.`,
        code: 'DAILY_LIMIT_EXCEEDED',
      });
    }

    // Suspicious: 20+ transfers in 24h
    if (txCount >= 20) {
      await query(
        `INSERT INTO aml_flags (user_id, flag_type, severity, description, created_at)
         VALUES ($1, 'velocity', 'high', $2, NOW())
         ON CONFLICT DO NOTHING`,
        [req.user.id, `${txCount} transactions in 24h, total ₦${dailyKobo / 100}`]
      ).catch(() => {});
    }

    next();
  } catch (err) {
    next(); // Non-fatal — don't block on DB error
  }
};

// ══════════════════════════════════════════════════════════
// PIN LOCK CHECK
// ══════════════════════════════════════════════════════════
const checkPinLock = async (req, res, next) => {
  if (!req.user) return next();
  try {
    const result = await query(
      `SELECT pin_locked_until FROM users WHERE id = $1`, [req.user.id]
    );
    const lockUntil = result.rows[0]?.pin_locked_until;
    if (lockUntil && new Date(lockUntil) > new Date()) {
      const mins = Math.ceil((new Date(lockUntil) - new Date()) / 60000);
      return res.status(403).json({
        success: false,
        error: `Account PIN is locked. Try again in ${mins} minute${mins > 1 ? 's' : ''}.`,
        code: 'PIN_LOCKED',
        unlockAt: lockUntil,
      });
    }
    next();
  } catch (err) {
    next();
  }
};

// ══════════════════════════════════════════════════════════
// REQUEST LOGGER (security audit trail)
// ══════════════════════════════════════════════════════════
const auditLog = async (req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    if (req.user && [200, 201].includes(res.statusCode)) {
      const sensitiveRoutes = ['/transfers/', '/cards/', '/auth/change-pin', '/auth/2fa/'];
      const isSensitive = sensitiveRoutes.some(r => req.path.includes(r));
      if (isSensitive) {
        query(
          `INSERT INTO audit_logs (user_id, action, resource, details, ip_address, created_at)
           VALUES ($1, $2, $3, $4, $5, NOW())`,
          [req.user.id, `${req.method} ${req.path}`, 'api',
           JSON.stringify({ status: res.statusCode, ms: Date.now() - start }),
           req.ip]
        ).catch(() => {});
      }
    }
  });
  next();
};

module.exports = {
  authLimiter, otpLimiter, pinLimiter,
  transferLimiter, apiLimiter,
  securityHeaders, velocityCheck,
  checkPinLock, auditLog,
};
