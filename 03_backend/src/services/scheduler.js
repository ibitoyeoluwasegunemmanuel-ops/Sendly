// ══════════════════════════════════════════════════
//   SENDLY — SCHEDULER (Cron Jobs)
// ══════════════════════════════════════════════════
const cron   = require('node-cron');
const { query, withTransaction } = require('../config/database');
const notifService = require('./notifications');
const nibssService = require('./nibss');
const logger = require('../utils/logger');

function init() {
  // ── 1. Daily savings interest (midnight) ──
  cron.schedule('0 0 * * *', async () => {
    logger.info('⏰ Running: Daily savings interest credit');
    try {
      const pots = await query(
        `SELECT sp.*, w.user_id FROM savings_pots sp
         JOIN wallets w ON w.id = sp.wallet_id
         WHERE sp.balance > 0 AND sp.matured = FALSE
         AND (sp.lock_until IS NULL OR sp.lock_until > NOW())`
      );

      for (const pot of pots.rows) {
        const dailyRate = pot.interest_rate / 365;
        const interestKobo = Math.floor(pot.balance * dailyRate);
        if (interestKobo < 1) continue;

        await withTransaction(async (client) => {
          await client.query(
            `UPDATE savings_pots SET balance = balance + $1 WHERE id = $2`,
            [interestKobo, pot.id]
          );
          await client.query(
            `INSERT INTO transactions (reference, type, status, receiver_wallet_id, receiver_name,
             amount, fee, total_debited, narration, channel)
             VALUES ($1,'savings_credit','completed',$2,'Savings Interest',$3,0,$4,'Daily savings interest','system')`,
            [`INT-${Date.now()}-${pot.id.slice(0,6)}`, pot.wallet_id, interestKobo, interestKobo]
          );
        });
      }
      logger.info(`✅ Interest credited to ${pots.rows.length} savings pots`);
    } catch (err) {
      logger.error('Savings interest job error:', err);
    }
  });

  // ── 2. Scheduled transfers (every 5 minutes) ──
  cron.schedule('*/5 * * * *', async () => {
    try {
      const due = await query(
        `SELECT st.*, w.user_id, w.balance, u.first_name, u.last_name, u.sendly_id
         FROM scheduled_transfers st
         JOIN wallets w ON w.id = st.wallet_id
         JOIN users u ON u.id = w.user_id
         WHERE st.is_active = TRUE
         AND st.next_run_at <= NOW()`
      );

      for (const schedule of due.rows) {
        try {
          if (schedule.balance < schedule.amount) {
            await notifService.send(schedule.user_id, {
              type: 'system',
              title: '⚠️ Scheduled Transfer Failed',
              body:  `Insufficient balance for scheduled transfer of ₦${schedule.amount/100}. Please top up.`
            });
            continue;
          }

          // Execute transfer
          const ref = `SCHED-${Date.now()}-${schedule.id.slice(0,6)}`;

          if (schedule.is_sendly) {
            // Sendly internal transfer
            await withTransaction(async (client) => {
              await client.query(`UPDATE wallets SET balance = balance - $1 WHERE id = $2`, [schedule.amount, schedule.wallet_id]);
              const recvWallet = await client.query(`SELECT id FROM wallets WHERE user_id = (SELECT id FROM users WHERE sendly_id = $1)`, [schedule.sendly_id]);
              if (recvWallet.rows[0]) {
                await client.query(`UPDATE wallets SET balance = balance + $1 WHERE id = $2`, [schedule.amount, recvWallet.rows[0].id]);
              }
              await client.query(
                `INSERT INTO transactions (reference, type, status, sender_wallet_id, receiver_name, amount, fee, total_debited, narration, channel)
                 VALUES ($1,'sendly_transfer','completed',$2,$3,$4,0,$5,$6,'scheduled')`,
                [ref, schedule.wallet_id, schedule.receiver_name, schedule.amount, schedule.amount, schedule.narration || 'Scheduled transfer']
              );
            });
          } else {
            // NIP bank transfer
            const nipResult = await nibssService.initiateTransfer({
              sessionId:          ref,
              amount:             schedule.amount / 100,
              senderName:         `${schedule.first_name} ${schedule.last_name}`,
              senderAccount:      schedule.user_id,
              beneficiaryName:    schedule.receiver_name,
              beneficiaryAccount: schedule.receiver_account,
              destinationBankCode: schedule.receiver_bank_code,
              narration:          schedule.narration || 'Scheduled transfer'
            });

            if (nipResult.status === 'success') {
              await withTransaction(async (client) => {
                const NIP_FEE = 5000;
                await client.query(`UPDATE wallets SET balance = balance - $1 WHERE id = $2`, [schedule.amount + NIP_FEE, schedule.wallet_id]);
                await client.query(
                  `INSERT INTO transactions (reference, type, status, sender_wallet_id, receiver_name, receiver_account, receiver_bank_code,
                   amount, fee, total_debited, narration, channel)
                   VALUES ($1,'nip_transfer','completed',$2,$3,$4,$5,$6,$7,$8,$9,'scheduled')`,
                  [ref, schedule.wallet_id, schedule.receiver_name, schedule.receiver_account, schedule.receiver_bank_code,
                   schedule.amount, NIP_FEE, schedule.amount + NIP_FEE, schedule.narration || 'Scheduled transfer']
                );
              });
            }
          }

          // Calculate next run date
          const nextRun = calculateNextRun(schedule.frequency, schedule.next_run_at);

          await query(
            `UPDATE scheduled_transfers SET
               last_run_at = NOW(),
               runs_completed = runs_completed + 1,
               next_run_at = $1,
               is_active = CASE WHEN $1 IS NULL THEN FALSE ELSE TRUE END
             WHERE id = $2`,
            [nextRun, schedule.id]
          );

          await notifService.send(schedule.user_id, {
            type: 'debit',
            title: '📅 Scheduled Transfer Sent',
            body:  `₦${(schedule.amount/100).toLocaleString()} sent to ${schedule.receiver_name} (scheduled)`
          });

        } catch (err) {
          logger.error(`Scheduled transfer ${schedule.id} failed:`, err.message);
        }
      }
    } catch (err) {
      logger.error('Scheduler job error:', err);
    }
  });

  // ── 3. Loan due date reminders (daily 9am) ──
  cron.schedule('0 9 * * *', async () => {
    try {
      const loans = await query(
        `SELECT l.*, u.id AS user_id FROM loans l
         JOIN users u ON u.id = l.user_id
         WHERE l.status = 'active'
         AND l.due_date BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '3 days'`
      );

      for (const loan of loans.rows) {
        const daysLeft = Math.ceil((new Date(loan.due_date) - new Date()) / (1000 * 60 * 60 * 24));
        await notifService.send(loan.user_id, {
          type: 'loan',
          title: `⚠️ Loan Due in ${daysLeft} Day${daysLeft !== 1 ? 's' : ''}`,
          body:  `Your loan repayment of ₦${(loan.outstanding/100).toLocaleString()} is due on ${loan.due_date}. Pay now to avoid charges.`
        });
      }
    } catch (err) {
      logger.error('Loan reminder job error:', err);
    }
  });

  // ── 4. Mark overdue loans (daily midnight) ──
  cron.schedule('5 0 * * *', async () => {
    await query(
      `UPDATE loans SET status = 'overdue'
       WHERE status = 'active' AND due_date < CURRENT_DATE`
    );
    logger.info('✅ Overdue loans marked');
  });

  // ── 5. Reset daily debit counters (midnight) ──
  cron.schedule('1 0 * * *', async () => {
    await query(
      `UPDATE wallets SET daily_debit = 0, daily_debit_date = CURRENT_DATE
       WHERE daily_debit_date < CURRENT_DATE`
    );
    logger.info('✅ Daily debit counters reset');
  });

  // ── 6. KYC auto-approve check (every 10 min) ──
  cron.schedule('*/10 * * * *', async () => {
    const pending = await query(
      `SELECT user_id FROM kyc_records
       WHERE status = 'under_review'
       AND bvn_verified = TRUE AND nin_verified = TRUE
       AND id_verified = TRUE AND face_match_score >= 70
       AND submitted_at < NOW() - INTERVAL '5 minutes'`
    );
    for (const r of pending.rows) {
      try {
        await fetch(`http://localhost:${process.env.PORT}/api/v1/kyc/auto-approve/${r.user_id}`, { method: 'POST' });
      } catch {}
    }
  });

  logger.info('📅 All scheduled jobs initialized');
}

function calculateNextRun(frequency, lastRun) {
  const d = new Date(lastRun);
  switch (frequency) {
    case 'once':      return null;
    case 'daily':     d.setDate(d.getDate() + 1); break;
    case 'weekly':    d.setDate(d.getDate() + 7); break;
    case 'monthly':   d.setMonth(d.getMonth() + 1); break;
    case 'quarterly': d.setMonth(d.getMonth() + 3); break;
    case 'annually':  d.setFullYear(d.getFullYear() + 1); break;
    default:          return null;
  }
  return d;
}

module.exports = { init };
