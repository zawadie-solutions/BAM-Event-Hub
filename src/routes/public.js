// Public API: parent booking flow, organizer party page (secret link), guest RSVP (secret link).
const express = require('express');
const rateLimit = require('express-rate-limit');
const db = require('../db');
const u = require('../util');
const config = require('../config');
const availability = require('../services/availability');
const bookings = require('../services/bookings');
const payments = require('../services/payments');
const rsvp = require('../services/rsvp');
const { NOTICES } = require('../services/contacts');

const r = express.Router();
const writeLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });

async function storeOr404(id) {
  const s = await db.one('SELECT * FROM stores WHERE id=? AND is_active=1', [u.int(id, { min: 1, name: 'store' })]);
  if (!s) throw new u.HttpError(404, 'Store not found');
  return s;
}

r.get('/stores', async (_req, res) => {
  res.json(await db.query('SELECT id, name, slug, address, phone FROM stores WHERE is_active=1 ORDER BY name'));
});

// A store's own landing page (/s/<slug>).
r.get('/stores/by-slug/:slug', async (req, res) => {
  const s = await db.one('SELECT * FROM stores WHERE slug=? AND is_active=1', [String(req.params.slug).slice(0, 80)]);
  if (!s) throw new u.HttpError(404, 'Store not found');
  const packages = await db.query(
    'SELECT id, name, description, price_cents, deposit_cents, included_guests, extra_guest_cents, max_guests FROM packages WHERE store_id=? AND is_active=1 ORDER BY sort_order, price_cents', [s.id]);
  const hours = await db.query('SELECT weekday, TIME_FORMAT(open_time, "%H:%i") AS open_time, TIME_FORMAT(close_time, "%H:%i") AS close_time FROM store_hours WHERE store_id=? ORDER BY weekday', [s.id]);
  res.json({
    id: s.id, slug: s.slug, name: s.name, address: s.address, phone: s.phone, email: s.email,
    headline: s.landing_headline, intro: s.landing_intro, packages, hours,
    onlineBooking: payments.storeReady(s) && payments.formConfigured(),
  });
});

r.get('/stores/:id', async (req, res) => {
  const s = await storeOr404(req.params.id);
  const packages = await db.query(
    'SELECT id, name, description, price_cents, deposit_cents, included_guests, extra_guest_cents, max_guests FROM packages WHERE store_id=? AND is_active=1 ORDER BY sort_order, price_cents', [s.id]);
  res.json({
    id: s.id, slug: s.slug, name: s.name, address: s.address, phone: s.phone, timezone: s.timezone,
    partyMinutes: s.party_minutes, paymentMode: s.payment_mode, maxAdvanceDays: s.max_advance_days, packages,
    // Online booking needs the store's own Stripe account to be connected and switched on.
    onlineBooking: payments.storeReady(s) && payments.formConfigured(),
    currency: config.payments.currency, notices: NOTICES,
  });
});

r.get('/stores/:id/month', async (req, res) => {
  const s = await storeOr404(req.params.id);
  const m = String(req.query.m || '');
  if (!/^\d{4}-\d{2}$/.test(m)) throw new u.HttpError(400, 'm must be YYYY-MM');
  res.json(await availability.monthAvailability(s, m));
});

r.get('/stores/:id/slots', async (req, res) => {
  const s = await storeOr404(req.params.id);
  const day = await availability.slotsForDate(db.pool, s, String(req.query.date || ''));
  // Parents only see whether a slot is open, not how many spaces remain.
  res.json({ ...day, slots: day.slots.filter((x) => x.remaining > 0).map(({ start, end }) => ({ start, end })) });
});

r.post('/bookings', writeLimiter, async (req, res) => {
  // Check before holding a slot: a store that can't take payments yet would strand the hold.
  const store = await storeOr404(req.body.storeId);
  if (!payments.storeReady(store) || !payments.formConfigured()) throw new u.HttpError(409, `${store.name} isn't taking online bookings yet. Please call the store to book a party.`);
  const result = await bookings.create({ ...req.body, _ip: req.ip, _ua: req.get('user-agent') });
  const b = await bookings.byManageToken(result.manageToken);
  const checkout = await payments.startCheckout(b);
  res.status(201).json({ reference: result.reference, manageToken: result.manageToken, checkoutUrl: checkout.url, price: result.price, holdMinutes: config.holdMinutes });
});

// ---------------- Organizer party page (secret link, no login) ----------------
async function partyOr404(t) {
  const b = await bookings.byManageToken(t);
  if (!b) throw new u.HttpError(404, 'Party not found');
  return b;
}
function partyView(b) {
  return {
    reference: b.reference, status: b.status, storeName: b.store_name, storeAddress: b.store_address, storePhone: b.store_phone,
    packageName: b.package_name, childName: b.child_name, childAge: b.child_age, date: b.party_date,
    start: u.hhmm(b.start_time), end: u.hhmm(b.end_time), expectedGuests: b.expected_guests,
    totalCents: b.total_cents, paidCents: b.paid_cents, dueNowCents: b.due_now_cents, paymentStatus: b.payment_status,
    rsvpDeadline: b.rsvp_deadline, notifyChannel: b.notify_channel, organizerName: b.organizer_name,
    holdExpiresAt: b.hold_expires_at,
    shareLink: b.share_token ? `${config.baseUrl}/rsvp.html?p=${b.share_token}` : null,
  };
}

r.get('/party/:token', async (req, res) => {
  const b = await partyOr404(req.params.token);
  res.json({ party: partyView(b), counts: await rsvp.counts(b.id), guests: await rsvp.list(b.id) });
});

// Lightweight endpoint the party page polls for live counts (no WebSockets on this hosting).
r.get('/party/:token/counts', async (req, res) => {
  const b = await partyOr404(req.params.token);
  res.set('Cache-Control', 'no-store');
  res.json({ status: b.status, paymentStatus: b.payment_status, counts: await rsvp.counts(b.id), guests: await rsvp.list(b.id) });
});

r.patch('/party/:token', writeLimiter, async (req, res) => {
  const b = await partyOr404(req.params.token);
  const ch = String(req.body.notifyChannel || '');
  if (!['email', 'sms', 'both', 'none'].includes(ch)) throw new u.HttpError(400, 'Invalid notification setting');
  await db.query('UPDATE bookings SET notify_channel=? WHERE id=?', [ch, b.id]);
  res.json({ ok: true });
});

r.post('/party/:token/guests', writeLimiter, async (req, res) => {
  const b = await partyOr404(req.params.token);
  if (['cancelled', 'expired'].includes(b.status)) throw new u.HttpError(400, 'This party is not active');
  const added = await rsvp.addGuests(b, Array.isArray(req.body.guests) ? req.body.guests : [req.body]);
  let out = { queued: 0, noText: 0 };
  if (req.body.sendNow && b.status === 'confirmed') out = await rsvp.sendInvites(b);
  res.status(201).json({ added, sent: out.queued, noText: out.noText });
});

r.delete('/party/:token/guests/:id', async (req, res) => {
  const b = await partyOr404(req.params.token);
  await rsvp.removeGuest(b, u.int(req.params.id, { min: 1 }));
  res.json({ ok: true });
});

r.post('/party/:token/invite', writeLimiter, async (req, res) => {
  const b = await partyOr404(req.params.token);
  const ids = Array.isArray(req.body.guestIds) ? req.body.guestIds.map((x) => u.int(x, { min: 1 })) : null;
  res.json(await rsvp.sendInvites(b, { guestIds: ids, resend: !!req.body.resend }));
});

// Pay the deposit for a held booking, or the remaining balance of a confirmed party.
r.post('/party/:token/pay', writeLimiter, async (req, res) => {
  const b = await partyOr404(req.params.token);
  if (['confirmed', 'completed'].includes(b.status)) {
    if (b.paid_cents >= b.total_cents) throw new u.HttpError(409, 'This party is already paid in full.');
    return res.json(await payments.startCheckout(b));
  }
  if (!['hold', 'pending_payment'].includes(b.status) || !b.hold_expires_at || new Date(b.hold_expires_at) < new Date()) {
    throw new u.HttpError(409, 'This reservation has expired. Please choose a time again.');
  }
  res.json(await payments.startCheckout(b));
});

// Data for the embedded payment form (pay.html). The client secret is only given to the
// holder of the party's private link and is never cached.
r.get('/party/:token/checkout-form', async (req, res) => {
  const b = await partyOr404(req.params.token);
  res.set('Cache-Control', 'no-store');
  res.json(await payments.checkoutForm(b));
});

// Local development only (refused unless PAYMENTS_MODE=mock and not production).
r.get('/party/:token/mock-pay', async (req, res) => {
  const b = await partyOr404(req.params.token);
  if (config.payments.mode !== 'mock' || config.isProd) throw new u.HttpError(403, 'Mock payments disabled');
  const p = await payments.mockPayment(b, req.query.p);
  if (!p) throw new u.HttpError(404, 'Payment not found');
  res.json({ amountCents: p.amount_cents, status: p.status, isBalance: ['confirmed', 'completed'].includes(b.status) });
});
r.post('/party/:token/mock-pay', async (req, res) => {
  const b = await partyOr404(req.params.token);
  res.json(await payments.completeMock(b, req.body.ref));
});

// ---------------- Guest RSVP (unique secret link per guest) ----------------
async function guestOr404(t) {
  const g = await rsvp.guestByToken(t);
  if (!g) throw new u.HttpError(404, 'Invitation not found');
  return g;
}

r.get('/rsvp/:token', async (req, res) => {
  const g = await guestOr404(req.params.token);
  await rsvp.markVisited(g);
  // Only this guest's own data + public party info. Never other guests' details.
  res.json({
    guest: { childName: g.child_name, parentName: g.parent_name, email: g.email, phone: g.phone, status: g.status, kidsCount: g.kids_count, adultsCount: g.adults_count,
      rewardsOptIn: !!g.rewards_opt_in, marketingOptIn: !!g.marketing_opt_in },
    party: {
      birthdayChild: g.birthday_child, age: g.child_age, date: g.party_date, start: u.hhmm(g.start_time), end: u.hhmm(g.end_time),
      storeName: g.store_name, storeAddress: g.store_address, storePhone: g.store_phone, hostName: g.organizer_name,
      rsvpDeadline: g.rsvp_deadline, open: g.booking_status === 'confirmed',
    },
    notices: NOTICES,
  });
});

r.post('/rsvp/:token', writeLimiter, async (req, res) => {
  const g = await guestOr404(req.params.token);
  res.json(await rsvp.respond(g, req.body, { ip: req.ip, userAgent: req.get('user-agent') }));
});

// ---------------- Party RSVP link (one per party; the organizer shares it with anyone) ----------------
async function sharedPartyOr404(t) {
  const p = await rsvp.partyByShareToken(t);
  if (!p) throw new u.HttpError(404, 'Party not found');
  return p;
}

r.get('/join/:token', async (req, res) => {
  const p = await sharedPartyOr404(req.params.token);
  // Public party info only: never the guest list or anyone's contact details.
  res.json({
    party: {
      birthdayChild: p.child_name, age: p.child_age, date: p.party_date, start: u.hhmm(p.start_time), end: u.hhmm(p.end_time),
      storeName: p.store_name, storeAddress: p.store_address, storePhone: p.store_phone, hostName: p.organizer_name,
      rsvpDeadline: p.rsvp_deadline, open: p.status === 'confirmed',
    },
    notices: NOTICES,
  });
});

r.post('/join/:token', writeLimiter, async (req, res) => {
  const p = await sharedPartyOr404(req.params.token);
  res.status(201).json(await rsvp.joinViaLink(p, req.body, { ip: req.ip, userAgent: req.get('user-agent') }));
});

module.exports = r;
