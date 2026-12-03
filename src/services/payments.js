// Payments via Stripe Checkout (hosted page - card data never touches our server).
// Bookings are confirmed ONLY from the verified webhook, never from the browser redirect.
const config = require('../config');
const db = require('../db');
const bookings = require('./bookings');
const { audit } = require('./audit');
const jobs = require('./jobs');

let stripe = null;
function client() {
  if (!stripe && config.payments.stripeSecretKey) stripe = require('stripe')(config.payments.stripeSecretKey);
  return stripe;
}

// Starts a payment for a booking: the deposit/full amount for a new booking (hold), or the
// remaining balance of a confirmed party (also after the party, if something is still owed).
async function startCheckout(booking) {
  const isBalance = ['confirmed', 'completed'].includes(booking.status);
  const amount = isBalance ? booking.total_cents - booking.paid_cents : booking.due_now_cents;
  if (amount <= 0) throw Object.assign(new Error('Nothing left to pay for this party'), { status: 409 });
  const label = isBalance ? 'Balance' : amount < booking.total_cents ? 'Deposit' : 'Full payment';

  if (config.payments.mode === 'mock') {
    const ref = `mock_${booking.reference}_${isBalance ? 'bal' + Date.now() : 'initial'}`;
    await db.query(
      `INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, status) VALUES (?,?,?,?, 'pending')
       ON DUPLICATE KEY UPDATE amount_cents=VALUES(amount_cents)`, [booking.id, 'mock', ref, amount]);
    return { url: `${config.baseUrl}/pay-mock.html?b=${booking.manage_token}&p=${encodeURIComponent(ref)}` };
  }
  const s = client();
  const session = await s.checkout.sessions.create({
    mode: 'payment',
    client_reference_id: String(booking.id),
    customer_email: booking.organizer_email || undefined,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: config.payments.currency,
        unit_amount: amount,
        product_data: {
          name: `${booking.package_name} - ${booking.child_name}'s party`,
          description: `${booking.store_name} · ${booking.party_date} ${String(booking.start_time).slice(0, 5)} · ${label}`,
        },
      },
    }],
    metadata: { booking_id: String(booking.id), reference: booking.reference, kind: isBalance ? 'balance' : 'initial' },
    payment_intent_data: { metadata: { booking_id: String(booking.id), reference: booking.reference } },
    // Stripe requires >= 30 min; the slot hold is longer (BOOKING_HOLD_MINUTES) so payment can't outlive the hold.
    expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
    success_url: `${config.baseUrl}/party.html?b=${booking.manage_token}&paid=1`,
    cancel_url: isBalance ? `${config.baseUrl}/party.html?b=${booking.manage_token}` : `${config.baseUrl}/book.html?store=${booking.store_id}&cancelled=1`,
  });
  await db.query(
    "INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, status) VALUES (?, 'stripe', ?, ?, 'pending')",
    [booking.id, session.id, amount]
  );
  if (!isBalance) await db.query("UPDATE bookings SET status=IF(status='hold','pending_payment',status), payment_status='pending' WHERE id=?", [booking.id]);
  return { url: session.url };
}

// Verify signature, store event once (idempotent), apply quickly, ack.
async function handleStripeWebhook(rawBody, signature) {
  const s = client();
  if (!s || !config.payments.stripeWebhookSecret) throw Object.assign(new Error('Stripe not configured'), { status: 503 });
  let event;
  try { event = s.webhooks.constructEvent(rawBody, signature, config.payments.stripeWebhookSecret); }
  catch (err) { throw Object.assign(new Error('Invalid signature'), { status: 400 }); }

  const [ins] = await db.pool.query(
    'INSERT IGNORE INTO webhook_events (provider, event_id, event_type, payload) VALUES (?,?,?,?)',
    ['stripe', event.id, event.type, rawBody.toString('utf8')]
  );
  if (ins.affectedRows === 0) return { duplicate: true };

  try {
    const obj = event.data.object;
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      if (obj.payment_status === 'paid') {
        // Only confirm for a checkout this app created, paid in full in the right currency.
        const bookingId = Number(obj.metadata?.booking_id) || 0;
        const expected = await db.one("SELECT amount_cents FROM payments WHERE provider='stripe' AND provider_ref=? AND booking_id=?", [obj.id, bookingId]);
        const problem = !expected ? 'unknown checkout session'
          : obj.amount_total < expected.amount_cents ? `paid ${obj.amount_total} but ${expected.amount_cents} was due`
            : String(obj.currency).toLowerCase() !== config.payments.currency ? `wrong currency ${obj.currency}` : null;
        if (problem) {
          await db.query('UPDATE webhook_events SET processed_at=UTC_TIMESTAMP(), error=? WHERE provider=? AND event_id=?', [`Not confirmed: ${problem}`, 'stripe', event.id]);
          await audit({ actor: 'webhook', action: 'payment.rejected', entity: 'booking', entityId: bookingId || null, details: { session: obj.id, problem } });
          if (expected) {
            const id = await jobs.enqueue('notify.staff_alert', { bookingId, message: `A Stripe payment did not match this booking (${problem}), so the party was NOT confirmed. Check the payment in Stripe.` });
            jobs.kick(id);
          }
          return { ok: false, problem };
        }
        await bookings.markPaid({
          bookingId: Number(obj.metadata.booking_id), provider: 'stripe', providerRef: obj.id,
          providerPaymentId: obj.payment_intent, amountCents: obj.amount_total,
        });
      }
    } else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      await db.query("UPDATE payments SET status=IF(?='checkout.session.expired','expired','failed') WHERE provider='stripe' AND provider_ref=?", [event.type, obj.id]);
      await db.query("UPDATE bookings SET payment_status='failed' WHERE id=? AND status IN ('hold','pending_payment')", [Number(obj.metadata?.booking_id) || 0]);
    } else if (event.type === 'charge.refunded') {
      const pay = await db.one("SELECT * FROM payments WHERE provider='stripe' AND provider_payment_id=?", [obj.payment_intent]);
      if (pay) {
        const status = obj.amount_refunded >= obj.amount ? 'refunded' : 'partially_refunded';
        await db.tx(async (conn) => {
          await conn.query('UPDATE payments SET refunded_cents=?, status=? WHERE id=?', [obj.amount_refunded, status, pay.id]);
          await bookings.recomputePaid(conn, pay.booking_id);
        });
        await audit({ actor: 'webhook', action: 'payment.refunded', entity: 'booking', entityId: pay.booking_id, details: { refunded: obj.amount_refunded } });
      }
    }
    await db.query('UPDATE webhook_events SET processed_at=UTC_TIMESTAMP() WHERE provider=? AND event_id=?', ['stripe', event.id]);
  } catch (err) {
    await db.query('UPDATE webhook_events SET error=? WHERE provider=? AND event_id=?', [String(err.message).slice(0, 500), 'stripe', event.id]);
    throw err; // 500 => Stripe retries; the event row lets us reconcile
  }
  return { ok: true };
}

// Local development only: simulates a successful payment.
async function completeMock(booking, ref) {
  if (config.payments.mode !== 'mock' || config.isProd) throw Object.assign(new Error('Mock payments disabled'), { status: 403 });
  const p = await db.one("SELECT * FROM payments WHERE booking_id=? AND provider='mock' AND provider_ref=?", [booking.id, String(ref || '')]);
  if (!p) throw Object.assign(new Error('Payment not found'), { status: 404 });
  return bookings.markPaid({ bookingId: booking.id, provider: 'mock', providerRef: p.provider_ref, providerPaymentId: null, amountCents: p.amount_cents });
}

// What a pending mock payment is for (shown on the dev test checkout page).
async function mockPayment(booking, ref) {
  return db.one("SELECT provider_ref, amount_cents, status FROM payments WHERE booking_id=? AND provider='mock' AND provider_ref=?", [booking.id, String(ref || '')]);
}

module.exports = { startCheckout, handleStripeWebhook, completeMock, mockPayment };
