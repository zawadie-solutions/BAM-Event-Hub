// Staff API: store owners (own stores only) and corporate admins (all stores).
const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const u = require('../util');
const config = require('../config');
const { requireUser, requireCorporate, assertStore } = require('../middleware/auth');
const availability = require('../services/availability');
const bookings = require('../services/bookings');
const rsvp = require('../services/rsvp');
const gcal = require('../services/gcal');
const jobs = require('../services/jobs');
const oneshop = require('../services/oneshop');
const payments = require('../services/payments');
const { audit } = require('../services/audit');
const storetime = require('../services/storetime');

const r = express.Router();

// ------------------------------------------------------------------ auth
const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many sign-in attempts. Try again in 15 minutes.' } });

r.post('/auth/login', loginLimiter, async (req, res) => {
  const email = u.email(req.body.email, { required: true });
  const password = String(req.body.password || '');
  const user = await db.one('SELECT * FROM users WHERE email=? AND is_active=1', [email]);
  const ok = user && (await bcrypt.compare(password, user.password_hash));
  if (!ok) throw new u.HttpError(401, 'Email or password is incorrect');
  await new Promise((resolve, reject) => req.session.regenerate((e) => (e ? reject(e) : resolve())));
  req.session.userId = user.id;
  await db.query('UPDATE users SET last_login_at=UTC_TIMESTAMP() WHERE id=?', [user.id]);
  await audit({ userId: user.id, actor: `user:${user.id}`, action: 'auth.login', entity: 'user', entityId: user.id });
  res.json({ ok: true });
});

// ---- Forgotten password: emailed one-time link, valid 60 minutes.
const resetLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many requests. Try again in 15 minutes.' } });
const sha256 = (s) => require('crypto').createHash('sha256').update(String(s)).digest('hex');

r.post('/auth/forgot', resetLimiter, async (req, res) => {
  const email = u.email(req.body.email, { required: true });
  const user = await db.one('SELECT id, name, email FROM users WHERE email=? AND is_active=1', [email]);
  if (user) {
    const t = u.token();
    await db.query('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?,?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 60 MINUTE))', [user.id, sha256(t)]);
    const link = `${config.baseUrl}/admin/reset.html?t=${t}`;
    const lines = [`Hi ${user.name}, we received a request to reset your ${config.brandName} password.`, 'This link works once and expires in 60 minutes. If you did not ask for this, you can ignore this email.'];
    await require('../services/messaging').sendEmail({
      to: user.email, purpose: 'password_reset', subject: `Reset your ${config.brandName} password`,
      text: `${lines.join('\n')}\n\n${link}`, logText: `${lines.join('\n')}\n\n[reset link withheld]`,
      html: require('../services/messaging').htmlEmail({ title: 'Reset your password', lines, button: { label: 'Choose a new password', url: link } }),
    }).catch((e) => console.error('[auth] reset email failed', e.message));
    await audit({ userId: user.id, actor: 'anonymous', action: 'auth.reset_requested', entity: 'user', entityId: user.id });
  }
  // Same answer whether or not the account exists (no account enumeration).
  res.json({ ok: true });
});

r.post('/auth/reset', resetLimiter, async (req, res) => {
  const t = String(req.body.token || '');
  const password = String(req.body.password || '');
  if (password.length < 10) throw new u.HttpError(400, 'Password must be at least 10 characters');
  const row = await db.one(
    'SELECT pr.id, pr.user_id FROM password_resets pr JOIN users us ON us.id=pr.user_id WHERE pr.token_hash=? AND pr.used_at IS NULL AND pr.expires_at > UTC_TIMESTAMP() AND us.is_active=1',
    [sha256(t)]);
  if (!row) throw new u.HttpError(400, 'This reset link is invalid or has expired. Please request a new one.');
  await db.tx(async (conn) => {
    await conn.query('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?', [await bcrypt.hash(password, 12), row.user_id]);
    await conn.query('UPDATE password_resets SET used_at=UTC_TIMESTAMP() WHERE user_id=? AND used_at IS NULL', [row.user_id]);
    // Sign the user out everywhere.
    await conn.query("DELETE FROM sessions WHERE JSON_VALID(data) AND JSON_EXTRACT(data, '$.userId') = ?", [row.user_id]);
    await audit({ userId: row.user_id, actor: `user:${row.user_id}`, action: 'auth.password_reset', entity: 'user', entityId: row.user_id }, conn);
  });
  res.json({ ok: true });
});

r.post('/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// Signed-in users choose their own password. Required after signing in with a temporary one.
const changeLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false, message: { error: 'Too many attempts. Try again in 15 minutes.' } });
r.post('/auth/change-password', changeLimiter, requireUser, async (req, res) => {
  const current = String(req.body.currentPassword || '');
  const next = String(req.body.newPassword || '');
  if (next.length < 10) throw new u.HttpError(400, 'Your new password must be at least 10 characters');
  if (next.length > 200) throw new u.HttpError(400, 'Your new password is too long');
  const row = await db.one('SELECT password_hash FROM users WHERE id=?', [req.user.id]);
  if (!(await bcrypt.compare(current, row.password_hash))) throw new u.HttpError(400, 'Your current password is incorrect');
  if (next === current) throw new u.HttpError(400, 'Choose a password different from your current one');
  await db.tx(async (conn) => {
    await conn.query('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?', [await bcrypt.hash(next, 12), req.user.id]);
    // Sign out their other devices; this one stays signed in.
    await conn.query("DELETE FROM sessions WHERE session_id<>? AND JSON_VALID(data) AND JSON_EXTRACT(data, '$.userId') = ?", [req.sessionID, req.user.id]);
    await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'auth.password_changed', entity: 'user', entityId: req.user.id }, conn);
  });
  res.json({ ok: true });
});

r.get('/auth/me', requireUser, async (req, res) => {
  const stores = await db.query('SELECT id, name FROM stores WHERE id IN (?) ORDER BY name', [req.user.storeIds.length ? req.user.storeIds : [0]]);
  res.json({ user: { id: req.user.id, name: req.user.name, email: req.user.email, role: req.user.role, mustChangePassword: req.user.mustChangePassword }, stores, oneshopMode: oneshop.mode(), googleEnabled: gcal.enabled() });
});

// Google OAuth callback comes back as a browser redirect (GET) with the signed state.
r.get('/admin/google/callback', requireUser, async (req, res) => {
  // Always return to Settings with a readable result instead of a bare JSON error page.
  const fail = (msg) => {
    console.warn(`[gcal] connect failed for user ${req.user.id}: ${msg}`);
    res.redirect('/admin/#/settings?google=error&msg=' + encodeURIComponent(String(msg).slice(0, 200)));
  };
  if (req.query.error) return fail(req.query.error === 'access_denied' ? 'Google access was not allowed.' : `Google returned: ${req.query.error}`);
  try {
    const st = u.verify(String(req.query.state || ''));
    if (!st) return fail('The Google sign-in link expired. Please click Connect again.');
    if (st.userId !== req.user.id) return fail('You were signed in as a different user when Google sent you back.');
    assertStore(req.user, st.storeId);
    const s = await gcal.handleCallback(String(req.query.code || ''), String(req.query.state || ''));
    await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'gcal.connected', entity: 'store', entityId: s.storeId });
    // Push parties that were booked before the calendar was connected.
    const upcoming = await db.query("SELECT id FROM bookings WHERE store_id=? AND status='confirmed' AND party_date >= UTC_DATE() - INTERVAL 1 DAY", [s.storeId]);
    const jobIds = [];
    for (const b of upcoming) jobIds.push(await jobs.enqueue('gcal.upsert', { bookingId: b.id }));
    jobs.kick(jobIds);
    gcal.syncAll().catch((e) => console.error('[gcal] sync failed:', e.message)); // busy times block bookings right away
    console.log(`[gcal] store ${s.storeId} connected by user ${req.user.id}; queued ${jobIds.length} upcoming parties`);
    res.redirect(`/admin/#/settings?store=${s.storeId}&google=connected`);
  } catch (e) {
    fail(e.message);
  }
});

// Stripe sends the store owner back here (GET, browser redirect) after its sign-up pages.
// /return: they finished or left; /onboard: the link expired, so make a fresh one.
r.get('/admin/stores/:id/payments/return', requireUser, async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  try {
    await payments.refreshStore(id);
    const s = await db.one('SELECT stripe_charges_enabled FROM stores WHERE id=?', [id]);
    await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'payments.onboarding_returned', entity: 'store', entityId: id, details: { charges: !!s.stripe_charges_enabled } });
    res.redirect(`/admin/#/settings?store=${id}&payments=${s.stripe_charges_enabled ? 'connected' : 'pending'}`);
  } catch (e) {
    res.redirect(`/admin/#/settings?store=${id}&payments=error&msg=${encodeURIComponent(String(e.message).slice(0, 200))}`);
  }
});
r.get('/admin/stores/:id/payments/onboard', requireUser, async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  try {
    res.redirect((await payments.onboardingLink(id)).url);
  } catch (e) {
    res.redirect(`/admin/#/settings?store=${id}&payments=error&msg=${encodeURIComponent(String(e.message).slice(0, 200))}`);
  }
});

r.use('/admin', requireUser);

// helper: resolve the store filter for the current user
function storeFilter(req) {
  if (req.query.storeId) {
    const id = u.int(req.query.storeId, { min: 1, name: 'storeId' });
    assertStore(req.user, id);
    return [id];
  }
  return req.user.storeIds;
}
const inList = (ids) => (ids.length ? ids : [0]);

// ------------------------------------------------------------------ stores & configuration
r.get('/admin/stores', async (req, res) => {
  res.json(await db.query(
    'SELECT id, name, slug, address, timezone, max_concurrent, is_active, gcal_connected_email IS NOT NULL AS gcal_connected, (stripe_account_id IS NOT NULL AND stripe_charges_enabled=1) AS payments_ready FROM stores WHERE id IN (?) ORDER BY name', [inList(req.user.storeIds)]));
});

r.get('/admin/stores/:id', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  const s = await db.one('SELECT * FROM stores WHERE id=?', [id]);
  if (!s) throw new u.HttpError(404, 'Store not found');
  const { gcal_refresh_token, ...safe } = s;
  res.json({
    ...safe, gcal_connected: !!gcal_refresh_token, landing_url: `${config.baseUrl}/s/${s.slug}`, payments_ready: payments.storeReady(s), payments_mode: config.payments.mode,
    hours: await db.query('SELECT weekday, TIME_FORMAT(open_time, "%H:%i") AS open_time, TIME_FORMAT(close_time, "%H:%i") AS close_time FROM store_hours WHERE store_id=? ORDER BY weekday', [id]),
    blackouts: await db.query('SELECT id, date, reason FROM store_blackouts WHERE store_id=? AND date >= CURDATE() ORDER BY date', [id]),
    packages: await db.query('SELECT * FROM packages WHERE store_id=? AND deleted_at IS NULL ORDER BY sort_order, price_cents', [id]),
  });
});

function storeFields(body) {
  return {
    name: u.str(body.name, { required: true, name: 'Store name', max: 150 }),
    address: u.str(body.address, { max: 255 }),
    phone: u.str(body.phone, { max: 40 }),
    email: u.email(body.email),
    timezone: u.str(body.timezone, { required: true, name: 'Timezone', max: 64 }),
    max_concurrent: u.int(body.max_concurrent, { min: 1, max: 3, name: 'Simultaneous parties' }),
    party_minutes: u.int(body.party_minutes, { min: 30, max: 480, name: 'Party length' }),
    buffer_minutes: u.int(body.buffer_minutes, { min: 0, max: 240, name: 'Buffer' }),
    slot_interval_min: u.int(body.slot_interval_min, { min: 15, max: 480, name: 'Start-time interval' }),
    min_notice_hours: u.int(body.min_notice_hours, { min: 0, max: 720, name: 'Minimum notice' }),
    max_advance_days: u.int(body.max_advance_days, { min: 1, max: 730, name: 'Booking window' }),
    payment_mode: body.payment_mode === 'full' ? 'full' : 'deposit',
    gcal_busy_blocks: body.gcal_busy_blocks ? 1 : 0,
    one_party_per_day: body.one_party_per_day ? 1 : 0,
    // The landing page text is saved from its own card, so leave it alone when it isn't sent.
    ...(body.landing_headline !== undefined ? { landing_headline: u.str(body.landing_headline, { max: 150, name: 'Headline' }) } : {}),
    ...(body.landing_intro !== undefined ? { landing_intro: u.str(body.landing_intro, { max: 2000, name: 'Introduction' }) } : {}),
  };
}

// Defaults for a brand-new store; everything can be changed afterwards in Settings.
const NEW_STORE_DEFAULTS = {
  max_concurrent: 1, party_minutes: 120, buffer_minutes: 30, slot_interval_min: 60, min_notice_hours: 48,
  max_advance_days: 120, payment_mode: 'deposit', gcal_busy_blocks: 1, one_party_per_day: 1,
};
function validTz(tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (_) { return false; } }

// Add a store. It starts hidden from parents (is_active=0) with weekend party hours, so it can be
// set up (packages, hours, calendar) before it is switched on.
r.post('/admin/stores', requireCorporate, async (req, res) => {
  const f = storeFields({ ...NEW_STORE_DEFAULTS, ...Object.fromEntries(Object.entries(req.body).filter(([, v]) => v !== '' && v != null)) });
  if (!validTz(f.timezone)) throw new u.HttpError(400, 'Unknown timezone');
  const base = (u.str(req.body.slug, { max: 80 }) || f.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70) || 'store';
  let slug = base;
  for (let i = 2; await db.one('SELECT id FROM stores WHERE slug=?', [slug]); i++) slug = `${base}-${i}`;
  const id = await db.tx(async (conn) => {
    const [ins] = await conn.query('INSERT INTO stores SET ?', [{ ...f, slug, is_active: 0 }]);
    // Fri 3-8pm, Sat & Sun 10am-6pm
    await conn.query('INSERT INTO store_hours (store_id, weekday, open_time, close_time) VALUES ?',
      [[[ins.insertId, 5, '15:00', '20:00'], [ins.insertId, 6, '10:00', '18:00'], [ins.insertId, 0, '10:00', '18:00']]]);
    await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'store.created', entity: 'store', entityId: ins.insertId }, conn);
    return ins.insertId;
  });
  res.status(201).json({ id });
});

r.put('/admin/stores/:id', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  const f = storeFields(req.body);
  if (!validTz(f.timezone)) throw new u.HttpError(400, 'Unknown timezone');
  if (req.user.role === 'corporate_admin' && req.body.is_active !== undefined) f.is_active = req.body.is_active ? 1 : 0;
  const before = await db.one('SELECT timezone FROM stores WHERE id=?', [id]);
  await db.pool.query('UPDATE stores SET ? WHERE id=?', [f, id]);
  // Party times are store-local: a new timezone moves them on the Google Calendar too.
  if (before && before.timezone !== f.timezone) {
    const upcoming = await db.query("SELECT id FROM bookings WHERE store_id=? AND status='confirmed' AND gcal_event_id IS NOT NULL AND party_date >= UTC_DATE() - INTERVAL 1 DAY", [id]);
    const jobIds = [];
    for (const b of upcoming) jobIds.push(await jobs.enqueue('gcal.upsert', { bookingId: b.id }));
    jobs.kick(jobIds);
  }
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'store.updated', entity: 'store', entityId: id, details: f });
  res.json({ ok: true });
});

// The store's own landing page text (/s/<slug>). Empty fields fall back to the standard wording.
r.put('/admin/stores/:id/landing', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  const f = {
    landing_headline: u.str(req.body.landing_headline, { max: 150, name: 'Headline' }),
    landing_intro: u.str(req.body.landing_intro, { max: 2000, name: 'Introduction' }),
  };
  await db.pool.query('UPDATE stores SET ? WHERE id=?', [f, id]);
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'store.landing_updated', entity: 'store', entityId: id });
  res.json({ ok: true });
});

r.put('/admin/stores/:id/hours', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  const hours = Array.isArray(req.body.hours) ? req.body.hours : [];
  const rows = hours.filter((h) => h.open_time && h.close_time).map((h) => {
    const wd = u.int(h.weekday, { min: 0, max: 6, name: 'weekday' });
    if (!/^\d{2}:\d{2}$/.test(h.open_time) || !/^\d{2}:\d{2}$/.test(h.close_time) || h.open_time >= h.close_time) throw new u.HttpError(400, 'Invalid opening hours');
    return [id, wd, h.open_time, h.close_time];
  });
  await db.tx(async (conn) => {
    await conn.query('DELETE FROM store_hours WHERE store_id=?', [id]);
    if (rows.length) await conn.query('INSERT INTO store_hours (store_id, weekday, open_time, close_time) VALUES ?', [rows]);
  });
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'store.hours_updated', entity: 'store', entityId: id });
  res.json({ ok: true });
});

r.post('/admin/stores/:id/blackouts', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  if (!u.isDate(req.body.date)) throw new u.HttpError(400, 'Invalid date');
  await db.query('INSERT INTO store_blackouts (store_id, date, reason) VALUES (?,?,?) ON DUPLICATE KEY UPDATE reason=VALUES(reason)', [id, req.body.date, u.str(req.body.reason, { max: 190 })]);
  res.status(201).json({ ok: true });
});
r.delete('/admin/stores/:id/blackouts/:bid', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  await db.query('DELETE FROM store_blackouts WHERE id=? AND store_id=?', [u.int(req.params.bid, { min: 1 }), id]);
  res.json({ ok: true });
});

function packageFields(b) {
  return {
    name: u.str(b.name, { required: true, name: 'Package name', max: 150 }),
    description: u.str(b.description, { max: 2000 }),
    price_cents: u.int(b.price_cents, { min: 0, max: 10_000_000, name: 'Price' }),
    deposit_cents: u.int(b.deposit_cents, { min: 0, max: 10_000_000, name: 'Deposit', def: 0 }),
    included_guests: u.int(b.included_guests, { min: 1, max: 500, name: 'Included guests' }),
    extra_guest_cents: u.int(b.extra_guest_cents, { min: 0, max: 1_000_000, name: 'Extra guest price', def: 0 }),
    max_guests: u.int(b.max_guests, { min: 1, max: 500, name: 'Max guests' }),
    is_active: b.is_active === false ? 0 : 1,
    sort_order: u.int(b.sort_order, { min: -1000, max: 1000, def: 0 }),
  };
}
r.post('/admin/stores/:id/packages', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  const [ins] = await db.pool.query('INSERT INTO packages SET ?', [{ ...packageFields(req.body), store_id: id }]);
  res.status(201).json({ id: ins.insertId });
});
r.put('/admin/stores/:id/packages/:pid', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  await db.pool.query('UPDATE packages SET ? WHERE id=? AND store_id=?', [packageFields(req.body), u.int(req.params.pid, { min: 1 }), id]);
  res.json({ ok: true });
});
// Delete a package. Packages that past or upcoming parties used are hidden instead of erased,
// so those parties keep their package name in reports.
r.delete('/admin/stores/:id/packages/:pid', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  const pid = u.int(req.params.pid, { min: 1 });
  const pkg = await db.one('SELECT id, name FROM packages WHERE id=? AND store_id=? AND deleted_at IS NULL', [pid, id]);
  if (!pkg) throw new u.HttpError(404, 'Package not found');
  const [{ n }] = await db.query('SELECT COUNT(*) AS n FROM bookings WHERE package_id=?', [pid]);
  if (Number(n)) await db.query('UPDATE packages SET is_active=0, deleted_at=UTC_TIMESTAMP() WHERE id=?', [pid]);
  else await db.query('DELETE FROM packages WHERE id=?', [pid]);
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'package.deleted', entity: 'store', entityId: id, details: { packageId: pid, name: pkg.name, keptForHistory: !!Number(n) } });
  res.json({ ok: true });
});

// Google Calendar connection
r.post('/admin/stores/:id/google/connect', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  if (!gcal.enabled()) throw new u.HttpError(400, 'Google Calendar is not configured on the server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).');
  res.json({ url: gcal.authUrl(id, req.user.id) });
});
r.get('/admin/stores/:id/google/calendars', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  res.json(await gcal.listCalendars(await db.one('SELECT * FROM stores WHERE id=?', [id])));
});
r.put('/admin/stores/:id/google/calendar', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  await db.query('UPDATE stores SET gcal_calendar_id=? WHERE id=?', [u.str(req.body.calendarId, { required: true, max: 255, name: 'Calendar' }), id]);
  res.json({ ok: true });
});
r.post('/admin/stores/:id/google/disconnect', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  await db.query('UPDATE stores SET gcal_refresh_token=NULL, gcal_connected_email=NULL WHERE id=?', [id]);
  await db.query('DELETE FROM calendar_busy WHERE store_id=?', [id]);
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'gcal.disconnected', entity: 'store', entityId: id });
  res.json({ ok: true });
});
r.post('/admin/stores/:id/google/sync', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  res.json({ busyBlocks: await gcal.syncBusy(await db.one('SELECT * FROM stores WHERE id=?', [id])) });
});

// Stripe payouts (Stripe Connect): the store's own Stripe account receives the parents' payments.
r.post('/admin/stores/:id/payments/connect', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  const out = await payments.onboardingLink(id);
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'payments.onboarding_started', entity: 'store', entityId: id });
  res.json(out);
});
r.post('/admin/stores/:id/payments/refresh', async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  assertStore(req.user, id);
  await payments.refreshStore(id);
  const s = await db.one('SELECT * FROM stores WHERE id=?', [id]);
  res.json({ ready: payments.storeReady(s), charges: !!s.stripe_charges_enabled, payouts: !!s.stripe_payouts_enabled, detailsSubmitted: !!s.stripe_details_submitted });
});
// Corporate only: forget the store's Stripe account (e.g. the wrong account was connected).
// The account itself stays with the store owner in Stripe; online booking stops until one is connected.
r.post('/admin/stores/:id/payments/unlink', requireCorporate, async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  const s = await db.one('SELECT stripe_account_id FROM stores WHERE id=?', [id]);
  if (!s) throw new u.HttpError(404, 'Store not found');
  await db.query('UPDATE stores SET stripe_account_id=NULL, stripe_charges_enabled=0, stripe_payouts_enabled=0, stripe_details_submitted=0 WHERE id=?', [id]);
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'payments.unlinked', entity: 'store', entityId: id, details: { account: s.stripe_account_id } });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ availability (staff view)
r.get('/admin/slots', async (req, res) => {
  const id = u.int(req.query.storeId, { min: 1, name: 'storeId' });
  assertStore(req.user, id);
  const store = await db.one('SELECT * FROM stores WHERE id=?', [id]);
  res.json(await availability.slotsForDate(db.pool, store, String(req.query.date || ''), { staff: true }));
});

// ------------------------------------------------------------------ bookings
r.get('/admin/bookings', async (req, res) => {
  const ids = storeFilter(req);
  const where = ['b.store_id IN (?)'];
  const params = [inList(ids)];
  if (req.query.from && u.isDate(req.query.from)) { where.push('b.party_date >= ?'); params.push(req.query.from); }
  if (req.query.to && u.isDate(req.query.to)) { where.push('b.party_date <= ?'); params.push(req.query.to); }
  const status = String(req.query.status || 'active');
  if (status === 'active') where.push(`(b.status IN ('confirmed','completed') OR (b.status IN ('hold','pending_payment') AND b.hold_expires_at > UTC_TIMESTAMP()))`);
  else if (status !== 'all') { where.push('b.status = ?'); params.push(status); }
  const q = u.str(req.query.q, { max: 100 });
  if (q) { where.push('(b.reference LIKE ? OR b.child_name LIKE ? OR c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ?)'); params.push(...Array(5).fill(`%${q}%`)); }
  const rows = await db.query(
    `SELECT b.id, b.reference, b.store_id, s.name AS store_name, b.party_date, TIME_FORMAT(b.start_time,'%H:%i') AS start_time,
            TIME_FORMAT(b.end_time,'%H:%i') AS end_time, b.status, b.payment_status, b.child_name, b.child_age, b.expected_guests,
            b.total_cents, b.paid_cents, p.name AS package_name, c.name AS organizer_name, c.phone AS organizer_phone,
            (SELECT COUNT(*) FROM guests g WHERE g.booking_id=b.id) AS invited,
            (SELECT COUNT(*) FROM guests g WHERE g.booking_id=b.id AND g.status='accepted') AS accepted,
            (SELECT COALESCE(SUM(kids_count),0) FROM guests g WHERE g.booking_id=b.id AND g.status='accepted') AS kids_coming
     FROM bookings b JOIN stores s ON s.id=b.store_id JOIN packages p ON p.id=b.package_id
     LEFT JOIN contacts c ON c.id=b.organizer_contact_id
     WHERE ${where.join(' AND ')} ORDER BY b.party_date, b.start_time LIMIT 1000`, params);
  res.json(rows);
});

async function bookingForUser(req) {
  const id = u.int(req.params.id, { min: 1 });
  const b = await db.one('SELECT * FROM bookings WHERE id=?', [id]);
  if (!b) throw new u.HttpError(404, 'Booking not found');
  assertStore(req.user, b.store_id);
  return b;
}

r.get('/admin/bookings/:id', async (req, res) => {
  const b0 = await bookingForUser(req);
  const b = await db.one(
    `SELECT b.*, TIME_FORMAT(b.start_time,'%H:%i') AS start_time, TIME_FORMAT(b.end_time,'%H:%i') AS end_time,
            s.name AS store_name, p.name AS package_name, c.name AS organizer_name, c.email AS organizer_email, c.phone AS organizer_phone,
            DATE_FORMAT(c.birthday, '%Y-%m-%d') AS organizer_birthday, c.rewards_opt_in AS organizer_rewards, c.oneshop_status AS organizer_oneshop
     FROM bookings b JOIN stores s ON s.id=b.store_id JOIN packages p ON p.id=b.package_id LEFT JOIN contacts c ON c.id=b.organizer_contact_id WHERE b.id=?`, [b0.id]);
  delete b.manage_token;
  const guests = await db.query(
    `SELECT g.id, g.child_name, g.parent_name, g.email, g.phone, g.status, g.kids_count, g.adults_count, g.invited_at, g.visited_at, g.responded_at, g.attended,
            c.rewards_opt_in, c.oneshop_status
     FROM guests g LEFT JOIN contacts c ON c.id=g.contact_id WHERE g.booking_id=? ORDER BY g.child_name`, [b.id]);
  res.json({
    booking: b, counts: await rsvp.counts(b.id), guests,
    messages: await db.query('SELECT channel, purpose, recipient, subject, status, error, created_at, sent_at FROM messages WHERE booking_id=? ORDER BY id DESC LIMIT 100', [b.id]),
    // The parent's private link lets anyone holding it manage the guest list: not for read-only viewers.
    partyLink: req.user.role === 'viewer' ? null : `${config.baseUrl}/party.html?b=${b0.manage_token}`,
    shareLink: b0.share_token ? `${config.baseUrl}/rsvp.html?p=${b0.share_token}` : null,
  });
});

r.post('/admin/bookings', async (req, res) => {
  assertStore(req.user, u.int(req.body.storeId, { min: 1, name: 'store' }));
  const result = await bookings.create({ ...req.body, _ip: req.ip, _ua: req.get('user-agent') }, { staffUser: req.user });
  res.status(201).json({ id: result.bookingId, reference: result.reference, partyLink: `${config.baseUrl}/party.html?b=${result.manageToken}` });
});

r.patch('/admin/bookings/:id', async (req, res) => {
  const b = await bookingForUser(req);
  const f = {};
  if (req.body.staff_notes !== undefined) f.staff_notes = u.str(req.body.staff_notes, { max: 4000 });
  if (!Object.keys(f).length) throw new u.HttpError(400, 'Nothing to update');
  await db.pool.query('UPDATE bookings SET ? WHERE id=?', [f, b.id]);
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'booking.updated', entity: 'booking', entityId: b.id, details: f });
  res.json({ ok: true });
});

// Clear the party's message list. Waits while messages are still going out, because the list is also
// what stops a retried job from sending the same message twice.
r.delete('/admin/bookings/:id/messages', async (req, res) => {
  const b = await bookingForUser(req);
  const busy = await db.one(
    `SELECT id FROM jobs WHERE type LIKE 'notify.%' AND status IN ('pending','running')
       AND (JSON_EXTRACT(payload,'$.bookingId')=? OR JSON_EXTRACT(payload,'$.guestId') IN (SELECT id FROM guests WHERE booking_id=?)) LIMIT 1`, [b.id, b.id]);
  if (busy) throw new u.HttpError(409, 'Messages for this party are still being sent. Please try again later.');
  const [del] = await db.pool.query('DELETE FROM messages WHERE booking_id=?', [b.id]);
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'messages.deleted', entity: 'booking', entityId: b.id, details: { count: del.affectedRows } });
  res.json({ deleted: del.affectedRows });
});

r.post('/admin/bookings/:id/cancel', async (req, res) => {
  const b = await bookingForUser(req);
  await bookings.cancel(b.id, { user: req.user, reason: u.str(req.body.reason, { max: 500 }) });
  res.json({ ok: true });
});

r.post('/admin/bookings/:id/reschedule', async (req, res) => {
  const b = await bookingForUser(req);
  await bookings.reschedule(b.id, { date: req.body.date, start: req.body.start, user: req.user });
  res.json({ ok: true });
});

r.patch('/admin/guests/:gid/attendance', async (req, res) => {
  const g = await db.one('SELECT g.id, b.store_id FROM guests g JOIN bookings b ON b.id=g.booking_id WHERE g.id=?', [u.int(req.params.gid, { min: 1 })]);
  if (!g) throw new u.HttpError(404, 'Guest not found');
  assertStore(req.user, g.store_id);
  await db.query('UPDATE guests SET attended=? WHERE id=?', [req.body.attended === null ? null : (req.body.attended ? 1 : 0), g.id]);
  res.json({ ok: true });
});

// ------------------------------------------------------------------ dashboard & reports
r.get('/admin/dashboard', async (req, res) => {
  const ids = inList(storeFilter(req));
  // "today" and "this month" are per store (each store's own timezone).
  const sd = await storetime.storeDates(ids);
  const today = storetime.dateExpr('store_id', sd);
  const month = storetime.dateExpr('store_id', sd, { mode: 'month' });
  const k = await db.one(
    `SELECT
       SUM(status IN ('confirmed') AND party_date >= ${today.sql}) AS upcoming,
       SUM(status IN ('confirmed','completed') AND party_date >= ${month.sql} AND party_date < DATE_ADD(${month.sql}, INTERVAL 1 MONTH)) AS this_month,
       SUM(status IN ('confirmed','completed') AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)) AS booked_last_7,
       SUM(status = 'cancelled' AND cancelled_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 DAY)) AS cancelled_30,
       COALESCE(SUM(IF(status IN ('confirmed','completed') AND party_date >= ${month.sql} AND party_date < DATE_ADD(${month.sql}, INTERVAL 1 MONTH), paid_cents, 0)),0) AS fees_this_month
     FROM bookings WHERE store_id IN (?)`,
    [...today.params, ...month.params, ...month.params, ...month.params, ...month.params, ids]);
  const todayB = storetime.dateExpr('b.store_id', sd);
  const g = await db.one(
    `SELECT COUNT(*) AS invited, SUM(g.status='accepted') AS accepted, COALESCE(SUM(IF(g.status='accepted', g.kids_count,0)),0) AS kids
     FROM guests g JOIN bookings b ON b.id=g.booking_id WHERE b.store_id IN (?) AND b.status='confirmed' AND b.party_date >= ${todayB.sql}`, [ids, ...todayB.params]);
  const attr = await oneshop.attribution({ storeIds: ids });
  res.json({
    kpis: {
      upcoming: Number(k.upcoming || 0), thisMonth: Number(k.this_month || 0), bookedLast7: Number(k.booked_last_7 || 0),
      cancelled30: Number(k.cancelled_30 || 0), feesThisMonthCents: Number(k.fees_this_month || 0),
      upcomingInvited: Number(g.invited || 0), upcomingAccepted: Number(g.accepted || 0), upcomingKids: Number(g.kids || 0),
      trackedRevenue90Cents: attr.totals.d90 || 0, trackedRevenueAllCents: attr.totals.all || 0, matchedCustomers: attr.totals.matched_customers || 0,
    },
    oneshopMode: attr.mode,
  });
});

async function summary(req) {
  const ids = inList(storeFilter(req));
  const from = u.isDate(req.query.from) ? req.query.from : '2000-01-01';
  const to = u.isDate(req.query.to) ? req.query.to : '2999-12-31';
  const byStore = await db.query(
    `SELECT s.id, s.name,
       SUM(b.status IN ('confirmed','completed')) AS parties,
       SUM(b.status='completed') AS completed,
       SUM(b.status='cancelled') AS cancelled,
       COALESCE(SUM(IF(b.status IN ('confirmed','completed'), b.paid_cents, 0)),0) AS fees_cents,
       (SELECT COUNT(*) FROM guests g JOIN bookings bb ON bb.id=g.booking_id WHERE bb.store_id=s.id AND bb.status IN ('confirmed','completed') AND bb.party_date BETWEEN ? AND ?) AS invited,
       (SELECT COUNT(*) FROM guests g JOIN bookings bb ON bb.id=g.booking_id WHERE bb.store_id=s.id AND bb.status IN ('confirmed','completed') AND bb.party_date BETWEEN ? AND ? AND g.status IN ('accepted','declined')) AS responded,
       (SELECT COUNT(*) FROM guests g JOIN bookings bb ON bb.id=g.booking_id WHERE bb.store_id=s.id AND bb.status IN ('confirmed','completed') AND bb.party_date BETWEEN ? AND ? AND g.status='accepted') AS accepted,
       (SELECT COUNT(*) FROM contacts c JOIN bookings bb ON bb.id=c.booking_id WHERE bb.store_id=s.id AND bb.status IN ('confirmed','completed') AND bb.party_date BETWEEN ? AND ?) AS contacts,
       (SELECT COUNT(*) FROM contacts c JOIN bookings bb ON bb.id=c.booking_id WHERE bb.store_id=s.id AND bb.status IN ('confirmed','completed') AND bb.party_date BETWEEN ? AND ? AND c.rewards_opt_in=1) AS rewards_opt_ins
     FROM stores s LEFT JOIN bookings b ON b.store_id=s.id AND b.party_date BETWEEN ? AND ?
     WHERE s.id IN (?) GROUP BY s.id ORDER BY s.name`,
    [from, to, from, to, from, to, from, to, from, to, from, to, ids]);
  const byMonth = await db.query(
    `SELECT DATE_FORMAT(party_date, '%Y-%m') AS month, SUM(status IN ('confirmed','completed')) AS parties, SUM(status='cancelled') AS cancelled
     FROM bookings WHERE store_id IN (?) AND party_date BETWEEN ? AND ? GROUP BY month ORDER BY month`, [ids, from, to]);
  const num = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' && /^\d+$/.test(v) && k !== 'name' && k !== 'month' ? Number(v) : v])));
  return { from, to, byStore: num(byStore), byMonth: num(byMonth) };
}

r.get('/admin/reports/summary', async (req, res) => res.json(await summary(req)));

r.get('/admin/reports/attribution', async (req, res) => {
  res.json(await oneshop.attribution({
    storeIds: inList(storeFilter(req)),
    from: u.isDate(req.query.from) ? req.query.from : null,
    to: u.isDate(req.query.to) ? req.query.to : null,
  }));
});

function csv(rows, cols) {
  const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.map((c) => c[0]).join(','), ...rows.map((r) => cols.map((c) => esc(typeof c[1] === 'function' ? c[1](r) : r[c[1]])).join(','))].join('\n');
}

r.get('/admin/reports/parties.csv', async (req, res) => {
  const a = await oneshop.attribution({ storeIds: inList(storeFilter(req)), from: u.isDate(req.query.from) ? req.query.from : null, to: u.isDate(req.query.to) ? req.query.to : null });
  const d = (c) => (Number(c || 0) / 100).toFixed(2);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="bam-parties-report.csv"');
  res.send(csv(a.parties, [
    ['Reference', 'reference'], ['Store', 'store_name'], ['Party date', 'party_date'], ['Birthday child', 'child_name'],
    ['Party fees paid', (r) => d(r.paid_cents)], ['Contacts collected', 'contacts_total'], ['Rewards opt-ins', 'rewards_opt_ins'],
    ['Matched OneShop customers', 'matched_customers'], ['Tracked spend party day', (r) => d(r.party_day)],
    ['Tracked spend 30 days', (r) => d(r.d30)], ['Tracked spend 90 days', (r) => d(r.d90)], ['Tracked spend all time', (r) => d(r.all)],
  ]));
});

// Printable PDF report for the same filters as the Reports page.
r.get('/admin/reports/report.pdf', async (req, res) => {
  const ids = inList(storeFilter(req));
  // Without a range: the last 90 days.
  const to = u.isDate(req.query.to) ? req.query.to : new Date().toISOString().slice(0, 10);
  const from = u.isDate(req.query.from) ? req.query.from : u.addDays(to, -90);
  if (from > to) throw new u.HttpError(400, 'The start date is after the end date');
  const [s, a, names] = await Promise.all([
    summary({ user: req.user, query: { ...req.query, from, to } }),
    oneshop.attribution({ storeIds: ids, from, to }),
    db.query('SELECT name FROM stores WHERE id IN (?) ORDER BY name', [ids]),
  ]);
  // Super admin / viewer across the network: "All stores (N)". A store owner: their own store names.
  const network = req.user.role !== 'store_user' && !req.query.storeId;
  const short = (n) => n.replace(/^Bricks & Minifigs /, '');
  const scope = names.length === 1 ? names[0].name
    : network ? `All stores (${names.length})` : `Bricks & Minifigs ${names.map((x) => short(x.name)).join(', ')}`;
  const pdf = await require('../services/report').build({
    scope, from, to, generatedBy: req.user.name, summary: s, attribution: a,
  });
  const slug = names.length === 1 ? names[0].name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') : network ? 'all-stores' : 'my-stores';
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'report.pdf_downloaded', entity: 'report', details: { storeIds: ids, from, to } });
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="bam-report-${slug}-${from}-to-${to}.pdf"`);
  res.set('Cache-Control', 'no-store');
  res.send(pdf);
});

// ------------------------------------------------------------------ integration health
r.get('/admin/integrations', requireCorporate, async (_req, res) => {
  res.json({
    payments: config.payments.mode, oneshop: oneshop.mode(), google: gcal.enabled(),
    email: !!(config.email.resendApiKey || config.email.host), emailProvider: config.email.resendApiKey ? 'resend' : (config.email.host ? 'smtp' : 'log-only'), sms: require('../services/messaging').smsConfigured(),
    jobs: await db.query("SELECT type, status, COUNT(*) AS n FROM jobs WHERE created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY) GROUP BY type, status ORDER BY type"),
    failedJobs: await db.query("SELECT id, type, attempts, last_error, created_at FROM jobs WHERE status='failed' ORDER BY id DESC LIMIT 25"),
    webhookErrors: await db.query('SELECT provider, event_type, error, created_at FROM webhook_events WHERE error IS NOT NULL ORDER BY id DESC LIMIT 25'),
    oneshopContacts: await db.query('SELECT oneshop_status, COUNT(*) AS n FROM contacts GROUP BY oneshop_status'),
    stores: await db.query('SELECT id, name, gcal_connected_email, gcal_calendar_id, stripe_account_id IS NOT NULL AS stripe_linked, stripe_charges_enabled, stripe_payouts_enabled FROM stores ORDER BY name'),
    publishableKey: !!config.payments.stripePublishableKey,
    connectWebhook: !!config.payments.stripeConnectWebhookSecret,
  });
});

r.post('/admin/integrations/retry-failed', requireCorporate, async (req, res) => {
  const [r1] = await db.pool.query("UPDATE jobs SET status='pending', attempts=0, run_after=UTC_TIMESTAMP(), finished_at=NULL WHERE status='failed'");
  const [r2] = await db.pool.query("UPDATE contacts SET oneshop_status='pending', oneshop_attempts=0 WHERE oneshop_status='failed'");
  await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'integrations.retry_failed', entity: 'system' });
  res.json({ jobs: r1.affectedRows, contacts: r2.affectedRows });
});

// Sends one test email right now (not via the job queue) so the result shows immediately.
r.post('/admin/integrations/test-email', requireCorporate, async (req, res) => {
  const msg = require('../services/messaging');
  const to = u.email(req.body.to, { required: true });
  const lines = [
    `This is a test email from ${config.brandName}, sent by ${req.user.name}.`,
    'If you can read this, booking confirmations, invitations, reminders and thank-you emails can reach this inbox.',
  ];
  try {
    const out = await msg.sendEmail({ to, purpose: 'test', subject: `Test email from ${config.brandName}`,
      text: lines.join('\n\n'), html: msg.htmlEmail({ title: 'Email is working ✅', lines }) });
    res.json({ status: out.status, deliveredTo: config.email.redirectTo || to });
  } catch (err) {
    throw new u.HttpError(502, `The email could not be sent: ${err.message}`);
  }
});

// Sends one test text right now so Twilio setup can be checked from the Integrations page.
r.post('/admin/integrations/test-sms', requireCorporate, async (req, res) => {
  const msg = require('../services/messaging');
  const to = u.phone(req.body.to, { required: true, name: 'Mobile number' });
  try {
    const out = await msg.sendSms({ to, purpose: 'test', text: `Test text from ${config.brandName}. If you got this, SMS reminders and invitations can reach this phone.` });
    res.json({ status: out.status, deliveredTo: config.sms.redirectTo || to });
  } catch (err) {
    // Returned as a normal answer (not a 5xx) so the page can show Twilio's exact reason, e.g.
    // "authentication failed" or "number is unverified" on a trial account.
    res.json({ status: 'failed', error: err.message });
  }
});

// ------------------------------------------------------------------ users (corporate)
// corporate_admin = Zawadie super admin · store_user = store owner / staff (their stores only)
// viewer = sees every store's figures and reports, read-only
const ROLES = ['corporate_admin', 'store_user', 'viewer'];
const roleOf = (v) => (ROLES.includes(v) ? v : 'store_user');
r.get('/admin/users', requireCorporate, async (_req, res) => {
  const users = await db.query('SELECT id, email, name, role, is_active, last_login_at FROM users ORDER BY name');
  const links = await db.query('SELECT user_id, store_id FROM user_stores');
  res.json(users.map((x) => ({ ...x, storeIds: links.filter((l) => l.user_id === x.id).map((l) => l.store_id) })));
});

r.post('/admin/users', requireCorporate, async (req, res) => {
  const email = u.email(req.body.email, { required: true });
  const name = u.str(req.body.name, { required: true, name: 'Name', max: 150 });
  const role = roleOf(req.body.role);
  // The new user gets an email with a one-time link to choose their own password. The system
  // also picks a temporary password, shown to the admin only if that email could not be sent.
  const password = u.tempPassword();
  // Super admins and viewers see every store, so only store owners are linked to stores.
  const storeIds = role !== 'store_user' ? [] : (Array.isArray(req.body.storeIds) ? req.body.storeIds : []).map((x) => u.int(x, { min: 1 }));
  const id = await db.tx(async (conn) => {
    const [ins] = await conn.query('INSERT INTO users (email, name, password_hash, role, must_change_password) VALUES (?,?,?,?,1)', [email, name, await bcrypt.hash(password, 12), role]);
    if (storeIds.length) await conn.query('INSERT INTO user_stores (user_id, store_id) VALUES ?', [storeIds.map((s) => [ins.insertId, s])]);
    await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'user.created', entity: 'user', entityId: ins.insertId, details: { role, storeIds } }, conn);
    return ins.insertId;
  }).catch((e) => { if (e.code === 'ER_DUP_ENTRY') throw new u.HttpError(409, 'A user with this email already exists'); throw e; });
  const sent = await sendSetupEmail({ id, name, email }, req.user);
  // The temporary password leaves the server only when the email did not go out.
  res.status(201).json({ id, email, emailStatus: sent.status, emailError: sent.error, password: sent.status === 'sent' ? undefined : password });
});

// Sends a new set-up link (e.g. the first email was missed or expired). Older unused links stop working.
r.post('/admin/users/:id/invite', requireCorporate, async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  const user = await db.one('SELECT id, name, email, is_active FROM users WHERE id=?', [id]);
  if (!user) throw new u.HttpError(404, 'User not found');
  if (!user.is_active) throw new u.HttpError(400, 'Reactivate this user before sending a set-up email');
  const sent = await sendSetupEmail(user, req.user);
  if (sent.status !== 'sent' && sent.status !== 'logged') throw new u.HttpError(502, `The email could not be sent: ${sent.error}`);
  res.json({ status: sent.status, deliveredTo: config.email.redirectTo || user.email });
});

// Welcome email with a one-time link (valid 72 hours) to choose a password. Never throws:
// returns { status: 'sent' | 'logged' | 'failed', error }. 'logged' = no email provider set up.
const SETUP_LINK_HOURS = 72;
async function sendSetupEmail(user, by) {
  const msg = require('../services/messaging');
  const t = u.token();
  await db.tx(async (conn) => {
    await conn.query('UPDATE password_resets SET used_at=UTC_TIMESTAMP() WHERE user_id=? AND used_at IS NULL', [user.id]);
    await conn.query(`INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?,?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${SETUP_LINK_HOURS} HOUR))`, [user.id, sha256(t)]);
    await audit({ userId: by.id, actor: `user:${by.id}`, action: 'user.setup_email_sent', entity: 'user', entityId: user.id }, conn);
  });
  const link = `${config.baseUrl}/admin/reset.html?t=${t}&welcome=1`;
  const lines = [
    `Hi ${user.name}, ${by.name} has created your ${config.brandName} account.`,
    `Use the button below to choose your password. The link works once and expires in ${SETUP_LINK_HOURS} hours.`,
    `After that, sign in at ${config.baseUrl}/admin/ with this email address (${user.email}).`,
  ];
  try {
    const out = await msg.sendEmail({
      to: user.email, purpose: 'account_setup', subject: `Set up your ${config.brandName} account`,
      text: `${lines.join('\n')}\n\n${link}`, logText: `${lines.join('\n')}\n\n[set-up link withheld]`,
      html: msg.htmlEmail({ title: 'Welcome! Set up your account', lines, button: { label: 'Choose my password', url: link } }),
    });
    return { status: out.status };
  } catch (err) {
    console.error('[users] set-up email failed', err.message);
    return { status: 'failed', error: err.message };
  }
}

// Delete a user for good (Deactivate keeps them and can be undone). Parties they booked stay.
r.delete('/admin/users/:id', requireCorporate, async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  if (id === req.user.id) throw new u.HttpError(400, 'You cannot delete your own account');
  const user = await db.one('SELECT id, email, name, role FROM users WHERE id=?', [id]);
  if (!user) throw new u.HttpError(404, 'User not found');
  await db.tx(async (conn) => {
    await conn.query('UPDATE bookings SET created_by_user_id=NULL WHERE created_by_user_id=?', [id]);
    await conn.query('DELETE FROM users WHERE id=?', [id]); // store links and reset links go with it
    await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'user.deleted', entity: 'user', entityId: id, details: { email: user.email, name: user.name, role: user.role } }, conn);
  });
  res.json({ ok: true });
});

r.put('/admin/users/:id', requireCorporate, async (req, res) => {
  const id = u.int(req.params.id, { min: 1 });
  const f = {};
  if (req.body.name !== undefined) f.name = u.str(req.body.name, { required: true, max: 150 });
  if (req.body.role !== undefined) f.role = roleOf(req.body.role);
  if (req.body.is_active !== undefined) f.is_active = req.body.is_active ? 1 : 0;
  if (req.body.password) {
    if (String(req.body.password).length < 10) throw new u.HttpError(400, 'Password must be at least 10 characters');
    f.password_hash = await bcrypt.hash(String(req.body.password), 12);
    f.must_change_password = 1; // a password set by an admin is temporary
  }
  if (id === req.user.id && (f.is_active === 0 || (f.role && f.role !== 'corporate_admin'))) throw new u.HttpError(400, 'You cannot remove your own admin access');
  await db.tx(async (conn) => {
    if (Object.keys(f).length) await conn.query('UPDATE users SET ? WHERE id=?', [f, id]);
    if (Array.isArray(req.body.storeIds)) {
      await conn.query('DELETE FROM user_stores WHERE user_id=?', [id]);
      const ids = req.body.storeIds.map((x) => u.int(x, { min: 1 }));
      if (ids.length) await conn.query('INSERT INTO user_stores (user_id, store_id) VALUES ?', [ids.map((s) => [id, s])]);
    }
    await audit({ userId: req.user.id, actor: `user:${req.user.id}`, action: 'user.updated', entity: 'user', entityId: id, details: { ...f, password_hash: f.password_hash ? '[changed]' : undefined, storeIds: req.body.storeIds } }, conn);
  });
  res.json({ ok: true });
});

module.exports = r;
