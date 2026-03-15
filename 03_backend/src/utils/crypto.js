// ── ENCRYPTION UTILS ──
// Used for BVN, NIN, card PAN encryption at rest
const crypto = require('crypto');

const ALGO = 'aes-256-gcm';
const KEY  = Buffer.from(process.env.ENCRYPTION_KEY || 'a'.repeat(64), 'hex');

function encryptData(plaintext) {
  const iv  = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGO, KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Return: iv(16) + tag(16) + encrypted
  return Buffer.concat([iv, tag, encrypted]);
}

function decryptData(encryptedBuffer) {
  const buf = Buffer.isBuffer(encryptedBuffer) ? encryptedBuffer : Buffer.from(encryptedBuffer);
  const iv        = buf.slice(0, 16);
  const tag       = buf.slice(16, 32);
  const encrypted = buf.slice(32);
  const decipher  = crypto.createDecipheriv(ALGO, KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

function hashData(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

module.exports = { encryptData, decryptData, hashData };
