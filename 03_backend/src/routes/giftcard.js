/**
 * giftcard.js — Express Router
 * Sendly Gift Card Trading Routes
 * Base path: /api/v1/giftcards
 */

const express  = require('express');
const multer   = require('multer');
const path     = require('path');
const crypto   = require('crypto');
const router   = express.Router();

const gc = require('../services/giftcard.service');
const { authenticateUser }   = require('../middleware/auth');
const { authenticateAdmin, requirePermission } = require('../middleware/adminAuth');
const { uploadToStorage }    = require('../services/storage.service'); // S3/GCS
const { rateLimit }          = require('express-rate-limit');

// ─────────────────────────────────────────────────────────
// RATE LIMITING
// ─────────────────────────────────────────────────────────
const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 min
  max: 10,
  message: { success: false, error: 'Too many verification attempts. Please wait 15 minutes.' },
  keyGenerator: (req) => req.user?.id || req.ip,
});

const tradeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hr
  max: 5,
  message: { success: false, error: 'Too many trade attempts. Please try again later.' },
  keyGenerator: (req) => req.user?.id || req.ip,
});

// ─────────────────────────────────────────────────────────
// FILE UPLOAD (card images)
// ─────────────────────────────────────────────────────────
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
    if (!allowed.includes(file.mimetype)) {
      return cb(new Error('Only JPEG, PNG, WEBP and HEIC images are accepted'));
    }
    cb(null, true);
  },
});

// ─────────────────────────────────────────────────────────
// USER ROUTES  (all require authenticateUser)
// ─────────────────────────────────────────────────────────

/**
 * GET /api/v1/giftcards/cards
 * Returns list of supported gift card types
 */
router.get('/cards', authenticateUser, async (req, res) => {
  try {
    const result = await gc.getSupportedCards();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/giftcards/rates?card_type=amazon-us&currency=USD
 * Returns live exchange rate for a specific card+currency
 */
router.get('/rates', authenticateUser, async (req, res) => {
  try {
    const { card_type, currency } = req.query;
    if (!card_type || !currency) {
      return res.status(400).json({ success: false, error: 'card_type and currency are required' });
    }
    const result = await gc.getLiveRates(card_type, currency);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/giftcards/rates/all
 * Returns rates for all supported cards (for rates tab)
 */
router.get('/rates/all', authenticateUser, async (req, res) => {
  try {
    const { cards } = await gc.getSupportedCards();
    const rates = await Promise.allSettled(
      cards.flatMap(card =>
        card.currencies.map(currency => gc.getLiveRates(card.id, currency))
      )
    );
    const rateMap = {};
    rates.forEach(r => {
      if (r.status === 'fulfilled' && r.value.success) {
        const { cardType, currency, sendlyRate, baseRate } = r.value;
        if (!rateMap[cardType]) rateMap[cardType] = {};
        rateMap[cardType][currency] = { sendlyRate, baseRate };
      }
    });
    res.json({ success: true, rates: rateMap });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/giftcards/eligibility
 * Checks whether current user can access gift card trading
 */
router.get('/eligibility', authenticateUser, async (req, res) => {
  try {
    const result = await gc.checkUserEligibility(req.user.id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/giftcards/verify
 * Step 2: Upload card image + call provider verification
 * Body (multipart/form-data):
 *   card_type, card_amount, currency, card_code (optional)
 *   card_image (file)
 */
router.post('/verify', authenticateUser, verifyLimiter, upload.single('card_image'), async (req, res) => {
  try {
    const { card_type, card_amount, currency, card_code, device_fingerprint } = req.body;

    if (!card_type || !card_amount || !currency) {
      return res.status(400).json({ success: false, error: 'card_type, card_amount and currency are required' });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Card image is required' });
    }

    // Upload image to secure storage
    const imageHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    const imageKey  = `gc-images/${req.user.id}/${Date.now()}-${imageHash.slice(0,8)}.${req.file.mimetype.split('/')[1]}`;
    const imageUrl  = await uploadToStorage(req.file.buffer, imageKey, req.file.mimetype);

    const imageMetadata = {
      originalName: req.file.originalname,
      size:         req.file.size,
      mimeType:     req.file.mimetype,
      sha256:       imageHash,
      uploadedAt:   new Date().toISOString(),
      ipAddress:    req.ip,
    };

    const result = await gc.verifyCard({
      userId:            req.user.id,
      cardType:          card_type,
      cardAmount:        parseFloat(card_amount),
      currency,
      imageUrl,
      cardCode:          card_code || null,
      deviceFingerprint: device_fingerprint || req.headers['x-device-fingerprint'] || null,
      ipAddress:         req.ip,
      imageMetadata,
    });

    res.json(result);
  } catch (err) {
    console.error('[GC] verify error:', err.message);
    res.status(500).json({ success: false, error: 'Verification failed. Please try again.' });
  }
});

/**
 * POST /api/v1/giftcards/trade
 * Step 3: Create pending trade record (after user confirms)
 * Body: { card_type, card_amount, currency, rate, payout_amount_kobo, risk_score,
 *         provider_verification_id, requires_manual_review, device_fingerprint }
 */
router.post('/trade', authenticateUser, tradeLimiter, async (req, res) => {
  try {
    const {
      card_type, card_amount, currency, rate, payout_amount_kobo,
      risk_score, provider_verification_id, requires_manual_review,
      image_metadata, device_fingerprint,
    } = req.body;

    // Re-verify limits server-side (never trust client)
    const limitCheck = await gc.checkTradingLimits(req.user.id, payout_amount_kobo);
    if (!limitCheck.allowed) {
      return res.status(429).json({ success: false, ...limitCheck });
    }

    const result = await gc.createTrade({
      userId:                 req.user.id,
      cardType:               card_type,
      cardAmount:             parseFloat(card_amount),
      currency,
      rate:                   parseInt(rate),
      payoutAmountKobo:       parseInt(payout_amount_kobo),
      riskScore:              parseInt(risk_score) || 0,
      providerVerificationId: provider_verification_id,
      requiresManualReview:   requires_manual_review === true || requires_manual_review === 'true',
      imageMetadata:          image_metadata || {},
      deviceFingerprint:      device_fingerprint || req.headers['x-device-fingerprint'] || null,
    });

    res.json(result);
  } catch (err) {
    console.error('[GC] create trade error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/v1/giftcards/trade/:tradeId/confirm
 * Step 4: Call provider to execute confirmed trade
 */
router.post('/trade/:tradeId/confirm', authenticateUser, async (req, res) => {
  try {
    const result = await gc.confirmTrade(req.params.tradeId);
    res.json(result);
  } catch (err) {
    console.error('[GC] confirm trade error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/v1/giftcards/history
 * Returns paginated trade history for the current user
 */
router.get('/history', authenticateUser, async (req, res) => {
  try {
    const { page = 1, limit = 20, status } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    const { query } = require('../config/database');
    let sql = `SELECT id, card_type, card_amount, currency, rate, payout_amount,
                      status, risk_score, provider_reference, created_at
               FROM giftcard_transactions
               WHERE user_id = $1`;
    const params = [req.user.id];

    if (status) {
      params.push(status);
      sql += ` AND status = $${params.length}`;
    }

    sql += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(parseInt(limit), offset);

    const result = await query(sql, params);
    const count  = await query('SELECT COUNT(*) FROM giftcard_transactions WHERE user_id=$1', [req.user.id]);

    res.json({
      success: true,
      trades:  result.rows,
      total:   parseInt(count.rows[0].count),
      page:    parseInt(page),
      limit:   parseInt(limit),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────
// WEBHOOK ROUTE  (no user auth — provider calls this)
// ─────────────────────────────────────────────────────────

/**
 * POST /api/v1/giftcards/webhook
 * Async trade status updates from gift card provider
 * Verified via HMAC-SHA256 signature in X-GC-Signature header
 */
router.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    // Parse raw body (multer doesn't run here)
    if (Buffer.isBuffer(req.body)) {
      req.body = JSON.parse(req.body.toString());
    }
    const result = await gc.handleWebhook(req);
    res.json({ received: true, ...result });
  } catch (err) {
    console.error('[GC] webhook error:', err.message);
    // Always return 200 to prevent provider retries on auth failures
    res.status(err.message === 'Invalid webhook signature' ? 401 : 500)
       .json({ received: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────
// ADMIN ROUTES  (require admin auth + permissions)
// ─────────────────────────────────────────────────────────

/**
 * GET /api/v1/giftcards/admin/monitoring
 * Full monitoring dashboard data
 */
router.get('/admin/monitoring',
  authenticateAdmin,
  requirePermission('view_gift_cards'),
  async (req, res) => {
    try {
      const data = await gc.getAdminMonitoringData();
      res.json({ success: true, ...data });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
);

/**
 * GET /api/v1/giftcards/admin/trades
 * All trades with filters
 * Query: ?status=flagged&page=1&limit=50&user_id=&card_type=
 */
router.get('/admin/trades',
  authenticateAdmin,
  requirePermission('view_gift_cards'),
  async (req, res) => {
    try {
      const { status, page = 1, limit = 50, user_id, card_type, from_date, to_date } = req.query;
      const { query } = require('../config/database');
      const params = [];
      let where = [];

      if (status)    { params.push(status);    where.push(`gt.status = $${params.length}`); }
      if (user_id)   { params.push(user_id);   where.push(`gt.user_id = $${params.length}`); }
      if (card_type) { params.push(card_type); where.push(`gt.card_type = $${params.length}`); }
      if (from_date) { params.push(from_date); where.push(`gt.created_at >= $${params.length}`); }
      if (to_date)   { params.push(to_date);   where.push(`gt.created_at <= $${params.length}`); }

      const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';
      const offset = (parseInt(page) - 1) * parseInt(limit);
      params.push(parseInt(limit), offset);

      const result = await query(
        `SELECT gt.*, u.first_name, u.last_name, u.phone, u.email
         FROM giftcard_transactions gt
         JOIN users u ON u.id = gt.user_id
         ${whereClause}
         ORDER BY gt.created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );

      res.json({ success: true, trades: result.rows });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
);

/**
 * PATCH /api/v1/giftcards/admin/trades/:tradeId/review
 * Approve or reject a manual review trade
 * Body: { action: 'approve' | 'reject', reason? }
 */
router.patch('/admin/trades/:tradeId/review',
  authenticateAdmin,
  requirePermission('manage_gift_cards'),
  async (req, res) => {
    try {
      const { action, reason } = req.body;
      const { tradeId } = req.params;
      const { query } = require('../config/database');

      if (!['approve', 'reject'].includes(action)) {
        return res.status(400).json({ success: false, error: 'action must be approve or reject' });
      }

      if (action === 'approve') {
        // Trigger payout
        const result = await gc.confirmTrade(tradeId);
        await query(
          `INSERT INTO audit_logs (admin_id, action, resource, resource_id, details, created_at)
           VALUES ($1, 'gc_trade_approved', 'giftcard_transactions', $2, $3::jsonb, NOW())`,
          [req.admin.id, tradeId, JSON.stringify({ reason: reason || 'Manual review passed' })]
        );
        res.json({ success: true, ...result });
      } else {
        await query(
          `UPDATE giftcard_transactions SET status='failed', failed_reason=$1 WHERE id=$2`,
          [reason || 'Rejected by compliance', tradeId]
        );
        // Notify user
        const trade = await query('SELECT user_id FROM giftcard_transactions WHERE id=$1', [tradeId]);
        if (trade.rows[0]) {
          await gc.flagSuspiciousTrade({
            userId: trade.rows[0].user_id,
            cardType: 'unknown', cardAmount: 0, currency: 'USD',
            riskScore: 80, reason: 'manual_review_rejected',
            ipAddress: req.ip,
          });
        }
        await query(
          `INSERT INTO audit_logs (admin_id, action, resource, resource_id, details, created_at)
           VALUES ($1, 'gc_trade_rejected', 'giftcard_transactions', $2, $3::jsonb, NOW())`,
          [req.admin.id, tradeId, JSON.stringify({ reason })]
        );
        res.json({ success: true, status: 'rejected' });
      }
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
);

/**
 * PATCH /api/v1/giftcards/admin/margin
 * Update Sendly margin percentage
 * Body: { margin_pct: 2.5 }
 */
router.patch('/admin/margin',
  authenticateAdmin,
  requirePermission('manage_gift_cards'),
  async (req, res) => {
    try {
      const { margin_pct } = req.body;
      if (margin_pct === undefined || isNaN(parseFloat(margin_pct))) {
        return res.status(400).json({ success: false, error: 'margin_pct is required' });
      }
      const result = await gc.updateMarginPct(parseFloat(margin_pct), req.admin.id);
      res.json(result);
    } catch (err) {
      res.status(400).json({ success: false, error: err.message });
    }
  }
);

/**
 * POST /api/v1/giftcards/admin/block-user
 * Block a user from gift card trading (sets is_flagged)
 * Body: { user_id, reason }
 */
router.post('/admin/block-user',
  authenticateAdmin,
  requirePermission('manage_gift_cards'),
  async (req, res) => {
    try {
      const { user_id, reason } = req.body;
      const { query } = require('../config/database');

      await query(`UPDATE users SET is_flagged = TRUE WHERE id = $1`, [user_id]);
      await query(
        `INSERT INTO audit_logs (admin_id, action, resource, resource_id, details, created_at)
         VALUES ($1, 'gc_user_blocked', 'users', $2, $3::jsonb, NOW())`,
        [req.admin.id, user_id, JSON.stringify({ reason: reason || 'Blocked from gift card trading' })]
      );
      await gc.flagSuspiciousTrade({
        userId: user_id, cardType: 'N/A', cardAmount: 0, currency: 'N/A',
        riskScore: 90, reason: 'admin_blocked', ipAddress: req.ip,
      });

      res.json({ success: true, message: 'User blocked from gift card trading' });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
);

// ─────────────────────────────────────────────────────────
// ERROR HANDLER  (multer file size / type errors)
// ─────────────────────────────────────────────────────────
router.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ success: false, error: 'Image must be under 5MB' });
  }
  if (err.message && err.message.includes('Only JPEG')) {
    return res.status(400).json({ success: false, error: err.message });
  }
  next(err);
});

module.exports = router;
