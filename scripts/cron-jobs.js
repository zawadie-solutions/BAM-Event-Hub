// hPanel Cron Job - run EVERY MINUTE.
// Drains the jobs queue (notifications, calendar writes, OneShop contact sync), expires stale
// slot holds, and queues party reminders and thank-you messages. Bounded so it always finishes
// well inside the 30-min cap. The same work also runs on a timer inside the web app.
const config = require('../src/config');
const db = require('../src/db');
const scheduler = require('../src/services/scheduler');

(async () => {
  const r = await scheduler.tick();
  if (r.skipped) console.log('another cron-jobs run is active; exiting');
  else console.log(`[cron-jobs] ${new Date().toISOString()} env=${config.env} expired=${r.expired} completed=${r.completed} reminders=${r.reminders} thank_yous=${r.thanks} jobs_ok=${r.jobsOk} jobs_failed=${r.jobsFailed} in ${r.ms}ms`);
})().catch((e) => { console.error('[cron-jobs] fatal', e); process.exitCode = 1; })
  .finally(() => db.pool.end());
