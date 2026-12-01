// hPanel Cron Job - run EVERY 15 MINUTES.
// 1) Pulls Google Calendar busy time for every connected store.
// 2) Retries OneShop contact sync for anything still pending.
// 3) Imports OneShop transactions for matched party attendees (revenue attribution).
const db = require('../src/db');
require('../src/services/handlers');
const gcal = require('../src/services/gcal');
const oneshop = require('../src/services/oneshop');

const LOCK = 'bam_cron_sync';

(async () => {
  const started = Date.now();
  const [[{ got }]] = await db.pool.query('SELECT GET_LOCK(?, 0) AS got', [LOCK]);
  if (!got) { console.log('another cron-sync run is active; exiting'); return; }
  try {
    const stores = await db.query('SELECT * FROM stores WHERE is_active=1 AND gcal_refresh_token IS NOT NULL');
    for (const s of stores) {
      try { const n = await gcal.syncBusy(s); console.log(`[gcal] store ${s.id} busy blocks=${n}`); }
      catch (e) { console.error(`[gcal] store ${s.id} sync failed: ${e.message}`); }
    }
    const synced = await oneshop.syncPendingContacts(200);
    const imported = await oneshop.importTransactions({ limit: 300, budgetMs: 20 * 60_000 });
    console.log(`[cron-sync] ${new Date().toISOString()} stores=${stores.length} oneshop_contacts=${synced} oneshop_customers=${imported.customers} oneshop_txns=${imported.transactions} in ${Date.now() - started}ms`);
  } finally {
    await db.pool.query('SELECT RELEASE_LOCK(?)', [LOCK]);
  }
})().catch((e) => { console.error('[cron-sync] fatal', e); process.exitCode = 1; })
  .finally(() => db.pool.end());
