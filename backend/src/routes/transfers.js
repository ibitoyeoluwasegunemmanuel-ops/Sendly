// ══════════════════════════════════════════════════
//         SENDLY — TRANSFER ROUTES
// ══════════════════════════════════════════════════
const express = require('express');
const router  = express.Router();
const { query, withTransaction } = require('../config/database');
const { authenticate, verifyPIN, requireKYCTier } = require('../middleware/auth');
const { amlCheck, checkTransferLimits, logAMLFlag } = require('../middleware/aml');
const nibssService = require('../services/nibss');
const notifService = require('../services/notifications');
const logger       = require('../utils/logger');

const NIP_FEE = parseInt(process.env.NIP_FEE_FLAT) || 5000; // ₦50 in kobo

function generateRef() {
  const date = new Date().toISOString().slice(0,10).replace(/-/g,'');
  return `SND-${date}-${Math.random().toString(36).substr(2,5).toUpperCase()}`;
}

// ─────────────────────────────────────────────────────────
// POST /transfers/sendly — Sendly-to-Sendly (free, instant)
// ─────────────────────────────────────────────────────────
router.post('/sendly',
  authenticate,
  verifyPIN,
  amlCheck,
  checkTransferLimits,
  async (req, res) => {
    const { receiver_sendly_id, receiver_phone, amount, narration } = req.body;
    const amountKobo = req.amountKobo;

    try {
      // Resolve receiver
      let receiverQuery;
      if (receiver_sendly_id) {
        receiverQuery = await query(
          `SELECT u.*, w.id AS wallet_id, w.balance, w.is_frozen
           FROM users u JOIN wallets w ON w.user_id = u.id
           WHERE u.sendly_id = $1`,
          [receiver_sendly_id]
        );
      } else {
        const phone = receiver_phone.replace(/\D/g,'').replace(/^0/,'234');
        receiverQuery = await query(
          `SELECT u.*, w.id AS wallet_id, w.balance, w.is_frozen
           FROM users u JOIN wallets w ON w.user_id = u.id
           WHERE u.phone = $1`,
          [phone]
        );
      }

      const receiver = receiverQuery.rows[0];
      if (!receiver) return res.status(404).json({ success: false, error: 'Sendly user not found' });
      if (receiver.id === req.user.id) return res.status(400).json({ success: false, error: 'Cannot send to yourself' });
      if (receiver.is_frozen) return res.status(400).json({ success: false, error: 'Recipient account is unavailable' });

      // Check sender balance
      if (req.user.balance < amountKobo) {
        return res.status(400).json({ success: false, error: 'Insufficient balance' });
      }

      const reference = generateRef();

      const result = await withTransaction(async (client) => {
        // Debit sender
        const senderWallet = await client.query(
          `UPDATE wallets SET balance = balance - $1 WHERE user_id = $2 AND balance >= $1 RETURNING *`,
          [amountKobo, req.user.id]
        );
        if (!senderWallet.rows[0]) throw new Error('Insufficient balance or concurrent transaction');

        // Credit receiver
        await client.query(
          `UPDATE wallets SET balance = balance + $1 WHERE id = $2`,
          [amountKobo, receiver.wallet_id]
        );

        // Record transaction
        const tx = await client.query(
          `INSERT INTO transactions
           (reference, type, status, sender_wallet_id, receiver_wallet_id, sender_name, receiver_name,
            amount, fee, total_debited, narration, channel)
           VALUES ($1,'sendly_transfer','completed',$2,$3,$4,$5,$6,0,$7,$8,'app')
           RETURNING *`,
          [reference, req.user.wallet_id, receiver.wallet_id,
           `${req.user.first_name} ${req.user.last_name}`,
           `${receiver.first_name} ${receiver.last_name}`,
           amountKobo, amountKobo, narration || 'Transfer']
        );

        // Update beneficiary usage
        await client.query(
          `INSERT INTO beneficiaries (user_id, name, is_sendly, sendly_id, usage_count, last_used_at)
           VALUES ($1,$2,TRUE,$3,1,NOW())
           ON CONFLICT (user_id, account_number, bank_code) DO UPDATE
           SET usage_count = beneficiaries.usage_count + 1, last_used_at = NOW()`,
          [req.user.id, `${receiver.first_name} ${receiver.last_name}`, receiver.sendly_id]
        );

        return tx.rows[0];
      });

      // Send notifications
      await notifService.sendTransactionAlert(req.user, 'debit', amountKobo, receiver.first_name, reference);
      await notifService.sendTransactionAlert(receiver, 'credit', amountKobo, req.user.first_name, reference);

      // Log AML flags (non-blocking)
      if (req.amlFlags?.length > 0) {
        for (const flag of req.amlFlags) {
          await logAMLFlag(req.user.id, result.id, flag);
        }
      }

      logger.info(`Sendly transfer: ${req.user.sendly_id} → ${receiver.sendly_id} ₦${amountKobo/100}`);

      res.json({
        success: true,
        message: 'Transfer successful',
        data: {
          reference,
          amount:       amountKobo / 100,
          fee:          0,
          recipient:    `${receiver.first_name} ${receiver.last_name}`,
          narration,
          status:       'completed',
          completedAt:  new Date().toISOString()
        }
      });

    } catch (err) {
      logger.error('Sendly transfer error:', err);
      res.status(500).json({ success: false, error: 'Transfer failed. Please try again.' });
    }
  }
);

// ─────────────────────────────────────────────────────────
// POST /transfers/bank — NIP Transfer to any Nigerian bank
// ─────────────────────────────────────────────────────────
router.post('/bank',
  authenticate,
  verifyPIN,
  requireKYCTier(1),
  amlCheck,
  checkTransferLimits,
  async (req, res) => {
    const { account_number, bank_code, bank_name, account_name, amount, narration } = req.body;
    const amountKobo = req.amountKobo;
    const totalDebit = amountKobo + NIP_FEE;

    if (!account_number || !bank_code || !account_name) {
      return res.status(400).json({ success: false, error: 'Account details required' });
    }

    try {
      // Check balance (amount + fee)
      if (req.user.balance < totalDebit) {
        return res.status(400).json({
          success: false,
          error: `Insufficient balance. Amount + fee = ₦${totalDebit/100}`
        });
      }

      const reference = generateRef();

      // Initiate NIP transfer
      let nipResult;
      try {
        nipResult = await nibssService.initiateTransfer({
          sessionId:      reference,
          amount:         amountKobo / 100,
          senderName:     `${req.user.first_name} ${req.user.last_name}`,
          senderAccount:  req.user.account_number,
          beneficiaryName: account_name,
          beneficiaryAccount: account_number,
          destinationBankCode: bank_code,
          narration:      narration || 'Sendly Transfer'
        });
      } catch (nipErr) {
        logger.error('NIBSS error:', nipErr.message);
        return res.status(502).json({
          success: false,
          error: 'Transfer gateway error. Please try again.',
          code: 'NIP_ERROR'
        });
      }

      if (nipResult.status !== 'success') {
        return res.status(400).json({
          success: false,
          error: nipResult.message || 'Transfer declined by destination bank',
          nipCode: nipResult.code
        });
      }

      // Transaction atomic
      const result = await withTransaction(async (client) => {
        // Debit sender (amount + fee)
        const wallet = await client.query(
          `UPDATE wallets SET balance = balance - $1 WHERE user_id = $2 AND balance >= $1 RETURNING *`,
          [totalDebit, req.user.id]
        );
        if (!wallet.rows[0]) throw new Error('Insufficient balance');

        // Record transaction
        const tx = await client.query(
          `INSERT INTO transactions
           (reference, type, status, sender_wallet_id, sender_name, receiver_name,
            receiver_account, receiver_bank, receiver_bank_code,
            amount, fee, total_debited, narration, channel, nip_reference, completed_at)
           VALUES ($1,'nip_transfer','completed',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'app',$12,NOW())
           RETURNING *`,
          [reference, req.user.wallet_id,
           `${req.user.first_name} ${req.user.last_name}`, account_name,
           account_number, bank_name, bank_code,
           amountKobo, NIP_FEE, totalDebit,
           narration || 'Transfer', nipResult.sessionId]
        );

        // Cache beneficiary
        await client.query(
          `INSERT INTO beneficiaries (user_id, name, account_number, bank_code, bank_name, usage_count, last_used_at)
           VALUES ($1,$2,$3,$4,$5,1,NOW())
           ON CONFLICT (user_id, account_number, bank_code) DO UPDATE
           SET usage_count = beneficiaries.usage_count + 1, last_used_at = NOW(), name = $2`,
          [req.user.id, account_name, account_number, bank_code, bank_name]
        );

        return tx.rows[0];
      });

      // Notify sender
      await notifService.sendTransactionAlert(req.user, 'debit', amountKobo, account_name, reference);

      logger.info(`NIP transfer: ${req.user.sendly_id} → ${bank_code}/${account_number} ₦${amountKobo/100}`);

      // AML flags
      if (req.amlFlags?.length > 0) {
        for (const flag of req.amlFlags) await logAMLFlag(req.user.id, result.id, flag);
      }

      res.json({
        success: true,
        message: 'Bank transfer successful',
        data: {
          reference,
          nipSessionId: nipResult.sessionId,
          amount:       amountKobo / 100,
          fee:          NIP_FEE / 100,
          totalDebited: totalDebit / 100,
          recipient:    account_name,
          bank:         bank_name,
          account:      account_number,
          narration,
          status:       'completed'
        }
      });

    } catch (err) {
      logger.error('Bank transfer error:', err);
      res.status(500).json({ success: false, error: 'Transfer failed. Please try again.' });
    }
  }
);

// ─────────────────────────────────────────────────────────
// GET /transfers/verify-account — Lookup account name (NIP)
// ─────────────────────────────────────────────────────────
router.get('/verify-account', authenticate, async (req, res) => {
  const { account_number, bank_code } = req.query;

  if (!account_number || !bank_code || account_number.length !== 10) {
    return res.status(400).json({ success: false, error: 'Valid 10-digit account number and bank code required' });
  }

  try {
    // Check cache first
    const cached = await query(
      `SELECT account_name FROM bank_accounts_cache WHERE account_number = $1 AND bank_code = $2`,
      [account_number, bank_code]
    );
    if (cached.rows[0]) {
      return res.json({ success: true, data: { accountName: cached.rows[0].account_name, fromCache: true } });
    }

    // NIP account lookup
    const result = await nibssService.lookupAccount(account_number, bank_code);

    // Cache result
    await query(
      `INSERT INTO bank_accounts_cache (account_number, bank_code, account_name)
       VALUES ($1,$2,$3) ON CONFLICT (account_number, bank_code) DO UPDATE SET account_name = $3`,
      [account_number, bank_code, result.accountName]
    );

    res.json({ success: true, data: { accountName: result.accountName } });

  } catch (err) {
    res.status(400).json({ success: false, error: 'Could not verify account. Check details and try again.' });
  }
});

// ─────────────────────────────────────────────────────────
// GET /transfers/history — Transaction history
// ─────────────────────────────────────────────────────────
router.get('/history', authenticate, async (req, res) => {
  const { page = 1, limit = 20, type, status, from, to } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);

  let whereClause = `WHERE (t.sender_wallet_id = $1 OR t.receiver_wallet_id = $1)`;
  const params = [req.user.wallet_id];
  let paramIdx = 2;

  if (type)   { whereClause += ` AND t.type = $${paramIdx++}`; params.push(type); }
  if (status) { whereClause += ` AND t.status = $${paramIdx++}`; params.push(status); }
  if (from)   { whereClause += ` AND t.initiated_at >= $${paramIdx++}`; params.push(from); }
  if (to)     { whereClause += ` AND t.initiated_at <= $${paramIdx++}`; params.push(to); }

  const result = await query(
    `SELECT t.*,
       CASE WHEN t.sender_wallet_id = $1 THEN 'debit' ELSE 'credit' END AS direction
     FROM transactions t
     ${whereClause}
     ORDER BY t.initiated_at DESC
     LIMIT $${paramIdx} OFFSET $${paramIdx+1}`,
    [...params, parseInt(limit), offset]
  );

  const count = await query(
    `SELECT COUNT(*) FROM transactions t ${whereClause}`,
    params
  );

  res.json({
    success: true,
    data: {
      transactions: result.rows.map(t => ({
        id:         t.id,
        reference:  t.reference,
        type:       t.type,
        direction:  t.direction,
        status:     t.status,
        amount:     t.amount / 100,
        fee:        t.fee / 100,
        senderName:   t.sender_name,
        receiverName: t.receiver_name,
        receiverBank: t.receiver_bank,
        narration:  t.narration,
        initiatedAt: t.initiated_at,
        completedAt: t.completed_at
      })),
      pagination: {
        page:     parseInt(page),
        limit:    parseInt(limit),
        total:    parseInt(count.rows[0].count),
        pages:    Math.ceil(count.rows[0].count / limit)
      }
    }
  });
});

// ─────────────────────────────────────────────────────────
// GET /transfers/:reference — Single transaction detail
// ─────────────────────────────────────────────────────────
router.get('/:reference', authenticate, async (req, res) => {
  const result = await query(
    `SELECT t.*,
       CASE WHEN t.sender_wallet_id = $2 THEN 'debit' ELSE 'credit' END AS direction
     FROM transactions t
     WHERE t.reference = $1
     AND (t.sender_wallet_id = $2 OR t.receiver_wallet_id = $2)`,
    [req.params.reference, req.user.wallet_id]
  );

  if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Transaction not found' });

  const t = result.rows[0];
  res.json({
    success: true,
    data: {
      reference:   t.reference,
      type:        t.type,
      direction:   t.direction,
      status:      t.status,
      amount:      t.amount / 100,
      fee:         t.fee / 100,
      totalDebited: t.total_debited / 100,
      sender:      t.sender_name,
      receiver:    t.receiver_name,
      receiverBank: t.receiver_bank,
      receiverAccount: t.receiver_account,
      narration:   t.narration,
      nipSessionId: t.nip_reference,
      billToken:   t.bill_token,
      channel:     t.channel,
      initiatedAt: t.initiated_at,
      completedAt: t.completed_at,
      isFlagged:   t.is_flagged
    }
  });
});

module.exports = router;
