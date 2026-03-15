/**
 * biometric.js — Biometric Auth Routes
 * Sendly · /api/v1/biometric
 *
 * Flow:
 *  1. POST /register   → user enables biometric, stores encrypted public key
 *  2. POST /challenge  → server issues a one-time challenge (nonce)
 *  3. POST /verify     → client signs challenge; server verifies → issues tokens
 *  4. DELETE /remove   → user disables biometric login
 *  5. GET  /status     → is biometric enabled for this device?
 *
 * On mobile the client uses the OS biometric API (FaceID / Fingerprint) to
 * sign the server challenge with a key pair stored in the device Secure Enclave.
 * The server stores only the PUBLIC key + device fingerprint — never the private key.
 */

const express  = require('express');
const crypto   = require('crypto');
const jwt      = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const router   = express.Router();

const { authenticate }            = require('../middleware/auth');
const { query, withTransaction }  = require('../config/database');
const { setCache, getCache, deleteCache } = require('../config/redis');
const { encryptData, decryptData }        = require('../utils/crypto');
const logger = require('../utils/logger');

// Token helpers (same as auth.js)
function signToken(userId, extra = {}) {
  return jwt.sign(
    { userId, jti: uuidv4(), ...extra },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '15m' }
  );
}
function signRefreshToken(userId) {
  return jwt.sign(
    { userId, jti: uuidv4(), type: 'refresh' },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '30d' }
  );
}

// ─────────────────────────────────────────────────────────
// GET /biometric/status
// Check if biometric is registered for a specific device
// ─────────────────────────────────────────────────────────
router.get('/status', authenticate, async (req, res) => {
  const deviceId = req.headers['x-device-id'];
  if (!deviceId) {
    return res.json({ success: true, data: { enabled: false, reason: 'No device ID' } });
  }

  try {
    const result = await query(
      `SELECT id, is_active, created_at FROM biometric_keys
       WHERE user_id = $1 AND device_id = $2 AND is_active = TRUE`,
      [req.user.id, deviceId]
    );

    res.json({
      success: true,
      data: {
        enabled:    result.rows.length > 0,
        deviceId,
        registeredAt: result.rows[0]?.created_at || null
      }
    });
  } catch (err) {
    logger.error('Biometric status error:', err);
    res.status(500).json({ success: false, error: 'Failed to check biometric status' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /biometric/register
// Register biometric public key for a device
// Body: { public_key, device_id, device_name, pin }
// User must verify their PIN to enable biometric
// ─────────────────────────────────────────────────────────
router.post('/register', authenticate, async (req, res) => {
  const { public_key, device_id, device_name, pin } = req.body;

  if (!public_key) return res.status(400).json({ success: false, error: 'Public key required' });
  if (!device_id)  return res.status(400).json({ success: false, error: 'Device ID required' });
  if (!pin)        return res.status(400).json({ success: false, error: 'PIN required to enable biometric' });

  try {
    // Verify PIN before allowing biometric registration
    const bcrypt = require('bcryptjs');
    const userRecord = await query('SELECT pin_hash FROM users WHERE id = $1', [req.user.id]);
    const pinValid = await bcrypt.compare(pin, userRecord.rows[0]?.pin_hash || '');
    if (!pinValid) {
      return res.status(401).json({ success: false, error: 'Incorrect PIN' });
    }

    // Validate public key format (PEM)
    if (!public_key.includes('PUBLIC KEY')) {
      return res.status(400).json({ success: false, error: 'Invalid public key format' });
    }

    // Deactivate any existing biometric key for this device
    await query(
      `UPDATE biometric_keys SET is_active = FALSE WHERE user_id = $1 AND device_id = $2`,
      [req.user.id, device_id]
    );

    // Store new key
    const keyId = uuidv4();
    await query(
      `INSERT INTO biometric_keys (id, user_id, device_id, device_name, public_key, is_active, created_at)
       VALUES ($1, $2, $3, $4, $5, TRUE, NOW())`,
      [keyId, req.user.id, device_id, device_name || 'Unknown Device', public_key]
    );

    // Mark biometric as enabled on user record
    await query(`UPDATE users SET biometric_enabled = TRUE WHERE id = $1`, [req.user.id]);

    logger.info(`Biometric registered: user=${req.user.sendly_id} device=${device_id}`);

    res.json({
      success: true,
      message: 'Biometric authentication enabled',
      data: { keyId, deviceId: device_id }
    });

  } catch (err) {
    logger.error('Biometric register error:', err);
    res.status(500).json({ success: false, error: 'Failed to register biometric' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /biometric/challenge
// Issue a one-time challenge for biometric sign-in
// Body: { phone, device_id }
// Does NOT require auth token — this is the pre-login step
// ─────────────────────────────────────────────────────────
router.post('/challenge', async (req, res) => {
  const { phone, device_id } = req.body;

  if (!phone || !device_id) {
    return res.status(400).json({ success: false, error: 'Phone and device_id required' });
  }

  const normalised = phone.replace(/\D/g, '').replace(/^0/, '234');

  try {
    // Look up user + biometric key
    const result = await query(
      `SELECT u.id, u.status, bk.id AS key_id, bk.public_key
       FROM users u
       JOIN biometric_keys bk ON bk.user_id = u.id
       WHERE u.phone = $1 AND bk.device_id = $2 AND bk.is_active = TRUE`,
      [normalised, device_id]
    );

    if (!result.rows[0]) {
      return res.status(404).json({
        success: false,
        error: 'Biometric not registered for this device',
        code: 'BIOMETRIC_NOT_FOUND'
      });
    }

    const { id: userId, status } = result.rows[0];

    if (status !== 'active') {
      return res.status(403).json({ success: false, error: `Account ${status}. Contact support.` });
    }

    // Generate cryptographically random challenge
    const challenge    = crypto.randomBytes(32).toString('hex');
    const challengeKey = `biometric_challenge:${userId}:${device_id}`;

    // Store challenge in Redis with 2-minute TTL
    await setCache(challengeKey, { challenge, keyId: result.rows[0].key_id }, 120);

    logger.info(`Biometric challenge issued: user=${userId} device=${device_id}`);

    res.json({
      success:   true,
      data: {
        challenge,
        userId,
        expiresIn: 120
      }
    });

  } catch (err) {
    logger.error('Biometric challenge error:', err);
    res.status(500).json({ success: false, error: 'Failed to generate challenge' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /biometric/verify
// Verify signed challenge → issue JWT tokens
// Body: { user_id, device_id, signature }
// ─────────────────────────────────────────────────────────
router.post('/verify', async (req, res) => {
  const { user_id, device_id, signature } = req.body;

  if (!user_id || !device_id || !signature) {
    return res.status(400).json({ success: false, error: 'user_id, device_id and signature required' });
  }

  try {
    const challengeKey = `biometric_challenge:${user_id}:${device_id}`;
    const stored       = await getCache(challengeKey);

    if (!stored) {
      return res.status(400).json({
        success: false,
        error: 'Challenge expired or not found. Please request a new challenge.',
        code: 'CHALLENGE_EXPIRED'
      });
    }

    // Fetch public key for this device
    const keyResult = await query(
      `SELECT bk.public_key, u.*, w.id AS wallet_id, w.balance, w.account_number
       FROM biometric_keys bk
       JOIN users u ON u.id = bk.user_id
       LEFT JOIN wallets w ON w.user_id = u.id
       WHERE bk.id = $1 AND bk.is_active = TRUE`,
      [stored.keyId]
    );

    if (!keyResult.rows[0]) {
      return res.status(401).json({ success: false, error: 'Biometric key not found' });
    }

    const { public_key, ...user } = keyResult.rows[0];

    // Verify ECDSA signature (P-256 / ES256)
    const verify  = crypto.createVerify('SHA256');
    verify.update(stored.challenge);
    const isValid = verify.verify(public_key, Buffer.from(signature, 'base64'));

    if (!isValid) {
      logger.warn(`Biometric signature invalid: user=${user_id} device=${device_id}`);
      return res.status(401).json({
        success: false,
        error: 'Biometric verification failed',
        code: 'SIGNATURE_INVALID'
      });
    }

    // Consume the challenge (one-time use)
    await deleteCache(challengeKey);

    // Update last login
    await query(
      `UPDATE users SET last_login_at = NOW(), last_login_ip = $2 WHERE id = $1`,
      [user.id, req.ip]
    );

    // Issue tokens
    const accessToken  = signToken(user.id, { biometric: true });
    const refreshToken = signRefreshToken(user.id);

    // Record session
    await query(
      `INSERT INTO user_sessions (user_id, device_id, access_jti, refresh_token, auth_method, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, 'biometric', $5, $6, NOW() + INTERVAL '30 days')`,
      [user.id, device_id,
       jwt.decode(accessToken).jti,
       refreshToken,
       req.ip,
       req.headers['user-agent'] || 'unknown']
    );

    logger.info(`Biometric sign-in success: user=${user.sendly_id}`);

    res.json({
      success: true,
      message: 'Biometric authentication successful',
      data: {
        user: {
          id:          user.id,
          sendlyId:    user.sendly_id,
          firstName:   user.first_name,
          lastName:    user.last_name,
          phone:       user.phone,
          kycTier:     user.kyc_tier,
          accountType: user.account_type,
          wallet: {
            accountNumber: user.account_number,
            balance:       user.balance / 100
          }
        },
        tokens: { accessToken, refreshToken }
      }
    });

  } catch (err) {
    logger.error('Biometric verify error:', err);
    res.status(500).json({ success: false, error: 'Biometric verification error' });
  }
});

// ─────────────────────────────────────────────────────────
// DELETE /biometric/remove
// Disable biometric for a specific device (or all devices)
// Body: { device_id?, pin }
// ─────────────────────────────────────────────────────────
router.delete('/remove', authenticate, async (req, res) => {
  const { device_id, pin } = req.body;
  if (!pin) return res.status(400).json({ success: false, error: 'PIN required' });

  try {
    const bcrypt = require('bcryptjs');
    const userRecord = await query('SELECT pin_hash FROM users WHERE id = $1', [req.user.id]);
    const pinValid   = await bcrypt.compare(pin, userRecord.rows[0]?.pin_hash || '');
    if (!pinValid) {
      return res.status(401).json({ success: false, error: 'Incorrect PIN' });
    }

    if (device_id) {
      // Remove specific device
      await query(
        `UPDATE biometric_keys SET is_active = FALSE WHERE user_id = $1 AND device_id = $2`,
        [req.user.id, device_id]
      );
    } else {
      // Remove ALL biometric keys
      await query(`UPDATE biometric_keys SET is_active = FALSE WHERE user_id = $1`, [req.user.id]);
      await query(`UPDATE users SET biometric_enabled = FALSE WHERE id = $1`, [req.user.id]);
    }

    logger.info(`Biometric removed: user=${req.user.sendly_id} device=${device_id || 'ALL'}`);
    res.json({ success: true, message: device_id ? 'Biometric removed for this device' : 'All biometric keys removed' });

  } catch (err) {
    logger.error('Biometric remove error:', err);
    res.status(500).json({ success: false, error: 'Failed to remove biometric' });
  }
});

module.exports = router;
