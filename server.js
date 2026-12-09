// Entry point for the hPanel Node.js application (one app, one process).
const config = require('./src/config');
const { createApp } = require('./src/app');

async function start() {
  // Create missing tables and columns before taking requests, so each deploy sets up the database.
  if (process.env.AUTO_MIGRATE !== 'false') {
    try {
      await require('./src/migrations').migrate();
    } catch (err) {
      // Start anyway: /api/health then shows the database problem instead of the site being down.
      console.error(`[migrate] failed: ${err.message}`);
    }
  }
  // First run: create the pilot stores and the admin login. Remove the SEED_ variables afterwards.
  if (process.env.SEED_ADMIN_EMAIL && process.env.SEED_ADMIN_PASSWORD) {
    try {
      await require('./src/seed').seed();
    } catch (err) {
      console.error(`[seed] failed: ${err.message}`);
    }
  }

  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`BAM Events Hub listening on ${config.baseUrl} (port ${config.port}, ${config.env})`);
    console.log(`  payments=${config.payments.mode}  oneshop=${config.oneshop.mode}  email=${config.email.resendApiKey ? 'resend' : config.email.host ? 'smtp' : 'log-only'}  sms=${config.sms.twilioSid ? 'twilio' : 'log-only'}`);
    // Automatic reminders, thank-yous and queued messages (the hPanel cron job does the same work).
    if (process.env.IN_APP_SCHEDULER !== 'false') require('./src/services/scheduler').start();
  });
  server.requestTimeout = 110_000; // stay under Hostinger's 120s limit
}

start();
