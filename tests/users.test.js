// Tests for: system-generated temporary passwords and deleting users.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../src/db');
const u = require('../src/util');
const { createApp } = require('../src/app');
const msg = require('../src/services/messaging');

// No real email leaves these tests. By default the stand-in behaves like "no email provider set up";
// a test can change mailer to act as a working or failing provider.
const realSendEmail = msg.sendEmail;
const sent = [];
const logged = async (m) => { sent.push(m); return { id: 0, status: 'logged' }; };
let mailer = logged;
msg.sendEmail = (m) => mailer(m);

const tag = crypto.randomBytes(4).toString('hex');
const users = [];
let storeId;
let app;
let server;
let url;
let admin;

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
  // One admin sign-in for the whole file keeps under the limit of 10 sign-ins per 15 minutes.
  admin = await client();
  assert.strictEqual((await admin('POST', '/auth/login', { email: `admin-${tag}@example.test`, password: 'admin-password-1' })).status, 200);
});

test('temporary passwords are random, readable and 14 characters', () => {
  const a = u.tempPassword();
  assert.match(a, /^[a-km-zA-HJ-NP-Z2-9]{4}-[a-km-zA-HJ-NP-Z2-9]{4}-[a-km-zA-HJ-NP-Z2-9]{4}$/);
  assert.notStrictEqual(a, u.tempPassword());
});

test('admin creates a user: the system picks the password and the new user can sign in with it', async () => {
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
  const created = await (await admin('POST', '/admin/users', { name: 'To delete', email: `gone-${tag}@example.test`, role: 'store_user', storeIds: [storeId] })).json();
  users.push(created.id);

  const owner = await client();
  assert.strictEqual((await owner('POST', '/auth/login', { email: `gone-${tag}@example.test`, password: created.password })).status, 200);
  await db.query('UPDATE users SET must_change_password=0 WHERE id=?', [created.id]); // as if they chose their own
  const denied = await owner('DELETE', `/admin/users/${users[0]}`);
  assert.strictEqual(denied.status, 403); // store owners can't delete
  assert.strictEqual((await denied.json()).error, 'Super administrators only');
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

test('temporary password: must choose their own before anything else; other devices get signed out', async () => {
  // Made directly (not through the API) to stay under the sign-in rate limit of 10 per 15 minutes.
  const email = `temp-${tag}@example.test`;
  const [ins] = await db.pool.query("INSERT INTO users (email, name, password_hash, role, must_change_password) VALUES (?, 'Temp Owner', ?, 'store_user', 1)", [email, await bcrypt.hash('Temp-Pass-1234', 4)]);
  users.push(ins.insertId);
  await db.query('INSERT INTO user_stores (user_id, store_id) VALUES (?,?)', [ins.insertId, storeId]);

  const a = await client();
  const b = await client(); // a second device
  assert.strictEqual((await a('POST', '/auth/login', { email, password: 'Temp-Pass-1234' })).status, 200);
  assert.strictEqual((await b('POST', '/auth/login', { email, password: 'Temp-Pass-1234' })).status, 200);
  assert.strictEqual((await (await a('GET', '/auth/me')).json()).user.mustChangePassword, true);
  const blocked = await a('GET', '/admin/bookings');
  assert.strictEqual(blocked.status, 403);
  assert.strictEqual((await blocked.json()).code, 'password_change_required');

  const change = (call, currentPassword, newPassword) => call('POST', '/auth/change-password', { currentPassword, newPassword });
  assert.strictEqual((await change(a, 'wrong-password-1', 'My-Own-Password-1')).status, 400);
  assert.strictEqual((await change(a, 'Temp-Pass-1234', 'short')).status, 400);
  assert.strictEqual((await change(a, 'Temp-Pass-1234', 'Temp-Pass-1234')).status, 400);
  assert.strictEqual((await change(a, 'Temp-Pass-1234', 'My-Own-Password-1')).status, 200);

  assert.strictEqual((await (await a('GET', '/auth/me')).json()).user.mustChangePassword, false);
  assert.strictEqual((await a('GET', '/admin/bookings')).status, 200);
  assert.strictEqual((await b('GET', '/auth/me')).status, 401); // other device signed out
  assert.ok(await db.one("SELECT id FROM audit_log WHERE action='auth.password_changed' AND entity_id=?", [String(ins.insertId)]));

  // Later, a voluntary change from the account page works the same way.
  assert.strictEqual((await change(a, 'My-Own-Password-1', 'Another-Password-2')).status, 200);
  assert.strictEqual((await b('POST', '/auth/login', { email, password: 'Temp-Pass-1234' })).status, 401);
  assert.strictEqual((await b('POST', '/auth/login', { email, password: 'Another-Password-2' })).status, 200);
});

test('set-up email: no password is shown, the link sets their password once, and a resend replaces the old link', async () => {
  sent.length = 0;
  mailer = async (m) => { sent.push(m); return { id: 0, status: 'sent' }; };
  try {
    const email = `invited-${tag}@example.test`;
    const res = await admin('POST', '/admin/users', { name: 'Invited Owner', email, role: 'store_user', storeIds: [storeId] });
    assert.strictEqual(res.status, 201);
    const body = await res.json();
    users.push(body.id);
    assert.strictEqual(body.emailStatus, 'sent');
    assert.strictEqual(body.password, undefined); // nothing secret goes back to the admin
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].to, email);
    assert.strictEqual(sent[0].purpose, 'account_setup');
    assert.doesNotMatch(sent[0].logText, /reset\.html/); // the link is not stored in the message log
    const linkOf = (m) => new URL(m.text.match(/https?:\/\/\S+reset\.html\?\S+/)[0]).searchParams;
    const first = linkOf(sent[0]);
    assert.strictEqual(first.get('welcome'), '1');
    const expiry = await db.one('SELECT TIMESTAMPDIFF(HOUR, UTC_TIMESTAMP(), expires_at) AS h FROM password_resets WHERE user_id=? AND used_at IS NULL', [body.id]);
    assert.ok(expiry.h >= 71 && expiry.h <= 72);

    // Resend: a new link, and the first one stops working.
    assert.strictEqual((await admin('POST', `/admin/users/${body.id}/invite`)).status, 200);
    assert.strictEqual(sent.length, 2);
    const second = linkOf(sent[1]);
    const anon = await client();
    assert.strictEqual((await anon('POST', '/auth/reset', { token: first.get('t'), password: 'Chosen-Password-1' })).status, 400);
    assert.strictEqual((await anon('POST', '/auth/reset', { token: second.get('t'), password: 'Chosen-Password-1' })).status, 200);
    assert.strictEqual((await anon('POST', '/auth/reset', { token: second.get('t'), password: 'Chosen-Password-2' })).status, 400); // used once only

    const row = await db.one('SELECT must_change_password FROM users WHERE id=?', [body.id]);
    assert.strictEqual(Number(row.must_change_password), 0); // they chose their own; no forced change
    assert.ok(await db.one("SELECT id FROM audit_log WHERE action='user.setup_email_sent' AND entity_id=?", [String(body.id)]));

    // Only corporate admins can send it, and not to deactivated users or unknown ids.
    await db.query('UPDATE users SET is_active=0 WHERE id=?', [body.id]);
    assert.strictEqual((await admin('POST', `/admin/users/${body.id}/invite`)).status, 400);
    assert.strictEqual((await admin('POST', '/admin/users/999999999/invite')).status, 404);
    assert.strictEqual((await anon('POST', `/admin/users/${body.id}/invite`)).status, 401);
  } finally {
    mailer = logged;
  }
});

test('set-up email failure: the user is still created and the admin gets a temporary password instead', async () => {
  mailer = async () => { throw new Error('Resend HTTP 403'); };
  try {
    const res = await admin('POST', '/admin/users', { name: 'No Mail', email: `nomail-${tag}@example.test`, role: 'store_user', storeIds: [storeId] });
    assert.strictEqual(res.status, 201);
    const body = await res.json();
    users.push(body.id);
    assert.strictEqual(body.emailStatus, 'failed');
    assert.match(body.emailError, /403/);
    assert.match(body.password, /^\w{4}-\w{4}-\w{4}$/);
    assert.strictEqual((await admin('POST', `/admin/users/${body.id}/invite`)).status, 502);
  } finally {
    mailer = logged;
  }
});

test('admin-created users start with a temporary password', async () => {
  const row = await db.one('SELECT must_change_password FROM users WHERE email=?', [`owner-${tag}@example.test`]);
  assert.strictEqual(Number(row.must_change_password), 1);
});

test('test text: admin can send one, bad numbers and non-admins are refused, no real SMS leaves the test', async () => {
  const realSms = msg.sendSms;
  const texts = [];
  msg.sendSms = async (m) => { texts.push(m); return { id: 0, status: 'logged' }; };
  try {
    const ok = await admin('POST', '/admin/integrations/test-sms', { to: '(555) 123-4567' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual((await ok.json()).status, 'logged');
    assert.strictEqual(texts[0].to, '+15551234567');
    assert.strictEqual(texts[0].purpose, 'test');

    assert.strictEqual((await admin('POST', '/admin/integrations/test-sms', { to: '12345' })).status, 400);
    assert.strictEqual((await admin('POST', '/admin/integrations/test-sms', {})).status, 400);
    assert.strictEqual((await (await client())('POST', '/admin/integrations/test-sms', { to: '+15551234567' })).status, 401);

    msg.sendSms = async () => { throw new Error('Twilio HTTP 401'); };
    const bad = await admin('POST', '/admin/integrations/test-sms', { to: '+15551234567' });
    assert.strictEqual(bad.status, 200);
    const failed = await bad.json();
    assert.strictEqual(failed.status, 'failed');
    assert.match(failed.error, /401/);
  } finally {
    msg.sendSms = realSms;
  }
});

test('staff sign-in lives at /login/; the old /admin/ address redirects there and keeps the query', async () => {
  const base = url.replace(/\/api$/, '');
  const get = (p) => fetch(base + p, { redirect: 'manual' });
  const page = await get('/login/');
  assert.strictEqual(page.status, 200);
  assert.match(await page.text(), /Store sign in/);
  assert.strictEqual((await get('/login/reset.html')).status, 200);
  const slash = await get('/login');
  assert.strictEqual(slash.status, 302);
  assert.strictEqual(slash.headers.get('location'), '/login/');
  for (const [from, to] of [['/admin/', '/login/'], ['/admin', '/login/'], ['/admin/reset.html?t=abc&welcome=1', '/login/reset.html?t=abc&welcome=1']]) {
    const r = await get(from);
    assert.strictEqual(r.status, 302, from);
    assert.strictEqual(r.headers.get('location'), to, from);
  }
  assert.strictEqual((await fetch(url + '/admin/dashboard', { redirect: 'manual' })).status, 401, 'the API under /api/admin is unchanged');
});

test.after(async () => {
  msg.sendEmail = realSendEmail;
  server.closeAllConnections();
  server.close();
  await app.locals.sessionStore.close();
  await db.query('DELETE FROM users WHERE id IN (?)', [users]);
  await db.query('DELETE FROM stores WHERE id=?', [storeId]);
  await db.pool.end();
});
