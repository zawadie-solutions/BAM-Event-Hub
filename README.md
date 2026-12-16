# BAM Events Hub

Multi-store birthday party platform: **scheduling (Google Calendar, 1–3 parties at once) → payment → text/email invitations → RSVP tracking → store dashboards → reports → OneShop revenue attribution.**

Built to the Zawadie **Hostinger Build Stack Standard v1.0**: one Node.js (20/22 LTS) Express app, MySQL/MariaDB (InnoDB), static HTML/CSS/JS frontend (no build step), hPanel cron jobs for background work, no WebSockets (polling), Hostinger SMTP for email, Twilio REST for SMS, Stripe Connect + hosted checkout for payments.

## Boss's requirements → where they live

| Requirement | Implementation |
|---|---|
| Scheduling tool connected to the store's Google Calendar, availability, 1–3 simultaneous parties | `src/services/availability.js`, `bookings.js` (row-locked capacity checks), `gcal.js` (OAuth per store, event create/update/delete, busy-time sync). Admin → Settings. |
| Payment platform | `src/services/payments.js` – Stripe Connect: each franchise store connects its own Stripe account and parents' payments go straight to it (direct charges, no corporate fee). Stripe Checkout embedded form + verified, idempotent webhooks. Deposit or full payment per store. |
| RSVP by text and/or email | `src/services/rsvp.js`, `notify.js` – unique link per guest family, invites by SMS and/or email. Guest page: `pages/rsvp.html`. |
| Notify on **every** RSVP + link to see who has / hasn't replied | `notify.rsvpReceived` sends email and/or text to the organizer with the running tally and a link to `pages/party.html` (live counts, polled every 15 s). |
| Store owner login: parties, attendance, details | `pages/login/` + `public/assets/admin.js` – dashboard, calendar, party detail drawer, attendance, staff bookings. Server-side store isolation. |
| Report of parties scheduled | Admin → Reports (by store, by month, RSVP rate, rewards opt-ins, fees) + PDF report (`src/services/report.js`) and CSV export. |
| OneShop: upload name/email/phone/rewards opt-in from booking & RSVP; track every dollar spent | `src/services/contacts.js` (collection + consent evidence) and `oneshop.js` (customer match/create, rewards enrollment, transaction import, attribution report: party day / 30 / 90 days / all time). See `docs/ONESHOP.md`. |

## Local development

Requirements: Node.js 20+ and MySQL 8 / MariaDB 10.6+.

```bash
npm install
cp .env.example .env        # set NODE_ENV=development, DB_*, SEED_ADMIN_*; PAYMENTS_MODE=mock; ONESHOP_MODE=mock
npm run migrate             # creates tables (and the DB if your user may)
npm run seed -- --demo      # 3 pilot stores, packages, admin user (+ sample parties)
npm start                   # http://localhost:3000
npm test                    # booking engine / RSVP integration tests (uses the configured DB)
```

- Parent booking: `/` → pick store → the store's own page `/s/<slug>` → `/book.html`
- Organizer party page (secret link from confirmation): `/party.html?b=…`
- Guest RSVP (secret link from invitation): `/rsvp.html?t=…`
- Staff/corporate: `/login/` (the old `/admin/` address redirects here). Roles: **super admin** (`corporate_admin`, the Zawadie team: everything), **store owner / staff** (`store_user`: only the stores linked to them, one or several), **viewer** (`viewer`: sees every store's figures and reports like the super admin, but can't change anything)

Without SMTP/Twilio credentials, messages are written to the `messages` table with status `logged` and printed to the console, so every flow can be tested without sending anything. `PAYMENTS_MODE=mock` shows a test checkout page; it is refused when `NODE_ENV=production`.

Background work runs right after each request and is guaranteed by cron. Locally run `npm run cron:jobs` and `npm run cron:sync` by hand.

## Project layout

```
server.js                 hPanel entry point
src/app.js                Express app (helmet CSP, sessions in MySQL, routes)
src/routes/public.js      parent booking, organizer party page, guest RSVP
src/routes/admin.js       auth, stores/config, bookings, reports, users, integrations
src/routes/webhooks.js    Stripe + Twilio callbacks
src/services/*            booking engine, availability, payments, gcal, messaging, rsvp, oneshop, jobs
scripts/cron-jobs.js      every minute: jobs queue, hold expiry, reminders + thank-yous (9am-8pm store time)
scripts/cron-sync.js      every 15 min: Google busy sync (the running app also does this every 5 min), OneShop contacts + transactions
db/schema.sql             full schema (idempotent)
pages/                    HTML pages (served by the app, which version-stamps their scripts)
public/                   static assets (JS, CSS, images)
docs/                     deployment + OneShop notes
```

See `docs/DEPLOY-HOSTINGER.md` for go-live steps.
