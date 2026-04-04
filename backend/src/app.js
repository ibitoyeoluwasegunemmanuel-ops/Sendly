const express = require('express');
const cors    = require('cors');
const morgan  = require('morgan');
const {
  securityHeaders, authLimiter, otpLimiter,
  transferLimiter, apiLimiter, auditLog,
} = require('./middleware/security');

const app = express();

// ── Security headers ──────────────────────────────────────
app.use(securityHeaders);

// ── CORS ──────────────────────────────────────────────────
app.use(cors({
  origin: (origin, cb) => {
    const allowed = (process.env.ALLOWED_ORIGINS || 'http://localhost:5500').split(',');
    if (!origin || allowed.includes(origin) || process.env.NODE_ENV !== 'production') {
      return cb(null, true);
    }
    cb(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET','POST','PUT','PATCH','DELETE','OPTIONS'],
}));

// ── Body parsing ──────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ── Logging ───────────────────────────────────────────────
if (process.env.NODE_ENV !== 'test') app.use(morgan('combined'));

// ── Audit trail ───────────────────────────────────────────
app.use(auditLog);

// ── Global rate limiter ───────────────────────────────────
app.use('/api/', apiLimiter);

// ── Health check ──────────────────────────────────────────
app.get('/health', (req, res) => res.json({
  status: 'ok', app: 'Sendly API', version: '1.0.0',
  env: process.env.NODE_ENV, ts: new Date().toISOString(),
}));

// ── Routes ────────────────────────────────────────────────
// Apply specific limiters to sensitive routes
app.use('/api/auth/send-otp',   otpLimiter);
app.use('/api/auth/verify-otp', authLimiter);
app.use('/api/auth/signin',     authLimiter);
app.use('/api/admin/auth',      authLimiter);
app.use('/api/transfers',       transferLimiter);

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
app.use('/api/investments',    require('./routes/investments'));
app.use('/api/loans',          require('./routes/loans'));
app.use('/api/scheduled',      require('./routes/scheduled'));
app.use('/api/crypto',         require('./routes/crypto'));

// ── 404 ───────────────────────────────────────────────────
app.use((req, res) => res.status(404).json({
  success: false, error: `${req.method} ${req.path} not found`,
}));

// ── Error handler ─────────────────────────────────────────
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  const isProd = process.env.NODE_ENV === 'production';
  console.error(`[Error] ${err.message}`);
  res.status(status).json({
    success: false,
    error: isProd && status === 500 ? 'Internal server error' : err.message,
  });
});

module.exports = app;
