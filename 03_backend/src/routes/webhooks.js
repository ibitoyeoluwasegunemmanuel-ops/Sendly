const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { query } = require('../config/database');
const notifService = require('../services/notifications');
const logger = require('../utils/logger');

// Paystack/Flutterwave webhook for top-up
router.post('/payment', express.raw({type:'application/json'}), async (req, res) => {
  const sig = req.headers['x-paystack-signature'] || req.headers['verif-hash'];
  const hash = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY || '').update(req.body).digest('hex');
  if (sig && sig !== hash) return res.status(401).send('Invalid signature');

  const event = JSON.parse(req.body);
  if (event.event === 'charge.success') {
    const { reference, amount, metadata } = event.data;
    const userId = metadata?.userId;
    if (userId) {
      const amountKobo = Math.round(amount);
      await query(`UPDATE wallets SET balance = balance + $1 WHERE user_id = $2`, [amountKobo, userId]);
      await query(
        `INSERT INTO transactions (reference, type, status, receiver_wallet_id, receiver_name, amount, fee, total_debited, narration, channel)
         VALUES ($1,'topup','completed',(SELECT id FROM wallets WHERE user_id=$2),$3,$4,0,$5,'Wallet top-up','paystack')`,
        [reference, userId, `Top Up`, amountKobo, amountKobo]
      );
      await notifService.send(userId, { type:'credit', title:'💰 Wallet Topped Up', body:`₦${amountKobo/100} added to your wallet.` });
    }
  }
  res.json({ received: true });
});

module.exports = router;
