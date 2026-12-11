// All outbound notifications (built from DB state so jobs can be safely retried).
const db = require('../db');
const u = require('../util');
const config = require('../config');
const msg = require('./messaging');
const rsvp = require('./rsvp');
const jobs = require('./jobs');
const storetime = require('./storetime');

async function bookingRow(bookingId) {
  return db.one(
    `SELECT b.*, s.name AS store_name, s.address AS store_address, s.phone AS store_phone, s.email AS store_email, s.timezone, s.slug AS store_slug,
            p.name AS package_name, c.name AS organizer_name, c.email AS organizer_email, c.phone AS organizer_phone
     FROM bookings b JOIN stores s ON s.id=b.store_id JOIN packages p ON p.id=b.package_id
     LEFT JOIN contacts c ON c.id=b.organizer_contact_id WHERE b.id=?`, [bookingId]);
}

const partyLink = (b) => `${config.baseUrl}/party.html?b=${b.manage_token}`;
// The one link the organizer can forward to any guest (group chat, text, email).
const shareLink = (b) => `${config.baseUrl}/rsvp.html?p=${b.share_token}`;
const when = (b) => `${u.prettyDate(b.party_date)} at ${u.prettyTime(b.start_time)}`;

// What the parent still owes. All payments are online, from the party page. 0 after a refund.
const owed = (b) => (['unpaid', 'deposit_paid'].includes(b.payment_status) ? Math.max(0, b.total_cents - b.paid_cents) : 0);

async function bookingConfirmed({ bookingId, channel }) {
  const b = await bookingRow(bookingId);
  if (!b || b.status !== 'confirmed' || !b.organizer_email) return;
  const lines = [
    `Hi ${b.organizer_name}, ${b.child_name}'s party is booked!`,
    `When: ${when(b)}`,
    `Where: ${b.store_name}${b.store_address ? ', ' + b.store_address : ''}`,
    `Package: ${b.package_name} · Booking ref ${b.reference}`,
    `Paid: ${u.money(b.paid_cents)} of ${u.money(b.total_cents)}`,
    ...(owed(b) ? [`Still to pay: ${u.money(owed(b))}. Pay online from your party page: ${partyLink(b)}`] : []),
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
      text: `${config.brandName}: ${b.child_name}'s party is confirmed for ${when(b)}. Share this RSVP link with your guests: ${shareLink(b)} Track RSVPs${owed(b) ? ` and pay the ${u.money(owed(b))} due` : ''}: ${partyLink(b)}` });
  }
}

// Sends one message per person. One bad address doesn't stop the others, and when the job is
// retried, people who already got this message are skipped (no duplicates). Throws (so the job
// retries) only when a failure might succeed later; permanent failures are just recorded.
// `since` (when the job was first queued) limits that check to this round, so a party that is moved
// twice, or reminded again after a move, still gets its new message.
async function sendToEach(bookingId, purpose, sends, since = null) {
  const from = since ? new Date(Math.floor(Date.parse(since) / 1000) * 1000) : new Date(0);
  const done = new Set((await db.query(
    "SELECT recipient FROM messages WHERE booking_id=? AND purpose=? AND status IN ('sent','delivered','logged') AND created_at >= ?", [bookingId, purpose, from]))
    .map((r) => r.recipient));
  let retry = null;
  for (const { to, send } of sends) {
    if (!to || done.has(to)) continue;
    done.add(to);
    try { await send(); } catch (err) { if (!err.permanent && !retry) retry = err; }
  }
  if (retry) throw retry;
}

// Outside 9am-8pm store time (e.g. a retry late at night), put the message back for 9am.
async function waitForContactHours(b, type, payload) {
  const minutes = storetime.minutesUntilContact(b.timezone);
  if (!minutes) return false;
  await jobs.enqueue(type, payload, null, minutes * 60);
  return true;
}

// The store moved or cancelled a confirmed party: tell the organizer (email + text) and every guest
// who said yes or hasn't answered yet (email, or text if that's all we have).
async function tellEveryone(b, { purpose, since, subject, title, organizerLines, organizerSms, guestLines, guestButton }) {
  const sends = [];
  if (b.organizer_email) {
    sends.push({ to: b.organizer_email, send: () => msg.sendEmail({ to: b.organizer_email, bookingId: b.id, purpose, subject,
      text: `${organizerLines.join('\n')}\n\nYour party page: ${partyLink(b)}`,
      html: msg.htmlEmail({ title, lines: organizerLines, button: { label: 'Open your party page', url: partyLink(b) } }) }) });
  }
  if (b.organizer_phone) {
    sends.push({ to: b.organizer_phone, send: () => msg.sendSms({ to: b.organizer_phone, bookingId: b.id, purpose, text: organizerSms }) });
  }
  const guests = await db.query("SELECT * FROM guests WHERE booking_id=? AND status IN ('accepted','invited')", [b.id]);
  for (const g of guests) {
    const lines = guestLines(g), button = guestButton && guestButton(g);
    if (g.email) sends.push({ to: g.email, send: () => msg.sendEmail({ to: g.email, bookingId: b.id, guestId: g.id, purpose, subject,
      text: lines.join('\n') + (button ? `\n\n${button.label}: ${button.url}` : ''), html: msg.htmlEmail({ title, lines, button }) }) });
    else if (g.phone) sends.push({ to: g.phone, send: () => msg.sendSms({ to: g.phone, bookingId: b.id, guestId: g.id, purpose,
      text: `${lines.join(' ')}${button ? ` ${button.url}` : ''} Reply STOP to opt out.` }) });
  }
  await sendToEach(b.id, purpose, sends, since);
}

async function partyMoved({ bookingId, at, from }) {
  const b = await bookingRow(bookingId);
  if (!b || b.status !== 'confirmed') return;
  const was = `${u.prettyDate(from.date)} at ${u.prettyTime(from.start)}`;
  const call = b.store_phone ? ` Questions? Call the store on ${b.store_phone}.` : '';
  await tellEveryone(b, {
    purpose: 'party_moved', since: at,
    subject: `New date: ${b.child_name}'s party is now ${u.prettyDate(b.party_date)}`, title: 'The party has a new date or time',
    organizerLines: [`Hi ${b.organizer_name}, ${b.child_name}'s party at ${b.store_name} has been moved.`, `New time: ${when(b)}`, `Was: ${was}`,
      `We're letting your invited guests know too.${call}`],
    organizerSms: `${config.brandName}: ${b.child_name}'s party has moved to ${when(b)} (was ${was}). ${partyLink(b)}`,
    guestLines: () => [`${b.child_name}'s birthday party at ${b.store_name} has been moved.`, `New time: ${when(b)}`, `Was: ${was}`,
      'Please check you can still make it, and change your answer if you need to.'],
    guestButton: (g) => ({ label: 'See or change your RSVP', url: `${config.baseUrl}/rsvp.html?t=${g.invite_token}` }),
  });
}

async function partyCancelled({ bookingId, at }) {
  const b = await bookingRow(bookingId);
  if (!b || b.status !== 'cancelled') return;
  const contact = `please contact ${b.store_name}${b.store_phone ? ` on ${b.store_phone}` : ''}`;
  await tellEveryone(b, {
    purpose: 'party_cancelled', since: at,
    subject: `Cancelled: ${b.child_name}'s party on ${u.prettyDate(b.party_date)}`, title: 'This party has been cancelled',
    organizerLines: [`Hi ${b.organizer_name}, ${b.child_name}'s party on ${when(b)} at ${b.store_name} has been cancelled (booking ${b.reference}).`,
      `For questions about this or your payment, ${contact}.`, 'We\'re letting your invited guests know too.'],
    organizerSms: `${config.brandName}: ${b.child_name}'s party on ${when(b)} has been cancelled. For questions, ${contact}.`,
    guestLines: () => [`${b.child_name}'s birthday party on ${when(b)} at ${b.store_name} has been cancelled.`, 'We\'re sorry for the change of plans.'],
  });
}

// Day after the party: thank the organizer and every family that said yes (and didn't miss it).
async function thankYou({ bookingId }) {
  const b = await bookingRow(bookingId);
  if (!b || !['confirmed', 'completed'].includes(b.status)) return;
  if (await waitForContactHours(b, 'notify.thank_you', { bookingId })) return;
  const bookAgain = `${config.baseUrl}/s/${b.store_slug}`; // the store's own page, where packages are chosen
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
  // Only a message that really went out counts: 'logged' means email/texting isn't set up.
  let sent = 0;
  const count = (r) => { if (r.status === 'sent') sent++; };
  if (g.email && channel !== 'sms') {
    count(await msg.sendEmail({ to: g.email, bookingId: b.id, guestId: g.id, purpose: 'invite',
      subject: `You're invited: ${b.child_name}'s birthday party 🎈`,
      text: lines.join('\n') + `\n\nRSVP here: ${link}`,
      html: msg.htmlEmail({ title: `You're invited to ${b.child_name}'s party!`, lines, button: { label: 'RSVP now', url: link } }) }));
  }
  if (g.phone && channel !== 'email') {
    count(await msg.sendSms({ to: g.phone, bookingId: b.id, guestId: g.id, purpose: 'invite',
      text: `${g.child_name} is invited to ${b.child_name}'s birthday party, ${when(b)} at ${b.store_name}. RSVP: ${link} Reply STOP to opt out.` }));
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

async function reminder({ bookingId, at }) {
  const b = await bookingRow(bookingId);
  if (!b || b.status !== 'confirmed') return;
  // Too late (party has started) or too early (party was moved after this was queued): nothing to send.
  const now = u.nowInTz(b.timezone);
  if (b.party_date < now.date || (b.party_date === now.date && u.toMinutes(b.start_time) <= now.minutes)) return;
  if (b.party_date > u.addDays(now.date, 2)) return;
  if (await waitForContactHours(b, 'notify.reminder', { bookingId, at })) return;
  const c = await rsvp.counts(b.id);
  const guests = await db.query("SELECT * FROM guests WHERE booking_id=? AND status='accepted'", [b.id]);
  const sends = [];
  for (const g of guests) {
    const text = `Reminder: ${b.child_name}'s party is ${when(b)} at ${b.store_name}${b.store_address ? ', ' + b.store_address : ''}. See you there!`;
    if (g.email) sends.push({ to: g.email, send: () => msg.sendEmail({ to: g.email, bookingId: b.id, guestId: g.id, purpose: 'reminder', subject: `Reminder: ${b.child_name}'s party`, text, html: msg.htmlEmail({ title: 'Party reminder 🎉', lines: [text] }) }) });
    else if (g.phone) sends.push({ to: g.phone, send: () => msg.sendSms({ to: g.phone, bookingId: b.id, guestId: g.id, purpose: 'reminder', text: `${text} Reply STOP to opt out.` }) });
  }
  const due = owed(b) ? `Still to pay: ${u.money(owed(b))}. You can pay online from your party page.` : '';
  if (b.organizer_email) {
    sends.push({ to: b.organizer_email, send: () => msg.sendEmail({ to: b.organizer_email, bookingId: b.id, purpose: 'reminder', subject: `Your party is coming up: ${u.prettyDate(b.party_date)}`,
      text: `${b.child_name}'s party is ${when(b)}. ${c.accepted} guests confirmed, ${c.pending} still waiting.${due ? `\n${due}` : ''}\n${partyLink(b)}`,
      html: msg.htmlEmail({ title: 'Your party is coming up!', lines: [`${when(b)} at ${b.store_name}`, `${c.accepted} guests confirmed, ${c.pending} still waiting.`, ...(due ? [due] : [])], button: { label: due ? 'Open your party page' : 'View RSVPs', url: partyLink(b) } }) }) });
  }
  await sendToEach(b.id, 'reminder', sends, at);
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

module.exports = { bookingConfirmed, invite, rsvpReceived, reminder, thankYou, partyMoved, partyCancelled, staffAlert, shareLink };
