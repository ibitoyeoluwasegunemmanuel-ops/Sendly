const express = require('express');
const router = express.Router();
const { query } = require('../config/database');
const { authenticate } = require('../middleware/auth');

// GET /api/referrals — stats + code
router.get('/', authenticate, async (req, res) => {
  try {
    const user = await query(`SELECT referral_code FROM users WHERE id = $1`, [req.user.id]);
    const referred = await query(
      `SELECT COUNT(*) as total, SUM(bonus_paid) as earned
       FROM referrals WHERE referrer_id = $1 AND status = 'completed'`,
      [req.user.id]
    );
    const pending = await query(
      `SELECT COUNT(*) as total FROM referrals WHERE referrer_id = $1 AND status = 'pending'`, [req.user.id]
    );
    res.json({
      success: true,
      data: {
        referral_code: user.rows[0]?.referral_code,
        referral_link: `https://sendly.ng/r/${user.rows[0]?.referral_code}`,
        total_referred: parseInt(referred.rows[0]?.total || 0),
        total_earned: (parseInt(referred.rows[0]?.earned || 0)) / 100,
        pending_referrals: parseInt(pending.rows[0]?.total || 0),
        bonus_per_referral: 500,
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
