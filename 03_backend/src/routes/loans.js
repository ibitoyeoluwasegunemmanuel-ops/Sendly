const express = require('express');
const router = express.Router();
const { query } = require('../config/database');
const { authenticate } = require('../middleware/auth');

// GET /api/loans
router.get('/', authenticate, async (req, res) => {
  try {
    const loans = await query(`SELECT * FROM loans WHERE user_id = $1 ORDER BY created_at DESC`, [req.user.id]);
    res.json({ success: true, data: loans.rows.map(l => ({ ...l, amount: l.amount/100, outstanding: (l.outstanding||0)/100 })) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/loans/apply
router.post('/apply', authenticate, async (req, res) => {
  try {
    const { amount, tenor_days } = req.body;
    if (req.user.kyc_tier < 2) return res.status(403).json({ success: false, error: 'Tier 2 KYC required for loans' });
    if (amount > 50000) return res.status(400).json({ success: false, error: 'Maximum loan is ₦50,000 for new users' });
    res.json({
      success: true,
      message: 'Loan application submitted for review',
      data: { status: 'pending_review', amount, tenor_days, estimated_approval: '2-4 hours' }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
