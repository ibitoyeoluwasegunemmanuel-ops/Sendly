/**
 * push.js — Firebase Cloud Messaging (Push Notifications)
 * Install: npm install firebase-admin
 */

let admin;
try {
  admin = require('firebase-admin');
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON
    ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
    : null;

  if (serviceAccount && !admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    console.log('[Push] Firebase Admin initialized');
  }
} catch (err) {
  console.warn('[Push] Firebase Admin not configured:', err.message);
}

async function sendPush(fcmToken, { title, body, data = {} }) {
  if (!admin || !fcmToken) return { sent: false, reason: 'not_configured' };
  try {
    const res = await admin.messaging().send({
      token: fcmToken,
      notification: { title, body },
      data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
      android: {
        priority: 'high',
        notification: { channelId: 'sendly_high', color: '#1A6FFF', clickAction: 'FLUTTER_NOTIFICATION_CLICK' },
      },
      apns: {
        payload: { aps: { badge: 1, sound: 'default' } },
      },
    });
    return { sent: true, messageId: res };
  } catch (err) {
    console.error('[Push] Send failed:', err.message);
    return { sent: false, error: err.message };
  }
}

async function sendToUser(userId, notification, db) {
  try {
    const result = await db.query(
      `SELECT fcm_token FROM users WHERE id = $1 AND fcm_token IS NOT NULL`, [userId]
    );
    if (!result.rows[0]?.fcm_token) return;
    return sendPush(result.rows[0].fcm_token, notification);
  } catch (err) {
    console.error('[Push] sendToUser error:', err.message);
  }
}

// Notification templates
const templates = {
  transfer_received: (amount, sender) => ({
    title: 'Money Received! 💸',
    body: `₦${Number(amount).toLocaleString()} from ${sender} has been added to your wallet.`,
    data: { route: '/activity', type: 'transfer_received' },
  }),
  transfer_sent: (amount, recipient) => ({
    title: 'Transfer Sent ✅',
    body: `₦${Number(amount).toLocaleString()} sent to ${recipient} successfully.`,
    data: { route: '/activity', type: 'transfer_sent' },
  }),
  wallet_funded: (amount) => ({
    title: 'Wallet Funded! 💰',
    body: `₦${Number(amount).toLocaleString()} has been added to your Sendly wallet.`,
    data: { route: '/home', type: 'wallet_funded' },
  }),
  bill_success: (service) => ({
    title: 'Bill Payment Successful ⚡',
    body: `Your ${service} payment was processed successfully.`,
    data: { route: '/activity', type: 'bill_success' },
  }),
  gc_success: (amount) => ({
    title: 'Gift Card Sold! 🎁',
    body: `₦${Number(amount).toLocaleString()} has been credited to your wallet.`,
    data: { route: '/activity', type: 'gc_success' },
  }),
  kyc_approved: (tier) => ({
    title: 'KYC Approved! 🎉',
    body: `Congratulations! You've been upgraded to Tier ${tier}.`,
    data: { route: '/kyc', type: 'kyc_approved' },
  }),
};

module.exports = { sendPush, sendToUser, templates };
