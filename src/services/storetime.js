// Store-local "today". Party dates are stored in each store's own timezone, so any
// "is this party today / upcoming / past" logic must use the store's date, not UTC.
// (MySQL CONVERT_TZ needs timezone tables that shared hosting may not have, so we compute in JS.)
const db = require('../db');
const u = require('../util');

async function storeDates(storeIds = null) {
  const rows = storeIds
    ? await db.query('SELECT id, timezone FROM stores WHERE id IN (?)', [storeIds.length ? storeIds : [0]])
    : await db.query('SELECT id, timezone FROM stores');
  return rows.map((s) => ({ id: s.id, timezone: s.timezone, today: u.nowInTz(s.timezone).date }));
}

// SQL expression giving each row's store-local date (+ offsetDays), e.g. for `b.party_date >= <expr>`.
// mode 'month' returns the first day of the store's current month.
function dateExpr(column, stores, { offsetDays = 0, mode = 'day' } = {}) {
  const val = (s) => (mode === 'month' ? s.today.slice(0, 8) + '01' : u.addDays(s.today, offsetDays));
  if (!stores.length) return { sql: '?', params: [u.addDays(new Date().toISOString().slice(0, 10), offsetDays)] };
  const params = [];
  let sql = `CASE ${column}`;
  for (const s of stores) { sql += ' WHEN ? THEN ?'; params.push(s.id, val(s)); }
  sql += ' END';
  return { sql, params };
}

// Automatic reminders and thank-yous only go out 9am-8pm store time.
const CONTACT_FROM = 9 * 60, CONTACT_TO = 20 * 60;
// 0 = we may contact families now; otherwise minutes until 9am store time.
function minutesUntilContact(timezone) {
  const { minutes: m } = u.nowInTz(timezone);
  if (m >= CONTACT_FROM && m < CONTACT_TO) return 0;
  return m < CONTACT_FROM ? CONTACT_FROM - m : 1440 - m + CONTACT_FROM;
}

module.exports = { storeDates, dateExpr, minutesUntilContact };
