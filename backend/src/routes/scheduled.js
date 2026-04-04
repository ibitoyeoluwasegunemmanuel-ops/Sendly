const express = require('express');
const router  = express.Router();
const { query, withTransaction } = require('../config/database');
const { authenticate } = require('../middleware/auth');

// GET /api/scheduled
router.get('/', authenticate, async (req, res) => {
  try {
    const result = await query(
      `SELECT * FROM scheduled_transfers WHERE user_id = $1 AND status = 'active'
       ORDER BY next_execution ASC`,
      [req.user.id]
    );
    res.json({ success: true, data: { scheduled: result.rows } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/scheduled — create
router.post('/', authenticate, async (req, res) => {
  try {
    const {
      recipient_name, account_number, bank, bank_code,
      amount, frequency, start_date, note
    } = req.body;

    if (!recipient_name || !account_number || !amount || !frequency || !start_date) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    const amountKobo = Math.round(parseFloat(amount) * 100);
    const nextExec   = new Date(start_date);

    const result = await query(
      `INSERT INTO scheduled_transfers
         (user_id, wallet_id, recipient_name, account_number, bank, bank_code,
          amount, frequency, next_execution, note, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'active',NOW()) RETURNING *`,
      [req.user.id, req.user.wallet_id, recipient_name, account_number,
       bank, bank_code, amountKobo, frequency, nextExec, note]
    );

    res.status(201).json({ success: true, data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// DELETE /api/scheduled/:id — cancel
router.delete('/:id', authenticate, async (req, res) => {
  try {
    await query(
      `UPDATE scheduled_transfers SET status='cancelled', updated_at=NOW()
       WHERE id=$1 AND user_id=$2`,
      [req.params.id, req.user.id]
    );
    res.json({ success: true, message: 'Scheduled transfer cancelled' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// PATCH /api/scheduled/:id — pause/resume
router.patch('/:id', authenticate, async (req, res) => {
  try {
    const { status } = req.body;
    if (!['active','paused'].includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid status' });
    }
    const result = await query(
      `UPDATE scheduled_transfers SET status=$1, updated_at=NOW()
       WHERE id=$2 AND user_id=$3 RETURNING *`,
      [status, req.params.id, req.user.id]
    );
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
