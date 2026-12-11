// Integration tests against the configured (dev/test) database.
// Run: npm test   (requires migrated DB; creates and removes its own test stores)
const test = require('node:test');
const assert = require('node:assert');
const db = require('../src/db');
require('../src/services/handlers');
const bookings = require('../src/services/bookings');
const rsvp = require('../src/services/rsvp');
const u = require('../src/util');
const { peakConcurrency } = require('../src/services/availability');

const created = [];
// onePerDay=0 tests the time-slot capacity rules; onePerDay=1 is the "one party per space per day" setting.
async function makeStore(maxConcurrent, { onePerDay = 0 } = {}) {
  const [s] = await db.pool.query('INSERT INTO stores SET ?', [{ name: `Test ${Date.now()}-${maxConcurrent}`, slug: `test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, timezone: 'America/New_York', max_concurrent: maxConcurrent, party_minutes: 120, buffer_minutes: 30, slot_interval_min: 60, min_notice_hours: 0, payment_mode: 'deposit', gcal_busy_blocks: 1, one_party_per_day: onePerDay }]);
  const [p] = await db.pool.query('INSERT INTO packages SET ?', [{ store_id: s.insertId, name: 'Test', price_cents: 20000, deposit_cents: 5000, included_guests: 10, extra_guest_cents: 1000, max_guests: 20 }]);
  const rows = [0, 1, 2, 3, 4, 5, 6].map((wd) => [s.insertId, wd, '09:00', '20:00']);
  await db.query('INSERT INTO store_hours (store_id, weekday, open_time, close_time) VALUES ?', [rows]);
  created.push(s.insertId);
  return { storeId: s.insertId, packageId: p.insertId };
}
const futureDate = u.addDays(new Date().toISOString().slice(0, 10), 10);
const input = (ids, i, start = '12:00') => ({
  storeId: ids.storeId, packageId: ids.packageId, date: futureDate, start,
  organizerName: `Parent ${i}`, organizerEmail: `parent${i}@example.com`, organizerPhone: '555-010-' + String(1000 + i), organizerBirthday: '1988-04-12',
  childName: 'Kid', expectedGuests: 12, rewardsOptIn: i % 2 === 0,
});

test('peakConcurrency counts true overlap only', () => {
  assert.strictEqual(peakConcurrency([[0, 60], [60, 120]], 0, 120), 1);
  assert.strictEqual(peakConcurrency([[0, 90], [60, 120]], 0, 120), 2);
  assert.strictEqual(peakConcurrency([[0, 30], [200, 300]], 40, 190), 0);
});

for (const cap of [1, 2, 3]) {
  test(`10 simultaneous attempts on one slot -> exactly ${cap} succeed (capacity ${cap})`, async () => {
    const ids = await makeStore(cap);
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => bookings.create(input(ids, i))));
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const conflicts = results.filter((r) => r.status === 'rejected' && r.reason.status === 409).length;
    assert.strictEqual(ok, cap);
    assert.strictEqual(conflicts, 10 - cap);
  });
}

test('buffer blocks an overlapping start at capacity 1 but allows the next free slot', async () => {
  const ids = await makeStore(1);
  await bookings.create(input(ids, 1, '12:00')); // 12:00-14:00 + 30 min cleanup
  await assert.rejects(bookings.create(input(ids, 2, '14:00')), (e) => e.status === 409);
  await bookings.create(input(ids, 3, '15:00'));
});

test('pricing: extra guests and deposit', async () => {
  const ids = await makeStore(1);
  const r = await bookings.create(input(ids, 7));
  assert.strictEqual(r.price.total, 20000 + 2 * 1000);
  assert.strictEqual(r.price.dueNow, 5000);
});

test('paid hold confirms; expired hold frees the slot', async () => {
  const ids = await makeStore(1);
  const a = await bookings.create(input(ids, 1, '10:00'));
  await bookings.markPaid({ bookingId: a.bookingId, provider: 'mock', providerRef: 'mock_' + a.reference, amountCents: 5000 });
  const b = await db.one('SELECT status, payment_status, paid_cents FROM bookings WHERE id=?', [a.bookingId]);
  assert.deepStrictEqual([b.status, b.payment_status, b.paid_cents], ['confirmed', 'deposit_paid', 5000]);
  // idempotent webhook replay
  await bookings.markPaid({ bookingId: a.bookingId, provider: 'mock', providerRef: 'mock_' + a.reference, amountCents: 5000 });
  assert.strictEqual((await db.one('SELECT paid_cents FROM bookings WHERE id=?', [a.bookingId])).paid_cents, 5000);

  const h = await bookings.create(input(ids, 2, '16:00'));
  await db.query('UPDATE bookings SET hold_expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE id=?', [h.bookingId]);
  const again = await bookings.create(input(ids, 3, '16:00'));
  assert.ok(again.bookingId);
});

test('RSVP: unique links, counts, contact + consent recorded, organizer notified per channel', async () => {
  const ids = await makeStore(1);
  const a = await bookings.create(input(ids, 4, '11:00'));
  await bookings.markPaid({ bookingId: a.bookingId, provider: 'mock', providerRef: 'mock_' + a.reference, amountCents: 5000 });
  const booking = await bookings.byManageToken(a.manageToken);
  await rsvp.addGuests(booking, [{ childName: 'Ava', email: 'ava.parent@example.com' }, { childName: 'Leo', phone: '5550109999' }]);
  const guests = await db.query('SELECT * FROM guests WHERE booking_id=?', [a.bookingId]);
  assert.strictEqual(new Set(guests.map((g) => g.invite_token)).size, 2);
  const g = await rsvp.guestByToken(guests[0].invite_token);
  await rsvp.respond(g, { response: 'accepted', parentName: 'Pat Parent', email: 'pat@example.com', phone: '5550101234', kidsCount: 1, adultsCount: 1, rewardsOptIn: true });
  const c = await rsvp.counts(a.bookingId);
  assert.deepStrictEqual([c.accepted, c.declined, c.pending], [1, 0, 1]);
  const contact = await db.one('SELECT * FROM contacts WHERE id=(SELECT contact_id FROM guests WHERE id=?)', [guests[0].id]);
  assert.strictEqual(contact.rewards_opt_in, 1);
  assert.strictEqual(contact.oneshop_status === 'pending' || contact.oneshop_status === 'synced', true);
  const consents = await db.query('SELECT consent_type, granted FROM consents WHERE contact_id=?', [contact.id]);
  assert.strictEqual(consents.length, 2);
  const jobs = await db.query("SELECT JSON_UNQUOTE(JSON_EXTRACT(payload,'$.channel')) AS ch FROM jobs WHERE type='notify.rsvp_received' AND JSON_EXTRACT(payload,'$.guestId')=?", [guests[0].id]);
  assert.deepStrictEqual(jobs.map((j) => j.ch).sort(), ['email', 'sms']);
});

test('one party per space per day: booked date disappears, cancelling brings it back', async () => {
  const { monthAvailability } = require('../src/services/availability');
  const ids = await makeStore(1, { onePerDay: 1 });
  const store = await db.one('SELECT * FROM stores WHERE id=?', [ids.storeId]);
  const dayOpen = async () => (await monthAvailability(store, futureDate.slice(0, 7))).find((d) => d.date === futureDate).available;
  assert.strictEqual(await dayOpen(), true);
  const a = await bookings.create(input(ids, 1, '10:00'));
  await bookings.markPaid({ bookingId: a.bookingId, provider: 'mock', providerRef: 'mock_' + a.reference, amountCents: 5000 });
  assert.strictEqual(await dayOpen(), false);
  await assert.rejects(bookings.create(input(ids, 2, '16:00')), (e) => e.status === 409);
  await bookings.cancel(a.bookingId, { user: null, reason: 'test' });
  assert.strictEqual(await dayOpen(), true);
  await bookings.create(input(ids, 3, '16:00'));
});

test('party RSVP link: guests add themselves, same family updates instead of duplicating', async () => {
  const ids = await makeStore(1);
  const a = await bookings.create(input(ids, 5, '13:00'));
  await bookings.markPaid({ bookingId: a.bookingId, provider: 'mock', providerRef: 'mock_' + a.reference, amountCents: 5000 });
  const { share_token: share } = await db.one('SELECT share_token FROM bookings WHERE id=?', [a.bookingId]);
  assert.strictEqual(String(share).length, 43);
  const party = await rsvp.partyByShareToken(share);
  const r1 = await rsvp.joinViaLink(party, { childName: 'Mia', parentName: 'Sam Lee', email: 'sam.lee@example.com', phone: '5550104444', response: 'accepted', kidsCount: 2, adultsCount: 1 });
  assert.strictEqual(r1.response, 'accepted');
  const r2 = await rsvp.joinViaLink(party, { childName: 'mia', parentName: 'Sam Lee', email: 'sam.lee@example.com', response: 'declined' });
  assert.strictEqual(r2.token, r1.token);
  const gs = await db.query('SELECT status, via_link FROM guests WHERE booking_id=?', [a.bookingId]);
  assert.deepStrictEqual(gs.map((g) => [g.status, g.via_link]), [['declined', 1]]);
  // the link only works for its own party
  assert.strictEqual(await rsvp.partyByShareToken(u.token()), null);
});

test('Stripe webhook: a payment that does not match the amount due does not confirm the party', async (t) => {
  const config = require('../src/config');
  const payments = require('../src/services/payments');
  const saved = { ...config.payments };
  // Signing is done locally; nothing is sent to Stripe.
  Object.assign(config.payments, { stripeSecretKey: config.payments.stripeSecretKey || 'sk_test_dummy', stripeWebhookSecret: 'whsec_test_only' });
  t.after(() => Object.assign(config.payments, saved));
  const stripe = require('stripe')(config.payments.stripeSecretKey);
  const ids = await makeStore(1);
  const a = await bookings.create(input(ids, 6, '14:00'));
  const session = 'cs_test_' + u.token().slice(0, 20);
  await db.query("INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, status) VALUES (?, 'stripe', ?, 5000, 'pending')", [a.bookingId, session]);
  const send = (amount, n) => {
    const body = JSON.stringify({ id: `evt_test_${session}_${n}`, type: 'checkout.session.completed', data: { object: {
      id: session, payment_status: 'paid', amount_total: amount, currency: config.payments.currency, payment_intent: 'pi_test_' + n, metadata: { booking_id: String(a.bookingId) } } } });
    return payments.handleStripeWebhook(Buffer.from(body), stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_test_only' }));
  };
  const low = await send(100, 1);
  assert.strictEqual(low.ok, false);
  assert.match(low.problem, /paid 100 but 5000/);
  assert.notStrictEqual((await db.one('SELECT status FROM bookings WHERE id=?', [a.bookingId])).status, 'confirmed');
  await send(5000, 2);
  assert.strictEqual((await db.one('SELECT status FROM bookings WHERE id=?', [a.bookingId])).status, 'confirmed');
  await db.query("DELETE FROM webhook_events WHERE event_id LIKE ?", [`evt_test_${session}%`]);
});

test('jobs: a permanent send error stops after one try instead of retrying', async () => {
  const jobs = require('../src/services/jobs');
  jobs.register('test.permanent', async () => { const e = new Error('bad address'); e.permanent = true; throw e; });
  const id = await jobs.enqueue('test.permanent', {});
  await jobs.processDue({ ids: [id] });
  const j = await db.one('SELECT status, attempts FROM jobs WHERE id=?', [id]);
  assert.deepStrictEqual([j.status, j.attempts], ['failed', 1]);
});

test.after(async () => {
  await new Promise((r) => setTimeout(r, 1500)); // let kicked jobs finish
  if (created.length) {
    const bids = (await db.query('SELECT id FROM bookings WHERE store_id IN (?)', [created])).map((r) => r.id);
    if (bids.length) {
      await db.query('DELETE FROM consents WHERE contact_id IN (SELECT id FROM contacts WHERE booking_id IN (?))', [bids]);
      await db.query('DELETE FROM messages WHERE booking_id IN (?)', [bids]);
      await db.query('DELETE FROM payments WHERE booking_id IN (?)', [bids]);
      await db.query('DELETE FROM guests WHERE booking_id IN (?)', [bids]);
      await db.query('UPDATE bookings SET organizer_contact_id=NULL WHERE id IN (?)', [bids]);
      await db.query('DELETE FROM contacts WHERE booking_id IN (?)', [bids]);
      await db.query('DELETE FROM bookings WHERE id IN (?)', [bids]);
    }
    await db.query("DELETE FROM jobs WHERE status IN ('done','pending','failed')");
    await db.query('DELETE FROM stores WHERE id IN (?)', [created]);
  }
  await db.pool.end();
});
