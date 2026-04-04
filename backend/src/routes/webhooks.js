const express = require('express');
const router  = express.Router();
const crypto  = require('crypto');
const { query, withTransaction } = require('../config/database');

// ── Flutterwave Webhook ────────────────────────────────────
router.post('/flutterwave', async (req, res) => {
  try {
    // Verify signature
    const secret    = process.env.FLUTTERWAVE_WEBHOOK_SECRET || '';
    const hash      = req.headers['verif-hash'];
    if (secret && hash !== secret) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    const { event, data } = req.body;

    if (event === 'charge.completed' && data.status === 'successful') {
      const { tx_ref, amount, currency, customer } = data;

      // Only process NGN wallet funding transactions
      if (!tx_ref.startsWith('SND-FUND-')) {
        return res.json({ received: true, action: 'ignored' });
      }

      // Check not already processed (idempotency)
      const existing = await query(
        `SELECT id FROM transactions WHERE reference = $1`, [tx_ref]
      );
      if (existing.rows[0]) {
        return res.json({ received: true, action: 'already_processed' });
      }

      // Find user wallet by phone/email from customer
      const userRes = await query(
        `SELECT u.id, w.id AS wallet_id FROM users u
         JOIN wallets w ON w.user_id = u.id
         WHERE u.phone = $1 OR u.email = $2
         LIMIT 1`,
        [customer.phone_number, customer.email]
      );

      if (!userRes.rows[0]) {
        console.error('[FLW Webhook] User not found for tx_ref:', tx_ref);
        return res.status(200).json({ received: true, action: 'user_not_found' });
      }

      const { id: userId, wallet_id: walletId } = userRes.rows[0];
      const amountKobo = Math.round(amount * 100);

      await withTransaction(async (client) => {
        // Credit wallet
        await client.query(
          `UPDATE wallets SET balance = balance + $1 WHERE id = $2`,
          [amountKobo, walletId]
        );

        // Record transaction
        await client.query(
          `INSERT INTO transactions
             (reference, type, category, status, receiver_wallet_id, receiver_name,
              amount, fee, total_debited, narration, channel, created_at)
           VALUES ($1,'credit','wallet_funding','completed',$2,
             (SELECT first_name||' '||last_name FROM users WHERE id=$3),
             $4, 0, $4, $5, 'Flutterwave', NOW())`,
          [tx_ref, walletId, userId, amountKobo,
           `Wallet funded via Flutterwave - ₦${amount.toLocaleString?.() ?? amount}`]
        );

        // Notify user
        await client.query(
          `INSERT INTO notifications (user_id, type, title, body, data, created_at)
           VALUES ($1, 'wallet_credit', 'Wallet Funded! 💰',
             $2, $3, NOW())`,
          [userId,
           `₦${amount.toLocaleString ? amount.toLocaleString() : amount} has been added to your Sendly wallet.`,
           JSON.stringify({ tx_ref, amount, channel: 'Flutterwave' })]
        );
      });

      return res.json({ received: true, action: 'wallet_credited', amount });
    }

    if (event === 'transfer.completed') {
      // Handle outgoing transfer confirmations
      const { reference, status } = data;
      if (status === 'SUCCESSFUL') {
        await query(
          `UPDATE transactions SET status='completed' WHERE reference=$1`, [reference]
        );
      } else if (status === 'FAILED') {
        // Reverse the debit
        await withTransaction(async (client) => {
          const txRes = await client.query(
            `UPDATE transactions SET status='failed' WHERE reference=$1 RETURNING *`, [reference]
          );
          if (txRes.rows[0]) {
            await client.query(
              `UPDATE wallets SET balance=balance+$1 WHERE id=$2`,
              [txRes.rows[0].total_debited, txRes.rows[0].sender_wallet_id]
            );
          }
        });
      }
      return res.json({ received: true, action: 'transfer_updated' });
    }

    res.json({ received: true, action: 'event_not_handled' });
  } catch (err) {
    console.error('[Webhook] Flutterwave error:', err.message);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// ── Paystack Webhook (if you ever switch back) ────────────
router.post('/paystack', async (req, res) => {
  try {
    const secret = process.env.PAYSTACK_WEBHOOK_SECRET || '';
    const signature = req.headers['x-paystack-signature'];
    if (secret) {
      const expected = crypto
        .createHmac('sha512', secret)
        .update(JSON.stringify(req.body))
        .digest('hex');
      if (signature !== expected) {
        return res.status(401).json({ error: 'Invalid signature' });
      }
    }
    // Handle paystack events here if needed
    res.json({ received: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── VTPass Webhook (bills confirmation) ───────────────────
router.post('/vtpass', async (req, res) => {
  try {
    const { requestId, content } = req.body;
    if (content?.transactions?.status === 'delivered') {
      await query(
        `UPDATE transactions SET status='completed', metadata=metadata||$1 WHERE reference=$2`,
        [JSON.stringify({ vtpass_status: 'delivered' }), requestId]
      );
    }
    res.json({ received: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
