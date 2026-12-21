// Tests for Stripe Connect: each franchise store is paid into its own Stripe account.
// Webhooks are signed locally with test secrets; nothing is sent to Stripe.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const config = require('../src/config');
const db = require('../src/db');
require('../src/services/handlers');
const bookings = require('../src/services/bookings');
const payments = require('../src/services/payments');
const u = require('../src/util');
const { createApp } = require('../src/app');

const stores = [];
const users = [];
async function makeStore(extra = {}) {
  const [s] = await db.pool.query('INSERT INTO stores SET ?', [{ name: 'Connect test', slug: 'con-' + crypto.randomBytes(5).toString('hex'), timezone: 'America/New_York', max_concurrent: 2, party_minutes: 120, buffer_minutes: 30, slot_interval_min: 60, min_notice_hours: 0, payment_mode: 'deposit', is_active: 1, ...extra }]);
  const [p] = await db.pool.query('INSERT INTO packages SET ?', [{ store_id: s.insertId, name: 'P', price_cents: 30000, deposit_cents: 10000, included_guests: 10, extra_guest_cents: 0, max_guests: 20 }]);
  await db.query('INSERT INTO store_hours (store_id, weekday, open_time, close_time) VALUES ?', [[0, 1, 2, 3, 4, 5, 6].map((d) => [s.insertId, d, '09:00', '20:00'])]);
  stores.push(s.insertId);
  return { storeId: s.insertId, packageId: p.insertId };
}
const connected = (acct) => ({ stripe_account_id: acct, stripe_charges_enabled: 1, stripe_payouts_enabled: 1, stripe_details_submitted: 1 });
const date = u.addDays(u.nowInTz('America/New_York').date, 12);
const input = (ids, start = '12:00') => ({ storeId: ids.storeId, packageId: ids.packageId, date, start, organizerName: 'Pat', organizerEmail: 'pat@example.com', organizerPhone: '5550101111', organizerBirthday: '1988-04-12', childName: 'Kid', expectedGuests: 10 });

// Use test secrets and the mock provider by default, whatever .env says.
const saved = { ...config.payments };
test.before(() => Object.assign(config.payments, { mode: 'mock', stripeSecretKey: 'sk_test_dummy', stripeWebhookSecret: 'whsec_platform_test', stripeConnectWebhookSecret: 'whsec_connect_test' }));
test.after(() => Object.assign(config.payments, saved));
const stripe = require('stripe')('sk_test_dummy');
function sendEvent(event, { connect = true } = {}) {
  const body = JSON.stringify(event);
  const secret = connect ? 'whsec_connect_test' : 'whsec_platform_test';
  return payments.handleStripeWebhook(Buffer.from(body), stripe.webhooks.generateTestHeaderString({ payload: body, secret }), { connect });
}
const evtId = () => 'evt_contest_' + crypto.randomBytes(8).toString('hex');

test('a store that has not connected Stripe cannot take online payments', async () => {
  const ids = await makeStore();
  const r = await bookings.create(input(ids));
  await assert.rejects(payments.startCheckout(await bookings.byManageToken(r.manageToken)), (e) => e.status === 409 && /can't take online payments/.test(e.message));
  // Connected but Stripe has not switched payments on yet: still refused.
  await db.query("UPDATE stores SET stripe_account_id='acct_pending' WHERE id=?", [ids.storeId]);
  await assert.rejects(payments.startCheckout(await bookings.byManageToken(r.manageToken)), (e) => e.status === 409);
});

test('checkout records the store account on the payment', async () => {
  const ids = await makeStore(connected('acct_store_a'));
  const r = await bookings.create(input(ids));
  const out = await payments.startCheckout(await bookings.byManageToken(r.manageToken));
  const ref = new URL(out.url).searchParams.get('p');
  const p = await db.one('SELECT amount_cents, stripe_account_id FROM payments WHERE provider_ref=?', [ref]);
  assert.deepStrictEqual([p.amount_cents, p.stripe_account_id], [10000, 'acct_store_a']);
});

test('Connect webhook: confirms only a payment made into the store\'s own account', async () => {
  const ids = await makeStore(connected('acct_store_b'));
  const a = await bookings.create(input(ids, '10:00'));
  const session = 'cs_test_' + crypto.randomBytes(8).toString('hex');
  await db.query("INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, stripe_account_id, status) VALUES (?, 'stripe', ?, 10000, 'acct_store_b', 'pending')", [a.bookingId, session]);
  const completed = (account) => ({ id: evtId(), type: 'checkout.session.completed', ...(account ? { account } : {}), data: { object: {
    id: session, payment_status: 'paid', amount_total: 10000, currency: config.payments.currency, payment_intent: 'pi_' + session, metadata: { booking_id: String(a.bookingId) } } } });

  const wrong = await sendEvent(completed('acct_someone_else'));
  assert.strictEqual(wrong.ok, false);
  assert.match(wrong.problem, /not the store's account/);
  const platform = await sendEvent(completed(null), { connect: false });
  assert.strictEqual(platform.ok, false, 'a platform-account payment does not count for a Connect checkout');
  assert.notStrictEqual((await db.one('SELECT status FROM bookings WHERE id=?', [a.bookingId])).status, 'confirmed');

  await sendEvent(completed('acct_store_b'));
  const b = await db.one('SELECT status, payment_status, paid_cents FROM bookings WHERE id=?', [a.bookingId]);
  assert.deepStrictEqual([b.status, b.payment_status, b.paid_cents], ['confirmed', 'deposit_paid', 10000]);

  // The store owner refunds from their own Stripe dashboard.
  await sendEvent({ id: evtId(), type: 'charge.refunded', account: 'acct_store_b', data: { object: { payment_intent: 'pi_' + session, amount: 10000, amount_refunded: 4000 } } });
  const after = await db.one('SELECT paid_cents, payment_status FROM bookings WHERE id=?', [a.bookingId]);
  assert.deepStrictEqual([after.paid_cents, after.payment_status], [6000, 'partially_refunded']);
});

test('Connect webhook: a wrong signature is refused', async () => {
  const body = JSON.stringify({ id: evtId(), type: 'account.updated', data: { object: {} } });
  const sig = stripe.webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_platform_test' });
  await assert.rejects(payments.handleStripeWebhook(Buffer.from(body), sig, { connect: true }), (e) => e.status === 400);
});

test('Connect webhook: account updates switch online booking on and off', async () => {
  const acct = 'acct_upd_' + crypto.randomBytes(4).toString('hex');
  const ids = await makeStore({ stripe_account_id: acct });
  const ready = async () => payments.storeReady(await db.one('SELECT * FROM stores WHERE id=?', [ids.storeId]));
  assert.strictEqual(await ready(), false);
  await sendEvent({ id: evtId(), type: 'account.updated', account: acct, data: { object: { id: acct, charges_enabled: true, payouts_enabled: true, details_submitted: true, metadata: {} } } });
  assert.strictEqual(await ready(), true);
  await sendEvent({ id: evtId(), type: 'account.application.deauthorized', account: acct, data: { object: { id: 'ca_test' } } });
  assert.strictEqual(await ready(), false);
});

test('onboarding creates one v2 account per store and reuses it', async () => {
  const ids = await makeStore({ email: 'store@example.test' });
  const calls = [];
  const acct = 'acct_v2_' + crypto.randomBytes(4).toString('hex');
  const real = require.cache[require.resolve('stripe')].exports;
  const fake = { v2: { core: {
    accounts: { create: async (p) => { calls.push(['account', p]); return { id: acct }; } },
    accountLinks: { create: async (p) => { calls.push(['link', p]); return { url: 'https://connect.stripe.test/setup' }; } },
  } } };
  // A fresh copy of the service, so it builds its Stripe client from the fake.
  const path = require.resolve('../src/services/payments');
  const cached = require.cache[path];
  delete require.cache[path];
  require.cache[require.resolve('stripe')].exports = () => fake;
  config.payments.mode = 'stripe';
  try {
    const fresh = require(path);
    await fresh.onboardingLink(ids.storeId);
    await fresh.onboardingLink(ids.storeId);
  } finally {
    config.payments.mode = 'mock';
    require.cache[require.resolve('stripe')].exports = real;
    require.cache[path] = cached;
  }
  assert.deepStrictEqual(calls.map((c) => c[0]), ['account', 'link', 'link']);
  assert.deepStrictEqual(calls[0][1].defaults.responsibilities, { fees_collector: 'stripe', losses_collector: 'stripe' });
  assert.strictEqual(calls[0][1].dashboard, 'full');
  assert.strictEqual(calls[2][1].account, acct);
});

test('embedded form: checkout is made on the store account and handed to pay.html', async () => {
  const ids = await makeStore(connected('acct_store_form'));
  const r = await bookings.create(input(ids));
  const booking = await bookings.byManageToken(r.manageToken);
  const sent = {};
  const session = 'cs_test_' + crypto.randomBytes(8).toString('hex');
  const fake = { checkout: { sessions: {
    create: async (params, opts) => { Object.assign(sent, { params, opts }); return { id: session }; },
    retrieve: async (id, _p, opts) => { Object.assign(sent, { retrieved: [id, opts.stripeAccount] }); return { status: 'open', client_secret: 'cs_secret_x' }; },
  } } };
  const path = require.resolve('../src/services/payments');
  const cached = require.cache[path];
  const real = require.cache[require.resolve('stripe')].exports;
  delete require.cache[path];
  require.cache[require.resolve('stripe')].exports = () => fake;
  Object.assign(config.payments, { mode: 'stripe', stripePublishableKey: '' });
  try {
    const fresh = require(path);
    await assert.rejects(fresh.startCheckout(booking), (e) => e.status === 409, 'no publishable key, no checkout');
    config.payments.stripePublishableKey = 'pk_test_dummy';
    assert.match((await fresh.startCheckout(booking)).url, /\/pay\.html\?b=/);
    const form = await fresh.checkoutForm(booking);
    assert.deepStrictEqual([form.clientSecret, form.stripeAccount, form.amountCents], ['cs_secret_x', 'acct_store_form', 10000]);
  } finally {
    config.payments.mode = 'mock';
    require.cache[require.resolve('stripe')].exports = real;
    require.cache[path] = cached;
  }
  assert.strictEqual(sent.opts.stripeAccount, 'acct_store_form');
  assert.deepStrictEqual(sent.retrieved, [session, 'acct_store_form']);
  assert.strictEqual(sent.params.ui_mode, 'form');
  assert.match(sent.params.return_url, /party\.html\?b=.+&paid=1/);
  assert.ok(!('success_url' in sent.params) && !('cancel_url' in sent.params));
  assert.ok(!('payment_method_collection' in sent.params), 'subscription-only setting');
});

test('HTTP: booking page and booking API respect the store connection; unlink is corporate-only', async () => {
  const off = await makeStore();
  const on = await makeStore(connected('acct_store_http'));
  const email = `con-owner-${Date.now()}@example.test`;
  const [usr] = await db.pool.query("INSERT INTO users (email, name, password_hash, role) VALUES (?, 'Owner', ?, 'store_user')", [email, await bcrypt.hash('owner-password-1', 4)]);
  users.push(usr.insertId);
  await db.query('INSERT INTO user_stores (user_id, store_id) VALUES (?,?)', [usr.insertId, off.storeId]);
  const app = createApp();
  const server = app.listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '';
  const call = (method, p, body) => fetch(url + p, { method, headers: { 'Content-Type': 'application/json', cookie }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
  try {
    assert.strictEqual((await (await call('GET', `/public/stores/${off.storeId}`)).json()).onlineBooking, false);
    assert.strictEqual((await (await call('GET', `/public/stores/${on.storeId}`)).json()).onlineBooking, true);
    const refused = await call('POST', '/public/bookings', input(off, '13:00'));
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(Number((await db.one('SELECT COUNT(*) AS n FROM bookings WHERE store_id=?', [off.storeId])).n), 0, 'no slot is held');
    const ok = await call('POST', '/public/bookings', input(on, '13:00'));
    assert.strictEqual(ok.status, 201);
    assert.match((await ok.json()).checkoutUrl, /pay-mock\.html/);

    // Store owner connects (test mode).
    cookie = (await call('POST', '/auth/login', { email, password: 'owner-password-1' })).headers.get('set-cookie').split(';')[0];
    assert.strictEqual((await call('POST', `/admin/stores/${on.storeId}/payments/connect`)).status, 403, 'not their store');
    const conn = await call('POST', `/admin/stores/${off.storeId}/payments/connect`);
    assert.match((await conn.json()).url, /payments=connected/);
    const st = await (await call('GET', `/admin/stores/${off.storeId}`)).json();
    assert.strictEqual(st.payments_ready, true);
    assert.strictEqual((await call('POST', `/admin/stores/${off.storeId}/payments/unlink`)).status, 403, 'unlink is corporate-only');
  } finally {
    server.closeAllConnections();
    server.close();
    await app.locals.sessionStore.close();
  }
});

test.after(async () => {
  await new Promise((r) => setTimeout(r, 1500)); // let kicked jobs finish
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
  await db.query("DELETE FROM webhook_events WHERE event_id LIKE 'evt_contest_%'");
  await db.query("DELETE FROM jobs WHERE status IN ('done','pending','failed')");
  if (users.length) await db.query('DELETE FROM users WHERE id IN (?)', [users]);
  await db.pool.end();
});

test('a webhook that failed part-way is processed again when Stripe retries it', async (t) => {
  const ids = await makeStore(connected('acct_store_retry'));
  const a = await bookings.create(input(ids));
  const session = 'cs_test_' + crypto.randomBytes(8).toString('hex');
  await db.query("INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, stripe_account_id, status) VALUES (?, 'stripe', ?, 10000, 'acct_store_retry', 'pending')", [a.bookingId, session]);
  const event = { id: evtId(), type: 'checkout.session.completed', account: 'acct_store_retry', data: { object: {
    id: session, payment_status: 'paid', amount_total: 10000, currency: config.payments.currency, payment_intent: 'pi_' + session, metadata: { booking_id: String(a.bookingId) } } } };

  const broken = t.mock.method(bookings, 'markPaid', async () => { throw new Error('database went away'); });
  await assert.rejects(sendEvent(event), /database went away/);
  broken.mock.restore();

  assert.deepStrictEqual(await sendEvent(event), { ok: true });
  assert.strictEqual((await db.one('SELECT status FROM bookings WHERE id=?', [a.bookingId])).status, 'confirmed');
  assert.strictEqual((await db.one('SELECT error FROM webhook_events WHERE event_id=?', [event.id])).error, null);
  // Once handled, a further repeat is ignored.
  assert.deepStrictEqual(await sendEvent(event), { duplicate: true });
});

test('a new checkout closes the earlier one, so a parent cannot pay twice', async () => {
  const ids = await makeStore(connected('acct_store_twice'));
  const r = await bookings.create(input(ids));
  const sessions = new Map();
  const fake = { checkout: { sessions: {
    create: async () => { const id = 'cs_test_' + crypto.randomBytes(8).toString('hex'); sessions.set(id, 'open'); return { id }; },
    expire: async (id) => { if (sessions.get(id) !== 'open') throw new Error('not open'); sessions.set(id, 'expired'); },
    retrieve: async (id) => ({ status: sessions.get(id) }),
  } } };
  const path = require.resolve('../src/services/payments');
  const cached = require.cache[path];
  const real = require.cache[require.resolve('stripe')].exports;
  delete require.cache[path];
  require.cache[require.resolve('stripe')].exports = () => fake;
  Object.assign(config.payments, { mode: 'stripe', stripePublishableKey: 'pk_test_dummy' });
  try {
    const fresh = require(path);
    const start = async () => fresh.startCheckout(await bookings.byManageToken(r.manageToken));
    const booking = await bookings.byManageToken(r.manageToken);
    // Two clicks at the same moment still leave only one checkout open.
    await Promise.all([fresh.startCheckout(booking), fresh.startCheckout(booking)]);
    await start();
    assert.deepStrictEqual([...sessions.values()], ['expired', 'expired', 'open']);
    const rows = await db.query('SELECT status FROM payments WHERE booking_id=? ORDER BY id', [r.bookingId]);
    assert.deepStrictEqual(rows.map((x) => x.status), ['expired', 'expired', 'pending']);
    // Stripe's late notice about an old checkout doesn't mark the booking as failed.
    const [old] = sessions.keys();
    await sendEvent({ id: evtId(), type: 'checkout.session.expired', account: 'acct_store_twice', data: { object: { id: old, metadata: { booking_id: String(r.bookingId) } } } });
    assert.strictEqual((await db.one('SELECT payment_status FROM bookings WHERE id=?', [r.bookingId])).payment_status, 'pending');
    // Already paid, confirmation still on its way: no second checkout.
    sessions.set([...sessions.keys()][2], 'complete');
    await assert.rejects(start(), (e) => e.status === 409 && /already being processed/.test(e.message));
    assert.strictEqual(sessions.size, 3);
  } finally {
    config.payments.mode = 'mock';
    require.cache[require.resolve('stripe')].exports = real;
    require.cache[path] = cached;
  }
});
