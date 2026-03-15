# Sendly Database Migrations

Run these in order on your PostgreSQL/Supabase database.

## Order of Execution

```
001_schema.sql                        — Base schema (all core tables)
002_sessions_biometric_giftcards.sql  — Sessions, biometric, gift cards
```

## Run via Supabase

1. Go to Supabase Dashboard → SQL Editor
2. Open and run `001_schema.sql`
3. Open and run `002_sessions_biometric_giftcards.sql`

## Run via psql

```bash
psql $DATABASE_URL -f 001_schema.sql
psql $DATABASE_URL -f 002_sessions_biometric_giftcards.sql
```

## Run via Node (from backend folder)

```bash
cd ../03_backend
npm run migrate
```

## Tables Created

### Migration 001
- users, wallets, transactions, bank_accounts
- cards (virtual + physical), card_transactions
- savings_pots, savings_transactions
- bills_transactions, kyc_documents
- beneficiaries, notifications, referrals
- admin_users, audit_logs

### Migration 002
- user_sessions (device tracking, biometric)
- biometric_challenges
- gift_card_transactions, gift_card_rates
- two_factor_backup_codes
- admin_sessions, admin_activity_log
