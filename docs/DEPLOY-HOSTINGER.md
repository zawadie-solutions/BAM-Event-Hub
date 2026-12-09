# Deploying to Hostinger (hPanel, Business/Unlimited shared hosting)

Follows the Zawadie Hostinger Build Stack Standard v1.0. Uses **1 of the 5 Node.js sites** and **1 MySQL database**.

## Pre-build checklist (from the standard)

| Check | Status |
|---|---|
| Everything runs on Node.js + MySQL (no Python) | ✅ Node 20/22, Express 5, mysql2 |
| Every long task is a cron job, not a request | ✅ `jobs` table + `scripts/cron-*.js`; webhooks only record + confirm |
| Fits Node limits (5 sites, 120 processes, shared memory) | ✅ 1 app, DB pool of 5, request timeout 110 s (< 120 s) |
| Secrets in env vars, backup + restore tested | ⬜ set in `.env` on the server (outside `public_html`); **test a restore before launch** |
| No WebSockets / workers / Redis / Docker | ✅ polling for live RSVP counts; sessions stored in MySQL |

## 1. Database
1. hPanel → Databases → MySQL: create database + user; note host, name, user, password.
2. Nothing to import: the app creates missing tables and columns each time it starts (set `AUTO_MIGRATE=false` to turn this off). `npm run migrate` does the same from the SSH terminal.

## 2. Node.js app
1. hPanel → Websites → Node.js → create app, Node **22 LTS** (or 20), entry file `server.js`.
2. Deploy from the GitHub repo (or ZIP upload). Run `npm ci --omit=dev`.
3. Create `.env` in the app root from `.env.example` (never commit it). Required for production:
   - `NODE_ENV=production`, `APP_BASE_URL=https://<domain>`, `APP_SECRET` (48+ random chars)
   - `DB_*`
   - `PAYMENTS_MODE=stripe`, `STRIPE_SECRET_KEY` (BAM corporate's account), `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`
   - `RESEND_API_KEY`, `MAIL_FROM` (on a domain verified in Resend), optional `MAIL_REPLY_TO`; `SMTP_*` (Hostinger mailbox) is only a fallback when no Resend key is set
   - `TWILIO_*`
   - `GOOGLE_CLIENT_ID/SECRET`
   - `ONESHOP_MODE=disabled` until API access is validated (contacts queue up and sync later)
4. First run only: set `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`, run `npm run seed`, then remove the password from `.env`. Rename the three pilot stores in Admin → Settings.

## 3. Cron jobs (hPanel → Advanced → Cron Jobs)
Cron runs in **UTC** with a 30-minute cap. Both scripts load `.env` themselves (`src/config.js`), use a MySQL `GET_LOCK` so runs never overlap, and work in bounded batches.

| Schedule | Command |
|---|---|
| `* * * * *` (every minute) | `cd /home/<user>/domains/<domain>/nodejs && /opt/alt/alt-nodejs22/root/usr/bin/node scripts/cron-jobs.js >> logs/cron-jobs.log 2>&1` |
| `*/15 * * * *` | `cd /home/<user>/domains/<domain>/nodejs && /opt/alt/alt-nodejs22/root/usr/bin/node scripts/cron-sync.js >> logs/cron-sync.log 2>&1` |

Confirm the app path and the Node binary path in hPanel (Node.js page / SSH `which node`) – they differ per account. Create the `logs/` folder first.

## 4. Third-party setup (start in week 1 – these take time)
- **Stripe (Connect):** the stores are franchises, so each store is paid into its own Stripe account.
  - Use **BAM corporate's** Stripe account (never Zawadie's). In the Stripe dashboard, turn on **Connect** as a platform and complete the platform profile. Store accounts are created with Stripe's Accounts v2 API: each owner has their own Stripe dashboard, payouts, refunds and disputes.
  - Webhook endpoint 1, "events on your account": `https://<domain>/api/webhooks/stripe` → `STRIPE_WEBHOOK_SECRET`. Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded` (only needed for payments made before Connect).
  - Webhook endpoint 2, "events on connected accounts": `https://<domain>/api/webhooks/stripe-connect` → `STRIPE_CONNECT_WEBHOOK_SECRET`. Same events, plus `account.updated` and `account.application.deauthorized`.
  - Each store owner opens **Store settings → Payouts (Stripe) → Set up payouts with Stripe** and fills in their own business and bank details. Parents can't book a store online until Stripe switches on payments for it. Staff bookings still work.
  - No corporate fee: the whole payment goes to the store, and corporate invoices stores monthly outside the app.
  - Refunds are issued by the store owner from their own Stripe dashboard and sync back automatically.
- **Twilio:** buy a number / Messaging Service and complete **US A2P 10DLC registration (≈2–4 weeks)**; it asks for the privacy policy and terms links (`/privacy.html`, `/terms.html`). Delivery callbacks use `https://<domain>/api/webhooks/twilio/status` automatically.
- **Google Cloud:** OAuth client (Web application). Redirect URI `https://<domain>/api/admin/google/callback`. Scopes: `calendar.events`, `calendar.readonly`, `openid`, `email`. While the consent screen is in "Testing", calendar connections stop working after 7 days, so publish it before launch (privacy policy: `https://<domain>/privacy.html`). Calendar scopes are *sensitive* → **Google app verification (days–weeks)** before external store accounts can connect without warnings. Alternative: one BAM-owned Google Workspace account with store calendars shared to it (internal app, no verification).
- **Email deliverability:** SPF + DKIM + DMARC for the sending domain in hPanel. SMTP is fine for the 3-store pilot; before scaling to 45+ stores move to a transactional email API (REST – still within the stack).

## 5. Before launch
- [ ] BAM has approved `public/privacy.html` and `public/terms.html` (including the refund rules); then delete the yellow "Draft" notice at the top of both
- [ ] Start with a new, empty database: no test parties. With `NODE_ENV=production` the `EMAIL_REDIRECT_TO` / `SMS_REDIRECT_TO` test inboxes are ignored, so every message goes to the real person
- [ ] Every store has a phone number, an alert email, confirmed prices and hours, its Google Calendar connected and a login
- [ ] An uptime monitor checks `https://<domain>/api/health` every few minutes and emails someone when it fails
- [ ] `npm test` against a staging database
- [ ] Each pilot store has connected its Stripe account (Settings → Payouts shows Connected)
- [ ] Book → pay (Stripe test mode) → invite → RSVP → organizer notified → store dashboard, on a phone
- [ ] Two browsers racing for the last space in a 1-party store: only one succeeds
- [ ] Cron logs show runs every minute / 15 minutes; timezone of party times correct per store
- [ ] Restore the daily backup to a scratch DB once (stack requirement)
- [ ] Store owner account cannot open another store's party (try editing the URL)

## When to move to a VPS
Only if a future requirement truly needs WebSockets, background workers, Redis/Postgres, or more than 5 Node apps (e.g. OneShop only offers a long-lived streaming feed, or IP allow-listing that shared hosting can't satisfy). Record the reason and plan it as a separate project.
