// Email: Resend REST API when RESEND_API_KEY is set; otherwise Hostinger mailbox SMTP via Nodemailer.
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

function resendConfigured() {
  return !!config.email.resendApiKey;
}

// Sends through Resend's REST API. Returns the Resend message id.
async function sendViaResend({ to, subject, text, html, messageId }) {
  const from = config.email.from || config.email.user;
  if (!from) throw new Error('MAIL_FROM is required when using Resend (must be on a domain verified in Resend)');
  const payload = { from, to: Array.isArray(to) ? to : [to], subject, text };
  if (html) payload.html = html;
  if (config.email.replyTo) payload.reply_to = config.email.replyTo;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.email.resendApiKey}`,
      'Content-Type': 'application/json',
      // Prevents a duplicate email if the same send is retried.
      'Idempotency-Key': `bam-msg-${messageId}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  // 400/422 = this email itself is invalid (e.g. bad address): retrying can never succeed.
  // 401/403 (setup problems), 429 and 5xx are retried, so they go out once the problem is fixed.
  if (!res.ok) throw permanentIf(new Error(body.message || `Resend HTTP ${res.status}`), res.status === 400 || res.status === 422);
  return body.id;
}

// Marks an error that retrying cannot fix, so the job queue stops instead of trying 6 times.
function permanentIf(err, yes) {
  if (yes) err.permanent = true;
  return err;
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
  // Test mode (EMAIL_REDIRECT_TO): send to the tester's inbox and say who it was really for.
  if (config.email.redirectTo && config.email.redirectTo.toLowerCase() !== String(to).toLowerCase()) {
    const note = `[Test copy - this email was for ${to}]`;
    subject = `[Test → ${to}] ${subject}`;
    text = `${note}\n\n${text}`;
    if (html) html = html.replace(/<body([^>]*)>/, `<body$1><div style="background:#fff4c2;color:#5c4400;padding:10px 16px;font:13px Arial,sans-serif">${note.replace(/[<>&]/g, '')}</div>`);
    to = config.email.redirectTo;
  }
  if (resendConfigured()) {
    try {
      const resendId = await sendViaResend({ to, subject, text, html, messageId: id });
      await finish(id, 'sent', resendId);
      return { id, status: 'sent' };
    } catch (err) {
      await finish(id, 'failed', null, err.message);
      throw err;
    }
  }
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
  // Test mode (SMS_REDIRECT_TO): send to the tester's phone and say who it was really for.
  const redirect = config.sms.redirectTo.replace(/[^\d+]/g, '');
  if (redirect && redirect !== String(to).replace(/[^\d+]/g, '')) {
    text = `[Test for ${to}] ${text}`;
    to = config.sms.redirectTo;
  }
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
    // 400 = this text can't be delivered (invalid or landline number, recipient replied STOP, ...).
    if (!res.ok) throw permanentIf(new Error(body.message || `Twilio HTTP ${res.status}`), res.status === 400);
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
  // Brand colours: Minifig Yellow #ffce02, Asteroid Blue #0074a6 (button), Dusk Navy #00395f, Cool White #f1fafe. The logo loads from the live site.
  return `<!doctype html><html><body style="margin:0;background:#f1fafe;font-family:'Inclusive Sans',Arial,Helvetica,sans-serif;color:#222222">
  <div style="max-width:560px;margin:0 auto;padding:24px">
    <div style="margin-bottom:14px"><img src="${esc(config.baseUrl)}/assets/logo.png" alt="${esc(config.brandName)}" width="138" height="40" style="display:block;border:0;height:40px;width:auto"></div>
    <div style="background:#fff;border-radius:16px;overflow:hidden;border-top:6px solid #ffce02">
      <div style="padding:28px">
      <h1 style="font-size:21px;margin:0 0 16px;color:#00395f;text-transform:uppercase;font-family:Poppins,Arial,sans-serif">${esc(title)}</h1>
      ${lines.map((l) => `<p style="font-size:15px;line-height:1.5;margin:0 0 10px">${esc(l)}</p>`).join('')}
      ${button ? `<p style="margin:24px 0 0"><a href="${esc(button.url)}" style="display:inline-block;background:#0074a6;color:#fff;text-decoration:none;padding:13px 22px;border-radius:10px;font-weight:700">${esc(button.label)}</a></p>` : ''}
      </div>
    </div>
    <p style="font-size:12px;color:#98a4b0;margin:16px 4px 0">Sent by ${esc(config.brandName)} on behalf of your local Bricks &amp; Minifigs store.</p>
  </div></body></html>`;
}

module.exports = { sendEmail, sendSms, htmlEmail, smsConfigured, resendConfigured };
