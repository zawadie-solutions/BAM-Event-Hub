// Email: Hostinger mailbox SMTP via Nodemailer (approved stack).
// SMS:   Twilio REST API over HTTPS (external provider, allowed by the stack).
// When a channel is not configured (local development) the message is stored with status
// 'logged' and printed, so the full flow can be tested without sending anything.
const nodemailer = require('nodemailer');
const config = require('../config');
const db = require('../db');

let transporter = null;
function mailer() {
  if (!config.email.host || !config.email.user) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.email.host, port: config.email.port, secure: config.email.secure,
      auth: { user: config.email.user, pass: config.email.pass },
    });
  }
  return transporter;
}

function smsConfigured() {
  return !!(config.sms.twilioSid && config.sms.twilioToken && (config.sms.twilioFrom || config.sms.twilioMessagingService));
}

async function record(m) {
  const [res] = await db.pool.query(
    'INSERT INTO messages (booking_id, guest_id, channel, purpose, recipient, subject, body, status) VALUES (?,?,?,?,?,?,?,?)',
    [m.bookingId || null, m.guestId || null, m.channel, m.purpose, m.to, m.subject || null, m.text, 'queued']
  );
  return res.insertId;
}
async function finish(id, status, providerId = null, error = null) {
  await db.query('UPDATE messages SET status=?, provider_id=?, error=?, sent_at=IF(? IN (\'sent\',\'logged\'), UTC_TIMESTAMP(), sent_at) WHERE id=?',
    [status, providerId, error ? String(error).slice(0, 500) : null, status, id]);
}

// logText: what is stored in the messages table (use it to keep secrets such as reset links out of the DB).
async function sendEmail({ to, subject, text, html, bookingId, guestId, purpose, logText }) {
  const id = await record({ channel: 'email', to, subject, text: logText || text, bookingId, guestId, purpose });
  const t = mailer();
  if (!t) {
    console.log(`[email:logged] to=${to} subject="${subject}"\n${text}\n`);
    await finish(id, 'logged');
    return { id, status: 'logged' };
  }
  try {
    const info = await t.sendMail({ from: config.email.from || config.email.user, to, subject, text, html });
    await finish(id, 'sent', info.messageId);
    return { id, status: 'sent' };
  } catch (err) {
    await finish(id, 'failed', null, err.message);
    throw err;
  }
}

async function sendSms({ to, text, bookingId, guestId, purpose }) {
  const id = await record({ channel: 'sms', to, text, bookingId, guestId, purpose });
  if (!smsConfigured()) {
    console.log(`[sms:logged] to=${to}\n${text}\n`);
    await finish(id, 'logged');
    return { id, status: 'logged' };
  }
  const params = new URLSearchParams({ To: to, Body: text });
  if (config.sms.twilioMessagingService) params.set('MessagingServiceSid', config.sms.twilioMessagingService);
  else params.set('From', config.sms.twilioFrom);
  if (config.baseUrl.startsWith('https://')) params.set('StatusCallback', `${config.baseUrl}/api/webhooks/twilio/status?m=${id}`);
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.sms.twilioSid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${config.sms.twilioSid}:${config.sms.twilioToken}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params,
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message || `Twilio HTTP ${res.status}`);
    await finish(id, 'sent', body.sid);
    return { id, status: 'sent' };
  } catch (err) {
    await finish(id, 'failed', null, err.message);
    throw err;
  }
}

// Minimal branded HTML wrapper for emails.
function htmlEmail({ title, lines = [], button }) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><html><body style="margin:0;background:#f3f5f9;font-family:Arial,Helvetica,sans-serif;color:#111827">
  <div style="max-width:560px;margin:0 auto;padding:24px">
    <div style="font-weight:700;font-size:14px;color:#2563eb;margin-bottom:12px">${esc(config.brandName)}</div>
    <div style="background:#fff;border-radius:16px;padding:28px">
      <h1 style="font-size:20px;margin:0 0 16px">${esc(title)}</h1>
      ${lines.map((l) => `<p style="font-size:15px;line-height:1.5;margin:0 0 10px">${esc(l)}</p>`).join('')}
      ${button ? `<p style="margin:24px 0 0"><a href="${esc(button.url)}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:12px 20px;border-radius:10px;font-weight:600">${esc(button.label)}</a></p>` : ''}
    </div>
  </div></body></html>`;
}

module.exports = { sendEmail, sendSms, htmlEmail, smsConfigured };
