const crypto = require('crypto');
const config = require('./config');

// 32 random bytes -> 43-char base64url token (unguessable links)
function token() {
  return crypto.randomBytes(32).toString('base64url');
}

// Temporary password for a new user, e.g. Kp7w-Xr4m-Tq9z: 12 random characters (about 70 bits),
// without look-alikes (0/O, 1/l/I) so it can be read out or typed from a note.
function tempPassword() {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = () => chars[crypto.randomInt(chars.length)];
  return [0, 1, 2].map(() => Array.from({ length: 4 }, pick).join('')).join('-');
}

// Short human-readable booking reference, e.g. BAM-7K3QX9
function reference() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let s = '';
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return 'BAM-' + s;
}

// AES-256-GCM encryption for stored secrets (Google refresh tokens).
function key() {
  return crypto.createHash('sha256').update(config.appSecret).digest();
}
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64url')).join('.');
}
function decrypt(blob) {
  const [iv, tag, enc] = String(blob).split('.').map((s) => Buffer.from(s, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}

// HMAC-signed short-lived state values (OAuth state parameter).
function sign(obj, ttlSeconds = 600) {
  const body = Buffer.from(JSON.stringify({ ...obj, exp: Date.now() + ttlSeconds * 1000 })).toString('base64url');
  const mac = crypto.createHmac('sha256', config.appSecret).update(body).digest('base64url');
  return body + '.' + mac;
}
function verify(signed) {
  const [body, mac] = String(signed || '').split('.');
  if (!body || !mac) return null;
  const expected = crypto.createHmac('sha256', config.appSecret).update(body).digest('base64url');
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  const obj = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  if (obj.exp < Date.now()) return null;
  return obj;
}

// ---------- Time helpers (store-local dates/times as strings) ----------
function toMinutes(t) { // 'HH:MM' or 'HH:MM:SS' -> minutes
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + m;
}
function fromMinutes(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}
function hhmm(t) { return String(t).slice(0, 5); }

// Current date/time in a given IANA timezone -> { date: 'YYYY-MM-DD', minutes }
function nowInTz(tz, at = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(at).map((p) => [p.type, p.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function weekday(dateStr) { return new Date(dateStr + 'T00:00:00Z').getUTCDay(); }
function isDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s)) && !isNaN(new Date(s + 'T00:00:00Z')); }

function money(cents, currency = config.payments.currency) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format((cents || 0) / 100);
}

function prettyDate(dateStr) {
  return new Date(dateStr + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
function prettyTime(t) {
  const m = toMinutes(t);
  const h = Math.floor(m / 60), mm = m % 60;
  return `${((h + 11) % 12) + 1}:${String(mm).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

// ---------- Input validation helpers ----------
class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}
function str(v, { max = 255, required = false, name = 'field' } = {}) {
  const s = v === undefined || v === null ? '' : String(v).trim();
  if (required && !s) throw new HttpError(400, `${name} is required`);
  if (s.length > max) throw new HttpError(400, `${name} is too long`);
  return s || null;
}
function email(v, opts = {}) {
  const s = str(v, { max: 190, ...opts });
  if (s && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new HttpError(400, `${opts.name || 'email'} is not valid`);
  return s ? s.toLowerCase() : null;
}
// Normalise to E.164; assumes US/Canada (+1) when no country code is given.
function phone(v, opts = {}) {
  const s = str(v, { max: 40, ...opts });
  if (!s) return null;
  let digits = s.replace(/[^\d+]/g, '');
  if (!digits.startsWith('+')) {
    digits = digits.replace(/\D/g, '');
    if (digits.length === 10) digits = '+1' + digits;
    else if (digits.length === 11 && digits.startsWith('1')) digits = '+' + digits;
    else throw new HttpError(400, `${opts.name || 'phone'} is not valid`);
  }
  if (!/^\+\d{8,15}$/.test(digits)) throw new HttpError(400, `${opts.name || 'phone'} is not valid`);
  return digits;
}
function int(v, { min = 0, max = 1e9, name = 'number', def } = {}) {
  if ((v === undefined || v === null || v === '') && def !== undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be between ${min} and ${max}`);
  return n;
}

module.exports = {
  token, tempPassword, reference, encrypt, decrypt, sign, verify,
  toMinutes, fromMinutes, hhmm, nowInTz, addDays, weekday, isDate,
  money, prettyDate, prettyTime,
  HttpError, str, email, phone, int,
};
