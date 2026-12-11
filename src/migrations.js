// Creates the tables from db/schema.sql and adds columns introduced after the first release.
// Safe to re-run: used by `npm run migrate` and on every server start.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const config = require('./config');

// Columns added after the first release. CREATE TABLE IF NOT EXISTS does not touch existing
// tables, so each missing column is added here.
const ADD_COLUMNS = [
  ['stores', 'one_party_per_day', "TINYINT(1) NOT NULL DEFAULT 1 AFTER min_notice_hours"],
  ['packages', 'deleted_at', 'DATETIME NULL AFTER sort_order'],
  ['bookings', 'share_token', 'CHAR(43) NULL UNIQUE AFTER manage_token'],
  ['bookings', 'thankyou_sent_at', 'DATETIME NULL AFTER reminder_sent_at'],
  ['guests', 'via_link', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER attended'],
  ['stores', 'stripe_account_id', 'VARCHAR(255) NULL AFTER payment_mode'],
  ['stores', 'stripe_charges_enabled', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER stripe_account_id'],
  ['stores', 'stripe_payouts_enabled', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER stripe_charges_enabled'],
  ['stores', 'stripe_details_submitted', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER stripe_payouts_enabled'],
  ['payments', 'stripe_account_id', 'VARCHAR(255) NULL AFTER provider_payment_id'],
  ['users', 'must_change_password', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER is_active'],
  ['stores', 'landing_headline', 'VARCHAR(150) NULL AFTER gcal_busy_blocks'],
  ['stores', 'landing_intro', 'TEXT NULL AFTER landing_headline'],
  ['contacts', 'birthday', 'DATE NULL AFTER phone'],
];

// ENUM columns that gained values after the first release: [table, column, full definition, value that must exist].
const WIDEN_ENUMS = [
  ['users', 'role', "ENUM('corporate_admin','store_user','viewer') NOT NULL DEFAULT 'store_user'", 'viewer'],
];

// createDatabase: try CREATE DATABASE first (local development; on Hostinger it is made in hPanel).
async function migrate({ createDatabase = false, log = console.log } = {}) {
  const { database, ...conn } = config.db;
  const c = await mysql.createConnection({ ...conn, multipleStatements: true });
  try {
    if (createDatabase) {
      await c.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`).catch(() => {});
    }
    await c.query(`USE \`${database}\``);
    // If Hostinger starts more than one process, only one migrates at a time.
    const [[lock]] = await c.query("SELECT GET_LOCK('bam_migrate', 60) AS ok");
    if (!Number(lock.ok)) throw new Error('Could not get the migration lock');
    try {
      const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
      await c.query(sql);

      for (const [table, column, def] of ADD_COLUMNS) {
        const [[found]] = await c.query(
          'SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?', [database, table, column]);
        if (!Number(found.n)) {
          await c.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${def}`);
          log(`Added ${table}.${column}`);
          // Parties that already happened don't get a surprise thank-you after this upgrade.
          if (column === 'thankyou_sent_at') await c.query('UPDATE bookings SET thankyou_sent_at=UTC_TIMESTAMP() WHERE party_date < CURDATE()');
        }
      }
      for (const [table, column, def, value] of WIDEN_ENUMS) {
        const [[col]] = await c.query(
          'SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?', [database, table, column]);
        if (col && !String(col.t).includes(`'${value}'`)) {
          await c.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ${def}`);
          log(`Widened ${table}.${column}`);
        }
      }
      // Every party gets its own shareable RSVP link.
      const [missing] = await c.query('SELECT id FROM bookings WHERE share_token IS NULL');
      for (const row of missing) {
        await c.query('UPDATE bookings SET share_token=? WHERE id=?', [crypto.randomBytes(32).toString('base64url'), row.id]);
      }
      if (missing.length) log(`Created party RSVP links for ${missing.length} existing bookings`);
    } finally {
      await c.query("SELECT RELEASE_LOCK('bam_migrate')").catch(() => {});
    }
    log(`Schema up to date in ${database}`);
  } finally {
    await c.end();
  }
}

module.exports = { migrate };
