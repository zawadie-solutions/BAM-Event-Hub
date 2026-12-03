// Google Calendar via REST (no heavy SDK). Each store connects its own Google account
// (or a calendar shared with a BAM-owned account). The platform DB stays the source of truth;
// Google is kept in sync and its busy time can block slots.
const config = require('../config');
const db = require('../db');
const u = require('../util');

const SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.readonly', 'openid', 'email'];
const API = 'https://www.googleapis.com/calendar/v3';

function enabled() { return !!(config.google.clientId && config.google.clientSecret); }
function redirectUri() { return `${config.baseUrl}/api/admin/google/callback`; }

function authUrl(storeId, userId) {
  const state = u.sign({ storeId, userId });
  const p = new URLSearchParams({
    client_id: config.google.clientId, redirect_uri: redirectUri(), response_type: 'code',
    scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + p;
}

async function tokenRequest(params) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: config.google.clientId, client_secret: config.google.clientSecret, ...params }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json();
  if (!res.ok) throw new Error('Google token error: ' + (body.error_description || body.error || res.status));
  return body;
}

async function handleCallback(code, state) {
  const s = u.verify(state);
  if (!s) throw new u.HttpError(400, 'Invalid or expired Google authorization state');
  const tok = await tokenRequest({ code, grant_type: 'authorization_code', redirect_uri: redirectUri() });
  if (!tok.refresh_token) throw new u.HttpError(400, 'Google did not return a refresh token. Remove the app from your Google account permissions and try again.');
  let emailAddr = null;
  if (tok.id_token) {
    try { emailAddr = JSON.parse(Buffer.from(tok.id_token.split('.')[1], 'base64url').toString()).email; } catch (_) { /* ignore */ }
  }
  await db.query('UPDATE stores SET gcal_refresh_token=?, gcal_connected_email=?, gcal_calendar_id=COALESCE(gcal_calendar_id, ?) WHERE id=?',
    [u.encrypt(tok.refresh_token), emailAddr, 'primary', s.storeId]);
  return s;
}

const tokenCache = new Map(); // storeId -> { token, exp }
async function accessToken(store) {
  if (!store.gcal_refresh_token) throw new Error('Store has no Google Calendar connected');
  const c = tokenCache.get(store.id);
  if (c && c.exp > Date.now() + 60_000) return c.token;
  const tok = await tokenRequest({ refresh_token: u.decrypt(store.gcal_refresh_token), grant_type: 'refresh_token' });
  tokenCache.set(store.id, { token: tok.access_token, exp: Date.now() + tok.expires_in * 1000 });
  return tok.access_token;
}

async function api(store, method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: 'Bearer ' + (await accessToken(store)), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 204) return null;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`Google API ${res.status}: ${json.error?.message || ''}`); e.status = res.status; throw e; }
  return json;
}

async function listCalendars(store) {
  const r = await api(store, 'GET', '/users/me/calendarList?minAccessRole=writer');
  return (r.items || []).map((c) => ({ id: c.id, name: c.summary, primary: !!c.primary }));
}

function calPath(store) { return '/calendars/' + encodeURIComponent(store.gcal_calendar_id || 'primary'); }

async function upsertEvent(bookingId) {
  const b = await db.one(
    `SELECT b.*, p.name AS package_name, c.name AS organizer_name, c.phone AS organizer_phone, c.email AS organizer_email
     FROM bookings b JOIN packages p ON p.id=b.package_id LEFT JOIN contacts c ON c.id=b.organizer_contact_id WHERE b.id=?`, [bookingId]);
  if (!b) return;
  const store = await db.one('SELECT * FROM stores WHERE id=?', [b.store_id]);
  if (!enabled() || !store.gcal_refresh_token) return; // calendar not connected: nothing to do
  if (b.status === 'cancelled' || b.status === 'expired') return deleteEvent(bookingId);

  const [{ cnt }] = await db.query("SELECT COUNT(*) AS cnt FROM guests WHERE booking_id=? AND status='accepted'", [b.id]);
  const event = {
    summary: `🎉 ${b.child_name}'s Birthday Party (${b.reference})`,
    description: [
      `Package: ${b.package_name}`,
      `Organizer: ${b.organizer_name} · ${b.organizer_phone || ''} · ${b.organizer_email || ''}`,
      `Expected guests: ${b.expected_guests} · RSVP yes so far: ${cnt}`,
      `Payment: ${b.payment_status}`,
      b.notes ? `Notes: ${b.notes}` : '',
      `Manage in BAM Events Hub: ${config.baseUrl}/admin/#/bookings/${b.id}`,
    ].filter(Boolean).join('\n'),
    start: { dateTime: `${b.party_date}T${u.hhmm(b.start_time)}:00`, timeZone: store.timezone },
    end: { dateTime: `${b.party_date}T${u.hhmm(b.end_time)}:00`, timeZone: store.timezone },
    extendedProperties: { private: { bamBookingId: String(b.id) } },
  };
  if (b.gcal_event_id) {
    try { await api(store, 'PATCH', `${calPath(store)}/events/${encodeURIComponent(b.gcal_event_id)}`, event); return; }
    catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
  }
  const created = await api(store, 'POST', `${calPath(store)}/events`, event);
  await db.query('UPDATE bookings SET gcal_event_id=? WHERE id=?', [created.id, b.id]);
}

async function deleteEvent(bookingId) {
  const b = await db.one('SELECT id, store_id, gcal_event_id FROM bookings WHERE id=?', [bookingId]);
  if (!b || !b.gcal_event_id) return;
  const store = await db.one('SELECT * FROM stores WHERE id=?', [b.store_id]);
  if (!enabled() || !store.gcal_refresh_token) return;
  try { await api(store, 'DELETE', `${calPath(store)}/events/${encodeURIComponent(b.gcal_event_id)}`); }
  catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
  await db.query('UPDATE bookings SET gcal_event_id=NULL WHERE id=?', [b.id]);
}

// Pull external (non-BAM) busy events into calendar_busy for the next N days.
async function syncBusy(store) {
  if (!enabled() || !store.gcal_refresh_token) return 0;
  const timeMin = new Date().toISOString();
  const timeMax = new Date(Date.now() + Math.max(config.google.syncDays, store.max_advance_days) * 86400000).toISOString();
  const rows = [];
  const deletedParties = []; // our party events that someone deleted in Google Calendar
  const wrongTimezone = [];  // our party events created before the store's timezone was changed
  let pageToken;
  do {
    const q = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', showDeleted: 'true', maxResults: '2500', ...(pageToken ? { pageToken } : {}) });
    const r = await api(store, 'GET', `${calPath(store)}/events?${q}`);
    for (const ev of r.items || []) {
      const bamId = ev.extendedProperties?.private?.bamBookingId;
      if (ev.status === 'cancelled') { if (bamId) deletedParties.push({ bookingId: Number(bamId), eventId: ev.id }); continue; }
      if (!bamId && ev.transparency === 'transparent') continue;
      if (bamId) { // our own party events
        if (ev.start?.timeZone && ev.start.timeZone !== store.timezone) wrongTimezone.push({ bookingId: Number(bamId), eventId: ev.id });
        continue;
      }
      if (ev.start?.date) { // all-day, end date exclusive
        for (let d = ev.start.date; d < ev.end.date; d = u.addDays(d, 1)) rows.push([store.id, d, '00:00', '23:59']);
        continue;
      }
      const s = u.nowInTz(store.timezone, new Date(ev.start.dateTime));
      const e = u.nowInTz(store.timezone, new Date(ev.end.dateTime));
      for (let d = s.date; d <= e.date; d = u.addDays(d, 1)) {
        const from = d === s.date ? s.minutes : 0;
        const to = d === e.date ? e.minutes : 1439;
        if (to > from) rows.push([store.id, d, u.fromMinutes(from), u.fromMinutes(to)]);
      }
    }
    pageToken = r.nextPageToken;
  } while (pageToken);

  await db.tx(async (conn) => {
    await conn.query('DELETE FROM calendar_busy WHERE store_id=?', [store.id]);
    if (rows.length) await conn.query('INSERT INTO calendar_busy (store_id, date, start_time, end_time) VALUES ?', [rows]);
  });
  await alertDeletedParties(store, deletedParties);
  await fixTimezones(store, wrongTimezone);
  return rows.length;
}

// A party event deleted in Google Calendar does NOT cancel the party (it may be paid, and a deletion
// is easily a slip). The store gets one email and decides: cancel it in the dashboard, or leave it.
async function alertDeletedParties(store, deleted) {
  const jobs = require('./jobs');
  let n = 0;
  for (const d of deleted) {
    // Forgetting the event id makes this a one-time alert; the event is re-created on the next change.
    const [res] = await db.pool.query(
      "UPDATE bookings SET gcal_event_id=NULL WHERE id=? AND store_id=? AND gcal_event_id=? AND status='confirmed'",
      [d.bookingId, store.id, d.eventId]);
    if (!res.affectedRows) continue;
    jobs.kick([await jobs.enqueue('notify.staff_alert', { bookingId: d.bookingId, message: 'This party was deleted from the store\'s Google Calendar, but it is STILL BOOKED and its time is still taken. If the party is really off, open it in BAM Events Hub and choose "Cancel party" so the family is told. If it was deleted by mistake, you don\'t need to do anything: it goes back on the calendar the next time the party changes (for example, when a guest replies).' })]);
    n++;
  }
  if (n) console.log(`[gcal] store ${store.id}: ${n} booked parties were deleted in Google Calendar; store alerted`);
  return n;
}

// Party times are store-local, so after a timezone change the Google events must be rewritten.
async function fixTimezones(store, events) {
  const jobs = require('./jobs');
  const ids = [];
  for (const e of events) {
    const b = await db.one("SELECT id FROM bookings WHERE id=? AND store_id=? AND gcal_event_id=? AND status='confirmed'", [e.bookingId, store.id, e.eventId]);
    if (b) ids.push(await jobs.enqueue('gcal.upsert', { bookingId: b.id }));
  }
  jobs.kick(ids);
}

// Sync every connected store. Runs from the in-app timer and from cron-sync.js; a MySQL named lock
// (held on one connection) makes sure only one of them runs at a time.
const SYNC_LOCK = 'bam_gcal_sync';
async function syncAll() {
  if (!enabled()) return 0;
  const conn = await db.pool.getConnection();
  try {
    const [[{ got }]] = await conn.query('SELECT GET_LOCK(?, 0) AS got', [SYNC_LOCK]);
    if (!got) return 0;
    try {
      const stores = await db.query('SELECT * FROM stores WHERE is_active=1 AND gcal_refresh_token IS NOT NULL');
      for (const s of stores) {
        try { await syncBusy(s); } catch (e) { console.error(`[gcal] store ${s.id} sync failed: ${e.message}`); }
      }
      return stores.length;
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [SYNC_LOCK]);
    }
  } finally {
    conn.release();
  }
}

module.exports = { enabled, authUrl, handleCallback, listCalendars, upsertEvent, deleteEvent, syncBusy, syncAll };
