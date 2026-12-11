// Tests for: viewer (read-only) accounts, store owners with several stores, each store's own
// landing page, any birthday age, the parent's birthday, and the PDF report.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
require('../src/services/handlers');
const bookings = require('../src/services/bookings');
const u = require('../src/util');
const { createApp } = require('../src/app');

const tag = crypto.randomBytes(4).toString('hex');
const stores = [];
const users = [];
let app, server, url;
const date = u.addDays(u.nowInTz('America/Chicago').date, 14);

async function makeStore(name) {
  const [s] = await db.pool.query('INSERT INTO stores SET ?', [{ name, slug: `upd-${tag}-${stores.length}`, timezone: 'America/Chicago', max_concurrent: 3, party_minutes: 120, buffer_minutes: 30, slot_interval_min: 60, min_notice_hours: 0, payment_mode: 'deposit', is_active: 1, landing_headline: `${name} parties!` }]);
  const [p] = await db.pool.query('INSERT INTO packages SET ?', [{ store_id: s.insertId, name: 'Classic', price_cents: 25000, deposit_cents: 5000, included_guests: 10, extra_guest_cents: 0, max_guests: 20 }]);
  await db.query('INSERT INTO store_hours (store_id, weekday, open_time, close_time) VALUES ?', [[0, 1, 2, 3, 4, 5, 6].map((d) => [s.insertId, d, '09:00', '20:00'])]);
  stores.push(s.insertId);
  return { storeId: s.insertId, packageId: p.insertId };
}
async function makeUser(role, storeIds = []) {
  const email = `${role}-${users.length}-${tag}@example.test`;
  const [r] = await db.pool.query('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?)', [email, `${role} user`, await bcrypt.hash('the-password-1', 4), role]);
  users.push(r.insertId);
  if (storeIds.length) await db.query('INSERT INTO user_stores (user_id, store_id) VALUES ?', [storeIds.map((s) => [r.insertId, s])]);
  return email;
}
async function signIn(email) {
  let cookie = '';
  const call = async (method, p, body) => {
    const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', cookie }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  assert.strictEqual((await call('POST', '/api/auth/login', { email, password: 'the-password-1' })).status, 200);
  return call;
}
const booking = (ids, extra = {}) => ({ storeId: ids.storeId, packageId: ids.packageId, date, start: '12:00', organizerName: 'Pat', organizerEmail: 'pat@example.com', organizerPhone: '5550101111', organizerBirthday: '1988-04-12', childName: 'Kid', expectedGuests: 10, ...extra });

let A, B, C;
test.before(async () => {
  A = await makeStore('Upd Alpha'); B = await makeStore('Upd Beta'); C = await makeStore('Upd Gamma');
  app = createApp();
  server = app.listen(0);
  url = `http://127.0.0.1:${server.address().port}`;
});

test('parent birthday is required online, saved on the contact, and any age can be celebrated', async () => {
  const { organizerBirthday, ...noBirthday } = booking(A);
  await assert.rejects(bookings.create({ ...noBirthday, start: '09:00' }), /add your birthday/);
  await assert.rejects(bookings.create(booking(A, { start: '09:00', organizerBirthday: '2999-01-01' })), /not a valid date/);
  const r = await bookings.create(booking(A, { childAge: 40 }));
  const row = await db.one("SELECT b.child_age, DATE_FORMAT(c.birthday,'%Y-%m-%d') AS bday FROM bookings b JOIN contacts c ON c.id=b.organizer_contact_id WHERE b.id=?", [r.bookingId]);
  assert.strictEqual(row.child_age, 40);
  assert.strictEqual(row.bday, organizerBirthday);
  // Staff bookings (phone / walk-in) may leave it out.
  const staff = { id: null };
  const s = await bookings.create({ ...noBirthday, start: '15:00' }, { staffUser: staff });
  assert.ok(s.bookingId);
});

test('a store owner with several stores sees all of them and can narrow to one', async () => {
  const call = await signIn(await makeUser('store_user', [A.storeId, B.storeId]));
  const me = await (await call('GET', '/api/auth/me')).json();
  assert.deepStrictEqual(me.stores.map((s) => s.id).sort(), [A.storeId, B.storeId].sort());
  await bookings.create(booking(B, { start: '13:00' }));
  const all = await (await call('GET', `/api/admin/bookings?status=all&from=${date}&to=${date}`)).json();
  assert.deepStrictEqual([...new Set(all.map((b) => b.store_id))].sort(), [A.storeId, B.storeId].sort());
  const one = await (await call('GET', `/api/admin/bookings?status=all&from=${date}&to=${date}&storeId=${B.storeId}`)).json();
  assert.ok(one.length && one.every((b) => b.store_id === B.storeId));
  assert.strictEqual((await call('GET', `/api/admin/bookings?storeId=${C.storeId}`)).status, 403, 'not a store they own');
  assert.strictEqual((await call('PUT', `/api/admin/stores/${B.storeId}/landing`, { landing_headline: 'Beta bashes', landing_intro: '' })).status, 200);
});

test('each store has its own landing page', async () => {
  const slug = (await db.one('SELECT slug FROM stores WHERE id=?', [B.storeId])).slug;
  const page = await fetch(`${url}/s/${slug}`);
  assert.strictEqual(page.status, 200);
  assert.match(await page.text(), /assets\/store\.js/);
  const s = await (await fetch(`${url}/api/public/stores/by-slug/${slug}`)).json();
  assert.strictEqual(s.id, B.storeId);
  assert.strictEqual(s.headline, 'Beta bashes');
  assert.strictEqual(s.packages[0].name, 'Classic');
  assert.strictEqual(s.hours.length, 7);
  assert.strictEqual((await fetch(`${url}/api/public/stores/by-slug/no-such-store-${tag}`)).status, 404);
});

test('a viewer sees every store like the super admin but cannot change anything', async () => {
  const call = await signIn(await makeUser('viewer'));
  const me = await (await call('GET', '/api/auth/me')).json();
  assert.strictEqual(me.user.role, 'viewer');
  for (const id of [A.storeId, B.storeId, C.storeId]) assert.ok(me.stores.some((s) => s.id === id));
  for (const p of ['/api/admin/dashboard', '/api/admin/reports/summary', '/api/admin/users', '/api/admin/integrations', `/api/admin/stores/${C.storeId}`]) {
    assert.strictEqual((await call('GET', p)).status, 200, p);
  }
  const [b] = await (await call('GET', `/api/admin/bookings?status=all&from=${date}&to=${date}&storeId=${A.storeId}`)).json();
  const detail = await (await call('GET', `/api/admin/bookings/${b.id}`)).json();
  assert.strictEqual(detail.partyLink, null, "no parent's private link");
  for (const [m, p, body] of [
    ['PATCH', `/api/admin/bookings/${b.id}`, { staff_notes: 'x' }], ['POST', `/api/admin/bookings/${b.id}/cancel`],
    ['PUT', `/api/admin/stores/${A.storeId}/landing`, { landing_headline: 'x' }], ['POST', '/api/admin/users', { name: 'x', email: `x-${tag}@example.test` }],
    ['POST', '/api/admin/bookings', booking(A, { start: '17:00' })], ['GET', `/api/admin/stores/${A.storeId}/payments/onboard`],
  ]) {
    assert.strictEqual((await call(m, p, body)).status, 403, m + ' ' + p);
  }
  assert.strictEqual((await call('POST', '/api/auth/logout')).status, 200, 'can still sign out');
});

test('the super admin can make someone a viewer; viewers are never linked to stores', async () => {
  const admin = await signIn(await makeUser('corporate_admin'));
  const res = await admin('POST', '/api/admin/users', { name: 'Finance', email: `fin-${tag}@example.test`, role: 'viewer', storeIds: [A.storeId] });
  assert.strictEqual(res.status, 201);
  const { id } = await res.json();
  users.push(id);
  const row = await db.one('SELECT role FROM users WHERE id=?', [id]);
  assert.strictEqual(row.role, 'viewer');
  assert.strictEqual((await db.query('SELECT * FROM user_stores WHERE user_id=?', [id])).length, 0);
  // and can change a store owner's stores later
  const owner = (await db.one('SELECT id FROM users WHERE role=? AND id IN (?) LIMIT 1', ['store_user', users])).id;
  assert.strictEqual((await admin('PUT', `/api/admin/users/${owner}`, { role: 'store_user', storeIds: [A.storeId, B.storeId, C.storeId] })).status, 200);
  assert.strictEqual((await db.query('SELECT * FROM user_stores WHERE user_id=?', [owner])).length, 3);
});

test('the PDF report downloads as a real PDF', async () => {
  const call = await signIn(await makeUser('viewer'));
  const res = await call('GET', `/api/admin/reports/report.pdf?from=${u.addDays(date, -30)}&to=${u.addDays(date, 30)}`);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition'), /bam-report-all-stores-.*\.pdf/);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.strictEqual(buf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(buf.length > 2000);
  const one = await call('GET', `/api/admin/reports/report.pdf?storeId=${A.storeId}`);
  assert.match(one.headers.get('content-disposition'), /bam-report-upd-alpha-/);
});

test.after(async () => {
  server.closeAllConnections();
  server.close();
  await app.locals.sessionStore.close();
  await db.query('DELETE FROM users WHERE id IN (?)', [users]);
  const bk = (await db.query('SELECT id FROM bookings WHERE store_id IN (?)', [stores])).map((r) => r.id);
  if (bk.length) {
    await db.query('DELETE FROM jobs WHERE JSON_EXTRACT(payload, "$.bookingId") IN (?)', [bk]);
    await db.query('DELETE FROM messages WHERE booking_id IN (?)', [bk]);
    await db.query('DELETE FROM payments WHERE booking_id IN (?)', [bk]);
    await db.query('UPDATE bookings SET organizer_contact_id=NULL WHERE id IN (?)', [bk]);
    await db.query('DELETE FROM contacts WHERE booking_id IN (?)', [bk]);
    await db.query('DELETE FROM bookings WHERE id IN (?)', [bk]);
  }
  await db.query('DELETE FROM stores WHERE id IN (?)', [stores]);
  await db.pool.end();
});
