// hPanel Cron Job - run EVERY MINUTE.
// Drains the jobs queue (notifications, calendar writes, OneShop contact sync), expires stale
// slot holds and queues party reminders. Bounded so it always finishes well inside the 30-min cap.
const config = require('../src/config');
const db = require('../src/db');
const jobs = require('../src/services/handlers');
const bookings = require('../src/services/bookings');

const LOCK = 'bam_cron_jobs';

(async () => {
  const started = Date.now();
  const [[{ got }]] = await db.pool.query('SELECT GET_LOCK(?, 0) AS got', [LOCK]);
  if (!got) { console.log('another cron-jobs run is active; exiting'); return; }
  try {
    const expired = await bookings.expireHolds();
    const completed = await bookings.completePast();

    // Reminders up to 2 days before the party (once), using each store's local date.
    const due = await bookings.dueForReminder(2);
    for (const id of due) {
      await jobs.enqueue('notify.reminder', { bookingId: id });
      await db.query('UPDATE bookings SET reminder_sent_at=UTC_TIMESTAMP() WHERE id=?', [id]);
    }

    let total = { ok: 0, fail: 0 };
    // Keep draining in batches for up to ~4 minutes.
    while (Date.now() - started < 4 * 60_000) {
      const r = await jobs.processDue({ limit: 50, budgetMs: 60_000 });
      total.ok += r.ok; total.fail += r.fail;
      if (r.seen === 0) break;
    }
    console.log(`[cron-jobs] ${new Date().toISOString()} env=${config.env} expired=${expired} completed=${completed} reminders=${due.length} jobs_ok=${total.ok} jobs_failed=${total.fail} in ${Date.now() - started}ms`);
  } finally {
    await db.pool.query('SELECT RELEASE_LOCK(?)', [LOCK]);
  }
})().catch((e) => { console.error('[cron-jobs] fatal', e); process.exitCode = 1; })
  .finally(() => db.pool.end());
