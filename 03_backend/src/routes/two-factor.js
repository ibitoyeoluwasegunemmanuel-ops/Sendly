/**
 * two-factor.js — TOTP Two-Factor Authentication Routes
 * Sendly · /api/v1/2fa
 *
 * Uses TOTP (Time-based One-Time Password) — compatible with:
 *   Google Authenticator, Authy, Microsoft Authenticator, 1Password
 *
 * Flow (enable):
 *  1. POST /setup      → generate secret + QR code URI
 *  2. POST /enable     → user scans QR, enters first code → activate
 *
 * Flow (login with 2FA):
 *  - Standard signin returns { requires2FA: true, tempToken }
 *  - POST /verify-login → user submits TOTP code + tempToken → full tokens
 *
 * Flow (disable):
 *  - POST /disable → PIN + TOTP code → turns off 2FA + invalidates backup codes
 *
 * Recovery:
 *  - POST /recovery → use one of 10 backup codes (single-use)
 *  - GET /backup-codes → view remaining backup codes
 *  - POST /regenerate-backup → generate fresh backup codes (invalidates old)
 */

const express   = require('express');
const speakeasy = require('speakeasy');
const qrcode    = require('qrcode');
const crypto    = require('crypto');
const jwt       = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const router    = express.Router();

const { authenticate }            = require('../middleware/auth');
const { query, withTransaction }  = require('../config/database');
const { setCache, getCache, deleteCache, blacklistToken } = require('../config/redis');
const { encryptData, decryptData, hashData } = require('../utils/crypto');
const emailService = require('../services/email');
const logger    = require('../utils/logger');

const APP_NAME  = 'Sendly';
const ISSUER    = 'sendly.ng';

// ── Temp token for partial login (pre-2FA) ──
function signTempToken(userId) {
  return jwt.sign(
    { userId, jti: uuidv4(), type: 'temp_2fa' },
    process.env.JWT_SECRET,
    { expiresIn: '5m' }
  );
}

// ── Full tokens ──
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

// ── Generate 10 backup codes ──
function generateBackupCodes() {
  return Array.from({ length: 10 }, () =>
    crypto.randomBytes(4).toString('hex').toUpperCase()
      .replace(/(.{4})/, '$1-')
  );
}

// ─────────────────────────────────────────────────────────
// GET /2fa/status
// ─────────────────────────────────────────────────────────
router.get('/status', authenticate, async (req, res) => {
  const result = await query(
    `SELECT two_fa_enabled,
            (SELECT COUNT(*) FROM totp_backup_codes WHERE user_id = $1 AND used_at IS NULL) AS backup_codes_remaining
     FROM users WHERE id = $1`,
    [req.user.id]
  );
  res.json({
    success: true,
    data: {
      enabled:              result.rows[0].two_fa_enabled,
      backupCodesRemaining: parseInt(result.rows[0].backup_codes_remaining)
    }
  });
});

// ─────────────────────────────────────────────────────────
// POST /2fa/setup
// Generate TOTP secret + QR code URI (does NOT activate yet)
// Requires PIN confirmation
// ─────────────────────────────────────────────────────────
router.post('/setup', authenticate, async (req, res) => {
  const { pin } = req.body;
  if (!pin) return res.status(400).json({ success: false, error: 'PIN required' });

  try {
    // Verify PIN
    const bcrypt = require('bcryptjs');
    const user   = await query('SELECT pin_hash, two_fa_enabled, phone, email FROM users WHERE id = $1', [req.user.id]);
    const pinOk  = await bcrypt.compare(pin, user.rows[0].pin_hash || '');
    if (!pinOk) return res.status(401).json({ success: false, error: 'Incorrect PIN' });

    if (user.rows[0].two_fa_enabled) {
      return res.status(400).json({ success: false, error: '2FA is already enabled. Disable it first.' });
    }

    // Generate TOTP secret
    const secret = speakeasy.generateSecret({
      name:   `${APP_NAME} (${user.rows[0].phone || user.rows[0].email})`,
      issuer: ISSUER,
      length: 32
    });

    // Store pending secret in Redis (expires in 10 min — not active until confirmed)
    await setCache(`totp_setup:${req.user.id}`, { base32: secret.base32 }, 600);

    // Generate QR code as data URL
    const qrDataUrl = await qrcode.toDataURL(secret.otpauth_url);

    res.json({
      success: true,
      data: {
        secret:      secret.base32,   // show as backup for manual entry
        otpauthUrl:  secret.otpauth_url,
        qrCode:      qrDataUrl,       // base64 PNG to render as <img>
        instructions: [
          '1. Open Google Authenticator, Authy, or any TOTP app',
          '2. Scan the QR code or enter the secret manually',
          '3. Enter the 6-digit code below to confirm setup'
        ]
      }
    });

  } catch (err) {
    logger.error('2FA setup error:', err);
    res.status(500).json({ success: false, error: 'Failed to setup 2FA' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /2fa/enable
// Confirm TOTP setup by verifying first code
// Body: { totp_code }
// ─────────────────────────────────────────────────────────
router.post('/enable', authenticate, async (req, res) => {
  const { totp_code } = req.body;
  if (!totp_code || !/^\d{6}$/.test(totp_code)) {
    return res.status(400).json({ success: false, error: 'Valid 6-digit TOTP code required' });
  }

  try {
    const pending = await getCache(`totp_setup:${req.user.id}`);
    if (!pending) {
      return res.status(400).json({
        success: false,
        error: 'Setup session expired. Please restart 2FA setup.',
        code: 'SETUP_EXPIRED'
      });
    }

    // Verify the code
    const valid = speakeasy.totp.verify({
      secret:   pending.base32,
      encoding: 'base32',
      token:    totp_code,
      window:   1 // ±30 second tolerance
    });

    if (!valid) {
      return res.status(400).json({ success: false, error: 'Invalid code. Check your authenticator app and try again.' });
    }

    // Generate backup codes
    const backupCodes = generateBackupCodes();

    await withTransaction(async (client) => {
      // Encrypt and store TOTP secret
      const secretEncrypted = encryptData(pending.base32);
      await client.query(
        `UPDATE users SET totp_secret = $1, two_fa_enabled = TRUE WHERE id = $2`,
        [secretEncrypted, req.user.id]
      );

      // Store hashed backup codes
      const insertCodes = backupCodes.map(code =>
        client.query(
          `INSERT INTO totp_backup_codes (user_id, code_hash) VALUES ($1, $2)`,
          [req.user.id, hashData(code.replace('-', ''))]
        )
      );
      await Promise.all(insertCodes);
    });

    // Consume setup session
    await deleteCache(`totp_setup:${req.user.id}`);

    // Security notification
    await emailService.sendSecurityAlert?.(req.user, '2FA enabled', req.ip);

    logger.info(`2FA enabled: user=${req.user.sendly_id}`);

    res.json({
      success: true,
      message: '2FA successfully enabled',
      data: {
        backupCodes,   // Show ONCE — user must save these
        warning: 'Save these backup codes in a safe place. Each can only be used once. You cannot see them again.'
      }
    });

  } catch (err) {
    logger.error('2FA enable error:', err);
    res.status(500).json({ success: false, error: 'Failed to enable 2FA' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /2fa/verify-login
// Called after /auth/signin when requires2FA = true
// Body: { temp_token, totp_code }
// ─────────────────────────────────────────────────────────
router.post('/verify-login', async (req, res) => {
  const { temp_token, totp_code } = req.body;

  if (!temp_token) return res.status(400).json({ success: false, error: 'Temp token required' });
  if (!totp_code)  return res.status(400).json({ success: false, error: 'TOTP code required' });

  try {
    // Validate temp token
    let decoded;
    try {
      decoded = jwt.verify(temp_token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ success: false, error: 'Temp token invalid or expired', code: 'TEMP_TOKEN_EXPIRED' });
    }

    if (decoded.type !== 'temp_2fa') {
      return res.status(401).json({ success: false, error: 'Invalid token type' });
    }

    // Fetch user + secret
    const result = await query(
      `SELECT u.*, w.id AS wallet_id, w.balance, w.account_number
       FROM users u LEFT JOIN wallets w ON w.user_id = u.id WHERE u.id = $1`,
      [decoded.userId]
    );
    const user = result.rows[0];
    if (!user) return res.status(401).json({ success: false, error: 'User not found' });

    // Decrypt TOTP secret
    const secret = decryptData(user.totp_secret);

    // Verify code
    const valid = speakeasy.totp.verify({
      secret,
      encoding: 'base32',
      token:    totp_code.replace(/\s/g, ''),
      window:   1
    });

    if (!valid) {
      return res.status(401).json({
        success: false,
        error: 'Invalid authentication code',
        code: 'TOTP_INVALID'
      });
    }

    // Issue full tokens
    const accessToken  = signToken(user.id, { twoFa: true });
    const refreshToken = signRefreshToken(user.id);

    // Record session
    await query(
      `INSERT INTO user_sessions (user_id, device_id, access_jti, refresh_token, auth_method, ip_address, user_agent, expires_at)
       VALUES ($1, $2, $3, $4, '2fa', $5, $6, NOW() + INTERVAL '30 days')
       ON CONFLICT DO NOTHING`,
      [user.id,
       req.headers['x-device-id'] || 'unknown',
       jwt.decode(accessToken).jti,
       refreshToken,
       req.ip,
       req.headers['user-agent'] || 'unknown']
    );

    logger.info(`2FA login success: user=${user.sendly_id}`);

    res.json({
      success: true,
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
    logger.error('2FA verify-login error:', err);
    res.status(500).json({ success: false, error: '2FA verification failed' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /2fa/recovery
// Use a backup code to sign in when authenticator is unavailable
// Body: { temp_token, backup_code }
// ─────────────────────────────────────────────────────────
router.post('/recovery', async (req, res) => {
  const { temp_token, backup_code } = req.body;

  if (!temp_token)   return res.status(400).json({ success: false, error: 'Temp token required' });
  if (!backup_code)  return res.status(400).json({ success: false, error: 'Backup code required' });

  try {
    let decoded;
    try {
      decoded = jwt.verify(temp_token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ success: false, error: 'Temp token invalid or expired' });
    }

    const normalised = backup_code.toUpperCase().replace(/[^A-F0-9]/g, '');
    const codeHash   = hashData(normalised);

    const codeRecord = await query(
      `SELECT id FROM totp_backup_codes
       WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL`,
      [decoded.userId, codeHash]
    );

    if (!codeRecord.rows[0]) {
      return res.status(401).json({
        success: false,
        error: 'Invalid or already used backup code',
        code: 'BACKUP_CODE_INVALID'
      });
    }

    // Mark code as used
    await query(
      `UPDATE totp_backup_codes SET used_at = NOW() WHERE id = $1`,
      [codeRecord.rows[0].id]
    );

    const result = await query(
      `SELECT u.*, w.id AS wallet_id, w.balance, w.account_number
       FROM users u LEFT JOIN wallets w ON w.user_id = u.id WHERE u.id = $1`,
      [decoded.userId]
    );
    const user = result.rows[0];

    const accessToken  = signToken(user.id, { recovery: true });
    const refreshToken = signRefreshToken(user.id);

    // Check remaining backup codes
    const remaining = await query(
      `SELECT COUNT(*) FROM totp_backup_codes WHERE user_id = $1 AND used_at IS NULL`,
      [user.id]
    );
    const remainingCount = parseInt(remaining.rows[0].count);

    logger.warn(`2FA recovery code used: user=${user.sendly_id} remaining=${remainingCount}`);

    res.json({
      success: true,
      data: {
        tokens: { accessToken, refreshToken },
        warning: remainingCount < 3
          ? `⚠️ Only ${remainingCount} backup codes remaining. Regenerate them in Security Settings.`
          : null
      }
    });

  } catch (err) {
    logger.error('2FA recovery error:', err);
    res.status(500).json({ success: false, error: 'Recovery failed' });
  }
});

// ─────────────────────────────────────────────────────────
// GET /2fa/backup-codes
// View remaining (masked) backup codes
// ─────────────────────────────────────────────────────────
router.get('/backup-codes', authenticate, async (req, res) => {
  const result = await query(
    `SELECT COUNT(*) AS total,
            COUNT(CASE WHEN used_at IS NULL THEN 1 END) AS remaining
     FROM totp_backup_codes WHERE user_id = $1`,
    [req.user.id]
  );
  res.json({
    success: true,
    data: {
      total:     parseInt(result.rows[0].total),
      remaining: parseInt(result.rows[0].remaining),
      note:      'Backup codes are only shown once when generated. Store them securely.'
    }
  });
});

// ─────────────────────────────────────────────────────────
// POST /2fa/regenerate-backup
// Generate new set of backup codes (invalidates old ones)
// Body: { pin, totp_code }
// ─────────────────────────────────────────────────────────
router.post('/regenerate-backup', authenticate, async (req, res) => {
  const { pin, totp_code } = req.body;
  if (!pin || !totp_code) {
    return res.status(400).json({ success: false, error: 'PIN and TOTP code required' });
  }

  try {
    const bcrypt = require('bcryptjs');
    const user   = await query('SELECT pin_hash, totp_secret, two_fa_enabled FROM users WHERE id = $1', [req.user.id]);

    if (!user.rows[0].two_fa_enabled) {
      return res.status(400).json({ success: false, error: '2FA is not enabled' });
    }

    // Verify PIN
    const pinOk = await bcrypt.compare(pin, user.rows[0].pin_hash);
    if (!pinOk) return res.status(401).json({ success: false, error: 'Incorrect PIN' });

    // Verify TOTP
    const secret = decryptData(user.rows[0].totp_secret);
    const totpOk = speakeasy.totp.verify({ secret, encoding: 'base32', token: totp_code, window: 1 });
    if (!totpOk) return res.status(401).json({ success: false, error: 'Invalid TOTP code' });

    const newCodes = generateBackupCodes();

    await withTransaction(async (client) => {
      // Delete old codes
      await client.query(`DELETE FROM totp_backup_codes WHERE user_id = $1`, [req.user.id]);
      // Insert new ones
      await Promise.all(newCodes.map(code =>
        client.query(
          `INSERT INTO totp_backup_codes (user_id, code_hash) VALUES ($1, $2)`,
          [req.user.id, hashData(code.replace('-', ''))]
        )
      ));
    });

    logger.info(`2FA backup codes regenerated: user=${req.user.sendly_id}`);

    res.json({
      success: true,
      message: 'New backup codes generated',
      data: {
        backupCodes: newCodes,
        warning: 'Your old backup codes are now invalid. Save these new codes securely.'
      }
    });

  } catch (err) {
    logger.error('Regenerate backup codes error:', err);
    res.status(500).json({ success: false, error: 'Failed to regenerate backup codes' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /2fa/disable
// Turn off 2FA entirely
// Body: { pin, totp_code }
// ─────────────────────────────────────────────────────────
router.post('/disable', authenticate, async (req, res) => {
  const { pin, totp_code } = req.body;
  if (!pin || !totp_code) {
    return res.status(400).json({ success: false, error: 'PIN and current TOTP code required to disable 2FA' });
  }

  try {
    const bcrypt = require('bcryptjs');
    const user   = await query('SELECT pin_hash, totp_secret, two_fa_enabled FROM users WHERE id = $1', [req.user.id]);

    if (!user.rows[0].two_fa_enabled) {
      return res.status(400).json({ success: false, error: '2FA is not enabled' });
    }

    const pinOk = await bcrypt.compare(pin, user.rows[0].pin_hash);
    if (!pinOk) return res.status(401).json({ success: false, error: 'Incorrect PIN' });

    const secret = decryptData(user.rows[0].totp_secret);
    const totpOk = speakeasy.totp.verify({ secret, encoding: 'base32', token: totp_code, window: 1 });
    if (!totpOk) return res.status(401).json({ success: false, error: 'Invalid TOTP code' });

    await withTransaction(async (client) => {
      await client.query(
        `UPDATE users SET two_fa_enabled = FALSE, totp_secret = NULL WHERE id = $1`,
        [req.user.id]
      );
      await client.query(`DELETE FROM totp_backup_codes WHERE user_id = $1`, [req.user.id]);
    });

    await emailService.sendSecurityAlert?.(req.user, '2FA disabled', req.ip);
    logger.warn(`2FA disabled: user=${req.user.sendly_id} ip=${req.ip}`);

    res.json({ success: true, message: '2FA has been disabled. Your account is now less secure.' });

  } catch (err) {
    logger.error('2FA disable error:', err);
    res.status(500).json({ success: false, error: 'Failed to disable 2FA' });
  }
});

module.exports = router;
