const express = require('express');
const router = express.Router();
const { query } = require('../config/database');
const { authenticateAdmin, requirePermission } = require('../middleware/auth');

// GET /admin/dashboard/stats
router.get('/dashboard/stats', authenticateAdmin, async (req, res) => {
  const [users, volume, flagged] = await Promise.all([
    query('SELECT COUNT(*) FROM users'),
    query("SELECT COALESCE(SUM(amount),0) AS vol FROM transactions WHERE initiated_at >= NOW() - INTERVAL '30 days' AND status='completed'"),
    query('SELECT COUNT(*) FROM aml_flags WHERE is_resolved=FALSE')
  ]);
  res.json({ success: true, data: {
    totalUsers: parseInt(users.rows[0].count),
    monthlyVolume: parseInt(volume.rows[0].vol) / 100,
    openFlags: parseInt(flagged.rows[0].count)
  }});
});

// GET /admin/users
router.get('/users', authenticateAdmin, async (req, res) => {
  const { page=1, limit=20, status, tier } = req.query;
  const offset = (parseInt(page)-1) * parseInt(limit);
  let where = 'WHERE 1=1';
  const params = [];
  if (status) { where += ` AND u.status = $${params.length+1}`; params.push(status); }
  if (tier)   { where += ` AND u.kyc_tier = $${params.length+1}`; params.push(tier); }
  const result = await query(
    `SELECT u.*, w.balance, w.account_number FROM users u LEFT JOIN wallets w ON w.user_id=u.id
     ${where} ORDER BY u.created_at DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`,
    [...params, parseInt(limit), offset]
  );
  res.json({ success: true, data: result.rows });
});

// POST /admin/users/:id/freeze
router.post('/users/:id/freeze', authenticateAdmin, requirePermission('freeze_accounts'), async (req, res) => {
  await query(`UPDATE users SET status='frozen' WHERE id=$1`, [req.params.id]);
  await query(`UPDATE wallets SET is_frozen=TRUE WHERE user_id=$1`, [req.params.id]);
  res.json({ success: true, message: 'Account frozen' });
});

// GET /admin/kyc/queue
router.get('/kyc/queue', authenticateAdmin, async (req, res) => {
  const result = await query(
    `SELECT k.*, u.first_name, u.last_name, u.phone FROM kyc_records k
     JOIN users u ON u.id=k.user_id WHERE k.status='under_review' ORDER BY k.submitted_at ASC`
  );
  res.json({ success: true, data: result.rows });
});

// POST /admin/kyc/:id/approve
router.post('/kyc/:id/approve', authenticateAdmin, requirePermission('kyc_approval'), async (req, res) => {
  const record = await query(`SELECT * FROM kyc_records WHERE id=$1`, [req.params.id]);
  if (!record.rows[0]) return res.status(404).json({ success: false, error: 'Record not found' });
  await query(`UPDATE kyc_records SET status='approved', reviewed_by=$1, reviewed_at=NOW() WHERE id=$2`, [req.admin.id, req.params.id]);
  await query(`UPDATE users SET kyc_tier=$1 WHERE id=$2`, [record.rows[0].tier_requested, record.rows[0].user_id]);
  res.json({ success: true, message: 'KYC approved' });
});

// GET /admin/transactions
router.get('/transactions', authenticateAdmin, async (req, res) => {
  const { page=1, limit=50 } = req.query;
  const result = await query(
    `SELECT * FROM transactions ORDER BY initiated_at DESC LIMIT $1 OFFSET $2`,
    [parseInt(limit), (parseInt(page)-1)*parseInt(limit)]
  );
  res.json({ success: true, data: result.rows });
});

// GET /admin/flags
router.get('/flags', authenticateAdmin, async (req, res) => {
  const result = await query(
    `SELECT f.*, u.first_name, u.last_name FROM aml_flags f
     JOIN users u ON u.id=f.user_id WHERE f.is_resolved=FALSE ORDER BY f.created_at DESC`
  );
  res.json({ success: true, data: result.rows });
});

module.exports = router;

// POST /api/admin/broadcast — send push notification to users
router.post('/broadcast', authenticateAdmin, async (req, res) => {
  try {
    const { title, body, target, route, schedule, send_at } = req.body;
    if (!title || !body) return res.status(400).json({ success: false, error: 'Title and body required' });

    const push = require('../services/push');
    const { query } = require('../config/database');

    // Build user query based on target
    let sql = `SELECT id, fcm_token FROM users WHERE fcm_token IS NOT NULL`;
    if (target === 'tier1')    sql += ` AND kyc_tier = 1`;
    else if (target === 'tier2') sql += ` AND kyc_tier >= 2`;
    else if (target === 'tier3') sql += ` AND kyc_tier = 3`;
    else if (target === 'inactive') sql += ` AND last_login < NOW() - INTERVAL '30 days'`;
    else if (target === 'new')  sql += ` AND created_at >= NOW() - INTERVAL '7 days'`;
    else if (target === 'biz')  sql += ` AND account_type = 'business'`;

    const users = await query(sql);
    const notification = { title, body, data: { route: route || '/home' } };

    let sent = 0;
    // Send in batches of 500
    for (const user of users.rows) {
      if (user.fcm_token) {
        await push.sendPush(user.fcm_token, notification).catch(() => {});
        sent++;
      }
    }

    // Log the broadcast
    await query(
      `INSERT INTO broadcast_logs (admin_id, title, body, target, route, sent_count, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())`,
      [req.admin.id, title, body, target || 'all', route, sent]
    ).catch(() => {});

    res.json({ success: true, data: { sent, total: users.rows.length } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
