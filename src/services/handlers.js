// Registers every background job type. Imported by the web app and the cron scripts.
const jobs = require('./jobs');
const notify = require('./notify');
const gcal = require('./gcal');
const oneshop = require('./oneshop');

jobs.register('notify.booking_confirmed', notify.bookingConfirmed);
jobs.register('notify.invite', notify.invite);
jobs.register('notify.rsvp_received', notify.rsvpReceived);
jobs.register('notify.reminder', notify.reminder);
jobs.register('notify.thank_you', notify.thankYou);
jobs.register('notify.party_moved', notify.partyMoved);
jobs.register('notify.party_cancelled', notify.partyCancelled);
jobs.register('notify.staff_alert', notify.staffAlert);
jobs.register('gcal.upsert', ({ bookingId }) => gcal.upsertEvent(bookingId));
jobs.register('gcal.delete', ({ bookingId }) => gcal.deleteEvent(bookingId));
jobs.register('oneshop.sync_contact', oneshop.syncContact);

module.exports = jobs;
