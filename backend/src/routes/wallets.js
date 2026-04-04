const express = require('express');
const router = express.Router();
const { query } = require('../config/database');
const { authenticate } = require('../middleware/auth');

// GET /api/wallet — get balance + wallet info
router.get('/', authenticate, async (req, res) => {
  try {
    const wallet = await query(
      `SELECT w.*, u.first_name, u.last_name, u.phone, u.kyc_tier
       FROM wallets w JOIN users u ON u.id = w.user_id
       WHERE w.user_id = $1`,
      [req.user.id]
    );
    if (!wallet.rows[0]) return res.status(404).json({ success: false, error: 'Wallet not found' });
    const w = wallet.rows[0];
    res.json({
      success: true,
      data: {
        id: w.id,
        balance: w.balance / 100,
        locked_balance: (w.locked_balance || 0) / 100,
        available_balance: (w.balance - (w.locked_balance || 0)) / 100,
        currency: w.currency || 'NGN',
        nuban: w.nuban,
        nuban_bank: w.nuban_bank || '9PSB',
        daily_limit: w.daily_limit / 100,
        used_today: (w.used_today || 0) / 100,
        remaining_today: (w.daily_limit - (w.used_today || 0)) / 100,
        kyc_tier: w.kyc_tier,
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/wallet/transactions
router.get('/transactions', authenticate, async (req, res) => {
  try {
    const { page = 1, limit = 20, type, status } = req.query;
    const offset = (page - 1) * limit;
    let whereClause = `WHERE (sender_wallet_id = $1 OR receiver_wallet_id = $1)`;
    const params = [req.user.wallet_id];
    if (type) { params.push(type); whereClause += ` AND type = $${params.length}`; }
    if (status) { params.push(status); whereClause += ` AND status = $${params.length}`; }

    const txns = await query(
      `SELECT * FROM transactions ${whereClause}
       ORDER BY created_at DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`,
      [...params, limit, offset]
    );
    const count = await query(`SELECT COUNT(*) FROM transactions ${whereClause}`, params);
    res.json({
      success: true,
      data: {
        transactions: txns.rows.map(t => ({ ...t, amount: t.amount / 100, fee: (t.fee || 0) / 100 })),
        pagination: { page: parseInt(page), limit: parseInt(limit), total: parseInt(count.rows[0].count) }
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/wallet/mini-statement
router.get('/mini-statement', authenticate, async (req, res) => {
  try {
    const txns = await query(
      `SELECT * FROM transactions WHERE (sender_wallet_id = $1 OR receiver_wallet_id = $1)
       ORDER BY created_at DESC LIMIT 10`,
      [req.user.wallet_id]
    );
    res.json({ success: true, data: txns.rows.map(t => ({ ...t, amount: t.amount / 100 })) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
