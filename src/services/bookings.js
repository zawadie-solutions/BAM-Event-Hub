// Booking engine: holds, confirmation, cancellation. All capacity checks run inside a
// transaction holding a row lock on the store, so two parents can never both take the
// last space (FR-05).
const db = require('../db');
const u = require('../util');
const config = require('../config');
const { slotsForDate } = require('./availability');
const jobs = require('./jobs');
const { audit } = require('./audit');
const contacts = require('./contacts');
const storetime = require('./storetime');

function priceFor(store, pkg, expectedGuests) {
  const extra = Math.max(0, expectedGuests - pkg.included_guests) * pkg.extra_guest_cents;
  const total = pkg.price_cents + extra;
  let dueNow = total;
  if (store.payment_mode === 'deposit' && pkg.deposit_cents > 0) dueNow = Math.min(pkg.deposit_cents, total);
  return { total, dueNow, extraGuests: Math.max(0, expectedGuests - pkg.included_guests) };
}

// RSVP deadline: 3 days before the party, but never earlier than tomorrow (short-notice parties).
function rsvpDeadline(store, date) {
  const tomorrow = u.addDays(u.nowInTz(store.timezone).date, 1);
  const d = u.addDays(date, -3);
  return d < tomorrow ? (tomorrow < date ? tomorrow : date) : d;
}

async function lockStore(conn, storeId) {
  const [[store]] = await conn.query('SELECT * FROM stores WHERE id=? AND is_active=1 FOR UPDATE', [storeId]);
  if (!store) throw new u.HttpError(404, 'Store not found');
  return store;
}

async function assertCapacity(conn, store, date, start, { staff = false, excludeBookingId = null } = {}) {
  const day = await slotsForDate(conn, store, date, { staff, excludeBookingId });
  if (!day.reason) {
    const slot = day.slots.find((s) => s.start === u.hhmm(start));
    if (slot && slot.remaining > 0) return slot;
  }
  throw new u.HttpError(409, day.reason || 'That time is no longer available. Please choose another slot.');
}

/**
 * Create a booking. Online bookings start as a temporary 'hold' until payment succeeds.
 * Staff bookings (phone/walk-in) are confirmed immediately.
 */
async function create(input, { staffUser = null } = {}) {
  const storeId = u.int(input.storeId, { min: 1, name: 'store' });
  const packageId = u.int(input.packageId, { min: 1, name: 'package' });
  const date = u.str(input.date, { required: true, name: 'date' });
  const start = u.str(input.start, { required: true, name: 'time', max: 5 });
  if (!u.isDate(date) || !/^\d{2}:\d{2}$/.test(start)) throw new u.HttpError(400, 'Invalid date or time');

  const organizer = {
    name: u.str(input.organizerName, { required: true, name: 'Your name', max: 150 }),
    email: u.email(input.organizerEmail, { required: true, name: 'Email' }),
    phone: u.phone(input.organizerPhone, { required: true, name: 'Mobile phone' }),
    rewardsOptIn: !!input.rewardsOptIn,
    marketingOptIn: !!input.marketingOptIn,
  };
  const childName = u.str(input.childName, { required: true, name: "Birthday child's first name", max: 100 });
  const childAge = input.childAge ? u.int(input.childAge, { min: 1, max: 18, name: 'Age' }) : null;
  const notes = u.str(input.notes, { max: 2000 });

  const result = await db.tx(async (conn) => {
    const store = await lockStore(conn, storeId);
    const [[pkg]] = await conn.query('SELECT * FROM packages WHERE id=? AND store_id=? AND is_active=1', [packageId, storeId]);
    if (!pkg) throw new u.HttpError(400, 'Package not available at this store');
    const expectedGuests = u.int(input.expectedGuests, { min: 1, max: pkg.max_guests, name: 'Expected guests', def: pkg.included_guests });

    const slot = await assertCapacity(conn, store, date, start, { staff: !!staffUser });
    const price = priceFor(store, pkg, expectedGuests);
    const isStaff = !!staffUser;

    const ref = u.reference();
    const manageToken = u.token();
    const [ins] = await conn.query(
      `INSERT INTO bookings (reference, store_id, package_id, party_date, start_time, end_time, status, hold_expires_at,
         child_name, child_age, expected_guests, notes, total_cents, due_now_cents, payment_status, manage_token, share_token,
         rsvp_deadline, source, created_by_user_id, confirmed_at)
       VALUES (?,?,?,?,?,?,?, ${isStaff ? 'NULL' : 'DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE)'},
         ?,?,?,?,?,?,?,?,?,?,?,?, ${isStaff ? 'UTC_TIMESTAMP()' : 'NULL'})`,
      [ref, store.id, pkg.id, date, slot.start, slot.end, isStaff ? 'confirmed' : 'hold',
        ...(isStaff ? [] : [config.holdMinutes]),
        childName, childAge, expectedGuests, notes, price.total, price.dueNow,
        'unpaid',
        manageToken, u.token(), rsvpDeadline(store, date), isStaff ? 'staff' : 'online', staffUser ? staffUser.id : null]
    );
    const bookingId = ins.insertId;

    const contactId = await contacts.upsert(conn, {
      storeId: store.id, bookingId, role: 'organizer', ...organizer,
    }, { ip: input._ip, userAgent: input._ua });
    await conn.query('UPDATE bookings SET organizer_contact_id=? WHERE id=?', [contactId, bookingId]);

    // Staff bookings: money taken at the counter is recorded as a real in-store payment.
    if (isStaff) {
      const taken = input.paymentStatus === 'paid' ? price.total : input.paymentStatus === 'deposit' ? price.dueNow : 0;
      if (taken > 0) {
        await insertInStorePayment(conn, bookingId, taken);
        await recomputePaid(conn, bookingId);
      }
    }

    await audit({ userId: staffUser?.id, actor: staffUser ? `user:${staffUser.id}` : 'organizer', action: isStaff ? 'booking.created_by_staff' : 'booking.hold_created', entity: 'booking', entityId: bookingId, details: { date, start: slot.start, store: store.id } }, conn);

    const jobIds = [];
    if (isStaff) jobIds.push(...(await afterConfirmJobs(conn, bookingId, contactId)));
    return { bookingId, reference: ref, manageToken, price, store, pkg, jobIds };
  });

  jobs.kick(result.jobIds);
  return result;
}

async function afterConfirmJobs(conn, bookingId, organizerContactId) {
  const ids = [];
  ids.push(await jobs.enqueue('gcal.upsert', { bookingId }, conn));
  ids.push(await jobs.enqueue('notify.booking_confirmed', { bookingId, channel: 'email' }, conn));
  ids.push(await jobs.enqueue('notify.booking_confirmed', { bookingId, channel: 'sms' }, conn));
  if (organizerContactId) ids.push(await jobs.enqueue('oneshop.sync_contact', { contactId: organizerContactId }, conn));
  return ids;
}

async function insertInStorePayment(conn, bookingId, amountCents) {
  await conn.query(
    "INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, status) VALUES (?, 'in_store', ?, ?, 'succeeded')",
    [bookingId, 'in_store_' + u.token().slice(0, 20), amountCents]);
}

// Recalculate paid_cents / payment_status from the payments table (single source of truth).
async function recomputePaid(conn, bookingId) {
  const [[b]] = await conn.query('SELECT total_cents, payment_status FROM bookings WHERE id=?', [bookingId]);
  const [[sum]] = await conn.query(
    "SELECT COALESCE(SUM(amount_cents - refunded_cents),0) AS paid, SUM(refunded_cents) AS refunded FROM payments WHERE booking_id=? AND status IN ('succeeded','partially_refunded','refunded')",
    [bookingId]);
  const paid = Number(sum.paid);
  const refunded = Number(sum.refunded || 0);
  const status = paid >= b.total_cents ? 'paid' : paid > 0 ? (refunded ? 'partially_refunded' : 'deposit_paid') : (refunded ? 'refunded' : 'unpaid');
  await conn.query('UPDATE bookings SET paid_cents=?, payment_status=? WHERE id=?', [paid, status, bookingId]);
  return { paid, status, balance: Math.max(0, b.total_cents - paid) };
}

// Staff records a balance/deposit paid at the store counter.
async function recordInStorePayment(bookingId, amountCents, user) {
  return db.tx(async (conn) => {
    const [[b]] = await conn.query('SELECT * FROM bookings WHERE id=? FOR UPDATE', [bookingId]);
    if (!b) throw new u.HttpError(404, 'Booking not found');
    if (!['confirmed', 'completed'].includes(b.status)) throw new u.HttpError(400, 'Payments can only be recorded for confirmed parties');
    const balance = b.total_cents - b.paid_cents;
    if (amountCents < 1 || amountCents > balance) throw new u.HttpError(400, `Amount must be between $0.01 and the balance (${u.money(balance)})`);
    await insertInStorePayment(conn, bookingId, amountCents);
    const r = await recomputePaid(conn, bookingId);
    await audit({ userId: user.id, actor: `user:${user.id}`, action: 'payment.recorded_in_store', entity: 'booking', entityId: bookingId, details: { amountCents } }, conn);
    return r;
  });
}

/**
 * Called from the verified payment webhook (or the dev mock). Idempotent.
 */
async function markPaid({ bookingId, provider, providerRef, providerPaymentId, amountCents }) {
  const out = await db.tx(async (conn) => {
    const [[b0]] = await conn.query('SELECT store_id FROM bookings WHERE id=?', [bookingId]);
    if (!b0) throw new Error('Booking not found: ' + bookingId);
    const store = await lockStore(conn, b0.store_id);
    const [[b]] = await conn.query('SELECT * FROM bookings WHERE id=? FOR UPDATE', [bookingId]);

    // record payment (unique on provider+ref => idempotent)
    await conn.query(
      `INSERT INTO payments (booking_id, provider, provider_ref, provider_payment_id, amount_cents, status)
       VALUES (?,?,?,?,?, 'succeeded')
       ON DUPLICATE KEY UPDATE status='succeeded', provider_payment_id=VALUES(provider_payment_id), amount_cents=VALUES(amount_cents)`,
      [bookingId, provider, providerRef, providerPaymentId, amountCents]
    );
    const { paid, status: payStatus } = await recomputePaid(conn, bookingId);

    if (b.status === 'confirmed' || b.status === 'completed') {
      return { jobIds: [], confirmed: true }; // e.g. balance payment, or webhook replay
    }

    // Hold may have expired while the parent was paying: re-check capacity excluding itself.
    let canConfirm = b.status === 'hold' || b.status === 'pending_payment' || b.status === 'expired';
    if (canConfirm) {
      try { await assertCapacity(conn, store, b.party_date, b.start_time, { staff: true, excludeBookingId: b.id }); }
      catch (_) { canConfirm = false; }
    }

    if (!canConfirm) {
      await conn.query("UPDATE bookings SET paid_cents=?, payment_status=?, status=IF(status='cancelled','cancelled','expired') WHERE id=?", [paid, payStatus, bookingId]);
      await audit({ actor: 'webhook', action: 'booking.paid_but_slot_unavailable', entity: 'booking', entityId: bookingId, details: { paid } }, conn);
      const id = await jobs.enqueue('notify.staff_alert', { bookingId, message: 'Payment received but the slot was no longer available. Contact the organizer and refund or rebook.' }, conn);
      return { jobIds: [id], confirmed: false };
    }

    await conn.query(
      "UPDATE bookings SET status='confirmed', confirmed_at=UTC_TIMESTAMP(), hold_expires_at=NULL, paid_cents=?, payment_status=? WHERE id=?",
      [paid, payStatus, bookingId]
    );
    await audit({ actor: 'webhook', action: 'booking.confirmed', entity: 'booking', entityId: bookingId, details: { paid, provider } }, conn);
    return { jobIds: await afterConfirmJobs(conn, bookingId, b.organizer_contact_id), confirmed: true };
  });
  jobs.kick(out.jobIds);
  return out;
}

async function cancel(bookingId, { user, reason }) {
  const jobIds = await db.tx(async (conn) => {
    const [[b]] = await conn.query('SELECT * FROM bookings WHERE id=? FOR UPDATE', [bookingId]);
    if (!b) throw new u.HttpError(404, 'Booking not found');
    if (b.status === 'cancelled') return [];
    await conn.query("UPDATE bookings SET status='cancelled', cancelled_at=UTC_TIMESTAMP() WHERE id=?", [bookingId]);
    await audit({ userId: user?.id, actor: user ? `user:${user.id}` : 'system', action: 'booking.cancelled', entity: 'booking', entityId: bookingId, details: { reason } }, conn);
    const ids = [await jobs.enqueue('gcal.delete', { bookingId }, conn)];
    // Tell the family and their guests (not for unpaid holds or parties that already happened).
    const [[store]] = await conn.query('SELECT timezone FROM stores WHERE id=?', [b.store_id]);
    if (b.status === 'confirmed' && b.party_date >= u.nowInTz(store.timezone).date) {
      ids.push(await jobs.enqueue('notify.party_cancelled', { bookingId, at: new Date().toISOString() }, conn));
    }
    return ids;
  });
  jobs.kick(jobIds);
}

async function reschedule(bookingId, { date, start, user }) {
  if (!u.isDate(date) || !/^\d{2}:\d{2}$/.test(start || '')) throw new u.HttpError(400, 'Invalid date or time');
  const jobIds = await db.tx(async (conn) => {
    const [[b0]] = await conn.query('SELECT store_id FROM bookings WHERE id=?', [bookingId]);
    if (!b0) throw new u.HttpError(404, 'Booking not found');
    const store = await lockStore(conn, b0.store_id);
    const [[b]] = await conn.query('SELECT * FROM bookings WHERE id=? FOR UPDATE', [bookingId]);
    if (!['confirmed', 'hold', 'pending_payment'].includes(b.status)) throw new u.HttpError(400, 'Only active bookings can be rescheduled');
    const slot = await assertCapacity(conn, store, date, start, { staff: true, excludeBookingId: b.id });
    if (b.party_date === date && u.hhmm(b.start_time) === slot.start) return []; // nothing changed
    // reminder_sent_at is cleared so the new date gets its own reminder.
    await conn.query('UPDATE bookings SET party_date=?, start_time=?, end_time=?, rsvp_deadline=?, reminder_sent_at=NULL WHERE id=?', [date, slot.start, slot.end, rsvpDeadline(store, date), b.id]);
    await audit({ userId: user?.id, actor: `user:${user?.id}`, action: 'booking.rescheduled', entity: 'booking', entityId: b.id, details: { from: [b.party_date, b.start_time], to: [date, slot.start] } }, conn);
    if (b.status !== 'confirmed') return [];
    return [
      await jobs.enqueue('gcal.upsert', { bookingId: b.id }, conn),
      await jobs.enqueue('notify.party_moved', { bookingId: b.id, at: new Date().toISOString(), from: { date: b.party_date, start: u.hhmm(b.start_time) } }, conn),
    ];
  });
  jobs.kick(jobIds);
}

async function expireHolds() {
  const [res] = await db.pool.query(
    "UPDATE bookings SET status='expired' WHERE status IN ('hold','pending_payment') AND hold_expires_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 MINUTE)"
  );
  await db.query(
    "UPDATE payments p JOIN bookings b ON b.id=p.booking_id SET p.status='expired' WHERE p.status='pending' AND b.status='expired'"
  );
  return res.affectedRows;
}

// Mark parties as completed once the party date has passed in the store's own timezone.
async function completePast() {
  let n = 0;
  for (const s of await storetime.storeDates()) {
    const [res] = await db.pool.query(
      "UPDATE bookings SET status='completed' WHERE store_id=? AND status='confirmed' AND party_date < ?", [s.id, s.today]);
    n += res.affectedRows;
  }
  return n;
}

// Confirmed parties within the next `days` days (store-local) that have not had a reminder yet.
async function dueForReminder(days = 2, { contactHoursOnly = false } = {}) {
  const out = [];
  for (const s of await storetime.storeDates()) {
    if (contactHoursOnly && storetime.minutesUntilContact(s.timezone)) continue;
    const rows = await db.query(
      `SELECT id FROM bookings WHERE store_id=? AND status='confirmed' AND reminder_sent_at IS NULL AND party_date BETWEEN ? AND ?`,
      [s.id, s.today, u.addDays(s.today, days)]);
    out.push(...rows.map((r) => r.id));
  }
  return out;
}

// Parties that finished before today (store-local) in the last 7 days and have had no thank-you yet.
async function dueForThankYou({ contactHoursOnly = false } = {}) {
  const out = [];
  for (const s of await storetime.storeDates()) {
    if (contactHoursOnly && storetime.minutesUntilContact(s.timezone)) continue;
    const rows = await db.query(
      `SELECT id FROM bookings WHERE store_id=? AND status IN ('confirmed','completed') AND thankyou_sent_at IS NULL
         AND party_date < ? AND party_date >= ?`,
      [s.id, s.today, u.addDays(s.today, -7)]);
    out.push(...rows.map((r) => r.id));
  }
  return out;
}

async function byManageToken(tokenValue) {
  if (!tokenValue || String(tokenValue).length !== 43) return null;
  return db.one(
    `SELECT b.*, s.name AS store_name, s.address AS store_address, s.phone AS store_phone, s.timezone,
            p.name AS package_name, c.name AS organizer_name, c.email AS organizer_email, c.phone AS organizer_phone
     FROM bookings b JOIN stores s ON s.id=b.store_id JOIN packages p ON p.id=b.package_id
     LEFT JOIN contacts c ON c.id=b.organizer_contact_id
     WHERE b.manage_token=?`, [tokenValue]);
}

module.exports = { create, markPaid, recordInStorePayment, recomputePaid, cancel, reschedule, expireHolds, completePast, dueForReminder, dueForThankYou, priceFor, byManageToken };
