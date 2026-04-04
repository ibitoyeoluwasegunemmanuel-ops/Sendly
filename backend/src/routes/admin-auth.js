/**
 * admin-auth.js — Admin Authentication Routes
 * Sendly · /api/v1/admin-auth
 *
 * Separate from user auth — admin staff login with email + password + TOTP
 *
 * POST /admin-auth/login       → email + password → temp token (if 2FA) or full token
 * POST /admin-auth/verify-2fa  → submit TOTP code → full admin token
 * POST /admin-auth/refresh     → refresh admin access token
 * POST /admin-auth/logout      → blacklist token
 * GET  /admin-auth/me          → current admin info
 * POST /admin-auth/change-password → change own password
 */

const express  = require('express');
const bcrypt   = require('bcryptjs');
const jwt      = require('jsonwebtoken');
const speakeasy = require('speakeasy');
const { v4: uuidv4 } = require('uuid');
const router   = express.Router();

const { query }                     = require('../config/database');
const { blacklistToken, incrementCounter } = require('../config/redis');
const { decryptData }                = require('../utils/crypto');
const { authenticateAdmin }          = require('../middleware/auth');
const logger = require('../utils/logger');

// ── Token helpers ──
function signAdminToken(adminId, role, extra = {}) {
  return jwt.sign(
    { adminId, role, isAdmin: true, jti: uuidv4(), ...extra },
    process.env.JWT_SECRET,
    { expiresIn: process.env.ADMIN_TOKEN_EXPIRES || '8h' }  // Admin sessions expire in 8h
  );
}

function signAdminRefreshToken(adminId) {
  return jwt.sign(
    { adminId, isAdmin: true, type: 'admin_refresh', jti: uuidv4() },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: '24h' }  // Admin refresh tokens expire daily
  );
}

function signAdminTempToken(adminId) {
  return jwt.sign(
    { adminId, isAdmin: true, type: 'admin_temp_2fa', jti: uuidv4() },
    process.env.JWT_SECRET,
    { expiresIn: '5m' }
  );
}

// ─────────────────────────────────────────────────────────
// POST /admin-auth/login
// Email + password login for admin staff
// Returns: full token (if no 2FA) OR temp token (if 2FA enabled)
// ─────────────────────────────────────────────────────────
router.post('/login', async (req, res) => {
  const { email, password, totp_code } = req.body;

  if (!email || !password) {
    return res.status(400).json({ success: false, error: 'Email and password required' });
  }

  // Rate limit: 10 attempts per IP per 15 minutes
  const rateLimitKey = `admin_login:${req.ip}`;
  const attempts = await incrementCounter(rateLimitKey, 900);
  if (attempts > 10) {
    return res.status(429).json({
      success: false,
      error: 'Too many login attempts. Try again in 15 minutes.'
    });
  }

  try {
    const result = await query(
      `SELECT * FROM admin_staff WHERE email = $1 AND is_active = TRUE`,
      [email.toLowerCase().trim()]
    );

    const admin = result.rows[0];

    // Intentionally vague error to prevent user enumeration
    if (!admin) {
      return res.status(401).json({ success: false, error: 'Invalid email or password' });
    }

    const passwordValid = await bcrypt.compare(password, admin.password_hash);
    if (!passwordValid) {
      // Log failed attempt
      await query(
        `INSERT INTO audit_logs (admin_id, action, details, ip_address, created_at)
         VALUES ($1, 'admin_login_failed', '{"reason":"wrong_password"}'::jsonb, $2, NOW())`,
        [admin.id, req.ip]
      );
      return res.status(401).json({ success: false, error: 'Invalid email or password' });
    }

    // Check if 2FA is required for this admin
    if (admin.totp_secret) {
      if (!totp_code) {
        // Return temp token — frontend will show TOTP prompt
        const tempToken = signAdminTempToken(admin.id);
        return res.json({
          success: true,
          requires2FA: true,
          tempToken,
          data: {
            name:  admin.name,
            role:  admin.role,
            email: admin.email
          }
        });
      }

      // Verify TOTP inline if provided
      const secret = decryptData(admin.totp_secret);
      const totpValid = speakeasy.totp.verify({
        secret,
        encoding: 'base32',
        token:    totp_code,
        window:   1
      });

      if (!totpValid) {
        return res.status(401).json({ success: false, error: 'Invalid authenticator code' });
      }
    }

    // Update last login
    await query(
      `UPDATE admin_staff SET last_login_at = NOW(), last_login_ip = $2 WHERE id = $1`,
      [admin.id, req.ip]
    );

    const accessToken  = signAdminToken(admin.id, admin.role);
    const refreshToken = signAdminRefreshToken(admin.id);

    // Audit log
    await query(
      `INSERT INTO audit_logs (admin_id, action, details, ip_address, created_at)
       VALUES ($1, 'admin_login_success', $2::jsonb, $3, NOW())`,
      [admin.id, JSON.stringify({ role: admin.role, ua: req.headers['user-agent']?.slice(0, 100) }), req.ip]
    );

    logger.info(`Admin login: ${admin.email} (${admin.role}) from ${req.ip}`);

    res.json({
      success: true,
      data: {
        admin: {
          id:          admin.id,
          name:        admin.name,
          email:       admin.email,
          role:        admin.role,
          permissions: admin.permissions || {},
          lastLoginAt: admin.last_login_at
        },
        tokens: { accessToken, refreshToken }
      }
    });

  } catch (err) {
    logger.error('Admin login error:', err);
    res.status(500).json({ success: false, error: 'Login failed' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /admin-auth/verify-2fa
// Submit TOTP after receiving temp_token
// Body: { temp_token, totp_code }
// ─────────────────────────────────────────────────────────
router.post('/verify-2fa', async (req, res) => {
  const { temp_token, totp_code } = req.body;

  if (!temp_token || !totp_code) {
    return res.status(400).json({ success: false, error: 'temp_token and totp_code required' });
  }

  try {
    let decoded;
    try {
      decoded = jwt.verify(temp_token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ success: false, error: 'Session expired. Please log in again.' });
    }

    if (decoded.type !== 'admin_temp_2fa') {
      return res.status(401).json({ success: false, error: 'Invalid token' });
    }

    const result = await query(
      `SELECT * FROM admin_staff WHERE id = $1 AND is_active = TRUE`,
      [decoded.adminId]
    );
    const admin = result.rows[0];
    if (!admin) return res.status(401).json({ success: false, error: 'Admin not found' });

    if (!admin.totp_secret) {
      return res.status(400).json({ success: false, error: '2FA not configured for this account' });
    }

    const secret   = decryptData(admin.totp_secret);
    const totpValid = speakeasy.totp.verify({ secret, encoding: 'base32', token: totp_code, window: 1 });

    if (!totpValid) {
      return res.status(401).json({ success: false, error: 'Invalid authenticator code' });
    }

    await query(`UPDATE admin_staff SET last_login_at = NOW() WHERE id = $1`, [admin.id]);

    const accessToken  = signAdminToken(admin.id, admin.role);
    const refreshToken = signAdminRefreshToken(admin.id);

    logger.info(`Admin 2FA verified: ${admin.email}`);

    res.json({
      success: true,
      data: {
        admin: {
          id:          admin.id,
          name:        admin.name,
          email:       admin.email,
          role:        admin.role,
          permissions: admin.permissions || {}
        },
        tokens: { accessToken, refreshToken }
      }
    });

  } catch (err) {
    logger.error('Admin 2FA verify error:', err);
    res.status(500).json({ success: false, error: '2FA verification failed' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /admin-auth/refresh
// ─────────────────────────────────────────────────────────
router.post('/refresh', async (req, res) => {
  const { refresh_token } = req.body;
  if (!refresh_token) return res.status(400).json({ success: false, error: 'Refresh token required' });

  try {
    const decoded = jwt.verify(refresh_token, process.env.JWT_REFRESH_SECRET);

    if (decoded.type !== 'admin_refresh' || !decoded.isAdmin) {
      return res.status(401).json({ success: false, error: 'Invalid refresh token' });
    }

    const result = await query(
      `SELECT id, role FROM admin_staff WHERE id = $1 AND is_active = TRUE`,
      [decoded.adminId]
    );
    if (!result.rows[0]) return res.status(401).json({ success: false, error: 'Admin not found' });

    const accessToken = signAdminToken(decoded.adminId, result.rows[0].role);
    res.json({ success: true, data: { accessToken } });

  } catch {
    res.status(401).json({ success: false, error: 'Invalid or expired refresh token' });
  }
});

// ─────────────────────────────────────────────────────────
// GET /admin-auth/me
// ─────────────────────────────────────────────────────────
router.get('/me', authenticateAdmin, async (req, res) => {
  const a = req.admin;
  res.json({
    success: true,
    data: {
      id:          a.id,
      name:        a.name,
      email:       a.email,
      role:        a.role,
      permissions: a.permissions || {},
      twoFaEnabled: !!a.totp_secret,
      lastLoginAt: a.last_login_at,
      lastLoginIp: a.last_login_ip
    }
  });
});

// ─────────────────────────────────────────────────────────
// POST /admin-auth/logout
// ─────────────────────────────────────────────────────────
router.post('/logout', authenticateAdmin, async (req, res) => {
  try {
    const token   = req.headers.authorization.split(' ')[1];
    const decoded = jwt.decode(token);
    const ttl     = decoded.exp - Math.floor(Date.now() / 1000);
    if (ttl > 0) await blacklistToken(decoded.jti, ttl);

    await query(
      `INSERT INTO audit_logs (admin_id, action, ip_address, created_at)
       VALUES ($1, 'admin_logout', $2, NOW())`,
      [req.admin.id, req.ip]
    );

    res.json({ success: true, message: 'Logged out' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Logout failed' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /admin-auth/change-password
// Body: { current_password, new_password }
// ─────────────────────────────────────────────────────────
router.post('/change-password', authenticateAdmin, async (req, res) => {
  const { current_password, new_password } = req.body;

  if (!current_password || !new_password) {
    return res.status(400).json({ success: false, error: 'Current and new password required' });
  }
  if (new_password.length < 12) {
    return res.status(400).json({ success: false, error: 'Password must be at least 12 characters' });
  }

  try {
    const result = await query(
      `SELECT password_hash FROM admin_staff WHERE id = $1`, [req.admin.id]
    );
    const valid = await bcrypt.compare(current_password, result.rows[0].password_hash);
    if (!valid) return res.status(401).json({ success: false, error: 'Current password incorrect' });

    const newHash = await bcrypt.hash(new_password, 14); // Higher cost for admin
    await query(`UPDATE admin_staff SET password_hash = $1 WHERE id = $2`, [newHash, req.admin.id]);

    await query(
      `INSERT INTO audit_logs (admin_id, action, ip_address, created_at)
       VALUES ($1, 'admin_password_changed', $2, NOW())`,
      [req.admin.id, req.ip]
    );

    logger.warn(`Admin password changed: ${req.admin.email}`);
    res.json({ success: true, message: 'Password updated. Please log in again.' });

  } catch (err) {
    res.status(500).json({ success: false, error: 'Password change failed' });
  }
});

module.exports = router;
