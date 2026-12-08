// Creates the database (if permitted) and applies db/schema.sql. Safe to re-run.
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const config = require('../src/config');

(async () => {
  const { database, ...conn } = config.db;
  const c = await mysql.createConnection({ ...conn, multipleStatements: true });
  try {
    // On Hostinger the database is created in hPanel; this is for local development.
    await c.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`).catch(() => {});
    await c.query(`USE \`${database}\``);
    const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
    await c.query(sql);
    console.log(`Schema applied to ${database}`);

    // Columns added after the first release. CREATE TABLE IF NOT EXISTS does not touch existing
    // tables, so add each missing column here. Safe to re-run.
    const addColumns = [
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
    ];
    for (const [table, column, def] of addColumns) {
      const [[found]] = await c.query(
        'SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?', [database, table, column]);
      if (!Number(found.n)) {
        await c.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${def}`);
        console.log(`Added ${table}.${column}`);
        // Parties that already happened don't get a surprise thank-you after this upgrade.
        if (column === 'thankyou_sent_at') await c.query('UPDATE bookings SET thankyou_sent_at=UTC_TIMESTAMP() WHERE party_date < CURDATE()');
      }
    }
    // Every party gets its own shareable RSVP link.
    const [missing] = await c.query('SELECT id FROM bookings WHERE share_token IS NULL');
    for (const row of missing) {
      await c.query('UPDATE bookings SET share_token=? WHERE id=?', [require('crypto').randomBytes(32).toString('base64url'), row.id]);
    }
    if (missing.length) console.log(`Created party RSVP links for ${missing.length} existing bookings`);
  } finally {
    await c.end();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
