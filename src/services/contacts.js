// Contacts = the people whose name/email/phone/rewards preference we collect, at booking
// (organizer) and at RSVP (each guest's parent). These are what we send to OneShop.
const config = require('../config');

const NOTICES = {
  rewards: 'Yes, enroll me in the BAM Rewards program. I agree that my name, email and phone number may be shared with BAM\'s rewards/point-of-sale system (OneShop) so my in-store purchases can be tracked for rewards.',
  marketing: 'Yes, send me news and offers from BAM by email or text. I can unsubscribe at any time.',
};

function oneshopStatusFor(c) {
  if (config.oneshop.syncScope === 'all') return (c.email || c.phone) ? 'pending' : 'not_eligible';
  return c.rewardsOptIn && (c.email || c.phone) ? 'pending' : 'not_eligible';
}

/**
 * Insert or update a contact for a booking and record consent evidence.
 * One contact per (booking, role, email/phone) - a re-submitted RSVP updates the same row.
 */
async function upsert(conn, c, meta = {}) {
  let existing = null;
  if (c.contactId) {
    [[existing]] = await conn.query('SELECT * FROM contacts WHERE id=?', [c.contactId]);
  }
  const status = oneshopStatusFor(c);
  let id;
  if (existing) {
    id = existing.id;
    const nextStatus = existing.oneshop_status === 'synced' && status === 'pending' ? 'pending' : status;
    await conn.query(
      `UPDATE contacts SET name=?, email=?, phone=?, birthday=COALESCE(?, birthday), rewards_opt_in=?, marketing_opt_in=?,
         oneshop_status=IF(oneshop_status='synced' AND ?='not_eligible','synced',?)
       WHERE id=?`,
      [c.name, c.email, c.phone, c.birthday || null, c.rewardsOptIn ? 1 : 0, c.marketingOptIn ? 1 : 0, nextStatus, nextStatus, id]
    );
  } else {
    const [ins] = await conn.query(
      `INSERT INTO contacts (store_id, booking_id, role, name, email, phone, birthday, rewards_opt_in, marketing_opt_in, oneshop_status)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [c.storeId, c.bookingId, c.role, c.name, c.email, c.phone, c.birthday || null, c.rewardsOptIn ? 1 : 0, c.marketingOptIn ? 1 : 0, status]
    );
    id = ins.insertId;
  }
  // Consent evidence (both grants and refusals are recorded, with the exact notice text).
  for (const [type, granted] of [['rewards', !!c.rewardsOptIn], ['marketing', !!c.marketingOptIn]]) {
    await conn.query(
      'INSERT INTO consents (contact_id, consent_type, granted, notice_version, notice_text, ip_address, user_agent) VALUES (?,?,?,?,?,?,?)',
      [id, type, granted ? 1 : 0, config.consentNoticeVersion, NOTICES[type], meta.ip || null, (meta.userAgent || '').slice(0, 255) || null]
    );
  }
  return id;
}

module.exports = { upsert, NOTICES };
