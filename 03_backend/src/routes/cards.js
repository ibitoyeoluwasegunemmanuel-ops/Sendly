// ══════════════════════════════════════════════════
//         SENDLY — CARDS ROUTES (NFC + Virtual)
// ══════════════════════════════════════════════════
const express   = require('express');
const router    = express.Router();
const { v4: uuidv4 } = require('uuid');
const { query, withTransaction } = require('../config/database');
const { authenticate, verifyPIN, requireKYCTier } = require('../middleware/auth');
const cardBureau  = require('../services/cardBureau');
const notifService = require('../services/notifications');
const logger      = require('../utils/logger');

const CARD_FEE_KOBO = parseInt(process.env.CARD_ISSUANCE_FEE || 1500) * 100; // ₦1,500

// ─────────────────────────────────────────────────────────
// GET /cards — Get user's cards
// ─────────────────────────────────────────────────────────
router.get('/', authenticate, async (req, res) => {
  const result = await query(
    `SELECT * FROM cards WHERE user_id = $1 ORDER BY created_at ASC`,
    [req.user.id]
  );

  res.json({
    success: true,
    data: result.rows.map(card => ({
      id:           card.id,
      type:         card.card_type,
      status:       card.status,
      panLast4:     card.pan_last4,
      expiryMonth:  card.expiry_month,
      expiryYear:   card.expiry_year,
      nfcEnabled:   card.nfc_enabled,
      contactlessLimit: card.contactless_limit / 100,
      dailyLimit:   card.daily_limit / 100,
      design:       card.design,
      deliveryStatus: card.delivery_status,
      trackingNumber: card.tracking_number,
      issuedAt:     card.issued_at,
      createdAt:    card.created_at
    }))
  });
});

// ─────────────────────────────────────────────────────────
// POST /cards/physical/apply — Apply for physical NFC card
// ─────────────────────────────────────────────────────────
router.post('/physical/apply',
  authenticate,
  verifyPIN,
  requireKYCTier(2),
  async (req, res) => {
    const { delivery_address, design = 'classic_blue' } = req.body;

    if (!delivery_address) {
      return res.status(400).json({ success: false, error: 'Delivery address required' });
    }

    try {
      // Check already has physical card
      const existing = await query(
        `SELECT id, status FROM cards WHERE user_id = $1 AND card_type = 'physical'`,
        [req.user.id]
      );

      if (existing.rows[0] && ['active','pending_activation','not_issued'].includes(existing.rows[0].status) === false) {
        // No existing active card — allow
      } else if (existing.rows[0]) {
        return res.status(409).json({
          success: false,
          error: 'You already have a physical card application in progress',
          cardStatus: existing.rows[0].status
        });
      }

      // Check balance for card fee
      if (req.user.balance < CARD_FEE_KOBO) {
        return res.status(400).json({
          success: false,
          error: `Insufficient balance. Card issuance fee: ₦${CARD_FEE_KOBO/100}`
        });
      }

      const result = await withTransaction(async (client) => {
        // Debit card fee
        await client.query(
          `UPDATE wallets SET balance = balance - $1 WHERE user_id = $2`,
          [CARD_FEE_KOBO, req.user.id]
        );

        // Record fee transaction
        await client.query(
          `INSERT INTO transactions
           (reference, type, status, sender_wallet_id, sender_name, receiver_name,
            amount, fee, total_debited, narration, channel)
           VALUES ($1,'card_payment','completed',$2,$3,'Sendly Card Bureau',$4,0,$4,'Physical NFC card issuance fee','app')`,
          [
            `SND-CARD-${Date.now()}`,
            req.user.wallet_id,
            `${req.user.first_name} ${req.user.last_name}`,
            CARD_FEE_KOBO
          ]
        );

        // Create card record
        const card = await client.query(
          `INSERT INTO cards (user_id, wallet_id, card_type, status, nfc_enabled, design, delivery_address, delivery_status)
           VALUES ($1, $2, 'physical', 'not_issued', TRUE, $3, $4, 'processing')
           RETURNING *`,
          [req.user.id, req.user.wallet_id, design, delivery_address]
        );

        return card.rows[0];
      });

      // Submit to card bureau for physical card printing
      // Card bureau will send back PAN details + NFC configuration
      const bureauOrder = await cardBureau.orderCard({
        orderId:     result.id,
        userId:      req.user.id,
        firstName:   req.user.first_name,
        lastName:    req.user.last_name,
        address:     delivery_address,
        design,
        nfcEnabled:  true,
        scheme:      'MASTERCARD',
        currency:    'NGN'
      });

      // Update with bureau order ID
      await query(
        `UPDATE cards SET bureau_order_id = $1, delivery_status = 'printing'
         WHERE id = $2`,
        [bureauOrder.orderId, result.id]
      );

      await notifService.send(req.user.id, {
        type: 'system',
        title: '💳 Card Application Received',
        body: `Your Sendly NFC Mastercard is being prepared. Delivery in 5-7 business days.`
      });

      logger.info(`Physical NFC card ordered: user=${req.user.sendly_id} bureau=${bureauOrder.orderId}`);

      res.status(201).json({
        success: true,
        message: 'Physical NFC card application submitted',
        data: {
          cardId:          result.id,
          bureauOrderId:   bureauOrder.orderId,
          status:          'processing',
          deliveryAddress: delivery_address,
          estimatedDays:   7,
          feePaid:         CARD_FEE_KOBO / 100
        }
      });

    } catch (err) {
      logger.error('Physical card apply error:', err);
      res.status(500).json({ success: false, error: 'Card application failed. Please try again.' });
    }
  }
);

// ─────────────────────────────────────────────────────────
// POST /cards/:id/freeze — Freeze / Unfreeze card
// ─────────────────────────────────────────────────────────
router.post('/:id/freeze', authenticate, verifyPIN, async (req, res) => {
  const { freeze } = req.body; // true = freeze, false = unfreeze

  const card = await query(
    `SELECT * FROM cards WHERE id = $1 AND user_id = $2`,
    [req.params.id, req.user.id]
  );

  if (!card.rows[0]) return res.status(404).json({ success: false, error: 'Card not found' });

  const newStatus = freeze ? 'frozen' : 'active';
  await query(`UPDATE cards SET status = $1 WHERE id = $2`, [newStatus, req.params.id]);

  await notifService.send(req.user.id, {
    type: 'security',
    title: freeze ? '🔒 Card Frozen' : '🔓 Card Unfrozen',
    body: freeze
      ? 'Your card has been frozen. No transactions will be processed.'
      : 'Your card is now active.'
  });

  res.json({ success: true, message: `Card ${newStatus}`, data: { status: newStatus } });
});

// ─────────────────────────────────────────────────────────
// PATCH /cards/:id/nfc — Enable/Disable NFC on card
// ─────────────────────────────────────────────────────────
router.patch('/:id/nfc', authenticate, verifyPIN, async (req, res) => {
  const { enabled } = req.body;

  const card = await query(
    `SELECT * FROM cards WHERE id = $1 AND user_id = $2`,
    [req.params.id, req.user.id]
  );
  if (!card.rows[0]) return res.status(404).json({ success: false, error: 'Card not found' });

  await query(`UPDATE cards SET nfc_enabled = $1 WHERE id = $2`, [enabled, req.params.id]);

  res.json({
    success: true,
    message: `NFC ${enabled ? 'enabled' : 'disabled'} for card`,
    data: { nfcEnabled: enabled }
  });
});

// ─────────────────────────────────────────────────────────
// PATCH /cards/:id/limits — Update card limits
// ─────────────────────────────────────────────────────────
router.patch('/:id/limits', authenticate, verifyPIN, async (req, res) => {
  const { daily_limit, contactless_limit } = req.body;

  await query(
    `UPDATE cards SET
       daily_limit = COALESCE($1, daily_limit),
       contactless_limit = COALESCE($2, contactless_limit)
     WHERE id = $3 AND user_id = $4`,
    [
      daily_limit ? daily_limit * 100 : null,
      contactless_limit ? contactless_limit * 100 : null,
      req.params.id, req.user.id
    ]
  );

  res.json({ success: true, message: 'Card limits updated' });
});

// ─────────────────────────────────────────────────────────
// POST /cards/nfc/initiate — Initiate NFC tap-to-pay session
// ─────────────────────────────────────────────────────────
router.post('/nfc/initiate', authenticate, async (req, res) => {
  const { amount, merchant_id, terminal_id, mode = 'tap_to_pay' } = req.body;
  const amountKobo = Math.round(parseFloat(amount) * 100);

  try {
    const card = await query(
      `SELECT * FROM cards WHERE user_id = $1 AND nfc_enabled = TRUE AND status = 'active'
       ORDER BY card_type = 'physical' DESC LIMIT 1`,
      [req.user.id]
    );

    if (!card.rows[0]) {
      return res.status(404).json({ success: false, error: 'No active NFC-enabled card found' });
    }

    const activeCard = card.rows[0];

    // For contactless payments above limit, require PIN
    const pinRequired = amountKobo > activeCard.contactless_limit;

    // Generate NFC session token (short-lived, single-use)
    const nfcToken = uuidv4();
    const sessionRef = `NFC-${Date.now()}-${Math.random().toString(36).substr(2,5).toUpperCase()}`;

    // Store NFC session in Redis (60s TTL)
    const { setCache } = require('../config/redis');
    await setCache(`nfc:${nfcToken}`, {
      cardId:    activeCard.id,
      userId:    req.user.id,
      walletId:  req.user.wallet_id,
      amount:    amountKobo,
      merchantId: merchant_id,
      terminalId: terminal_id,
      mode,
      pinRequired,
      sessionRef
    }, 60);

    res.json({
      success: true,
      data: {
        sessionRef,
        nfcToken,
        cardType:      activeCard.card_type,
        panLast4:      activeCard.pan_last4,
        pinRequired,
        contactlessLimit: activeCard.contactless_limit / 100,
        expiresIn: 60
      }
    });

  } catch (err) {
    logger.error('NFC initiate error:', err);
    res.status(500).json({ success: false, error: 'NFC session failed' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /cards/nfc/complete — Complete NFC payment
// ─────────────────────────────────────────────────────────
router.post('/nfc/complete', authenticate, async (req, res) => {
  const { nfc_token, pin } = req.body;

  try {
    const { getCache, deleteCache } = require('../config/redis');
    const session = await getCache(`nfc:${nfc_token}`);

    if (!session) {
      return res.status(400).json({ success: false, error: 'NFC session expired or invalid' });
    }

    if (session.userId !== req.user.id) {
      return res.status(403).json({ success: false, error: 'Session mismatch' });
    }

    // Verify PIN if required
    if (session.pinRequired) {
      if (!pin) return res.status(400).json({ success: false, error: 'PIN required for this amount' });
      const bcrypt = require('bcryptjs');
      const user = await query('SELECT pin_hash FROM users WHERE id = $1', [req.user.id]);
      const valid = await bcrypt.compare(pin, user.rows[0].pin_hash);
      if (!valid) return res.status(401).json({ success: false, error: 'Incorrect PIN' });
    }

    const result = await withTransaction(async (client) => {
      // Debit wallet
      const wallet = await client.query(
        `UPDATE wallets SET balance = balance - $1 WHERE user_id = $2 AND balance >= $1 RETURNING *`,
        [session.amount, req.user.id]
      );
      if (!wallet.rows[0]) throw new Error('Insufficient balance');

      // Record NFC transaction
      const tx = await client.query(
        `INSERT INTO transactions
         (reference, type, status, sender_wallet_id, sender_name, receiver_name,
          amount, fee, total_debited, narration, channel)
         VALUES ($1,'nfc_payment','completed',$2,$3,$4,$5,0,$6,'NFC Tap to Pay','nfc')
         RETURNING *`,
        [session.sessionRef, session.walletId,
         `${req.user.first_name} ${req.user.last_name}`,
         session.merchantId || 'Merchant',
         session.amount, session.amount]
      );

      // Record NFC detail
      await client.query(
        `INSERT INTO nfc_payments (transaction_id, card_id, mode, merchant_id, terminal_id, amount, pin_required, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'completed')`,
        [tx.rows[0].id, session.cardId, session.mode,
         session.merchantId, session.terminalId,
         session.amount, session.pinRequired]
      );

      return tx.rows[0];
    });

    await deleteCache(`nfc:${nfc_token}`);
    await notifService.sendTransactionAlert(req.user, 'debit', session.amount, 'NFC Payment', session.sessionRef);

    res.json({
      success: true,
      message: '✅ NFC payment successful',
      data: {
        reference: session.sessionRef,
        amount:    session.amount / 100,
        status:    'completed'
      }
    });

  } catch (err) {
    logger.error('NFC complete error:', err);
    res.status(500).json({ success: false, error: 'NFC payment failed' });
  }
});

// ─────────────────────────────────────────────────────────
// POST /cards/:id/generate-qr — Generate QR code for card
// ─────────────────────────────────────────────────────────
router.post('/:id/generate-qr', authenticate, async (req, res) => {
  const QRCode = require('qrcode');
  const { requested_amount } = req.body;

  const card = await query(
    `SELECT * FROM cards WHERE id = $1 AND user_id = $2 AND status = 'active'`,
    [req.params.id, req.user.id]
  );
  if (!card.rows[0]) return res.status(404).json({ success: false, error: 'Card not found or inactive' });

  const qrToken = uuidv4();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 min

  await query(
    `INSERT INTO qr_codes (user_id, wallet_id, qr_token, requested_amount, expires_at)
     VALUES ($1,$2,$3,$4,$5)`,
    [req.user.id, req.user.wallet_id, qrToken, requested_amount ? requested_amount * 100 : null, expiresAt]
  );

  const qrData = JSON.stringify({
    type:    'sendly_payment',
    token:   qrToken,
    name:    `${req.user.first_name} ${req.user.last_name}`,
    sendlyId: req.user.sendly_id,
    amount:  requested_amount || null
  });

  const qrDataUrl = await QRCode.toDataURL(qrData, { width: 300, margin: 2 });

  res.json({
    success: true,
    data: { qrToken, qrDataUrl, expiresAt, requestedAmount: requested_amount || null }
  });
});

// ─────────────────────────────────────────────────────────
// Webhook: Card Bureau updates card status
// ─────────────────────────────────────────────────────────
router.post('/webhook/bureau', async (req, res) => {
  const { orderId, status, panLast4, expiryMonth, expiryYear, trackingNumber, nfcToken } = req.body;

  await query(
    `UPDATE cards SET
       status = CASE $2::text WHEN 'shipped' THEN 'not_issued'
                              WHEN 'delivered' THEN 'pending_activation'
                              WHEN 'activated' THEN 'active' ELSE status END,
       delivery_status = $2,
       pan_last4 = COALESCE($3, pan_last4),
       expiry_month = COALESCE($4, expiry_month),
       expiry_year = COALESCE($5, expiry_year),
       tracking_number = COALESCE($6, tracking_number),
       nfc_token = COALESCE($7, nfc_token),
       issued_at = CASE WHEN $2 = 'activated' THEN NOW() ELSE issued_at END
     WHERE bureau_order_id = $1`,
    [orderId, status, panLast4, expiryMonth, expiryYear, trackingNumber, nfcToken]
  );

  // Notify user of delivery update
  const card = await query(
    `SELECT c.*, u.id AS user_id FROM cards c JOIN users u ON u.id = c.user_id WHERE c.bureau_order_id = $1`,
    [orderId]
  );

  if (card.rows[0]) {
    const msgs = {
      printing:  ['🖨️ Card Printing', 'Your Sendly NFC Mastercard is being printed.'],
      shipped:   ['📦 Card Shipped', `Your card is on its way! Tracking: ${trackingNumber}`],
      delivered: ['🎉 Card Delivered!', 'Your Sendly NFC Mastercard has arrived. Activate it in the app.'],
      activated: ['✅ Card Activated', 'Your Sendly NFC Mastercard is ready for use!']
    };
    const [title, body] = msgs[status] || ['💳 Card Update', `Card status: ${status}`];
    await notifService.send(card.rows[0].user_id, { type: 'system', title, body });
  }

  res.json({ received: true });
});

module.exports = router;
