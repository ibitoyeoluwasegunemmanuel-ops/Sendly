# Sendly — Nigeria's Smartest Mobile Wallet

All raw code. No zip files.

## Repos

| Repo | What's inside |
|------|--------------|
| **[Sendly](https://github.com/ibitoyeoluwasegunemmanuel-ops/Sendly)** | Backend API + Frontend + Admin Dashboard + Database |
| **[Sendly-app](https://github.com/ibitoyeoluwasegunemmanuel-ops/Sendly-app)** | Flutter mobile app (Android + iOS) |
| **[sendly-backend](https://github.com/ibitoyeoluwasegunemmanuel-ops/sendly-backend)** | Backend API (separate repo) |

## Structure

```
Sendly/
├── frontend/
│   └── index.html          ← Full web app (open in browser)
│
├── admin/
│   └── admin.html          ← Admin dashboard (open in browser)
│
├── database/
│   ├── 001_schema.sql      ← Run FIRST on Supabase
│   └── 002_sessions_biometric_giftcards.sql  ← Run SECOND
│
└── backend/
    ├── src/
    │   ├── app.js           ← Express app
    │   ├── server.js        ← Entry point (port 3000)
    │   ├── config/          ← Database + Redis
    │   ├── middleware/      ← auth, aml, security
    │   ├── routes/          ← 21 API routes
    │   ├── services/        ← 10 services
    │   └── utils/           ← helpers
    ├── migrations/          ← SQL migration files
    ├── .env.example         ← All env vars
    ├── Dockerfile
    ├── docker-compose.yml
    └── railway.toml         ← Deploy to Railway
```

## Quick Start

### Backend
```bash
cd backend
cp .env.example .env
npm install
npm start
```

### Database
Run SQL files in order on [Supabase](https://supabase.com) SQL Editor.

### Frontend / Admin
Open `frontend/index.html` or `admin/admin.html` directly in your browser.
