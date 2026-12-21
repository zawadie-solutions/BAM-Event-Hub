// Payments via Stripe Connect + Stripe Checkout's embedded form
// (Stripe's own frame on pay.html - card data never touches our server).
//
// BAM corporate's Stripe account is the platform. Each franchise store connects its OWN Stripe
// account (the store owns its dashboard, payouts, refunds and disputes).
// Every Checkout session is a direct charge on the store's account, so the parent's money goes
// straight to the store. Corporate takes nothing from the payment: it invoices the stores separately.
// Store accounts are created with Stripe's Accounts v2 API (full dashboard; Stripe bills the
// store its card fees and carries the loss risk).
//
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
const err = (status, message) => Object.assign(new Error(message), { status });

// ------------------------------------------------------------------ store accounts

// A store can take online payments once Stripe has switched on charges for its account.
function storeReady(store) {
  return !!(store && store.stripe_account_id && Number(store.stripe_charges_enabled));
}

// Copies Stripe's view of a connected account onto the store row.
async function saveAccountStatus(account) {
  const [res] = await db.pool.query(
    'UPDATE stores SET stripe_charges_enabled=?, stripe_payouts_enabled=?, stripe_details_submitted=? WHERE stripe_account_id=?',
    [account.charges_enabled ? 1 : 0, account.payouts_enabled ? 1 : 0, account.details_submitted ? 1 : 0, account.id]);
  return res.affectedRows;
}

// Asks Stripe for the store account's current status (after onboarding, or "Check again").
async function refreshStore(storeId) {
  const store = await db.one('SELECT id, stripe_account_id FROM stores WHERE id=?', [storeId]);
  if (!store || !store.stripe_account_id || config.payments.mode === 'mock') return;
  await saveAccountStatus(await client().accounts.retrieve(store.stripe_account_id));
}

// Returns the Stripe page where the store owner signs up (or finishes signing up) for payouts.
// Creates the store's connected account the first time.
async function onboardingLink(storeId) {
  const store = await db.one('SELECT * FROM stores WHERE id=?', [storeId]);
  if (!store) throw err(404, 'Store not found');
  const settingsUrl = `${config.baseUrl}/admin/#/settings?store=${store.id}&payments=`;

  if (config.payments.mode === 'mock') {
    // Local development: pretend the owner finished Stripe's pages.
    await db.query(
      'UPDATE stores SET stripe_account_id=?, stripe_charges_enabled=1, stripe_payouts_enabled=1, stripe_details_submitted=1 WHERE id=?',
      [store.stripe_account_id || `acct_mock_${store.id}`, store.id]);
    return { url: settingsUrl + 'connected' };
  }

  const s = client();
  if (!s) throw err(400, 'Stripe is not configured on the server (STRIPE_SECRET_KEY).');
  let account = store.stripe_account_id;
  if (!account) {
    const created = await s.v2.core.accounts.create({
      display_name: store.name,
      contact_email: store.email || undefined,
      dashboard: 'full',
      identity: { country: config.payments.country },
      configuration: { merchant: { capabilities: { card_payments: { requested: true } } } },
      defaults: { responsibilities: { fees_collector: 'stripe', losses_collector: 'stripe' } },
      metadata: { store_id: String(store.id) },
    });
    // Two clicks at once must not leave the store pointing at two accounts: first one wins.
    const [res] = await db.pool.query('UPDATE stores SET stripe_account_id=? WHERE id=? AND stripe_account_id IS NULL', [created.id, store.id]);
    account = res.affectedRows ? created.id : (await db.one('SELECT stripe_account_id FROM stores WHERE id=?', [store.id])).stripe_account_id;
    if (res.affectedRows) await audit({ actor: 'system', action: 'payments.account_created', entity: 'store', entityId: store.id, details: { account } });
  }
  const link = await s.v2.core.accountLinks.create({
    account,
    use_case: {
      type: 'account_onboarding',
      account_onboarding: {
        refresh_url: `${config.baseUrl}/api/admin/stores/${store.id}/payments/onboard`,
        return_url: `${config.baseUrl}/api/admin/stores/${store.id}/payments/return`,
      },
    },
  });
  return { url: link.url };
}

// ------------------------------------------------------------------ checkout

// The embedded form needs the publishable key in the browser.
const formConfigured = () => config.payments.mode === 'mock' || !!config.payments.stripePublishableKey;

// One checkout at a time per booking (the app runs as a single process), so a double click can't
// open two payment forms.
const checkoutQueue = new Map();
function oneAtATime(key, fn) {
  const run = (checkoutQueue.get(key) || Promise.resolve()).then(fn);
  const settled = run.catch(() => {}).then(() => { if (checkoutQueue.get(key) === settled) checkoutQueue.delete(key); });
  checkoutQueue.set(key, settled);
  return run;
}

// Closes this booking's earlier unpaid checkouts, so an old tab can't be paid as well as the new one.
// Stops if one of them was already paid and Stripe's confirmation hasn't arrived yet.
async function closeOpenCheckouts(bookingId) {
  const open = await db.query("SELECT provider_ref, stripe_account_id FROM payments WHERE booking_id=? AND provider='stripe' AND status='pending'", [bookingId]);
  for (const p of open) {
    const opts = p.stripe_account_id ? { stripeAccount: p.stripe_account_id } : undefined;
    try {
      await client().checkout.sessions.expire(p.provider_ref, {}, opts);
    } catch (_) {
      // Only an open session can be expired: find out why this one couldn't be.
      let session = null;
      try { session = await client().checkout.sessions.retrieve(p.provider_ref, {}, opts); }
      catch (e) {
        // Not reachable with today's keys (the store was relinked, or test keys were swapped for live).
        if (!['resource_missing', 'account_invalid'].includes(e.code)) throw e;
      }
      if (session && session.status === 'complete') throw err(409, 'Your payment is already being processed. Please check your party page in a few minutes.');
      if (session && session.status !== 'expired') throw err(409, "We couldn't restart the payment. Please try again in a moment.");
    }
    await db.query("UPDATE payments SET status='expired' WHERE provider='stripe' AND provider_ref=? AND status='pending'", [p.provider_ref]);
  }
}

// Starts a payment for a booking: the deposit/full amount for a new booking (hold), or the
// remaining balance of a confirmed party (also after the party, if something is still owed).
function startCheckout(booking) {
  return oneAtATime(booking.id, () => openCheckout(booking));
}

async function openCheckout(booking) {
  const isBalance = ['confirmed', 'completed'].includes(booking.status);
  const amount = isBalance ? booking.total_cents - booking.paid_cents : booking.due_now_cents;
  if (amount <= 0) throw err(409, 'Nothing left to pay for this party');
  const label = isBalance ? 'Balance' : amount < booking.total_cents ? 'Deposit' : 'Full payment';

  const store = await db.one('SELECT id, name, stripe_account_id, stripe_charges_enabled FROM stores WHERE id=?', [booking.store_id]);
  if (!storeReady(store)) throw err(409, `${store ? store.name : 'This store'} can't take online payments right now. Please call the store.`);

  if (!formConfigured()) throw err(409, "Online payment isn't set up yet. Please call the store.");

  if (config.payments.mode === 'mock') {
    const ref = `mock_${booking.reference}_${isBalance ? 'bal' + Date.now() : 'initial'}`;
    await db.query(
      `INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, stripe_account_id, status) VALUES (?,?,?,?,?, 'pending')
       ON DUPLICATE KEY UPDATE amount_cents=VALUES(amount_cents), stripe_account_id=VALUES(stripe_account_id)`,
      [booking.id, 'mock', ref, amount, store.stripe_account_id]);
    return { url: `${config.baseUrl}/pay-mock.html?b=${booking.manage_token}&p=${encodeURIComponent(ref)}` };
  }
  await closeOpenCheckouts(booking.id);
  // A payment may have been confirmed since this booking was loaded: don't charge the old amount.
  const latest = await db.one('SELECT paid_cents FROM bookings WHERE id=?', [booking.id]);
  if (latest.paid_cents !== booking.paid_cents) throw err(409, 'A payment was just received. Please refresh your party page.');

  const s = client();
  const metadata = { booking_id: String(booking.id), reference: booking.reference, store_id: String(store.id) };
  const session = await s.checkout.sessions.create({
    ui_mode: 'form',
    mode: 'payment',
    billing_address_collection: 'auto',
    phone_number_collection: { enabled: false },
    automatic_tax: { enabled: false },
    submit_type: 'auto',
    integration_identifier: 'custom_embedded_web_0002',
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
    metadata: { ...metadata, kind: isBalance ? 'balance' : 'initial' },
    payment_intent_data: { metadata },
    // Stripe requires >= 30 min; the slot hold is longer (BOOKING_HOLD_MINUTES) so payment can't outlive the hold.
    expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
    return_url: `${config.baseUrl}/party.html?b=${booking.manage_token}&paid=1`,
  }, { stripeAccount: store.stripe_account_id }); // direct charge: the money lands in the store's account
  await db.query(
    "INSERT INTO payments (booking_id, provider, provider_ref, amount_cents, stripe_account_id, status) VALUES (?, 'stripe', ?, ?, ?, 'pending')",
    [booking.id, session.id, amount, store.stripe_account_id]
  );
  if (!isBalance) await db.query("UPDATE bookings SET status=IF(status='hold','pending_payment',status), payment_status='pending' WHERE id=?", [booking.id]);
  return { url: `${config.baseUrl}/pay.html?b=${booking.manage_token}` };
}

// What pay.html needs to show the form for the booking's latest unpaid checkout.
async function checkoutForm(booking) {
  const p = await db.one("SELECT provider_ref, amount_cents, stripe_account_id FROM payments WHERE booking_id=? AND provider='stripe' AND status='pending' ORDER BY id DESC LIMIT 1", [booking.id]);
  if (!p || !p.stripe_account_id || !formConfigured()) throw err(404, 'There is no payment waiting for this party.');
  const session = await client().checkout.sessions.retrieve(p.provider_ref, {}, { stripeAccount: p.stripe_account_id });
  if (session.status !== 'open') throw err(409, 'This payment page has expired or is already paid. Go back to your party page.');
  return {
    clientSecret: session.client_secret,
    publishableKey: config.payments.stripePublishableKey,
    stripeAccount: p.stripe_account_id,
    amountCents: p.amount_cents,
    isBalance: ['confirmed', 'completed'].includes(booking.status),
    storeId: booking.store_id,
    packageId: booking.package_id,
  };
}

// ------------------------------------------------------------------ webhooks

// Two Stripe endpoints share this handler:
//   /api/webhooks/stripe          events on the platform account (payments made before Connect)
//   /api/webhooks/stripe-connect  events on the stores' connected accounts (event.account is set)
// Verify signature, store event once (idempotent), apply quickly, ack.
async function handleStripeWebhook(rawBody, signature, { connect = false } = {}) {
  const s = client();
  const secret = connect ? config.payments.stripeConnectWebhookSecret : config.payments.stripeWebhookSecret;
  if (!s || !secret) throw err(503, 'Stripe not configured');
  let event;
  try { event = s.webhooks.constructEvent(rawBody, signature, secret); }
  catch (_) { throw err(400, 'Invalid signature'); }

  const [ins] = await db.pool.query(
    'INSERT IGNORE INTO webhook_events (provider, event_id, event_type, payload) VALUES (?,?,?,?)',
    ['stripe', event.id, event.type, rawBody.toString('utf8')]
  );
  // A repeat is skipped only once the event was fully handled. If handling failed part-way,
  // Stripe's retry runs it again (every step below is safe to repeat).
  if (ins.affectedRows === 0) {
    const seen = await db.one('SELECT processed_at FROM webhook_events WHERE provider=? AND event_id=?', ['stripe', event.id]);
    if (seen.processed_at) return { duplicate: true };
  }

  try {
    const obj = event.data.object;
    const account = event.account || null; // the store's connected account, or null for the platform
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      if (obj.payment_status === 'paid') {
        // Only confirm for a checkout this app created, paid in full, in the right currency,
        // into the store account the checkout was created on.
        const bookingId = Number(obj.metadata?.booking_id) || 0;
        const expected = await db.one("SELECT amount_cents, stripe_account_id FROM payments WHERE provider='stripe' AND provider_ref=? AND booking_id=?", [obj.id, bookingId]);
        const problem = !expected ? 'unknown checkout session'
          : (expected.stripe_account_id || null) !== account ? `paid into Stripe account ${account || 'BAM corporate'}, not the store's account`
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
          bookingId, provider: 'stripe', providerRef: obj.id,
          providerPaymentId: obj.payment_intent, amountCents: obj.amount_total,
        });
      }
    } else if (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed') {
      await db.query("UPDATE payments SET status=IF(?='checkout.session.expired','expired','failed') WHERE provider='stripe' AND provider_ref=?", [event.type, obj.id]);
      // An old checkout closing doesn't mean the payment failed if a newer one is waiting.
      await db.query(`UPDATE bookings SET payment_status='failed' WHERE id=? AND status IN ('hold','pending_payment')
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id=bookings.id AND p.status='pending')`, [Number(obj.metadata?.booking_id) || 0]);
    } else if (event.type === 'charge.refunded') {
      // Store owners refund from their own Stripe dashboard; this keeps the party's balance right.
      const pay = await db.one("SELECT * FROM payments WHERE provider='stripe' AND provider_payment_id=?", [obj.payment_intent]);
      if (pay && (pay.stripe_account_id || null) === account) {
        const status = obj.amount_refunded >= obj.amount ? 'refunded' : 'partially_refunded';
        await db.tx(async (conn) => {
          await conn.query('UPDATE payments SET refunded_cents=?, status=? WHERE id=?', [obj.amount_refunded, status, pay.id]);
          await bookings.recomputePaid(conn, pay.booking_id);
        });
        await audit({ actor: 'webhook', action: 'payment.refunded', entity: 'booking', entityId: pay.booking_id, details: { refunded: obj.amount_refunded } });
      }
    } else if (event.type === 'account.updated') {
      // The store finished (or changed) its Stripe details, or Stripe paused its payments.
      const n = await saveAccountStatus(obj);
      if (n) await audit({ actor: 'webhook', action: 'payments.account_updated', entity: 'store', entityId: obj.metadata?.store_id || null, details: { account: obj.id, charges: !!obj.charges_enabled, payouts: !!obj.payouts_enabled } });
    } else if (event.type === 'account.application.deauthorized' && account) {
      // The store owner disconnected BAM from their Stripe account: stop taking payments for them.
      await db.query('UPDATE stores SET stripe_charges_enabled=0, stripe_payouts_enabled=0 WHERE stripe_account_id=?', [account]);
      await audit({ actor: 'webhook', action: 'payments.account_disconnected', entity: 'store', details: { account } });
    }
    await db.query('UPDATE webhook_events SET processed_at=UTC_TIMESTAMP(), error=NULL WHERE provider=? AND event_id=?', ['stripe', event.id]);
  } catch (e) {
    await db.query('UPDATE webhook_events SET error=? WHERE provider=? AND event_id=?', [String(e.message).slice(0, 500), 'stripe', event.id]);
    throw e; // 500 => Stripe retries; the event row lets us reconcile
  }
  return { ok: true };
}

// Local development only: simulates a successful payment.
async function completeMock(booking, ref) {
  if (config.payments.mode !== 'mock' || config.isProd) throw err(403, 'Mock payments disabled');
  const p = await db.one("SELECT * FROM payments WHERE booking_id=? AND provider='mock' AND provider_ref=?", [booking.id, String(ref || '')]);
  if (!p) throw err(404, 'Payment not found');
  return bookings.markPaid({ bookingId: booking.id, provider: 'mock', providerRef: p.provider_ref, providerPaymentId: null, amountCents: p.amount_cents });
}

// What a pending mock payment is for (shown on the dev test checkout page).
async function mockPayment(booking, ref) {
  return db.one("SELECT provider_ref, amount_cents, status FROM payments WHERE booking_id=? AND provider='mock' AND provider_ref=?", [booking.id, String(ref || '')]);
}

module.exports = { startCheckout, handleStripeWebhook, completeMock, mockPayment, storeReady, formConfigured, checkoutForm, onboardingLink, refreshStore };
