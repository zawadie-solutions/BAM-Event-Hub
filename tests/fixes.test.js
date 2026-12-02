// Tests for: store-local dates, in-store payments, balance payments, month availability,
// password reset, asset versioning.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
require('../src/services/handlers');
const bookings = require('../src/services/bookings');
const payments = require('../src/services/payments');
const availability = require('../src/services/availability');
const storetime = require('../src/services/storetime');
const u = require('../src/util');
const { createApp } = require('../src/app');

const stores = [];
const users = [];
async function makeStore({ tz = 'America/New_York', cap = 2 } = {}) {
  const [s] = await db.pool.query('INSERT INTO stores SET ?', [{ name: 'Fix test', slug: 'fix-' + crypto.randomBytes(5).toString('hex'), timezone: tz, max_concurrent: cap, party_minutes: 120, buffer_minutes: 30, slot_interval_min: 60, min_notice_hours: 0, payment_mode: 'deposit' }]);
  const [p] = await db.pool.query('INSERT INTO packages SET ?', [{ store_id: s.insertId, name: 'P', price_cents: 30000, deposit_cents: 10000, included_guests: 10, extra_guest_cents: 0, max_guests: 20 }]);
  await db.query('INSERT INTO store_hours (store_id, weekday, open_time, close_time) VALUES ?', [[0, 1, 2, 3, 4, 5, 6].map((d) => [s.insertId, d, '09:00', '20:00'])]);
  stores.push(s.insertId);
  return { storeId: s.insertId, packageId: p.insertId, tz };
}
const staff = { id: null };
const base = (ids, date, start = '12:00') => ({ storeId: ids.storeId, packageId: ids.packageId, date, start, organizerName: 'Pat', organizerEmail: 'pat@example.com', organizerPhone: '5550101111', childName: 'Kid', expectedGuests: 10 });

test.before(async () => {
  const [r] = await db.pool.query("INSERT INTO users (email, name, password_hash, role) VALUES (?, 'Fix Tester', ?, 'corporate_admin')", [`fix-${Date.now()}@example.test`, await bcrypt.hash('original-password-1', 4)]);
  staff.id = r.insertId; users.push(r.insertId);
});

test('store-local dates: completePast and reminders use each store timezone', async () => {
  // UTC+14 and UTC-11: "today" differs between these two stores for most of the day.
  const east = await makeStore({ tz: 'Pacific/Kiritimati' });
  const west = await makeStore({ tz: 'Pacific/Pago_Pago' });
  const ids = [];
  for (const s of [east, west]) {
    const today = u.nowInTz(s.tz).date;
    for (const d of [u.addDays(today, -1), today, u.addDays(today, 2), u.addDays(today, 3)]) {
      const [b] = await db.pool.query(
        "INSERT INTO bookings (reference, store_id, package_id, party_date, start_time, end_time, status, child_name, total_cents, due_now_cents, manage_token) VALUES (?,?,?,?, '12:00','14:00','confirmed','X',1,1,?)",
        [u.reference(), s.storeId, s.packageId, d, u.token()]);
      ids.push({ id: b.insertId, store: s, d, today });
    }
  }
  await bookings.completePast();
  const due = await bookings.dueForReminder(2);
  for (const r of ids) {
    const row = await db.one('SELECT status FROM bookings WHERE id=?', [r.id]);
    assert.strictEqual(row.status, r.d < r.today ? 'completed' : 'confirmed', `store ${r.store.tz} date ${r.d}`);
    const shouldRemind = r.d >= r.today && r.d <= u.addDays(r.today, 2);
    assert.strictEqual(due.includes(r.id), shouldRemind, `reminder ${r.store.tz} ${r.d}`);
  }
  const sd = await storetime.storeDates([east.storeId, west.storeId]);
  const ex = storetime.dateExpr('store_id', sd);
  assert.match(ex.sql, /^CASE store_id WHEN \? THEN \? WHEN \? THEN \? END$/);
});

test('month availability (4 queries) matches day-by-day computation', async () => {
  const ids = await makeStore({ cap: 1 });
  const s = await db.one('SELECT * FROM stores WHERE id=?', [ids.storeId]);
  const today = u.nowInTz(s.timezone).date;
  await bookings.create(base(ids, u.addDays(today, 5), '09:00'), { staffUser: staff });
  await db.query('INSERT INTO store_blackouts (store_id, date, reason) VALUES (?,?,?)', [ids.storeId, u.addDays(today, 6), 'Inventory']);
  const month = u.addDays(today, 5).slice(0, 7);
  const fast = await availability.monthAvailability(s, month);
  for (const d of fast) {
    const slow = await availability.slotsForDate(db.pool, s, d.date);
    assert.strictEqual(d.available, slow.available, d.date);
    assert.strictEqual(d.openSlots, slow.slots.filter((x) => x.remaining > 0).length, d.date);
  }
});

test('in-store payments: staff deposit, record balance, reject overpayment', async () => {
  const ids = await makeStore();
  const date = u.addDays(u.nowInTz(ids.tz).date, 7);
  const r = await bookings.create({ ...base(ids, date), paymentStatus: 'deposit' }, { staffUser: staff });
  let b = await db.one('SELECT paid_cents, payment_status FROM bookings WHERE id=?', [r.bookingId]);
  assert.deepStrictEqual([b.paid_cents, b.payment_status], [10000, 'deposit_paid']);
  await assert.rejects(bookings.recordInStorePayment(r.bookingId, 25000, staff), (e) => e.status === 400);
  await bookings.recordInStorePayment(r.bookingId, 20000, staff);
  b = await db.one('SELECT paid_cents, payment_status FROM bookings WHERE id=?', [r.bookingId]);
  assert.deepStrictEqual([b.paid_cents, b.payment_status], [30000, 'paid']);
  const full = await bookings.create({ ...base(ids, date, '15:00'), paymentStatus: 'paid' }, { staffUser: staff });
  b = await db.one('SELECT paid_cents, payment_status FROM bookings WHERE id=?', [full.bookingId]);
  assert.deepStrictEqual([b.paid_cents, b.payment_status], [30000, 'paid']);
});

test('online balance payment after deposit (mock provider)', async (t) => {
  // Always use the mock provider here, even when .env has real Stripe test keys.
  const config = require('../src/config');
  const mode = config.payments.mode;
  config.payments.mode = 'mock';
  t.after(() => { config.payments.mode = mode; });
  const ids = await makeStore();
  const date = u.addDays(u.nowInTz(ids.tz).date, 8);
  const r = await bookings.create(base(ids, date));
  let bk = await bookings.byManageToken(r.manageToken);
  const first = await payments.startCheckout(bk);
  await payments.completeMock(bk, new URL(first.url).searchParams.get('p'));
  bk = await bookings.byManageToken(r.manageToken);
  assert.deepStrictEqual([bk.status, bk.paid_cents, bk.payment_status], ['confirmed', 10000, 'deposit_paid']);
  const bal = await payments.startCheckout(bk);
  const ref = new URL(bal.url).searchParams.get('p');
  assert.match(ref, /_bal/);
  assert.strictEqual((await payments.mockPayment(bk, ref)).amount_cents, 20000);
  await payments.completeMock(bk, ref);
  bk = await bookings.byManageToken(r.manageToken);
  assert.deepStrictEqual([bk.paid_cents, bk.payment_status], [30000, 'paid']);
  await assert.rejects(payments.startCheckout(bk), (e) => e.status === 409);
});

test('HTTP: password reset flow and versioned asset URLs', async () => {
  const app = createApp();
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body) => fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const user = await db.one('SELECT email FROM users WHERE id=?', [staff.id]);
    // unknown and known emails get the same answer
    assert.strictEqual((await post('/api/auth/forgot', { email: 'nobody@example.test' })).status, 200);
    assert.strictEqual((await post('/api/auth/forgot', { email: user.email })).status, 200);
    const stored = await db.one("SELECT body FROM messages WHERE purpose='password_reset' AND recipient=? ORDER BY id DESC LIMIT 1", [user.email]);
    assert.ok(stored && !stored.body.includes('reset.html?t='), 'reset link must not be stored in the messages table');
    // use a token we control
    const t = u.token();
    await db.query('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?,?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 10 MINUTE))', [staff.id, crypto.createHash('sha256').update(t).digest('hex')]);
    assert.strictEqual((await post('/api/auth/reset', { token: t, password: 'short' })).status, 400);
    assert.strictEqual((await post('/api/auth/reset', { token: t, password: 'brand-new-password-2' })).status, 200);
    assert.strictEqual((await post('/api/auth/reset', { token: t, password: 'another-password-3' })).status, 400, 'token is single-use');
    assert.strictEqual((await post('/api/auth/login', { email: user.email, password: 'brand-new-password-2' })).status, 200);
    assert.strictEqual((await post('/api/auth/login', { email: user.email, password: 'original-password-1' })).status, 401);

    const html = await (await fetch(url + '/book.html')).text();
    assert.match(html, /\/assets\/styles\.css\?v=[\w.-]+"/);
    assert.match(html, /\/assets\/book\.js\?v=[\w.-]+"/);
    const admin = await (await fetch(url + '/admin/')).text();
    assert.match(admin, /\/assets\/admin\.js\?v=/);
    assert.strictEqual((await fetch(url + '/assets/styles.css?v=x')).status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
    await app.locals.sessionStore.close();
  }
});

test.after(async () => {
  await new Promise((r) => setTimeout(r, 1500));
  if (stores.length) {
    const bids = (await db.query('SELECT id FROM bookings WHERE store_id IN (?)', [stores])).map((r) => r.id);
    if (bids.length) {
      await db.query('DELETE FROM consents WHERE contact_id IN (SELECT id FROM contacts WHERE booking_id IN (?))', [bids]);
      for (const t of ['messages', 'payments', 'guests']) await db.query(`DELETE FROM ${t} WHERE booking_id IN (?)`, [bids]);
      await db.query('UPDATE bookings SET organizer_contact_id=NULL WHERE id IN (?)', [bids]);
      await db.query('DELETE FROM contacts WHERE booking_id IN (?)', [bids]);
      await db.query('DELETE FROM bookings WHERE id IN (?)', [bids]);
    }
    await db.query('DELETE FROM stores WHERE id IN (?)', [stores]);
  }
  await db.query("DELETE FROM messages WHERE purpose='password_reset'");
  await db.query("DELETE FROM jobs WHERE status IN ('done','pending','failed')");
  if (users.length) await db.query('DELETE FROM users WHERE id IN (?)', [users]);
  await db.pool.end();
});
