// ══════════════════════════════════════════════════
//   SENDLY — NOTIFICATIONS SERVICE
//   SMS: Termii | Email: SendGrid | Push: Firebase
// ══════════════════════════════════════════════════
const axios  = require('axios');
const logger = require('../utils/logger');
const { query } = require('../config/database');

// ── SMS (Termii) ──
const sms = {
  async send(phone, message, senderId = 'Sendly') {
    if (process.env.NODE_ENV !== 'production') {
      logger.info(`[SMS MOCK] To: ${phone} → ${message.slice(0,60)}...`);
      return { messageId: `MOCK-${Date.now()}` };
    }
    try {
      const res = await axios.post(`${process.env.TERMII_BASE_URL}/sms/send`, {
        to:        phone,
        from:      senderId || process.env.TERMII_SENDER_ID,
        sms:       message,
        type:      'plain',
        api_key:   process.env.TERMII_API_KEY,
        channel:   'generic'
      });
      return res.data;
    } catch (err) {
      logger.error('SMS send error:', err.response?.data || err.message);
    }
  },

  async sendOTP(phone, otp, purpose = 'verification') {
    const message = `Your Sendly ${purpose} code is: ${otp}. Valid for 10 minutes. Never share this code.`;
    return this.send(phone, message);
  }
};

// ── EMAIL (SendGrid) ──
const email = {
  async send({ to, subject, html }) {
    if (process.env.NODE_ENV !== 'production') {
      logger.info(`[EMAIL MOCK] To: ${to} | Subject: ${subject}`);
      return;
    }
    try {
      await axios.post('https://api.sendgrid.com/v3/mail/send', {
        personalizations: [{ to: [{ email: to }] }],
        from: { email: process.env.SENDGRID_FROM_EMAIL, name: process.env.SENDGRID_FROM_NAME },
        subject,
        content: [{ type: 'text/html', value: html }]
      }, {
        headers: { Authorization: `Bearer ${process.env.SENDGRID_API_KEY}` }
      });
    } catch (err) {
      logger.error('Email send error:', err.response?.data || err.message);
    }
  },

  async sendWelcome(user) {
    await this.send({
      to: user.email,
      subject: `Welcome to Sendly, ${user.first_name}! 🎉`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
          <div style="background:linear-gradient(135deg,#1247CC,#1A6FFF);padding:32px;text-align:center;border-radius:12px 12px 0 0">
            <h1 style="color:#fff;font-size:28px;margin:0">Welcome to Sendly!</h1>
          </div>
          <div style="padding:32px;background:#fff">
            <p style="font-size:16px">Hi <strong>${user.first_name}</strong>,</p>
            <p>Your Sendly account is ready! Here's what you can do:</p>
            <ul>
              <li>Send money to any Nigerian bank instantly</li>
              <li>Pay bills — airtime, data, electricity, TV</li>
              <li>Save money and earn up to 12% p.a.</li>
              <li>Tap to Pay with your NFC-enabled Sendly card</li>
            </ul>
            <p>Your Sendly ID: <strong style="color:#1A6FFF">${user.sendly_id}</strong></p>
            <p>Your account number: <strong>${user.account_number || 'Check the app'}</strong></p>
            <hr>
            <p style="font-size:12px;color:#666">Sendly MFB | CBN Licensed | NDIC Insured</p>
          </div>
        </div>`
    });
  },

  async sendTransactionReceipt(user, tx) {
    const isDebit = tx.direction === 'debit';
    await this.send({
      to: user.email,
      subject: `${isDebit ? 'Debit' : 'Credit'} Alert: ₦${tx.amount.toLocaleString()} - ${tx.reference}`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
          <div style="background:${isDebit ? '#FF4D6A' : '#00C48C'};padding:24px;border-radius:12px 12px 0 0;text-align:center">
            <h2 style="color:#fff;margin:0">${isDebit ? 'Debit Alert' : 'Credit Alert'}</h2>
          </div>
          <div style="padding:32px;background:#fff">
            <table style="width:100%;border-collapse:collapse">
              <tr><td style="padding:8px;color:#666">Amount</td><td style="padding:8px;font-weight:bold;font-size:24px">₦${tx.amount.toLocaleString()}</td></tr>
              <tr style="background:#f5f7fa"><td style="padding:8px;color:#666">Reference</td><td style="padding:8px;font-family:monospace">${tx.reference}</td></tr>
              <tr><td style="padding:8px;color:#666">${isDebit ? 'To' : 'From'}</td><td style="padding:8px">${isDebit ? tx.receiverName : tx.senderName}</td></tr>
              <tr style="background:#f5f7fa"><td style="padding:8px;color:#666">Narration</td><td style="padding:8px">${tx.narration}</td></tr>
              <tr><td style="padding:8px;color:#666">Date</td><td style="padding:8px">${new Date(tx.initiatedAt).toLocaleString()}</td></tr>
            </table>
          </div>
        </div>`
    });
  },

  async sendSecurityAlert(user, action, ip) {
    await this.send({
      to: user.email,
      subject: `🔐 Security Alert: ${action} on your Sendly account`,
      html: `<p>Hi ${user.first_name}, your account ${action} was performed from IP: ${ip}. If this wasn't you, freeze your account immediately.</p>`
    });
  }
};

// ── PUSH NOTIFICATIONS (Firebase) ──
const push = {
  async send(pushToken, { title, body, data = {} }) {
    if (!pushToken || process.env.NODE_ENV !== 'production') {
      logger.info(`[PUSH MOCK] ${title}: ${body}`);
      return;
    }
    try {
      const firebaseAdmin = require('firebase-admin');
      await firebaseAdmin.messaging().send({
        token: pushToken,
        notification: { title, body },
        data,
        android: { priority: 'high' },
        apns: { payload: { aps: { sound: 'default', badge: 1 } } }
      });
    } catch (err) {
      logger.error('Push notification error:', err.message);
    }
  }
};

// ── UNIFIED NOTIFICATION SENDER ──
async function send(userId, { type, title, body, data }) {
  try {
    // Save to DB
    await query(
      `INSERT INTO notifications (user_id, type, title, body, data) VALUES ($1,$2,$3,$4,$5)`,
      [userId, type, title, body, data ? JSON.stringify(data) : null]
    );

    // Get user details
    const user = await query(
      `SELECT phone, email, push_token FROM users WHERE id = $1`,
      [userId]
    );
    if (!user.rows[0]) return;

    const u = user.rows[0];

    // Send push
    if (u.push_token) {
      await push.send(u.push_token, { title, body, data: { type, ...(data || {}) } });
    }

    // SMS for critical alerts
    if (['credit','debit','security','otp'].includes(type) && u.phone) {
      await sms.send(u.phone, `Sendly: ${body}`);
    }

  } catch (err) {
    logger.error('Notification send error:', err);
  }
}

async function sendTransactionAlert(user, direction, amountKobo, party, reference) {
  const amount = (amountKobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 });
  const isDebit = direction === 'debit';

  await send(user.id, {
    type:  isDebit ? 'debit' : 'credit',
    title: isDebit ? `₦${amount} Sent` : `₦${amount} Received`,
    body:  isDebit
      ? `₦${amount} sent to ${party}. Ref: ${reference}`
      : `₦${amount} received from ${party}. Ref: ${reference}`,
    data: { reference, amount: amountKobo, direction }
  });
}

module.exports = { sms, email, push, send, sendTransactionAlert };
