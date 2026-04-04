// ══════════════════════════════════════════════════
//         SENDLY — BILL PAYMENTS ROUTES
//         VTpass Integration
// ══════════════════════════════════════════════════
const express = require('express');
const router  = express.Router();
const axios   = require('axios');
const { query, withTransaction } = require('../config/database');
const { authenticate, verifyPIN } = require('../middleware/auth');
const notifService = require('../services/notifications');
const logger = require('../utils/logger');

const VTPASS_BASE = process.env.VTPASS_BASE_URL || 'https://sandbox.vtpass.com/api';
const VTPASS_KEY  = process.env.VTPASS_API_KEY;
const VTPASS_SK   = process.env.VTPASS_SECRET_KEY;

function vtpassHeaders() {
  const auth = Buffer.from(`${VTPASS_KEY}:${VTPASS_SK}`).toString('base64');
  return { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/json' };
}

async function processVTpass(serviceID, billersCode, variation_code, amount, phone, ref) {
  if (process.env.NODE_ENV !== 'production') {
    return { code: '000', content: { transactions: { status: 'delivered', Token: 'MOCK-TOKEN-12345' } } };
  }
  const res = await axios.post(`${VTPASS_BASE}/pay`, {
    request_id: ref, serviceID, billersCode, variation_code, amount, phone
  }, { headers: vtpassHeaders() });
  return res.data;
}

function generateBillRef() {
  return `BILL-${Date.now()}-${Math.random().toString(36).substr(2,5).toUpperCase()}`;
}

// ── GENERIC BILL PAYMENT HANDLER ──
async function handleBillPayment(req, res, type, serviceID, getDetails) {
  try {
    const amountKobo = Math.round(req.body.amount * 100);

    // Check balance
    if (req.user.balance < amountKobo) {
      return res.status(400).json({ success: false, error: 'Insufficient balance' });
    }

    const ref = generateBillRef();
    const { billersCode, variation_code, phone, providerName } = getDetails(req.body);

    // Debit wallet first (optimistic)
    const result = await withTransaction(async (client) => {
      const wallet = await client.query(
        `UPDATE wallets SET balance = balance - $1 WHERE user_id = $2 AND balance >= $1 RETURNING *`,
        [amountKobo, req.user.id]
      );
      if (!wallet.rows[0]) throw new Error('Insufficient balance');

      // Call VTpass
      const vtResult = await processVTpass(serviceID, billersCode, variation_code, req.body.amount, phone, ref);

      if (vtResult.code !== '000') {
        throw new Error(vtResult.response_description || 'Bill payment failed');
      }

      const token = vtResult.content?.transactions?.Token;

      // Record transaction
      const tx = await client.query(
        `INSERT INTO transactions
         (reference, type, status, sender_wallet_id, sender_name, receiver_name,
          amount, fee, total_debited, narration, channel, bill_provider, bill_customer_id, bill_token, completed_at)
         VALUES ($1,$2,'completed',$3,$4,$5,$6,0,$7,$8,'app',$9,$10,$11,NOW())
         RETURNING *`,
        [ref, type, req.user.wallet_id,
         `${req.user.first_name} ${req.user.last_name}`,
         providerName, amountKobo, amountKobo,
         `${type} payment — ${providerName}`,
         providerName, billersCode, token]
      );

      return { tx: tx.rows[0], token };
    });

    await notifService.send(req.user.id, {
      type: 'debit',
      title: `✅ ${type.charAt(0).toUpperCase() + type.slice(1)} Paid`,
      body:  `₦${req.body.amount} ${type} payment to ${providerName} successful.`
    });

    res.json({
      success: true,
      message: 'Bill payment successful',
      data: {
        reference: ref,
        amount:    req.body.amount,
        token:     result.token || null,
        provider:  providerName,
        status:    'completed'
      }
    });

  } catch (err) {
    logger.error(`Bill payment error (${type}):`, err);
    res.status(400).json({ success: false, error: err.message || 'Bill payment failed' });
  }
}

// ─────────────────────────────────────────────────────────
// POST /bills/airtime
// ─────────────────────────────────────────────────────────
router.post('/airtime', authenticate, verifyPIN, async (req, res) => {
  const NETWORKS = { mtn: 'mtn', airtel: 'airtel', glo: 'glo', '9mobile': 'etisalat' };
  const { network, phone, amount } = req.body;

  if (!NETWORKS[network]) return res.status(400).json({ success: false, error: 'Invalid network' });
  if (!phone || !amount)  return res.status(400).json({ success: false, error: 'Phone and amount required' });

  await handleBillPayment(req, res, 'airtime', NETWORKS[network], () => ({
    billersCode:    phone.replace(/\D/g,''),
    variation_code: NETWORKS[network],
    phone:          phone.replace(/\D/g,''),
    providerName:   network.toUpperCase()
  }));
});

// ─────────────────────────────────────────────────────────
// POST /bills/data
// ─────────────────────────────────────────────────────────
router.post('/data', authenticate, verifyPIN, async (req, res) => {
  const { network, phone, plan_id, amount } = req.body;
  const SERVICES = { mtn: 'mtn-data', airtel: 'airtel-data', glo: 'glo-data', '9mobile': 'etisalat-data' };

  await handleBillPayment(req, res, 'data', SERVICES[network] || 'mtn-data', () => ({
    billersCode:    phone.replace(/\D/g,''),
    variation_code: plan_id,
    phone:          phone.replace(/\D/g,''),
    providerName:   `${network?.toUpperCase()} Data`
  }));
});

// ─────────────────────────────────────────────────────────
// POST /bills/electricity
// ─────────────────────────────────────────────────────────
router.post('/electricity', authenticate, verifyPIN, async (req, res) => {
  const DISCOS = {
    ikeja:      'ikeja-electric',
    eko:        'eko-electric',
    abuja:      'abuja-electric',
    kano:       'kano-electric',
    phed:       'phed',
    eedc:       'eedc',
    ibedc:      'ibedc'
  };
  const { disco, meter_number, meter_type = 'prepaid', amount } = req.body;

  if (!DISCOS[disco]) return res.status(400).json({ success: false, error: 'Invalid electricity provider' });

  const serviceID = `${DISCOS[disco]}-${meter_type}`;

  await handleBillPayment(req, res, 'electricity', serviceID, () => ({
    billersCode:    meter_number,
    variation_code: meter_type,
    phone:          req.user.phone,
    providerName:   disco.toUpperCase() + ' Electric'
  }));
});

// ─────────────────────────────────────────────────────────
// POST /bills/tv  (DStv, GOtv, Startimes)
// ─────────────────────────────────────────────────────────
router.post('/tv', authenticate, verifyPIN, async (req, res) => {
  const PROVIDERS = { dstv: 'dstv', gotv: 'gotv', startimes: 'startimes' };
  const { provider, smart_card, plan_id, amount } = req.body;

  if (!PROVIDERS[provider]) return res.status(400).json({ success: false, error: 'Invalid TV provider' });

  await handleBillPayment(req, res, 'tv', PROVIDERS[provider], () => ({
    billersCode:    smart_card,
    variation_code: plan_id,
    phone:          req.user.phone,
    providerName:   provider.toUpperCase()
  }));
});

// ─────────────────────────────────────────────────────────
// POST /bills/airtime-to-cash
// ─────────────────────────────────────────────────────────
router.post('/airtime-to-cash', authenticate, verifyPIN, async (req, res) => {
  const { network, phone, airtime_amount } = req.body;
  const RATE = 0.75;
  const cashKobo = Math.floor(airtime_amount * RATE * 100);

  if (airtime_amount < 200) {
    return res.status(400).json({ success: false, error: 'Minimum airtime to convert is ₦200' });
  }

  try {
    const ref = generateBillRef();

    await withTransaction(async (client) => {
      await client.query(
        `UPDATE wallets SET balance = balance + $1 WHERE user_id = $2`,
        [cashKobo, req.user.id]
      );
      await client.query(
        `INSERT INTO transactions (reference, type, status, receiver_wallet_id, receiver_name,
         amount, fee, total_debited, narration, channel, bill_provider, bill_customer_id)
         VALUES ($1,'airtime','completed',$2,$3,$4,0,$5,$6,'app',$7,$8)`,
        [ref, req.user.wallet_id,
         `${req.user.first_name} ${req.user.last_name}`,
         cashKobo, cashKobo,
         `Airtime to cash — ${network?.toUpperCase()} ${phone}`,
         `${network}-airtime-cash`, phone]
      );
    });

    res.json({
      success: true,
      message: 'Airtime converted successfully',
      data: {
        airtimeAmount: airtime_amount,
        cashReceived:  cashKobo / 100,
        rate:          RATE,
        reference:     ref
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Conversion failed' });
  }
});

// ─────────────────────────────────────────────────────────
// GET /bills/verify-meter — Verify electricity meter number
// ─────────────────────────────────────────────────────────
router.get('/verify-meter', authenticate, async (req, res) => {
  const { meter_number, disco, meter_type = 'prepaid' } = req.query;

  if (process.env.NODE_ENV !== 'production') {
    return res.json({
      success: true,
      data: { customerName: 'JOHN DOE OKEKE', address: '23 Lagos Street, Ikeja', meterNumber: meter_number }
    });
  }

  try {
    const res2 = await axios.post(`${VTPASS_BASE}/merchant-verify`, {
      billersCode: meter_number, serviceID: `${disco}-${meter_type}`
    }, { headers: vtpassHeaders() });

    const info = res2.data.content;
    res.json({ success: true, data: { customerName: info.Customer_Name, address: info.Address } });
  } catch {
    res.status(400).json({ success: false, error: 'Could not verify meter number' });
  }
});

module.exports = router;
