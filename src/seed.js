// Seeds the 3 pilot stores (Dallas-Fort Worth Bricks & Minifigs locations), packages, hours and the
// first corporate admin. Admin credentials come from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD in .env.
// Use --demo to also create sample parties, guests and RSVPs for a walkthrough.
// Store details came from public listings (Dec 2026); confirm phone numbers with each store.
const bcrypt = require('bcryptjs');
const config = require('./config');
const db = require('./db');
const u = require('./util');

const STORES = [
  { name: 'Bricks & Minifigs Grapevine', slug: 'grapevine-tx', max_concurrent: 1, address: '2101 Harwood Rd, Ste 124, Bedford, TX 76021', phone: '(682) 503-6191' },
  { name: 'Bricks & Minifigs Keller', slug: 'keller-tx', max_concurrent: 2, address: '5860 N Tarrant Pkwy, Ste 100, Fort Worth, TX 76244', phone: null },
  { name: 'Bricks & Minifigs McKinney', slug: 'mckinney-tx', max_concurrent: 3, address: '1411 N Custer Rd, Ste 200, McKinney, TX 75071', phone: '(214) 548-4938' },
];
const PACKAGES = [
  { name: 'Classic Party', description: '2 hours, party space, host, invitations for up to 10 kids.', price_cents: 22500, deposit_cents: 7500, included_guests: 10, extra_guest_cents: 1500, max_guests: 20, sort_order: 1 },
  { name: 'Deluxe Party', description: '2 hours, party space, dedicated host, goodie bags and a gift for the birthday child.', price_cents: 32000, deposit_cents: 10000, included_guests: 12, extra_guest_cents: 2000, max_guests: 25, sort_order: 2 },
];

// Safe to re-run: stores are created only when there are none, users only when missing.
async function seed({ demo: withDemo = false, log = console.log } = {}) {
  const email = process.env.SEED_ADMIN_EMAIL;
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (!email || !password || password.length < 10) throw new Error('Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (10+ chars) in .env');

  const [{ n }] = await db.query('SELECT COUNT(*) AS n FROM stores');
  const storeIds = [];
  if (Number(n) === 0) {
    for (const s of STORES) {
      const [ins] = await db.pool.query('INSERT INTO stores SET ?', [{ ...s, timezone: 'America/Chicago', party_minutes: 120, buffer_minutes: 30, slot_interval_min: 60, min_notice_hours: 48, payment_mode: 'deposit' }]);
      storeIds.push(ins.insertId);
      // Local test mode: stores start with a pretend Stripe account so they can take bookings.
      // With real Stripe, each store owner connects their own account from Store settings.
      if (config.payments.mode === 'mock') {
        await db.query('UPDATE stores SET stripe_account_id=?, stripe_charges_enabled=1, stripe_payouts_enabled=1, stripe_details_submitted=1 WHERE id=?', [`acct_mock_${ins.insertId}`, ins.insertId]);
      }
      for (const p of PACKAGES) await db.pool.query('INSERT INTO packages SET ?', [{ ...p, store_id: ins.insertId }]);
      // Fri 3-8pm, Sat/Sun 10am-6pm
      const hours = [[5, '15:00', '20:00'], [6, '10:00', '18:00'], [0, '10:00', '18:00']];
      await db.query('INSERT INTO store_hours (store_id, weekday, open_time, close_time) VALUES ?', [hours.map((h) => [ins.insertId, ...h])]);
    }
    log('Created 3 pilot stores with packages and weekend hours');
  } else {
    storeIds.push(...(await db.query('SELECT id FROM stores ORDER BY id')).map((r) => r.id));
  }

  const existing = await db.one('SELECT id FROM users WHERE email=?', [email.toLowerCase()]);
  if (!existing) {
    await db.query('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?)', [email.toLowerCase(), 'Corporate Admin', await bcrypt.hash(password, 12), 'corporate_admin']);
    log(`Created corporate admin ${email}`);
  }
  const storeUserEmail = process.env.SEED_STORE_USER_EMAIL;
  if (storeUserEmail && !(await db.one('SELECT id FROM users WHERE email=?', [storeUserEmail.toLowerCase()]))) {
    const [ins] = await db.pool.query('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?)', [storeUserEmail.toLowerCase(), 'Store 1 Owner', await bcrypt.hash(password, 12), 'store_user']);
    await db.query('INSERT INTO user_stores (user_id, store_id) VALUES (?,?)', [ins.insertId, storeIds[0]]);
    log(`Created store owner ${storeUserEmail} for store ${storeIds[0]}`);
  }

  if (withDemo) await demo(storeIds);
}

// Sample data for walkthroughs (dev/staging only).
async function demo(storeIds) {
  if (config.isProd) throw new Error('Refusing to create demo data in production');
  const [{ n }] = await db.query('SELECT COUNT(*) AS n FROM bookings');
  if (Number(n) > 0) { console.log('Bookings exist; skipping demo data'); return; }
  const kids = ['Ava', 'Liam', 'Mia', 'Noah', 'Zoe', 'Eli', 'Ivy', 'Leo', 'Ruby', 'Max', 'Nora', 'Owen'];
  const parents = ['Jordan Lee', 'Sam Patel', 'Alex Kim', 'Taylor Brooks', 'Casey Nguyen', 'Morgan Diaz', 'Riley Chen', 'Jamie Ortiz'];
  const today = new Date().toISOString().slice(0, 10);
  let k = 0;
  for (let i = -40; i <= 30; i += 3) {
    const date = u.addDays(today, i);
    const wd = u.weekday(date);
    if (![0, 5, 6].includes(wd)) continue;
    const storeId = storeIds[k % storeIds.length];
    const pkg = await db.one('SELECT * FROM packages WHERE store_id=? ORDER BY sort_order LIMIT 1 OFFSET ?', [storeId, k % 2]);
    const start = wd === 5 ? '16:00' : ['10:00', '13:00', '15:00'][k % 3];
    const end = u.fromMinutes(u.toMinutes(start) + 120);
    const status = i < -1 ? 'completed' : 'confirmed';
    const org = parents[k % parents.length];
    const [b] = await db.pool.query(
      `INSERT INTO bookings (reference, store_id, package_id, party_date, start_time, end_time, status, child_name, child_age, expected_guests,
        total_cents, due_now_cents, paid_cents, payment_status, manage_token, share_token, rsvp_deadline, confirmed_at, attended_count)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(),?)`,
      [u.reference(), storeId, pkg.id, date, start, end, status, kids[k % kids.length], 5 + (k % 6), pkg.included_guests,
        pkg.price_cents, pkg.deposit_cents, status === 'completed' ? pkg.price_cents : pkg.deposit_cents, status === 'completed' ? 'paid' : 'deposit_paid',
        u.token(), u.token(), u.addDays(date, -3), status === 'completed' ? 9 + (k % 4) : null]);
    const [c] = await db.pool.query("INSERT INTO contacts (store_id, booking_id, role, name, email, phone, rewards_opt_in, oneshop_status) VALUES (?,?,'organizer',?,?,?,1,'pending')",
      [storeId, b.insertId, org, `${org.split(' ')[0].toLowerCase()}.${k}@example.com`, `+1555010${String(1000 + k).slice(-4)}`]);
    await db.query('UPDATE bookings SET organizer_contact_id=? WHERE id=?', [c.insertId, b.insertId]);
    // Every paid amount must be backed by a payment row (the payments table is the source of truth).
    await db.query("INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, status) VALUES (?, 'mock', ?, ?, 'succeeded')",
      [b.insertId, 'demo_' + b.insertId, status === 'completed' ? pkg.price_cents : pkg.deposit_cents]);
    for (let g = 0; g < 8; g++) {
      const statusG = ['accepted', 'accepted', 'accepted', 'declined', 'invited', 'accepted', 'invited', 'accepted'][(g + k) % 8];
      const parent = parents[(g + k + 1) % parents.length];
      const optIn = (g + k) % 3 !== 0;
      let contactId = null;
      if (statusG !== 'invited') {
        const [cg] = await db.pool.query("INSERT INTO contacts (store_id, booking_id, role, name, email, phone, rewards_opt_in, oneshop_status) VALUES (?,?,'guest',?,?,?,?,?)",
          [storeId, b.insertId, parent, `${parent.split(' ')[0].toLowerCase()}.g${k}${g}@example.com`, null, optIn ? 1 : 0, optIn ? 'pending' : 'not_eligible']);
        contactId = cg.insertId;
      }
      await db.query(
        `INSERT INTO guests (booking_id, child_name, parent_name, email, invite_token, status, kids_count, adults_count, contact_id, invited_at, responded_at)
         VALUES (?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(), ${statusG === 'invited' ? 'NULL' : 'UTC_TIMESTAMP()'})`,
        [b.insertId, kids[(g + k + 3) % kids.length], parent, `${parent.split(' ')[0].toLowerCase()}.g${k}${g}@example.com`, u.token(), statusG, statusG === 'accepted' ? 1 : 0, statusG === 'accepted' ? 1 : 0, contactId]);
    }
    k++;
  }
  console.log(`Created ${k} demo parties with guests`);
}

module.exports = { seed };
