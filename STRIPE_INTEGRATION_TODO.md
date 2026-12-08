# Stripe integration: what is left to do

Parents pay with Stripe's embedded form on our own page. Each payment is made on the booked store's own Stripe account. Corporate takes no fee.

## Values to replace

The code has no placeholder values: mode (`payment`), amounts and the return page come from the booking. Prices are sent with each checkout, so no Stripe Price IDs are needed.

These settings must be added to `.env` ([.env.example](.env.example) lists them):

| Setting | What to set |
|---|---|
| `STRIPE_PUBLISHABLE_KEY` | The `pk_test_...` key from the same sandbox as the secret key (Developers → API keys). **Parents cannot book online without it.** |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | The signing secret for events on connected (store) accounts. Without it, paid parties are never marked as confirmed. |

## Configured parameters

Set in [src/services/payments.js](src/services/payments.js):

| Parameter | Value |
|---|---|
| `ui_mode` | `form` |
| `billing_address_collection` | `auto` |
| `phone_number_collection` | `{ enabled: false }` |
| `automatic_tax` | `{ enabled: false }` |
| `submit_type` | `auto` |
| `integration_identifier` | `custom_embedded_web_0002` |

`payment_method_collection` is left out because it applies only to subscriptions.

Removed from the checkout call: `success_url` (was `/party.html?b=<token>&paid=1`, now the `return_url`) and `cancel_url` (was the booking or party page; the Cancel button on the payment page now goes there).

## How it works

1. The parent books. The server creates a Checkout Session on the store's Stripe account.
2. The parent is sent to [public/pay.html](public/pay.html), which shows Stripe's form ([public/assets/pay.js](public/assets/pay.js)).
3. After paying, the parent returns to their party page.
4. Stripe sends a webhook to `/api/webhooks/stripe-connect`, and only then is the party marked as paid.

## Test it on your computer

1. Add the two settings above. For the webhook secret, install the [Stripe CLI](https://docs.stripe.com/stripe-cli), sign in to the sandbox, and keep this running:

   ```powershell
   stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired,charge.refunded,account.updated,account.application.deauthorized --forward-connect-to localhost:3000/api/webhooks/stripe-connect
   ```

2. Copy the `whsec_...` value it prints into `STRIPE_CONNECT_WEBHOOK_SECRET`, then restart the app.
3. Sign in to the dashboard, open a store's Settings and choose **Set up payouts with Stripe**. Fill Stripe's form with its [test values](https://docs.stripe.com/connect/testing).
4. Book a party at that store and pay with a test card:

   | Card number | Result |
   |---|---|
   | 4242 4242 4242 4242 | Succeeds |
   | 4000 0025 0000 3155 | Asks for extra verification |
   | 4000 0000 0000 9995 | Declined |

   Use any future expiry date and any CVC.
5. Check that the party shows as paid, and that the payment appears in the store's Stripe account, not the main one.

## Before going live

- Use a Stripe account in **BAM's** name with Connect turned on, not Zawadie's.
- Add `STRIPE_PUBLISHABLE_KEY` (live) on the server, and set up both webhooks as in [docs/DEPLOY-HOSTINGER.md](docs/DEPLOY-HOSTINGER.md).
- Review [public/privacy.html](public/privacy.html): the payment form now sits on our page, and Stripe may set its own fraud-prevention cookies there.

Help: <https://support.stripe.com> and <https://docs.stripe.com/mcp>
