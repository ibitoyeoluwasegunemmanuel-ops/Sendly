// ── REDIS CONFIG ──
const { createClient } = require('redis');
const logger = require('../utils/logger');

const client = createClient({
  url: process.env.REDIS_URL || 'redis://localhost:6379',
  password: process.env.REDIS_PASSWORD || undefined,
  socket: { reconnectStrategy: retries => Math.min(retries * 100, 3000) }
});

client.on('error', err => logger.error('Redis error:', err));
client.on('connect', () => logger.info('Redis connecting...'));
client.on('ready', () => logger.info('Redis ready'));

client.connect().catch(err => logger.error('Redis connect failed:', err));

// ── REDIS HELPERS ──

// Store OTP (expires in 10 minutes)
async function setOTP(key, otp, ttl = 600) {
  await client.setEx(`otp:${key}`, ttl, otp.toString());
}

async function getOTP(key) {
  return client.get(`otp:${key}`);
}

async function deleteOTP(key) {
  return client.del(`otp:${key}`);
}

// Blacklist JWT (for logout/revoke)
async function blacklistToken(jti, ttl) {
  await client.setEx(`blacklist:${jti}`, ttl, '1');
}

async function isTokenBlacklisted(jti) {
  const val = await client.get(`blacklist:${jti}`);
  return val !== null;
}

// Cache generic data
async function setCache(key, data, ttl = 300) {
  await client.setEx(`cache:${key}`, ttl, JSON.stringify(data));
}

async function getCache(key) {
  const val = await client.get(`cache:${key}`);
  return val ? JSON.parse(val) : null;
}

async function deleteCache(key) {
  return client.del(`cache:${key}`);
}

// Rate limiting counter
async function incrementCounter(key, ttl = 60) {
  const count = await client.incr(`rate:${key}`);
  if (count === 1) await client.expire(`rate:${key}`, ttl);
  return count;
}

// PIN attempt tracking (lockout)
async function trackPinAttempt(userId) {
  const key = `pin_attempts:${userId}`;
  const count = await client.incr(key);
  if (count === 1) await client.expire(key, 1800); // 30 min lockout window
  return count;
}

async function resetPinAttempts(userId) {
  return client.del(`pin_attempts:${userId}`);
}

module.exports = {
  client,
  setOTP, getOTP, deleteOTP,
  blacklistToken, isTokenBlacklisted,
  setCache, getCache, deleteCache,
  incrementCounter,
  trackPinAttempt, resetPinAttempts
};
