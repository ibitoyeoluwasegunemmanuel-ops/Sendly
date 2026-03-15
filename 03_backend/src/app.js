const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const morgan = require('morgan');

const app = express();

// ── SECURITY ──────────────────────────────────────────────
app.use(helmet());
app.use(cors({ origin: process.env.FRONTEND_URL || '*', credentials: true }));

// ── RATE LIMITING ─────────────────────────────────────────
const limiter = rateLimit({ windowMs: 15*60*1000, max: 100 });
const authLimiter = rateLimit({ windowMs: 15*60*1000, max: 10,
  message: { error: 'Too many auth attempts, please try again later.' }
});
app.use('/api/', limiter);
app.use('/api/auth', authLimiter);
app.use('/api/admin/auth', authLimiter);

// ── BODY / LOGGING ────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
if (process.env.NODE_ENV !== 'test') app.use(morgan('combined'));

// ── HEALTH CHECK ──────────────────────────────────────────
app.get('/health', (req, res) => res.json({
  status: 'ok', app: 'Sendly API', version: '1.0.0', env: process.env.NODE_ENV
}));

// ── ROUTES ────────────────────────────────────────────────
app.use('/api/auth',           require('./routes/auth'));
app.use('/api/auth/biometric', require('./routes/biometric'));
app.use('/api/auth/2fa',       require('./routes/two-factor'));
app.use('/api/admin/auth',     require('./routes/admin-auth'));
app.use('/api/admin',          require('./routes/admin'));
app.use('/api/transfers',      require('./routes/transfers'));
app.use('/api/cards',          require('./routes/cards'));
app.use('/api/bills',          require('./routes/bills'));
app.use('/api/kyc',            require('./routes/kyc'));
app.use('/api/savings',        require('./routes/savings'));
app.use('/api/giftcards',      require('./routes/giftcard'));
app.use('/api/wallet',         require('./routes/wallets'));
app.use('/api/notifications',  require('./routes/notifications'));
app.use('/api/referrals',      require('./routes/referrals'));
app.use('/api/webhooks',       require('./routes/webhooks'));

// ── 404 / ERROR ───────────────────────────────────────────
app.use((req, res) => res.status(404).json({ error: `${req.method} ${req.path} not found` }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({
    error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message
  });
});

module.exports = app;
