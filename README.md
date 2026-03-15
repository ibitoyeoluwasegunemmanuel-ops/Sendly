# 🚀 Sendly MVP — Complete Source Package

Nigeria's Smartest Mobile Wallet — full MVP codebase.

---

## 📁 Package Contents

```
sendly_mvp/
├── 01_frontend/
│   └── index.html          ← Main app (134 screens, light + dark mode)
├── 02_admin/
│   └── admin.html          ← Admin dashboard (all management tools)
├── 03_backend/
│   ├── src/
│   │   ├── app.js          ← Express app + all route wiring
│   │   ├── server.js       ← Server entry point
│   │   ├── config/         ← DB + Redis config
│   │   ├── middleware/      ← Auth + AML middleware
│   │   ├── routes/         ← 18 route files (all features)
│   │   └── services/       ← Business logic services
│   ├── migrations/         ← SQL migration files
│   ├── package.json
│   └── .env.example        ← All env vars documented
├── 04_database/
│   ├── 001_schema.sql      ← Base schema
│   ├── 002_sessions_biometric_giftcards.sql
│   └── README.md
└── 05_mobile/
    └── sendly_flutter_full.zip  ← Flutter iOS/Android app (67 Dart files)
```

---

## ⚡ Quick Start

### 1. Frontend (open immediately in browser)
```
Open 01_frontend/index.html in any browser — no build required.
```

### 2. Admin Dashboard
```
Open 02_admin/admin.html in any browser — no build required.
Default login: admin@sendly.ng / Admin@123!
```

### 3. Backend

```bash
cd 03_backend
cp .env.example .env       # Fill in your API keys
npm install
npm run migrate            # Run DB migrations
npm run dev                # Start dev server (port 3000)
```

**For production (Railway):**
```bash
railway login
railway init
railway up
```

### 4. Database (Supabase)

1. Create project at supabase.com
2. SQL Editor → run `04_database/001_schema.sql`
3. SQL Editor → run `04_database/002_sessions_biometric_giftcards.sql`
4. Copy your connection string to `.env` as `DATABASE_URL`

### 5. Mobile App (Flutter)

```bash
cd 05_mobile
unzip sendly_flutter_full.zip
cd sendly_flutter

# Install dependencies
flutter pub get

# Add DM Sans font (Google Fonts → assets/fonts/)
mkdir -p assets/fonts assets/images assets/lottie

# Update API URL
# Edit lib/core/api.dart → _baseUrl = 'https://YOUR-RAILWAY-URL.railway.app/api/v1'

# Run on device/emulator
flutter run

# Build APK
flutter build apk --release

# Build for Play Store
flutter build appbundle --release
```

---

## 🔑 API Routes

| Method | Path | Description |
|--------|------|-------------|
| POST | /api/auth/send-otp | Send OTP to phone |
| POST | /api/auth/verify-otp | Verify OTP |
| POST | /api/auth/signup | Create account |
| POST | /api/auth/signin | Login |
| POST | /api/auth/setup-pin | Set transaction PIN |
| GET  | /api/auth/me | Get current user |
| POST | /api/auth/logout | Logout |
| POST | /api/auth/biometric/register | Register biometric |
| POST | /api/auth/biometric/verify | Verify biometric |
| POST | /api/auth/2fa/setup | Setup TOTP 2FA |
| POST | /api/auth/2fa/verify | Verify 2FA code |
| GET  | /api/wallet | Get wallet + balance |
| GET  | /api/wallet/transactions | Transaction history |
| POST | /api/transfers/initiate | Send money |
| POST | /api/transfers/resolve-account | Verify bank account |
| POST | /api/transfers/resolve-phone | Lookup by phone |
| GET  | /api/cards | Get user cards |
| POST | /api/cards/virtual | Create virtual card |
| POST | /api/cards/physical/apply | Apply for physical card |
| POST | /api/bills/airtime | Buy airtime |
| POST | /api/bills/data | Buy data bundle |
| POST | /api/bills/electricity | Pay electricity |
| POST | /api/bills/tv | Pay TV subscription |
| GET  | /api/savings | Get savings pots |
| POST | /api/savings | Create savings pot |
| POST | /api/giftcards/sell | Sell gift card |
| GET  | /api/giftcards/rates | Get gift card rates |
| POST | /api/kyc/bvn | Verify BVN |
| POST | /api/kyc/nin | Verify NIN |
| POST | /api/kyc/selfie | Submit selfie |
| GET  | /api/notifications | Get notifications |
| GET  | /api/referrals | Referral stats |
| POST | /api/webhooks/paystack | Paystack webhook |
| POST | /api/webhooks/flutterwave | Flutterwave webhook |
| GET  | /api/admin/auth/login | Admin login |
| GET  | /api/admin/users | All users |
| GET  | /api/admin/transactions | All transactions |
| GET  | /api/admin/analytics | Dashboard metrics |

---

## 🎨 App Features (134 Screens)

### Auth Flow
- Splash → Onboarding (3 slides) → Sign Up / Sign In
- OTP verification → PIN setup → Biometric enrollment
- 2FA setup and verification

### Home
- Balance card (hide/show), quick actions grid
- Recent transactions, international transfer banner
- Light / Dark mode toggle

### Send Money
- Sendly users (search by phone, ID, name)
- Bank transfer (18 banks, account verification)
- Amount entry → Confirm + PIN → Success + Receipt

### Cards
- Virtual Mastercard (freeze/unfreeze, reveal/hide CVV)
- Physical card application + delivery
- Card top-up, spending limits

### Bills
- Airtime (MTN, Airtel, Glo, 9mobile)
- Data bundles (all networks)
- Electricity (all 11 DISCOs)
- Cable TV (DSTV, GOtv, Startimes)
- Airtime to Cash

### Crypto & USDT
- Portfolio overview + sparkline chart
- Buy / Sell / Swap (BTC, ETH, USDT, BNB, SOL)
- Transaction history

### Savings Pots
- Create goal with emoji, target, auto-save
- 15% p.a. interest, flexible or locked
- Progress tracking

### Gift Cards
- Sell Amazon, iTunes, Google Play, Steam, Netflix
- Live NGN rates, instant wallet payout

### International Transfers
- USD, GBP, EUR, CAD
- SWIFT/BIC, IBAN input
- Live exchange rates

### KYC
- Tier 1: Phone (auto) → ₦50k/day
- Tier 2: BVN → ₦200k/day
- Tier 3: NIN + Selfie → ₦5M/day

### Business Mode
- Business wallet, QR/NFC POS
- Invoices, payroll, team members

### Profile
- Personal info, bank accounts
- Security (PIN, biometric, 2FA)
- Dark mode, notifications

---

## 🛡 Security Architecture

- **JWT** access tokens (15min) + refresh tokens (7 days)
- **Biometric** auth (fingerprint / face ID)
- **TOTP 2FA** (Google Authenticator compatible)
- **4-digit PIN** required for all fund movements
- **KYC tiers** enforced server-side
- **AML middleware** on all transfer routes
- **Rate limiting** on auth endpoints (10 req / 15min)
- **Trusted device** management

---

## 🏗 Deployment

### Recommended Stack
| Layer | Service | Cost |
|-------|---------|------|
| Backend | Railway | ~$5/mo |
| Database | Supabase (free tier) | Free → $25/mo |
| Frontend | Netlify | Free |
| Admin | Netlify | Free |
| SMS/OTP | Termii | Pay per use |
| Payments | Paystack | 1.5% per txn |
| KYC | Dojah | Pay per call |
| Bills | VTPass | Commission model |

### Environment Variables
All required variables documented in `03_backend/.env.example`

---

## 📞 Support

- **Email:** invest@sendly.ng
- **Web:** www.sendly.ng
- **Dev Docs:** www.sendly.ng/docs

---

*Sendly Technologies Ltd. © 2025 — Confidential*
