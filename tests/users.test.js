// Tests for: system-generated temporary passwords and deleting users.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const u = require('../src/util');
const { createApp } = require('../src/app');

const tag = crypto.randomBytes(4).toString('hex');
const users = [];
let storeId;
let app;
let server;
let url;

async function client() {
  let cookie = '';
  const call = async (method, p, body) => {
    const res = await fetch(url + p, { method, headers: { 'Content-Type': 'application/json', cookie }, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  return call;
}

test.before(async () => {
  const [s] = await db.pool.query('INSERT INTO stores SET ?', [{ name: 'Users test', slug: 'usr-' + tag, timezone: 'America/Chicago', max_concurrent: 1, party_minutes: 120, buffer_minutes: 30, slot_interval_min: 60, min_notice_hours: 0, payment_mode: 'deposit' }]);
  storeId = s.insertId;
  const [a] = await db.pool.query("INSERT INTO users (email, name, password_hash, role) VALUES (?, 'Users Admin', ?, 'corporate_admin')", [`admin-${tag}@example.test`, await bcrypt.hash('admin-password-1', 4)]);
  users.push(a.insertId);
  app = createApp();
  server = app.listen(0);
  url = `http://127.0.0.1:${server.address().port}/api`;
});

test('temporary passwords are random, readable and 14 characters', () => {
  const a = u.tempPassword();
  assert.match(a, /^[a-km-zA-HJ-NP-Z2-9]{4}-[a-km-zA-HJ-NP-Z2-9]{4}-[a-km-zA-HJ-NP-Z2-9]{4}$/);
  assert.notStrictEqual(a, u.tempPassword());
});

test('admin creates a user: the system picks the password and the new user can sign in with it', async () => {
  const admin = await client();
  assert.strictEqual((await admin('POST', '/auth/login', { email: `admin-${tag}@example.test`, password: 'admin-password-1' })).status, 200);
  const email = `owner-${tag}@example.test`;
  const res = await admin('POST', '/admin/users', { name: 'Owner', email, role: 'store_user', storeIds: [storeId], password: 'typed-by-a-person' });
  assert.strictEqual(res.status, 201);
  const body = await res.json();
  users.push(body.id);
  assert.strictEqual(body.email, email);
  assert.notStrictEqual(body.password, 'typed-by-a-person');

  const owner = await client();
  assert.strictEqual((await owner('POST', '/auth/login', { email, password: 'typed-by-a-person' })).status, 401);
  assert.strictEqual((await owner('POST', '/auth/login', { email, password: body.password })).status, 200);
});

test('delete: only corporate admins, never yourself, and the user is gone for good', async () => {
  const admin = await client();
  await admin('POST', '/auth/login', { email: `admin-${tag}@example.test`, password: 'admin-password-1' });
  const created = await (await admin('POST', '/admin/users', { name: 'To delete', email: `gone-${tag}@example.test`, role: 'store_user', storeIds: [storeId] })).json();
  users.push(created.id);

  const owner = await client();
  assert.strictEqual((await owner('POST', '/auth/login', { email: `gone-${tag}@example.test`, password: created.password })).status, 200);
  assert.strictEqual((await owner('DELETE', `/admin/users/${users[0]}`)).status, 403); // store owners can't delete
  assert.strictEqual((await admin('DELETE', `/admin/users/${users[0]}`)).status, 400); // not your own account
  assert.strictEqual((await admin('DELETE', '/admin/users/999999999')).status, 404);

  assert.strictEqual((await admin('DELETE', `/admin/users/${created.id}`)).status, 200);
  assert.strictEqual(await db.one('SELECT id FROM users WHERE id=?', [created.id]), null);
  assert.strictEqual(Number((await db.one('SELECT COUNT(*) AS n FROM user_stores WHERE user_id=?', [created.id])).n), 0);
  assert.ok(await db.one("SELECT id FROM audit_log WHERE action='user.deleted' AND entity_id=?", [String(created.id)]));
  // Their open session stops working and they can't sign in again.
  assert.strictEqual((await owner('GET', '/admin/bookings')).status, 401);
  assert.strictEqual((await owner('POST', '/auth/login', { email: `gone-${tag}@example.test`, password: created.password })).status, 401);
});

test.after(async () => {
  server.closeAllConnections();
  server.close();
  await app.locals.sessionStore.close();
  await db.query('DELETE FROM users WHERE id IN (?)', [users]);
  await db.query('DELETE FROM stores WHERE id=?', [storeId]);
  await db.pool.end();
});
