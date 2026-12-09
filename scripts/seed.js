// Creates the 3 pilot stores and the first admin (see src/seed.js). Safe to re-run.
// The server also runs this on start when SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD are set.
// Use --demo to also create sample parties, guests and RSVPs for a walkthrough.
const db = require('../src/db');
const { seed } = require('../src/seed');

seed({ demo: process.argv.includes('--demo') })
  .catch((e) => { console.error(e.message); process.exitCode = 1; })
  .finally(() => db.pool.end());
