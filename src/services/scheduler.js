// The every-minute work: expire unpaid holds, mark past parties completed, queue party reminders
// and thank-you messages, then send whatever is queued.
//
// It runs from two places, so messages go out even if one of them is missing:
//   - the hPanel cron job (scripts/cron-jobs.js), the guaranteed path on Hostinger;
//   - a timer inside the running web app (start()), so it also works locally with no cron.
// A MySQL named lock makes sure only one of them runs at a time.
const db = require('../db');
const jobs = require('./handlers');
const bookings = require('./bookings');
const gcal = require('./gcal');

const LOCK = 'bam_cron_jobs';

async function tick({ budgetMs = 4 * 60_000 } = {}) {
  const started = Date.now();
  const conn = await db.pool.getConnection(); // GET_LOCK belongs to one connection
  try {
    const [[{ got }]] = await conn.query('SELECT GET_LOCK(?, 0) AS got', [LOCK]);
    if (!got) return { skipped: true };
    try {
      const expired = await bookings.expireHolds();
      const completed = await bookings.completePast();

      // Party reminder: once, up to 2 days before the party (store-local dates), 9am-8pm store time.
      const reminders = await bookings.dueForReminder(2, { contactHoursOnly: true });
      for (const id of reminders) {
        await jobs.enqueue('notify.reminder', { bookingId: id, at: new Date().toISOString() });
        await db.query('UPDATE bookings SET reminder_sent_at=UTC_TIMESTAMP() WHERE id=?', [id]);
      }
      // Thank-you: once, the day after the party, 9am-8pm store time.
      const thanks = await bookings.dueForThankYou({ contactHoursOnly: true });
      for (const id of thanks) {
        await jobs.enqueue('notify.thank_you', { bookingId: id });
        await db.query('UPDATE bookings SET thankyou_sent_at=UTC_TIMESTAMP() WHERE id=?', [id]);
      }

      const total = { ok: 0, fail: 0 };
      while (Date.now() - started < budgetMs) {
        const r = await jobs.processDue({ limit: 50, budgetMs: 60_000 });
        total.ok += r.ok; total.fail += r.fail;
        if (r.seen === 0) break;
      }
      return { expired, completed, reminders: reminders.length, thanks: thanks.length, jobsOk: total.ok, jobsFailed: total.fail, ms: Date.now() - started };
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [LOCK]);
    }
  } finally {
    conn.release();
  }
}

// In-app timer (best effort; the hPanel cron is still the guarantee in production).
function start(intervalMs = 60_000) {
  const run = () => tick({ budgetMs: 30_000 })
    .then((r) => { if (!r.skipped && (r.reminders || r.thanks || r.jobsOk || r.jobsFailed || r.expired || r.completed)) console.log('[scheduler]', JSON.stringify(r)); })
    .catch((e) => console.error('[scheduler] failed:', e.message));
  setTimeout(run, 5_000).unref();
  setInterval(run, intervalMs).unref();

  // Google Calendar: pull busy times every 5 minutes so they block bookings without any cron.
  const sync = () => gcal.syncAll().catch((e) => console.error('[gcal] sync failed:', e.message));
  setTimeout(sync, 10_000).unref();
  setInterval(sync, 5 * 60_000).unref();
}

module.exports = { tick, start };
