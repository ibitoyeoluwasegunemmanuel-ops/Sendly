// ── AUTH MIDDLEWARE ──
const jwt     = require('jsonwebtoken');
const bcrypt  = require('bcryptjs');
const { query } = require('../config/database');
const { isTokenBlacklisted, trackPinAttempt, resetPinAttempts } = require('../config/redis');
const logger  = require('../utils/logger');

// Verify JWT access token
async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Authorization token required' });
    }

    const token = authHeader.split(' ')[1];
    let decoded;

    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({ success: false, error: 'Token expired', code: 'TOKEN_EXPIRED' });
      }
      return res.status(401).json({ success: false, error: 'Invalid token' });
    }

    // Check blacklist (logout/revoke)
    if (await isTokenBlacklisted(decoded.jti)) {
      return res.status(401).json({ success: false, error: 'Token has been revoked' });
    }

    // Fetch user
    const result = await query(
      `SELECT u.*, w.id AS wallet_id, w.balance, w.is_frozen AS wallet_frozen
       FROM users u
       LEFT JOIN wallets w ON w.user_id = u.id
       WHERE u.id = $1`,
      [decoded.userId]
    );

    if (!result.rows[0]) {
      return res.status(401).json({ success: false, error: 'User not found' });
    }

    const user = result.rows[0];

    if (user.status === 'deactivated') {
      return res.status(401).json({ success: false, error: 'Account has been deactivated' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({ success: false, error: 'Account suspended. Contact support.' });
    }

    req.user = user;
    req.deviceId = req.headers['x-device-id'];
    next();

  } catch (err) {
    logger.error('Auth middleware error:', err);
    res.status(500).json({ success: false, error: 'Authentication error' });
  }
}

// PIN verification middleware (for sensitive actions: transfers, card ops)
async function verifyPIN(req, res, next) {
  try {
    const { pin } = req.body;
    if (!pin || pin.length !== 4 || !/^\d{4}$/.test(pin)) {
      return res.status(400).json({ success: false, error: 'Invalid PIN format' });
    }

    const userId = req.user.id;

    // Check lockout
    const attempts = await trackPinAttempt(userId);
    if (attempts > 5) {
      return res.status(429).json({
        success: false,
        error: 'PIN locked due to too many failed attempts. Try again in 30 minutes.',
        code: 'PIN_LOCKED'
      });
    }

    const result = await query('SELECT pin_hash FROM users WHERE id = $1', [userId]);
    const isValid = await bcrypt.compare(pin, result.rows[0].pin_hash);

    if (!isValid) {
      const remaining = 5 - attempts;
      return res.status(401).json({
        success: false,
        error: `Incorrect PIN. ${remaining} attempts remaining.`,
        attemptsRemaining: remaining
      });
    }

    // Reset attempts on success
    await resetPinAttempts(userId);
    next();

  } catch (err) {
    logger.error('PIN verify error:', err);
    res.status(500).json({ success: false, error: 'PIN verification error' });
  }
}

// Require KYC tier
function requireKYCTier(tier) {
  return (req, res, next) => {
    const userTier = parseInt(req.user.kyc_tier);
    if (userTier < tier) {
      return res.status(403).json({
        success: false,
        error: `This action requires Tier ${tier} verification`,
        code: 'UPGRADE_REQUIRED',
        currentTier: userTier,
        requiredTier: tier
      });
    }
    next();
  };
}

// Admin auth
async function authenticateAdmin(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, error: 'Admin token required' });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    if (!decoded.isAdmin) {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }

    const result = await query(
      'SELECT * FROM admin_staff WHERE id = $1 AND is_active = TRUE',
      [decoded.adminId]
    );

    if (!result.rows[0]) {
      return res.status(401).json({ success: false, error: 'Admin not found or inactive' });
    }

    req.admin = result.rows[0];
    next();

  } catch (err) {
    res.status(401).json({ success: false, error: 'Invalid admin token' });
  }
}

// Check admin permission
function requirePermission(permission) {
  return (req, res, next) => {
    const perms = req.admin.permissions || {};
    if (req.admin.role === 'ceo' || perms[permission]) return next();
    return res.status(403).json({
      success: false,
      error: `You don't have permission: ${permission}`
    });
  };
}

module.exports = {
  authenticate,
  verifyPIN,
  requireKYCTier,
  authenticateAdmin,
  requirePermission
};
