// All outbound notifications (built from DB state so jobs can be safely retried).
const db = require('../db');
const u = require('../util');
const config = require('../config');
const msg = require('./messaging');
const rsvp = require('./rsvp');

async function bookingRow(bookingId) {
  return db.one(
    `SELECT b.*, s.name AS store_name, s.address AS store_address, s.phone AS store_phone, s.email AS store_email,
            p.name AS package_name, c.name AS organizer_name, c.email AS organizer_email, c.phone AS organizer_phone
     FROM bookings b JOIN stores s ON s.id=b.store_id JOIN packages p ON p.id=b.package_id
     LEFT JOIN contacts c ON c.id=b.organizer_contact_id WHERE b.id=?`, [bookingId]);
}

const partyLink = (b) => `${config.baseUrl}/party.html?b=${b.manage_token}`;
// The one link the organizer can forward to any guest (group chat, text, email).
const shareLink = (b) => `${config.baseUrl}/rsvp.html?p=${b.share_token}`;
const when = (b) => `${u.prettyDate(b.party_date)} at ${u.prettyTime(b.start_time)}`;

async function bookingConfirmed({ bookingId, channel }) {
  const b = await bookingRow(bookingId);
  if (!b || b.status !== 'confirmed' || !b.organizer_email) return;
  const lines = [
    `Hi ${b.organizer_name}, ${b.child_name}'s party is booked!`,
    `When: ${when(b)}`,
    `Where: ${b.store_name}${b.store_address ? ', ' + b.store_address : ''}`,
    `Package: ${b.package_name} · Booking ref ${b.reference}`,
    `Paid: ${u.money(b.paid_cents)} of ${u.money(b.total_cents)}`,
    'Next step: invite your guests. Forward your party RSVP link below to the parents (group chat, text or email). Each family taps it, says yes or no, and you get a message every time someone RSVPs.',
    `Party RSVP link to share: ${shareLink(b)}`,
  ];
  if (channel !== 'sms') await msg.sendEmail({
    to: b.organizer_email, bookingId: b.id, purpose: 'confirmation',
    subject: `Party confirmed: ${b.child_name} - ${u.prettyDate(b.party_date)}`,
    text: lines.join('\n') + `\n\nSee who's coming and manage your party: ${partyLink(b)}`,
    html: msg.htmlEmail({ title: 'Your party is confirmed 🎉', lines, button: { label: 'Invite guests & track RSVPs', url: partyLink(b) } }),
  });
  if (b.organizer_phone && channel !== 'email') {
    await msg.sendSms({ to: b.organizer_phone, bookingId: b.id, purpose: 'confirmation',
      text: `${config.brandName}: ${b.child_name}'s party is confirmed for ${when(b)}. Share this RSVP link with your guests: ${shareLink(b)} Track RSVPs: ${partyLink(b)}` });
  }
}

// Sends one message per person. One bad address doesn't stop the others, and when the job is
// retried, people who already got this message are skipped (no duplicates). Throws (so the job
// retries) only when a failure might succeed later; permanent failures are just recorded.
async function sendToEach(bookingId, purpose, sends) {
  const done = new Set((await db.query(
    "SELECT recipient FROM messages WHERE booking_id=? AND purpose=? AND status IN ('sent','logged')", [bookingId, purpose]))
    .map((r) => r.recipient));
  let retry = null;
  for (const { to, send } of sends) {
    if (!to || done.has(to)) continue;
    done.add(to);
    try { await send(); } catch (err) { if (!err.permanent && !retry) retry = err; }
  }
  if (retry) throw retry;
}

// Day after the party: thank the organizer and every family that said yes (and didn't miss it).
async function thankYou({ bookingId }) {
  const b = await bookingRow(bookingId);
  if (!b || !['confirmed', 'completed'].includes(b.status)) return;
  const bookAgain = `${config.baseUrl}/book.html?store=${b.store_id}`;
  const sends = [];
  if (b.organizer_email) {
    const lines = [
      `Thank you for celebrating ${b.child_name}'s birthday with us at ${b.store_name}! We hope everyone had a great time.`,
      'We would love to see you again. Come by any time to build, trade and shop, and book next year\'s party whenever you are ready.',
    ];
    sends.push({ to: b.organizer_email, send: () => msg.sendEmail({ to: b.organizer_email, bookingId: b.id, purpose: 'thank_you',
      subject: `Thank you for celebrating with us, ${b.organizer_name || ''}`.trim(),
      text: `${lines.join('\n\n')}\n\nBook another party: ${bookAgain}`,
      html: msg.htmlEmail({ title: 'Thank you for partying with us! 🎉', lines, button: { label: 'Book another party', url: bookAgain } }) }) });
  } else if (b.organizer_phone) {
    sends.push({ to: b.organizer_phone, send: () => msg.sendSms({ to: b.organizer_phone, bookingId: b.id, purpose: 'thank_you',
      text: `${config.brandName}: Thank you for celebrating ${b.child_name}'s birthday at ${b.store_name}! Book your next party: ${bookAgain}` }) });
  }
  const guests = await db.query("SELECT * FROM guests WHERE booking_id=? AND status='accepted' AND (attended IS NULL OR attended=1)", [b.id]);
  for (const g of guests) {
    const text = `Thanks for coming to ${b.child_name}'s birthday party at ${b.store_name}! We hope ${g.child_name} had fun. Visit us any time, and we'd love to host ${g.child_name}'s next birthday too.`;
    if (g.email) sends.push({ to: g.email, send: () => msg.sendEmail({ to: g.email, bookingId: b.id, guestId: g.id, purpose: 'thank_you', subject: `Thanks for coming to ${b.child_name}'s party!`, text: `${text}\n\nPlan a party: ${bookAgain}`, html: msg.htmlEmail({ title: 'Thanks for coming! 🧱', lines: [text], button: { label: 'Plan a party', url: bookAgain } }) }) });
    else if (g.phone) sends.push({ to: g.phone, send: () => msg.sendSms({ to: g.phone, bookingId: b.id, guestId: g.id, purpose: 'thank_you', text: `${config.brandName}: ${text} Reply STOP to opt out.` }) });
  }
  await sendToEach(b.id, 'thank_you', sends);
  await db.query('UPDATE bookings SET thankyou_sent_at=UTC_TIMESTAMP() WHERE id=?', [b.id]);
}

async function invite({ guestId, channel }) {
  const g = await db.one('SELECT * FROM guests WHERE id=?', [guestId]);
  if (!g) return;
  const b = await bookingRow(g.booking_id);
  if (!b || b.status !== 'confirmed') return;
  const link = `${config.baseUrl}/rsvp.html?t=${g.invite_token}`;
  const lines = [
    `${g.child_name} is invited to ${b.child_name}'s birthday party!`,
    `When: ${when(b)}`,
    `Where: ${b.store_name}${b.store_address ? ', ' + b.store_address : ''}`,
    b.rsvp_deadline ? `Please RSVP by ${u.prettyDate(b.rsvp_deadline)}.` : 'Please let us know if you can come.',
  ];
  let sent = 0;
  if (g.email && channel !== 'sms') {
    await msg.sendEmail({ to: g.email, bookingId: b.id, guestId: g.id, purpose: 'invite',
      subject: `You're invited: ${b.child_name}'s birthday party 🎈`,
      text: lines.join('\n') + `\n\nRSVP here: ${link}`,
      html: msg.htmlEmail({ title: `You're invited to ${b.child_name}'s party!`, lines, button: { label: 'RSVP now', url: link } }) });
    sent++;
  }
  if (g.phone && channel !== 'email') {
    await msg.sendSms({ to: g.phone, bookingId: b.id, guestId: g.id, purpose: 'invite',
      text: `${g.child_name} is invited to ${b.child_name}'s birthday party, ${when(b)} at ${b.store_name}. RSVP: ${link} Reply STOP to opt out.` });
    sent++;
  }
  if (sent) await db.query("UPDATE guests SET status=IF(status='not_sent','invited',status), invited_at=UTC_TIMESTAMP() WHERE id=?", [g.id]);
}

async function rsvpReceived({ guestId, changed, channel }) {
  const g = await db.one('SELECT * FROM guests WHERE id=?', [guestId]);
  if (!g) return;
  const b = await bookingRow(g.booking_id);
  if (!b || b.notify_channel === 'none') return;
  const c = await rsvp.counts(b.id);
  const verb = g.status === 'accepted' ? `is coming (${g.kids_count} kid${g.kids_count === 1 ? '' : 's'}${g.adults_count ? `, ${g.adults_count} adult${g.adults_count === 1 ? '' : 's'}` : ''})` : "can't make it";
  const head = `${changed ? 'RSVP update: ' : ''}${g.child_name} ${verb}.`;
  const tally = `So far: ${c.accepted} yes · ${c.declined} no · ${c.pending} waiting.`;
  const link = partyLink(b) + '#rsvps';

  if (channel !== 'sms' && ['email', 'both'].includes(b.notify_channel) && b.organizer_email) {
    await msg.sendEmail({ to: b.organizer_email, bookingId: b.id, guestId: g.id, purpose: 'rsvp_notice',
      subject: `RSVP: ${g.child_name} ${g.status === 'accepted' ? 'is coming' : "can't come"} - ${b.child_name}'s party`,
      text: `${head}\n${tally}\n\nSee who has and hasn't responded: ${link}`,
      html: msg.htmlEmail({ title: head, lines: [tally], button: { label: 'See all RSVPs', url: link } }) });
  }
  if (channel !== 'email' && ['sms', 'both'].includes(b.notify_channel) && b.organizer_phone) {
    await msg.sendSms({ to: b.organizer_phone, bookingId: b.id, guestId: g.id, purpose: 'rsvp_notice',
      text: `${config.brandName}: ${head} ${tally} See list: ${link}` });
  }
}

async function reminder({ bookingId }) {
  const b = await bookingRow(bookingId);
  if (!b || b.status !== 'confirmed') return;
  const c = await rsvp.counts(b.id);
  const guests = await db.query("SELECT * FROM guests WHERE booking_id=? AND status='accepted'", [b.id]);
  const sends = [];
  for (const g of guests) {
    const text = `Reminder: ${b.child_name}'s party is ${when(b)} at ${b.store_name}${b.store_address ? ', ' + b.store_address : ''}. See you there!`;
    if (g.email) sends.push({ to: g.email, send: () => msg.sendEmail({ to: g.email, bookingId: b.id, guestId: g.id, purpose: 'reminder', subject: `Reminder: ${b.child_name}'s party`, text, html: msg.htmlEmail({ title: 'Party reminder 🎉', lines: [text] }) }) });
    else if (g.phone) sends.push({ to: g.phone, send: () => msg.sendSms({ to: g.phone, bookingId: b.id, guestId: g.id, purpose: 'reminder', text: `${text} Reply STOP to opt out.` }) });
  }
  if (b.organizer_email) {
    sends.push({ to: b.organizer_email, send: () => msg.sendEmail({ to: b.organizer_email, bookingId: b.id, purpose: 'reminder', subject: `Your party is coming up: ${u.prettyDate(b.party_date)}`,
      text: `${b.child_name}'s party is ${when(b)}. ${c.accepted} guests confirmed, ${c.pending} still waiting.\n${partyLink(b)}`,
      html: msg.htmlEmail({ title: 'Your party is coming up!', lines: [`${when(b)} at ${b.store_name}`, `${c.accepted} guests confirmed, ${c.pending} still waiting.`], button: { label: 'View RSVPs', url: partyLink(b) } }) }) });
  }
  await sendToEach(b.id, 'reminder', sends);
  await db.query('UPDATE bookings SET reminder_sent_at=UTC_TIMESTAMP() WHERE id=?', [b.id]);
}

async function staffAlert({ bookingId, message }) {
  const b = await bookingRow(bookingId);
  if (!b) return;
  const to = b.store_email || process.env.OPS_ALERT_EMAIL;
  if (!to) { console.warn('[staff-alert]', b.reference, message); return; }
  await msg.sendEmail({ to, bookingId: b.id, purpose: 'staff_alert', subject: `Action needed: booking ${b.reference}`,
    text: `${message}\n\nBooking ${b.reference} · ${b.child_name} · ${when(b)}\nOrganizer: ${b.organizer_name} ${b.organizer_phone || ''} ${b.organizer_email || ''}\n${config.baseUrl}/admin/#/bookings/${b.id}` });
}

module.exports = { bookingConfirmed, invite, rsvpReceived, reminder, thankYou, staffAlert, shareLink };
