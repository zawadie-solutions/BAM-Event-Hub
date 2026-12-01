// Guest lists, invitations and RSVP responses.
const db = require('../db');
const u = require('../util');
const jobs = require('./jobs');
const contacts = require('./contacts');
const { audit } = require('./audit');

async function counts(bookingId) {
  const r = await db.one(
    `SELECT COUNT(*) AS invited_total,
       SUM(status='accepted') AS accepted, SUM(status='declined') AS declined,
       SUM(status IN ('invited','not_sent')) AS pending, SUM(status='not_sent') AS not_sent,
       COALESCE(SUM(IF(status='accepted', kids_count, 0)),0) AS kids_coming,
       COALESCE(SUM(IF(status='accepted', adults_count, 0)),0) AS adults_coming
     FROM guests WHERE booking_id=?`, [bookingId]);
  const n = (v) => Number(v || 0);
  return {
    invited: n(r.invited_total), accepted: n(r.accepted), declined: n(r.declined), pending: n(r.pending),
    notSent: n(r.not_sent), kidsComing: n(r.kids_coming), adultsComing: n(r.adults_coming),
  };
}

async function list(bookingId, { includeContact = true } = {}) {
  const rows = await db.query(
    `SELECT id, child_name, parent_name, ${includeContact ? 'email, phone,' : ''} status, kids_count, adults_count,
            invited_at, visited_at, responded_at, attended
     FROM guests WHERE booking_id=? ORDER BY child_name`, [bookingId]);
  return rows;
}

async function addGuests(booking, items, { actor = 'organizer' } = {}) {
  if (!Array.isArray(items) || !items.length) throw new u.HttpError(400, 'Add at least one guest');
  if (items.length > 100) throw new u.HttpError(400, 'Too many guests at once');
  const [{ cnt }] = await db.query('SELECT COUNT(*) AS cnt FROM guests WHERE booking_id=?', [booking.id]);
  const pkg = await db.one('SELECT max_guests FROM packages WHERE id=?', [booking.package_id]);
  // allow generous invite lists (not everyone comes) but keep a hard ceiling
  const ceiling = Math.max(pkg.max_guests * 2, 40);
  if (Number(cnt) + items.length > ceiling) throw new u.HttpError(400, `You can invite up to ${ceiling} guests for this party`);

  const rows = items.map((g, i) => {
    const name = `Guest ${i + 1}`;
    const email = u.email(g.email, { name: `${name} email` });
    const phone = u.phone(g.phone, { name: `${name} phone` });
    if (!email && !phone) throw new u.HttpError(400, `${g.childName || name}: add an email or a mobile number`);
    return [booking.id, u.str(g.childName, { required: true, name: `${name} name`, max: 100 }),
      u.str(g.parentName, { max: 150 }), email, phone, u.token()];
  });
  await db.query('INSERT INTO guests (booking_id, child_name, parent_name, email, phone, invite_token) VALUES ?', [rows]);
  await audit({ actor, action: 'guests.added', entity: 'booking', entityId: booking.id, details: { count: rows.length } });
  return rows.length;
}

async function removeGuest(booking, guestId) {
  await db.query("DELETE FROM guests WHERE id=? AND booking_id=? AND status IN ('not_sent','invited')", [guestId, booking.id]);
}

// Queue invitations (email and/or SMS per available contact details).
async function sendInvites(booking, { guestIds = null, resend = false } = {}) {
  if (!['confirmed'].includes(booking.status)) throw new u.HttpError(400, 'Invitations can be sent once the party is confirmed');
  const where = guestIds && guestIds.length ? 'AND id IN (?)' : (resend ? "AND status='invited'" : "AND status='not_sent'");
  const params = guestIds && guestIds.length ? [booking.id, guestIds] : [booking.id];
  const guests = await db.query(`SELECT id, email, phone FROM guests WHERE booking_id=? ${where}`, params);
  const ids = [];
  for (const g of guests) {
    if (g.email) ids.push(await jobs.enqueue('notify.invite', { guestId: g.id, channel: 'email' }));
    if (g.phone) ids.push(await jobs.enqueue('notify.invite', { guestId: g.id, channel: 'sms' }));
  }
  jobs.kick(ids);
  return guests.length;
}

async function guestByToken(t) {
  if (!t || String(t).length !== 43) return null;
  return db.one(
    `SELECT g.*, b.child_name AS birthday_child, b.child_age, b.party_date, b.start_time, b.end_time, b.status AS booking_status,
            b.rsvp_deadline, b.id AS booking_id, s.name AS store_name, s.address AS store_address, s.phone AS store_phone,
            c.name AS organizer_name
     FROM guests g JOIN bookings b ON b.id=g.booking_id JOIN stores s ON s.id=b.store_id
     LEFT JOIN contacts c ON c.id=b.organizer_contact_id
     WHERE g.invite_token=?`, [t]);
}

async function markVisited(guest) {
  if (!guest.visited_at) await db.query('UPDATE guests SET visited_at=UTC_TIMESTAMP() WHERE id=?', [guest.id]);
}

async function respond(guest, input, meta = {}) {
  if (!['confirmed'].includes(guest.booking_status)) throw new u.HttpError(400, 'This party is no longer accepting RSVPs');
  const response = input.response === 'accepted' ? 'accepted' : input.response === 'declined' ? 'declined' : null;
  if (!response) throw new u.HttpError(400, 'Please choose Yes or No');

  // Contact details of the guest's parent: the person whose store purchases we want to track.
  const parentName = u.str(input.parentName, { required: true, name: 'Parent/guardian name', max: 150 });
  const email = u.email(input.email, { name: 'Email' });
  const phone = u.phone(input.phone, { name: 'Mobile phone' });
  if (!email && !phone) throw new u.HttpError(400, 'Please give an email or mobile number');
  const kids = response === 'accepted' ? u.int(input.kidsCount, { min: 1, max: 6, name: 'Kids attending', def: 1 }) : 0;
  const adults = response === 'accepted' ? u.int(input.adultsCount, { min: 0, max: 6, name: 'Adults attending', def: 1 }) : 0;
  const rewardsOptIn = !!input.rewardsOptIn;
  const marketingOptIn = !!input.marketingOptIn;

  const jobIds = await db.tx(async (conn) => {
    const [[g]] = await conn.query('SELECT * FROM guests WHERE id=? FOR UPDATE', [guest.id]);
    const [[b]] = await conn.query('SELECT store_id FROM bookings WHERE id=?', [g.booking_id]);
    const contactId = await contacts.upsert(conn, {
      contactId: g.contact_id, storeId: b.store_id, bookingId: g.booking_id, role: 'guest',
      name: parentName, email, phone, rewardsOptIn, marketingOptIn,
    }, meta);
    const firstResponse = !g.responded_at;
    await conn.query(
      `UPDATE guests SET status=?, parent_name=?, email=COALESCE(?, email), phone=COALESCE(?, phone), kids_count=?, adults_count=?,
         contact_id=?, responded_at=UTC_TIMESTAMP() WHERE id=?`,
      [response, parentName, email, phone, kids, adults, contactId, g.id]);
    await audit({ actor: 'guest', action: firstResponse ? 'rsvp.responded' : 'rsvp.changed', entity: 'guest', entityId: g.id, details: { response, rewardsOptIn } }, conn);

    const ids = [];
    // Boss requirement: notify the organizer EVERY time someone RSVPs.
    ids.push(await jobs.enqueue('notify.rsvp_received', { guestId: g.id, changed: !firstResponse, channel: 'email' }, conn));
    ids.push(await jobs.enqueue('notify.rsvp_received', { guestId: g.id, changed: !firstResponse, channel: 'sms' }, conn));
    ids.push(await jobs.enqueue('oneshop.sync_contact', { contactId }, conn));
    ids.push(await jobs.enqueue('gcal.upsert', { bookingId: g.booking_id }, conn, 60)); // refresh head-count in calendar
    return ids;
  });
  jobs.kick(jobIds.slice(0, 3));
  return { response };
}

module.exports = { counts, list, addGuests, removeGuest, sendInvites, guestByToken, markVisited, respond };
