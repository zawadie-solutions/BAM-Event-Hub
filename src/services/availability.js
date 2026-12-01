// Slot generation and capacity rules. MySQL is the source of truth; Google Calendar busy
// time (synced by cron into calendar_busy) can additionally block slots.
const db = require('../db');
const u = require('../util');

// Statuses that occupy a space. Holds count only while not expired.
const ACTIVE_SQL = `(status IN ('confirmed','completed')
  OR (status IN ('hold','pending_payment') AND hold_expires_at > UTC_TIMESTAMP()))`;

// Max number of intervals overlapping at any single instant inside [winStart, winEnd).
function peakConcurrency(intervals, winStart, winEnd) {
  const pts = [];
  for (const [s, e] of intervals) {
    const a = Math.max(s, winStart), b = Math.min(e, winEnd);
    if (a < b) { pts.push([a, 1]); pts.push([b, -1]); }
  }
  pts.sort((x, y) => x[0] - y[0] || x[1] - y[1]); // ends before starts at same minute
  let cur = 0, peak = 0;
  for (const [, d] of pts) { cur += d; peak = Math.max(peak, cur); }
  return peak;
}

async function loadDay(q, store, date, excludeBookingId = null) {
  const [bookings] = await q.query(
    `SELECT id, start_time, end_time FROM bookings
     WHERE store_id=? AND party_date=? AND ${ACTIVE_SQL} ${excludeBookingId ? 'AND id<>?' : ''}`,
    excludeBookingId ? [store.id, date, excludeBookingId] : [store.id, date]
  );
  const [busy] = store.gcal_busy_blocks
    ? await q.query('SELECT start_time, end_time FROM calendar_busy WHERE store_id=? AND date=?', [store.id, date])
    : [[]];
  return {
    // each party occupies its space for party time + cleanup buffer
    occupied: bookings.map((b) => [u.toMinutes(b.start_time), u.toMinutes(b.end_time) + store.buffer_minutes]),
    busy: busy.map((b) => [u.toMinutes(b.start_time), u.toMinutes(b.end_time)]),
  };
}

// Returns reason string if the date is not bookable, else null.
async function dateBlockReason(q, store, date, { staff = false } = {}) {
  if (!u.isDate(date)) return 'Invalid date';
  const today = u.nowInTz(store.timezone).date;
  if (date < today) return 'Date is in the past';
  if (!staff && date > u.addDays(today, store.max_advance_days)) return 'Date is too far ahead';
  const [[blk]] = await q.query('SELECT reason FROM store_blackouts WHERE store_id=? AND date=?', [store.id, date]);
  if (blk) return blk.reason || 'Store is unavailable on this date';
  const [[hours]] = await q.query('SELECT open_time, close_time FROM store_hours WHERE store_id=? AND weekday=?', [store.id, u.weekday(date)]);
  if (!hours) return 'Store does not host parties on this day';
  return null;
}

// Compute bookable slots for a store/date. `q` may be the pool or a transaction connection.
async function slotsForDate(q, store, date, { staff = false, excludeBookingId = null } = {}) {
  const reason = await dateBlockReason(q, store, date, { staff });
  if (reason) return { date, available: false, reason, slots: [] };

  const [[hours]] = await q.query('SELECT open_time, close_time FROM store_hours WHERE store_id=? AND weekday=?', [store.id, u.weekday(date)]);
  const open = u.toMinutes(hours.open_time), close = u.toMinutes(hours.close_time);
  const { occupied, busy } = await loadDay(q, store, date, excludeBookingId);

  const now = u.nowInTz(store.timezone);
  const minNoticeMin = staff ? 0 : store.min_notice_hours * 60;
  const slots = [];
  for (let s = open; s + store.party_minutes <= close; s += store.slot_interval_min) {
    const e = s + store.party_minutes;
    // minimum notice (compare in store-local minutes from "now")
    const daysAhead = Math.round((Date.parse(date) - Date.parse(now.date)) / 86400000);
    const minutesFromNow = daysAhead * 1440 + s - now.minutes;
    if (minutesFromNow < minNoticeMin || minutesFromNow < 0) continue;

    const blockedByCalendar = busy.some(([bs, be]) => bs < e && be > s);
    const peak = peakConcurrency(occupied, s, e + store.buffer_minutes);
    const remaining = blockedByCalendar ? 0 : Math.max(0, store.max_concurrent - peak);
    slots.push({ start: u.fromMinutes(s), end: u.fromMinutes(e), remaining, capacity: store.max_concurrent });
  }
  return { date, available: slots.some((x) => x.remaining > 0), reason: null, slots };
}

// Month overview for the parent date picker: which dates have at least one open slot.
async function monthAvailability(store, month /* YYYY-MM */) {
  const first = month + '-01';
  const days = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = u.addDays(first, i);
    const r = await slotsForDate(db.pool, store, date);
    out.push({ date, available: r.available, openSlots: r.slots.filter((s) => s.remaining > 0).length });
  }
  return out;
}

module.exports = { slotsForDate, monthAvailability, peakConcurrency, ACTIVE_SQL };
