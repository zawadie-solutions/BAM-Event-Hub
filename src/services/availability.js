// Slot generation and capacity rules. MySQL is the source of truth; Google Calendar busy
// time (synced by cron into calendar_busy) can additionally block slots.
//
// Data for a date range is loaded in 4 queries (loadRange) and slots are computed in memory
// (computeDay), so a whole month costs the same as a single day.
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

const push = (map, k, v) => { (map[k] = map[k] || []).push(v); };

// Load everything needed to compute slots for [from, to] (inclusive). `q` = pool or tx connection.
async function loadRange(q, store, from, to, { excludeBookingId = null } = {}) {
  const [bookings] = await q.query(
    `SELECT party_date, start_time, end_time FROM bookings
     WHERE store_id=? AND party_date BETWEEN ? AND ? AND ${ACTIVE_SQL} ${excludeBookingId ? 'AND id<>?' : ''}`,
    excludeBookingId ? [store.id, from, to, excludeBookingId] : [store.id, from, to]);
  const [busy] = store.gcal_busy_blocks
    ? await q.query('SELECT date, start_time, end_time FROM calendar_busy WHERE store_id=? AND date BETWEEN ? AND ?', [store.id, from, to])
    : [[]];
  const [blackouts] = await q.query('SELECT date, reason FROM store_blackouts WHERE store_id=? AND date BETWEEN ? AND ?', [store.id, from, to]);
  const [hours] = await q.query('SELECT weekday, open_time, close_time FROM store_hours WHERE store_id=?', [store.id]);

  const data = { occupied: {}, busy: {}, blackouts: {}, hours: {} };
  // each party occupies its space for party time + cleanup buffer
  for (const b of bookings) push(data.occupied, b.party_date, [u.toMinutes(b.start_time), u.toMinutes(b.end_time) + store.buffer_minutes]);
  for (const b of busy) push(data.busy, b.date, [u.toMinutes(b.start_time), u.toMinutes(b.end_time)]);
  for (const b of blackouts) data.blackouts[b.date] = b.reason || 'Store is unavailable on this date';
  for (const h of hours) data.hours[h.weekday] = [u.toMinutes(h.open_time), u.toMinutes(h.close_time)];
  return data;
}

// Pure: compute slots for one date from preloaded data.
function computeDay(store, date, data, { staff = false, now = u.nowInTz(store.timezone) } = {}) {
  const blocked = (reason) => ({ date, available: false, reason, slots: [] });
  if (!u.isDate(date)) return blocked('Invalid date');
  if (date < now.date) return blocked('Date is in the past');
  if (!staff && date > u.addDays(now.date, store.max_advance_days)) return blocked('Date is too far ahead');
  if (data.blackouts[date]) return blocked(data.blackouts[date]);
  const hours = data.hours[u.weekday(date)];
  if (!hours) return blocked('Store does not host parties on this day');

  const [open, close] = hours;
  const occupied = data.occupied[date] || [];
  // One party per space per day: once every space has a party, the date is taken. Cancelled,
  // expired and deleted parties are not counted, so the date opens again automatically.
  if (store.one_party_per_day && occupied.length >= store.max_concurrent) return blocked('Fully booked');
  const busy = data.busy[date] || [];
  const minNoticeMin = staff ? 0 : store.min_notice_hours * 60;
  const daysAhead = Math.round((Date.parse(date) - Date.parse(now.date)) / 86400000);
  const slots = [];
  for (let s = open; s + store.party_minutes <= close; s += store.slot_interval_min) {
    const e = s + store.party_minutes;
    const minutesFromNow = daysAhead * 1440 + s - now.minutes; // store-local minutes from now
    if (minutesFromNow < minNoticeMin || minutesFromNow < 0) continue;
    const blockedByCalendar = busy.some(([bs, be]) => bs < e && be > s);
    const peak = peakConcurrency(occupied, s, e + store.buffer_minutes);
    const remaining = blockedByCalendar ? 0 : Math.max(0, store.max_concurrent - peak);
    slots.push({ start: u.fromMinutes(s), end: u.fromMinutes(e), remaining, capacity: store.max_concurrent });
  }
  return { date, available: slots.some((x) => x.remaining > 0), reason: null, slots };
}

// Bookable slots for one store/date. Used inside booking transactions (q = locked connection).
async function slotsForDate(q, store, date, { staff = false, excludeBookingId = null } = {}) {
  if (!u.isDate(date)) return { date, available: false, reason: 'Invalid date', slots: [] };
  const data = await loadRange(q, store, date, date, { excludeBookingId });
  return computeDay(store, date, data, { staff });
}

// Month overview for the parent date picker: which dates have at least one open slot.
async function monthAvailability(store, month /* YYYY-MM */) {
  const first = month + '-01';
  const days = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const last = u.addDays(first, days - 1);
  const data = await loadRange(db.pool, store, first, last);
  const now = u.nowInTz(store.timezone);
  const out = [];
  for (let i = 0; i < days; i++) {
    const r = computeDay(store, u.addDays(first, i), data, { now });
    out.push({ date: r.date, available: r.available, openSlots: r.slots.filter((s) => s.remaining > 0).length });
  }
  return out;
}

module.exports = { slotsForDate, monthAvailability, computeDay, loadRange, peakConcurrency, ACTIVE_SQL };
