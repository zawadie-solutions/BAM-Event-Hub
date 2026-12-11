// Tests for the checklist fixes: Google sync, move/cancel notices, reminder rules, honest invite
// status, RSVP contact details, rewards choice and revenue totals. Nothing is really sent:
// email/texting are switched off or faked, and Google is replaced by a fake fetch.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const config = require('../src/config');
Object.assign(config.email, { resendApiKey: '', host: '', redirectTo: '' });
Object.assign(config.sms, { twilioSid: '', redirectTo: '' });
Object.assign(config.google, { clientId: 'test', clientSecret: 'test' });
config.oneshop.mode = 'disabled';
const db = require('../src/db');
const jobs = require('../src/services/handlers');
const bookings = require('../src/services/bookings');
const rsvp = require('../src/services/rsvp');
const notify = require('../src/services/notify');
const gcal = require('../src/services/gcal');
const oneshop = require('../src/services/oneshop');
const storetime = require('../src/services/storetime');
const u = require('../src/util');

const TZ = 'America/Chicago';
const stores = [];
const staff = { id: null };
const realFetch = global.fetch;
async function makeStore(extra = {}) {
  const [s] = await db.pool.query('INSERT INTO stores SET ?', [{ name: 'Checklist test', slug: 'chk-' + crypto.randomBytes(5).toString('hex'), timezone: TZ, max_concurrent: 3, party_minutes: 120, buffer_minutes: 0, slot_interval_min: 60, min_notice_hours: 0, one_party_per_day: 0, ...extra }]);
  const [p] = await db.pool.query('INSERT INTO packages SET ?', [{ store_id: s.insertId, name: 'P', price_cents: 30000, deposit_cents: 10000, included_guests: 10, extra_guest_cents: 0, max_guests: 20 }]);
  await db.query('INSERT INTO store_hours (store_id, weekday, open_time, close_time) VALUES ?', [[0, 1, 2, 3, 4, 5, 6].map((d) => [s.insertId, d, '09:00', '20:00'])]);
  stores.push(s.insertId);
  return { storeId: s.insertId, packageId: p.insertId };
}
const day = (n) => u.addDays(u.nowInTz(TZ).date, n);
async function party(ids, { date = day(10), start = '12:00', email = 'host@example.com' } = {}) {
  const r = await bookings.create({ storeId: ids.storeId, packageId: ids.packageId, date, start, organizerName: 'Host', organizerEmail: email, organizerPhone: '5550101111', organizerBirthday: '1988-04-12', childName: 'Max', expectedGuests: 10 }, { staffUser: staff });
  const b = await bookings.byManageToken(r.manageToken);
  return { id: r.bookingId, share: b.share_token, b };
}
const yes = (o) => ({ response: 'accepted', childName: 'Ava', parentName: 'Ava Mum', email: 'ava@example.com', phone: '5550102222', kidsCount: 1, adultsCount: 1, ...o });
const join = async (p, o) => rsvp.joinViaLink(await rsvp.partyByShareToken(p.share), o);
const runJobs = async (p, type) => {
  await new Promise((r) => setTimeout(r, 400)); // jobs kicked by the request
  const rows = await db.query("SELECT id FROM jobs WHERE type=? AND JSON_EXTRACT(payload,'$.bookingId')=? AND status='pending'", [type, p.id]);
  if (rows.length) await jobs.processDue({ ids: rows.map((r) => r.id) });
};
const sentTo = async (p, purpose) => (await db.query('SELECT recipient FROM messages WHERE booking_id=? AND purpose=? ORDER BY id', [p.id, purpose])).map((m) => m.recipient).sort();
const at = (t, hour) => { // pretend it is `hour`:00 today in the store's timezone
  const now = u.nowInTz(TZ);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + (hour * 60 - now.minutes) * 60_000 });
};

test.before(async () => {
  const [r] = await db.pool.query("INSERT INTO users (email, name, password_hash, role) VALUES (?, 'Checklist', 'x', 'corporate_admin')", [`chk-${Date.now()}@example.test`]);
  staff.id = r.insertId;
});

test('moving a party tells the organizer and guests each time, and resets the reminder', async () => {
  const p = await party(await makeStore());
  await join(p, yes());
  await join(p, yes({ childName: 'Mia', email: 'mia@example.com', response: 'declined' }));
  await db.query('UPDATE bookings SET reminder_sent_at=UTC_TIMESTAMP() WHERE id=?', [p.id]);
  await bookings.reschedule(p.id, { date: day(11), start: '14:00', user: staff });
  await runJobs(p, 'notify.party_moved');
  assert.deepStrictEqual(await sentTo(p, 'party_moved'), ['+15550101111', 'ava@example.com', 'host@example.com']); // not Mia, who said no
  assert.strictEqual((await db.one('SELECT reminder_sent_at FROM bookings WHERE id=?', [p.id])).reminder_sent_at, null);
  await new Promise((r) => setTimeout(r, 1100));
  await bookings.reschedule(p.id, { date: day(12), start: '14:00', user: staff });
  await runJobs(p, 'notify.party_moved');
  assert.strictEqual((await sentTo(p, 'party_moved')).length, 6, 'a second move is announced too');
  await bookings.reschedule(p.id, { date: day(12), start: '14:00', user: staff });
  await runJobs(p, 'notify.party_moved');
  assert.strictEqual((await sentTo(p, 'party_moved')).length, 6, 'no message when nothing changed');
});

test('cancelling a confirmed party tells everyone; an unpaid hold tells nobody', async () => {
  const ids = await makeStore();
  const p = await party(ids);
  await join(p, yes());
  await bookings.cancel(p.id, { user: staff });
  await runJobs(p, 'notify.party_cancelled');
  assert.deepStrictEqual(await sentTo(p, 'party_cancelled'), ['+15550101111', 'ava@example.com', 'host@example.com']);
  const h = await bookings.create({ storeId: ids.storeId, packageId: ids.packageId, date: day(10), start: '15:00', organizerName: 'H', organizerEmail: 'hold@example.com', organizerPhone: '5550101111', organizerBirthday: '1988-04-12', childName: 'Z', expectedGuests: 10 });
  await bookings.cancel(h.bookingId, { user: staff });
  await runJobs({ id: h.bookingId }, 'notify.party_cancelled');
  assert.deepStrictEqual(await sentTo({ id: h.bookingId }, 'party_cancelled'), []);
});

test('reminders and thank-yous only go out 9am-8pm store time', async (t) => {
  const p = await party(await makeStore(), { date: day(1) });
  for (const [hour, open] of [[2, false], [8, false], [9, true], [19, true], [20, false], [23, false]]) {
    at(t, hour);
    assert.strictEqual(storetime.minutesUntilContact(TZ) === 0, open, `${hour}:00`);
    assert.strictEqual((await bookings.dueForReminder(2, { contactHoursOnly: true })).includes(p.id), open, `${hour}:00`);
    t.mock.timers.reset();
  }
  at(t, 2); // a job that runs at 2am is put back, not sent
  await notify.reminder({ bookingId: p.id, at: new Date().toISOString() });
  t.mock.timers.reset();
  assert.deepStrictEqual(await sentTo(p, 'reminder'), []);
  const q = await db.one("SELECT TIMESTAMPDIFF(MINUTE, UTC_TIMESTAMP(), run_after) AS m FROM jobs WHERE type='notify.reminder' AND JSON_EXTRACT(payload,'$.bookingId')=? AND status='pending'", [p.id]);
  assert.ok(q.m >= 418 && q.m <= 420, `put back ${q.m} minutes`);
});

test('a moved party is reminded again for its new date', async (t) => {
  const p = await party(await makeStore(), { date: day(1) });
  at(t, 10);
  const old = new Date(Date.now() - 3600_000).toISOString();
  await notify.reminder({ bookingId: p.id, at: old });
  assert.deepStrictEqual(await sentTo(p, 'reminder'), ['host@example.com']);
  t.mock.timers.reset();
  await db.query("UPDATE messages SET created_at = created_at - INTERVAL 1 DAY WHERE booking_id=?", [p.id]);
  await bookings.reschedule(p.id, { date: day(2), start: '15:00', user: staff });
  assert.ok((await bookings.dueForReminder(2)).includes(p.id));
  const queued = new Date(Date.now() - 60_000).toISOString();
  at(t, 10);
  await notify.reminder({ bookingId: p.id, at: queued });
  await notify.reminder({ bookingId: p.id, at: queued }); // a retry must not send twice
  t.mock.timers.reset();
  assert.strictEqual((await sentTo(p, 'reminder')).length, 2);
});

test('a guest is "invited" only when a message really went out', async (t) => {
  const p = await party(await makeStore());
  await rsvp.addGuests(p.b, [{ childName: 'Leo', phone: '5550103333' }, { childName: 'Zed', email: 'zed@example.com' }]);
  assert.deepStrictEqual(await rsvp.sendInvites(p.b), { queued: 1, noText: 1 });
  await new Promise((r) => setTimeout(r, 600));
  const status = async (n) => (await db.one('SELECT status FROM guests WHERE booking_id=? AND child_name=?', [p.id, n])).status;
  assert.strictEqual(await status('Leo'), 'not_sent');
  t.after(() => { global.fetch = realFetch; config.email.resendApiKey = ''; });
  Object.assign(config.email, { resendApiKey: 'fake', from: 'a@example.com' });
  global.fetch = async () => new Response('{"id":"fake"}', { status: 200 });
  await notify.invite({ guestId: (await db.one("SELECT id FROM guests WHERE booking_id=? AND child_name='Zed'", [p.id])).id, channel: 'email' });
  assert.strictEqual(await status('Zed'), 'invited');
});

test('RSVP yes needs email and phone; no needs one of them', async () => {
  const p = await party(await makeStore());
  await assert.rejects(join(p, yes({ phone: '' })), (e) => e.status === 400 && /both/.test(e.message));
  await assert.rejects(join(p, yes({ email: '' })), (e) => e.status === 400);
  assert.strictEqual((await rsvp.counts(p.id)).invited, 0, 'a refused reply leaves no guest behind');
  await join(p, yes({ response: 'declined', phone: '' }));
  assert.strictEqual((await rsvp.counts(p.id)).declined, 1);
});

test('the rewards choice survives a changed answer, and can still be withdrawn', async () => {
  const p = await party(await makeStore());
  const { token } = await join(p, yes({ rewardsOptIn: true }));
  const opted = async () => !!(await rsvp.guestByToken(token)).rewards_opt_in;
  assert.strictEqual(await opted(), true);
  await join(p, yes({ kidsCount: 2, rewardsOptIn: false })); // blank shared form
  assert.strictEqual(await opted(), true);
  await rsvp.respond(await rsvp.guestByToken(token), yes({ kidsCount: 3 }));
  assert.strictEqual(await opted(), true);
  await rsvp.respond(await rsvp.guestByToken(token), yes({ rewardsOptIn: false })); // unticked on their own link
  assert.strictEqual(await opted(), false);
});

test('Google sync: busy times block, a deleted event alerts once without cancelling, wrong timezone is rewritten', async (t) => {
  const ids = await makeStore({ email: 'store@example.com', gcal_refresh_token: u.encrypt('r'), gcal_calendar_id: 'primary' });
  t.after(() => { global.fetch = realFetch; });
  let items = [];
  const writes = [];
  global.fetch = async (url, o = {}) => {
    if (String(url).includes('oauth2')) return Response.json({ access_token: 'x', expires_in: 3600 });
    if ((o.method || 'GET') === 'GET') return Response.json({ items });
    writes.push([o.method, String(url).split('/').pop(), JSON.parse(o.body)]);
    return Response.json({ id: 'new-event' });
  };
  const del = await party(ids, { date: day(5) });
  const tz = await party(ids, { date: day(6) });
  await new Promise((r) => setTimeout(r, 600));
  await db.query("UPDATE bookings SET gcal_event_id='ev-del' WHERE id=?", [del.id]);
  await db.query("UPDATE bookings SET gcal_event_id='ev-tz' WHERE id=?", [tz.id]);
  writes.length = 0;
  const own = (p) => ({ private: { bamBookingId: String(p.id) } });
  items = [
    { id: 'ev-del', status: 'cancelled', extendedProperties: own(del) },
    { id: 'ev-tz', status: 'confirmed', start: { dateTime: `${day(6)}T12:00:00-05:00`, timeZone: 'America/New_York' }, extendedProperties: own(tz) },
    { id: 'x', status: 'confirmed', start: { date: day(7) }, end: { date: day(8) } },
  ];
  const store = await db.one('SELECT * FROM stores WHERE id=?', [ids.storeId]);
  await gcal.syncBusy(store);
  await gcal.syncBusy(store);
  await new Promise((r) => setTimeout(r, 800));
  assert.strictEqual((await db.one('SELECT status FROM bookings WHERE id=?', [del.id])).status, 'confirmed');
  assert.deepStrictEqual(await sentTo(del, 'staff_alert'), ['store@example.com']);
  assert.ok(writes.length && writes.every((w) => w[0] === 'PATCH' && w[1] === 'ev-tz' && w[2].start.timeZone === TZ && w[2].start.dateTime === `${day(6)}T12:00:00`), JSON.stringify(writes));
  const { slotsForDate } = require('../src/services/availability');
  assert.strictEqual((await slotsForDate(db.pool, store, day(7))).available, false);
  assert.strictEqual((await slotsForDate(db.pool, store, day(8))).available, true);
});

test('revenue: one purchase by a family at two parties counts once in the totals', async () => {
  const ids = await makeStore();
  const cid = 'TEST-' + crypto.randomBytes(6).toString('hex');
  for (const d of [-5, -3]) {
    const [b] = await db.pool.query("INSERT INTO bookings (reference, store_id, package_id, party_date, start_time, end_time, status, child_name, total_cents, due_now_cents, manage_token) VALUES (?,?,?,?, '12:00','14:00','completed','X',1,1,?)", [u.reference(), ids.storeId, ids.packageId, day(d), u.token()]);
    await db.query("INSERT INTO contacts (store_id, booking_id, role, name, email, rewards_opt_in, oneshop_status, oneshop_customer_id) VALUES (?,?,'guest','Fam','fam@example.com',1,'synced',?)", [ids.storeId, b.insertId, cid]);
  }
  await db.query('INSERT INTO oneshop_transactions (oneshop_txn_id, oneshop_customer_id, txn_at, amount_cents) VALUES (?,?,?,4000)', [cid + '-1', cid, `${day(-3)} 15:00:00`]);
  const a = await oneshop.attribution({ storeIds: [ids.storeId] });
  await db.query('DELETE FROM oneshop_transactions WHERE oneshop_customer_id=?', [cid]);
  assert.deepStrictEqual(a.parties.map((p) => Number(p.all)), [4000, 4000]);
  assert.deepStrictEqual([a.totals.all, a.totals.d30, a.totals.party_day, a.totals.matched_customers], [4000, 4000, 4000, 1]);
});

test.after(async () => {
  await new Promise((r) => setTimeout(r, 1500));
  const bids = (await db.query('SELECT id FROM bookings WHERE store_id IN (?)', [stores])).map((r) => r.id);
  if (bids.length) {
    await db.query("DELETE FROM jobs WHERE JSON_EXTRACT(payload,'$.bookingId') IN (?) OR JSON_EXTRACT(payload,'$.guestId') IN (SELECT id FROM guests WHERE booking_id IN (?)) OR JSON_EXTRACT(payload,'$.contactId') IN (SELECT id FROM contacts WHERE booking_id IN (?))", [bids, bids, bids]);
    await db.query('DELETE FROM consents WHERE contact_id IN (SELECT id FROM contacts WHERE booking_id IN (?))', [bids]);
    for (const t of ['messages', 'payments', 'guests']) await db.query(`DELETE FROM ${t} WHERE booking_id IN (?)`, [bids]);
    await db.query('UPDATE bookings SET organizer_contact_id=NULL WHERE id IN (?)', [bids]);
    await db.query('DELETE FROM contacts WHERE booking_id IN (?)', [bids]);
    await db.query('DELETE FROM bookings WHERE id IN (?)', [bids]);
  }
  if (stores.length) await db.query('DELETE FROM stores WHERE id IN (?)', [stores]);
  await db.query('DELETE FROM users WHERE id=?', [staff.id]);
  await db.pool.end();
});
