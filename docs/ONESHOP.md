# OneShop integration – status and what we need from BAM

**This is the feature that proves the value of the platform.** The data collection, consent records, sync queue, transaction import and attribution report are built and working end-to-end in `ONESHOP_MODE=mock`. The only missing piece is OneShop's real API, which we have not seen yet.

## What is already built
- **Collection** (booking form + every RSVP): name, email, mobile, rewards opt-in, marketing opt-in (separate). Stored in `contacts`.
- **Consent evidence** (`consents`): what was agreed, exact notice text, notice version, time, IP, user agent. Refusals are recorded too.
- **Who gets sent to OneShop:** only contacts who ticked the rewards box (`ONESHOP_SYNC_SCOPE=rewards_opt_in`, recommended). Set to `all` only if BAM legal approves creating non-rewards customer records.
- **Sync:** immediately after booking/RSVP (best effort) + every 15 minutes (`cron-sync.js`) with retries and error capture per contact. Admin → System shows pending/synced/failed counts and a *Retry* button.
- **Transactions:** pulled per matched customer since their first party, deduplicated by OneShop transaction id, returns stored as negative amounts.
- **Attribution report** (Admin → Reports + CSV): per party – contacts collected, rewards opt-ins, matched customers, party fees (separate), tracked spend on party day / within 30 days / within 90 days / all time.
  Wording on screen is “tracked attendee spend”, not “revenue caused by the party”.

## What we need from BAM / OneShop
1. API documentation, base URL, credentials for a **sandbox** and production, and a technical contact.
2. Customer lookup by email and/or phone; create/update customer.
3. Rewards enrollment via API (or confirm it needs the customer to act).
4. Transaction retrieval per customer (or by date range) with: transaction id, customer id, date/time, total, store/location, type (sale/return/void).
5. Real-time (webhook) or polling? Rate limits? Pagination?
6. **Does the API require IP allow-listing?** Our shared hosting has no dedicated IP – if required we need a small relay or a VPS.
7. Is it REST/JSON? If OneShop only provides SFTP/CSV exports we can import files from cron instead.

## Decisions BAM must approve
- Attribution window(s) to report as the headline number (we show party day / 30 / 90 / all-time).
- Whether organizer + guest parents are counted together (currently yes, per party, each customer once).
- Customers attending several parties: their purchases currently count toward each party they attended.
- Consent wording (current text in `src/services/contacts.js → NOTICES`; bump `CONSENT_NOTICE_VERSION` when it changes).

## Plugging in the real API
All OneShop calls are in `src/services/oneshop.js → LiveClient` (three methods: `findOrCreateCustomer`, `enrollRewards`, `transactionsSince`). Map them to the real endpoints, set `ONESHOP_MODE=live`, `ONESHOP_BASE_URL`, `ONESHOP_API_KEY`. Nothing else changes. Contacts collected while the integration was disabled sync automatically on the next cron run.
