// Inbound webhooks: validate, record, respond fast. Heavy work goes to the jobs table.
const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const db = require('../db');
const payments = require('../services/payments');

const r = express.Router();

// Stripe needs the raw body for signature verification.
// /stripe: events on BAM's platform account. /stripe-connect: events on the stores' own accounts.
for (const [path, connect] of [['/stripe', false], ['/stripe-connect', true]]) {
  r.post(path, express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    try {
      const out = await payments.handleStripeWebhook(req.body, req.get('stripe-signature'), { connect });
      res.json({ received: true, ...out });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Processing failed' });
    }
  });
}

// Twilio delivery status callbacks (signed with X-Twilio-Signature).
function validTwilio(req) {
  if (!config.sms.twilioToken) return false;
  const url = config.baseUrl + req.originalUrl;
  const data = Object.keys(req.body).sort().reduce((s, k) => s + k + req.body[k], url);
  const expected = crypto.createHmac('sha1', config.sms.twilioToken).update(data).digest('base64');
  const got = req.get('x-twilio-signature') || '';
  return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

r.post('/twilio/status', express.urlencoded({ extended: false }), async (req, res) => {
  if (!validTwilio(req)) return res.status(403).end();
  const id = Number(req.query.m);
  const st = String(req.body.MessageStatus || '');
  const map = { delivered: 'delivered', undelivered: 'failed', failed: 'failed', sent: 'sent' };
  if (id && map[st]) {
    await db.query('UPDATE messages SET status=?, error=? WHERE id=? AND channel=\'sms\'', [map[st], req.body.ErrorCode ? `Twilio error ${req.body.ErrorCode}` : null, id]);
  }
  res.status(204).end();
});

module.exports = r;
