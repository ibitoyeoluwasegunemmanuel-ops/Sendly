// ══════════════════════════════════════════════════
// SAVINGS ROUTES
// ══════════════════════════════════════════════════
const express = require('express');
const savingsRouter = express.Router();
const { query, withTransaction } = require('../config/database');
const { authenticate, verifyPIN } = require('../middleware/auth');
const notifService = require('../services/notifications');
const logger = require('../utils/logger');

// GET /savings
savingsRouter.get('/', authenticate, async (req, res) => {
  const pots = await query(
    `SELECT * FROM savings_pots WHERE wallet_id = $1 ORDER BY created_at DESC`,
    [req.user.wallet_id]
  );
  const totalSaved = pots.rows.reduce((sum, p) => sum + p.balance, 0);
  res.json({ success: true, data: { pots: pots.rows.map(p => ({ ...p, balance: p.balance / 100 })), totalSaved: totalSaved / 100 } });
});

// POST /savings  — Create pot
savingsRouter.post('/', authenticate, async (req, res) => {
  const { name, emoji, type = 'flex', target_amount, lock_until, auto_save, auto_save_amount, auto_save_freq } = req.body;
  const result = await query(
    `INSERT INTO savings_pots (user_id, wallet_id, name, emoji, type, target_amount, lock_until, auto_save, auto_save_amount, auto_save_freq)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [req.user.id, req.user.wallet_id, name, emoji || '🐷', type,
     target_amount ? target_amount * 100 : null, lock_until, auto_save || false,
     auto_save_amount ? auto_save_amount * 100 : null, auto_save_freq]
  );
  res.status(201).json({ success: true, data: result.rows[0] });
});

// POST /savings/:id/deposit
savingsRouter.post('/:id/deposit', authenticate, verifyPIN, async (req, res) => {
  const amountKobo = Math.round(req.body.amount * 100);
  if (req.user.balance < amountKobo) return res.status(400).json({ success: false, error: 'Insufficient balance' });

  await withTransaction(async (client) => {
    await client.query(`UPDATE wallets SET balance = balance - $1 WHERE user_id = $2`, [amountKobo, req.user.id]);
    await client.query(`UPDATE savings_pots SET balance = balance + $1 WHERE id = $2 AND user_id = $3`, [amountKobo, req.params.id, req.user.id]);
    await client.query(
      `INSERT INTO transactions (reference, type, status, sender_wallet_id, receiver_name, amount, fee, total_debited, narration, channel)
       VALUES ($1,'savings_debit','completed',$2,'Savings Pot',$3,0,$4,'Savings deposit','app')`,
      [`SAV-${Date.now()}`, req.user.wallet_id, amountKobo, amountKobo]
    );
  });
  res.json({ success: true, message: 'Deposit successful' });
});

// POST /savings/:id/withdraw
savingsRouter.post('/:id/withdraw', authenticate, verifyPIN, async (req, res) => {
  const amountKobo = Math.round(req.body.amount * 100);
  const pot = await query(`SELECT * FROM savings_pots WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id]);
  if (!pot.rows[0]) return res.status(404).json({ success: false, error: 'Savings pot not found' });
  if (pot.rows[0].lock_until && new Date(pot.rows[0].lock_until) > new Date()) {
    return res.status(400).json({ success: false, error: `Savings locked until ${pot.rows[0].lock_until}` });
  }
  if (pot.rows[0].balance < amountKobo) return res.status(400).json({ success: false, error: 'Insufficient savings balance' });

  await withTransaction(async (client) => {
    await client.query(`UPDATE savings_pots SET balance = balance - $1 WHERE id = $2`, [amountKobo, req.params.id]);
    await client.query(`UPDATE wallets SET balance = balance + $1 WHERE user_id = $2`, [amountKobo, req.user.id]);
    await client.query(
      `INSERT INTO transactions (reference, type, status, receiver_wallet_id, receiver_name, amount, fee, total_debited, narration, channel)
       VALUES ($1,'savings_credit','completed',$2,$3,$4,0,$5,'Savings withdrawal','app')`,
      [`SAV-W-${Date.now()}`, req.user.wallet_id, `${req.user.first_name} ${req.user.last_name}`, amountKobo, amountKobo]
    );
  });
  res.json({ success: true, message: 'Withdrawal successful' });
});

module.exports.savingsRouter = savingsRouter;

// ══════════════════════════════════════════════════
// LOANS ROUTES
// ══════════════════════════════════════════════════
const loansRouter = express.Router();

// GET /loans
loansRouter.get('/', authenticate, async (req, res) => {
  const result = await query(`SELECT * FROM loans WHERE user_id = $1 ORDER BY created_at DESC`, [req.user.id]);
  res.json({ success: true, data: result.rows.map(l => ({ ...l, principal: l.principal/100, outstanding: l.outstanding/100 })) });
});

// POST /loans/apply
loansRouter.post('/apply', authenticate, verifyPIN, async (req, res) => {
  const { loan_type, amount, tenure_months } = req.body;
  if (req.user.kyc_tier < '2') return res.status(403).json({ success: false, error: 'Tier 2 required for loans' });

  const RATES = { quick: 0.035, salary_advance: 0.025, business: 0.018 };
  const rate = RATES[loan_type] || 0.035;
  const amountKobo = Math.round(amount * 100);
  const interest = Math.round(amountKobo * rate * tenure_months);
  const totalPayable = amountKobo + interest;

  const MAX = { '2': 10000000, '3': 500000000 };
  if (amountKobo > (MAX[req.user.kyc_tier] || 10000000)) {
    return res.status(400).json({ success: false, error: 'Amount exceeds your loan limit' });
  }

  const result = await withTransaction(async (client) => {
    const loan = await client.query(
      `INSERT INTO loans (user_id, wallet_id, loan_type, status, principal, interest_rate, tenure_months, total_payable, outstanding, loan_reference, disbursed_at, due_date)
       VALUES ($1,$2,$3,'approved',$4,$5,$6,$7,$8,$9,NOW(),CURRENT_DATE + ($6 * INTERVAL '1 month')) RETURNING *`,
      [req.user.id, req.user.wallet_id, loan_type, amountKobo, rate, tenure_months, totalPayable, totalPayable,
       `LOAN-${Date.now()}`]
    );
    await client.query(`UPDATE wallets SET balance = balance + $1 WHERE user_id = $2`, [amountKobo, req.user.id]);
    await client.query(
      `INSERT INTO transactions (reference, type, status, receiver_wallet_id, receiver_name, amount, fee, total_debited, narration, channel)
       VALUES ($1,'loan_disbursement','completed',$2,$3,$4,0,$5,'Loan disbursement','system')`,
      [`LOAN-D-${Date.now()}`, req.user.wallet_id, `${req.user.first_name} ${req.user.last_name}`, amountKobo, amountKobo]
    );
    return loan.rows[0];
  });

  await notifService.send(req.user.id, { type: 'loan', title: '💰 Loan Approved!', body: `₦${amount.toLocaleString()} has been added to your wallet.` });

  res.status(201).json({ success: true, message: 'Loan approved and disbursed', data: { ...result, principal: result.principal/100 } });
});

// POST /loans/:id/repay
loansRouter.post('/:id/repay', authenticate, verifyPIN, async (req, res) => {
  const amountKobo = Math.round(req.body.amount * 100);
  const loan = await query(`SELECT * FROM loans WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id]);
  if (!loan.rows[0]) return res.status(404).json({ success: false, error: 'Loan not found' });
  if (req.user.balance < amountKobo) return res.status(400).json({ success: false, error: 'Insufficient balance' });

  const newOutstanding = Math.max(0, loan.rows[0].outstanding - amountKobo);
  const newStatus = newOutstanding === 0 ? 'paid' : 'active';

  await withTransaction(async (client) => {
    await client.query(`UPDATE wallets SET balance = balance - $1 WHERE user_id = $2`, [amountKobo, req.user.id]);
    await client.query(
      `UPDATE loans SET amount_paid = amount_paid + $1, outstanding = $2, status = $3, paid_at = CASE WHEN $3 = 'paid' THEN NOW() ELSE NULL END WHERE id = $4`,
      [amountKobo, newOutstanding, newStatus, req.params.id]
    );
  });
  res.json({ success: true, message: newStatus === 'paid' ? '🎉 Loan fully repaid!' : 'Repayment successful', data: { outstanding: newOutstanding/100, status: newStatus } });
});

module.exports.loansRouter = loansRouter;

// ══════════════════════════════════════════════════
// WALLET ROUTES
// ══════════════════════════════════════════════════
const walletsRouter = express.Router();

walletsRouter.get('/balance', authenticate, async (req, res) => {
  const result = await query(`SELECT * FROM wallets WHERE user_id = $1`, [req.user.id]);
  const w = result.rows[0];
  res.json({ success: true, data: { balance: w.balance / 100, accountNumber: w.account_number, isFrozen: w.is_frozen } });
});

walletsRouter.post('/topup/initiate', authenticate, async (req, res) => {
  const { amount, method } = req.body;
  // Return payment link for Paystack/Flutterwave
  if (process.env.NODE_ENV !== 'production') {
    return res.json({ success: true, data: { paymentUrl: `https://pay.sandbox.sendly.ng/topup/${Date.now()}`, reference: `TOPUP-${Date.now()}` } });
  }
  // Real: call Paystack/Flutterwave initialize
  res.json({ success: true, data: { paymentUrl: '#', reference: `TOPUP-${Date.now()}` } });
});

module.exports.walletsRouter = walletsRouter;

// ══════════════════════════════════════════════════
// REFERRALS ROUTES
// ══════════════════════════════════════════════════
const referralsRouter = express.Router();

referralsRouter.get('/', authenticate, async (req, res) => {
  const result = await query(
    `SELECT r.*, u.first_name, u.last_name, u.created_at AS joined_at
     FROM referrals r JOIN users u ON u.id = r.referred_id
     WHERE r.referrer_id = $1 ORDER BY r.created_at DESC`,
    [req.user.id]
  );
  const total = result.rows.reduce((s, r) => s + (r.is_paid ? r.bonus_amount : 0), 0);
  res.json({ success: true, data: { referrals: result.rows, totalEarned: total/100, code: req.user.referral_code } });
});

module.exports.referralsRouter = referralsRouter;

// ══════════════════════════════════════════════════
// NOTIFICATIONS ROUTES  
// ══════════════════════════════════════════════════
const notifRouter = express.Router();

notifRouter.get('/', authenticate, async (req, res) => {
  const result = await query(
    `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
    [req.user.id]
  );
  const unread = result.rows.filter(n => !n.is_read).length;
  res.json({ success: true, data: { notifications: result.rows, unreadCount: unread } });
});

notifRouter.patch('/read-all', authenticate, async (req, res) => {
  await query(`UPDATE notifications SET is_read = TRUE WHERE user_id = $1`, [req.user.id]);
  res.json({ success: true, message: 'All notifications marked as read' });
});

notifRouter.patch('/:id/read', authenticate, async (req, res) => {
  await query(`UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2`, [req.params.id, req.user.id]);
  res.json({ success: true });
});

module.exports.notifRouter = notifRouter;

// ══════════════════════════════════════════════════
// INVESTMENTS ROUTES
// ══════════════════════════════════════════════════
const investRouter = express.Router();

const PRODUCTS = {
  money_market: { rate: 0.145, minAmount: 100000,   tenorDays: null,  name: 'Money Market Fund' },
  fixed_deposit:{ rate: 0.18,  minAmount: 1000000,  tenorDays: 30,    name: 'Fixed Deposit' },
  tbills:       { rate: 0.21,  minAmount: 5000000,  tenorDays: 91,    name: 'Treasury Bills' }
};

investRouter.get('/', authenticate, async (req, res) => {
  const result = await query(`SELECT * FROM investments WHERE user_id = $1`, [req.user.id]);
  res.json({ success: true, data: { investments: result.rows, products: PRODUCTS } });
});

investRouter.post('/', authenticate, verifyPIN, async (req, res) => {
  const { product, amount, tenor_days } = req.body;
  const prod = PRODUCTS[product];
  if (!prod) return res.status(400).json({ success: false, error: 'Invalid investment product' });
  const amountKobo = Math.round(amount * 100);
  if (amountKobo < prod.minAmount) return res.status(400).json({ success: false, error: `Minimum is ₦${prod.minAmount/100}` });
  if (req.user.balance < amountKobo) return res.status(400).json({ success: false, error: 'Insufficient balance' });

  const days = tenor_days || prod.tenorDays || 30;
  const maturityAmount = Math.round(amountKobo * (1 + (prod.rate / 365 * days)));
  const maturityDate = new Date(); maturityDate.setDate(maturityDate.getDate() + days);

  await withTransaction(async (client) => {
    await client.query(`UPDATE wallets SET balance = balance - $1 WHERE user_id = $2`, [amountKobo, req.user.id]);
    await client.query(
      `INSERT INTO investments (user_id, wallet_id, product, principal, interest_rate, tenor_days, maturity_amount, maturity_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [req.user.id, req.user.wallet_id, product, amountKobo, prod.rate, days, maturityAmount, maturityDate]
    );
  });

  res.status(201).json({ success: true, message: 'Investment created', data: { product: prod.name, amount: amountKobo/100, maturityAmount: maturityAmount/100, maturityDate } });
});

module.exports.investRouter = investRouter;
