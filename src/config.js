// Loads environment variables explicitly from .env (required for hPanel cron jobs,
// which do not inherit the Node.js app's environment).
const path = require('path');
require('dotenv').config({ path: process.env.DOTENV_PATH || path.join(__dirname, '..', '.env'), quiet: true });

function bool(v, def = false) {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

const env = process.env;

const config = {
  env: env.NODE_ENV || 'development',
  isProd: env.NODE_ENV === 'production',
  port: Number(env.PORT || 3000),
  baseUrl: (env.APP_BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  appSecret: env.APP_SECRET || '',
  brandName: env.BRAND_NAME || 'BAM Events Hub',

  db: {
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 3306),
    user: env.DB_USER || 'root',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'bam_events_hub',
  },

  // Slot hold during checkout. Must be longer than the 31-minute Stripe session expiry.
  holdMinutes: Math.max(35, Number(env.BOOKING_HOLD_MINUTES || 40)),
  consentNoticeVersion: env.CONSENT_NOTICE_VERSION || '2026-12-v1',

  payments: {
    // 'stripe' in staging/production; 'mock' only for local development.
    mode: env.PAYMENTS_MODE || (env.STRIPE_SECRET_KEY ? 'stripe' : 'mock'),
    // Country of the stores' Stripe accounts (two-letter code).
    country: (env.STRIPE_COUNTRY || 'us').toLowerCase(),
    stripeSecretKey: env.STRIPE_SECRET_KEY || '',
    stripePublishableKey: env.STRIPE_PUBLISHABLE_KEY || '',
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    // Signing secret of the Connect endpoint ("events on connected accounts"): the stores' own
    // payments, refunds and account updates arrive there.
    stripeConnectWebhookSecret: env.STRIPE_CONNECT_WEBHOOK_SECRET || '',
    currency: (env.CURRENCY || 'usd').toLowerCase(),
  },

  email: {
    // Resend (preferred when RESEND_API_KEY is set). SMTP below is kept as a fallback.
    resendApiKey: env.RESEND_API_KEY || '',
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT || 465),
    secure: bool(env.SMTP_SECURE, true),
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    from: env.MAIL_FROM || '',
    replyTo: env.MAIL_REPLY_TO || '',
    // Testing only: deliver EVERY email to this one inbox instead of the real recipient.
    // Ignored when NODE_ENV=production.
    redirectTo: env.NODE_ENV === 'production' ? '' : (env.EMAIL_REDIRECT_TO || ''),
  },

  sms: {
    twilioSid: env.TWILIO_ACCOUNT_SID || '',
    twilioToken: env.TWILIO_AUTH_TOKEN || '',
    twilioFrom: env.TWILIO_FROM || '',              // phone number, or
    twilioMessagingService: env.TWILIO_MESSAGING_SERVICE_SID || '',
    // Testing only: deliver EVERY text to this one mobile number (e.g. the number verified on a
    // Twilio trial account). Ignored when NODE_ENV=production.
    redirectTo: env.NODE_ENV === 'production' ? '' : (env.SMS_REDIRECT_TO || ''),
  },

  google: {
    clientId: env.GOOGLE_CLIENT_ID || '',
    clientSecret: env.GOOGLE_CLIENT_SECRET || '',
    syncDays: Number(env.GCAL_SYNC_DAYS || 120),
  },

  oneshop: {
    // disabled | mock | live
    mode: env.ONESHOP_MODE || 'disabled',
    baseUrl: (env.ONESHOP_BASE_URL || '').replace(/\/$/, ''),
    apiKey: env.ONESHOP_API_KEY || '',
    // Send only contacts who opted into rewards (default, recommended). Set to "all" only
    // if BAM legal approves creating non-rewards customer records.
    syncScope: env.ONESHOP_SYNC_SCOPE || 'rewards_opt_in',
  },
};

if (config.isProd) {
  const missing = [];
  if (!config.appSecret || config.appSecret.length < 32) missing.push('APP_SECRET (32+ chars)');
  if (config.payments.mode === 'mock') missing.push('PAYMENTS_MODE=mock is not allowed in production');
  if (missing.length) {
    throw new Error('Invalid production configuration: ' + missing.join(', '));
  }
}
if (!config.appSecret) {
  // Development fallback only; production is blocked above.
  config.appSecret = 'dev-only-secret-change-me-dev-only-secret-change-me';
}

module.exports = config;
