// OneShop integration + revenue attribution.
//
// ONESHOP_MODE:
//   disabled - nothing is sent; contacts wait in 'pending' until enabled.
//   mock     - simulates customer matching and generates sample purchases (demos/pilot rehearsal).
//   live     - calls the real OneShop REST API (endpoint mapping in LiveClient MUST be confirmed
//              against OneShop's documentation before go-live - see docs/ONESHOP.md).
const crypto = require('crypto');
const config = require('../config');
const db = require('../db');
const { audit } = require('./audit');

// ---------------------------------------------------------------- clients
class MockClient {
  async findOrCreateCustomer(c) {
    const key = (c.email || c.phone || '').toLowerCase();
    return { customerId: 'MOCK-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 10).toUpperCase(), created: true };
  }
  async enrollRewards() { return { enrolled: true }; }
  // Deterministic pseudo-random purchases so demos are stable.
  async transactionsSince(customerId, sinceIso) {
    const seed = parseInt(crypto.createHash('md5').update(customerId).digest('hex').slice(0, 8), 16);
    const out = [];
    const since = new Date(sinceIso).getTime();
    const n = seed % 4; // 0-3 purchases
    for (let i = 0; i < n; i++) {
      const at = new Date(Math.min(Date.now() - 3600_000, since + ((seed >> (i * 3)) % 40) * 86400_000 + 3600_000 * (i + 1)));
      if (at.getTime() < since) continue;
      out.push({ id: `${customerId}-T${i}`, customerId, at: at.toISOString(), amountCents: 1500 + ((seed >> (i * 5)) % 9000), type: 'sale', storeRef: null });
    }
    return out;
  }
}

class LiveClient {
  // TODO(OneShop): confirm every path, field name, auth header and pagination rule with
  // OneShop's API documentation. These are placeholders following common REST conventions.
  async req(method, path, body) {
    if (!config.oneshop.baseUrl || !config.oneshop.apiKey) throw new Error('OneShop is not configured');
    const res = await fetch(config.oneshop.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${config.oneshop.apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(`OneShop ${res.status}: ${json.message || json.error || ''}`); e.status = res.status; throw e; }
    return json;
  }
  async findOrCreateCustomer(c) {
    const q = new URLSearchParams(c.email ? { email: c.email } : { phone: c.phone });
    const found = await this.req('GET', `/customers?${q}`);
    const existing = (found.data || found.customers || found || [])[0];
    if (existing) return { customerId: String(existing.id), created: false };
    const [first, ...rest] = c.name.split(' ');
    const created = await this.req('POST', '/customers', { first_name: first, last_name: rest.join(' '), email: c.email, phone: c.phone });
    return { customerId: String(created.id || created.data?.id), created: true };
  }
  async enrollRewards(customerId) { return this.req('POST', `/customers/${encodeURIComponent(customerId)}/rewards`, {}); }
  async transactionsSince(customerId, sinceIso) {
    const out = [];
    let page = 1;
    for (;;) {
      const r = await this.req('GET', `/transactions?customer_id=${encodeURIComponent(customerId)}&since=${encodeURIComponent(sinceIso)}&page=${page}`);
      const rows = r.data || r.transactions || [];
      for (const t of rows) {
        out.push({ id: String(t.id), customerId, at: t.created_at || t.date, amountCents: Math.round(Number(t.total) * 100), type: t.type === 'return' ? 'return' : t.status === 'void' ? 'void' : 'sale', storeRef: t.store_id ? String(t.store_id) : null, raw: t });
      }
      if (!r.next_page && !(r.meta && r.meta.has_more)) break;
      page++;
      if (page > 50) break; // safety
    }
    return out;
  }
}

function client() {
  if (config.oneshop.mode === 'mock') return new MockClient();
  if (config.oneshop.mode === 'live') return new LiveClient();
  return null;
}

// ---------------------------------------------------------------- sync contacts -> OneShop
async function syncContact({ contactId }) {
  const c = await db.one('SELECT * FROM contacts WHERE id=?', [contactId]);
  if (!c || c.oneshop_status !== 'pending') return;
  const cl = client();
  if (!cl) return; // disabled: stays pending until the integration is switched on
  try {
    const { customerId, created } = await cl.findOrCreateCustomer({ name: c.name, email: c.email, phone: c.phone });
    if (c.rewards_opt_in) await cl.enrollRewards(customerId);
    await db.query("UPDATE contacts SET oneshop_customer_id=?, oneshop_status='synced', oneshop_synced_at=UTC_TIMESTAMP(), oneshop_error=NULL, oneshop_attempts=oneshop_attempts+1 WHERE id=?", [customerId, c.id]);
    await audit({ actor: 'system', action: created ? 'oneshop.customer_created' : 'oneshop.customer_matched', entity: 'contact', entityId: c.id, details: { customerId, rewards: !!c.rewards_opt_in } });
  } catch (err) {
    await db.query("UPDATE contacts SET oneshop_status=IF(oneshop_attempts>=5,'failed','pending'), oneshop_error=?, oneshop_attempts=oneshop_attempts+1 WHERE id=?", [String(err.message).slice(0, 500), c.id]);
    throw err;
  }
}

// Picks up any contacts still pending (e.g. created while OneShop was disabled).
async function syncPendingContacts(limit = 100) {
  if (!client()) return 0;
  const rows = await db.query("SELECT id FROM contacts WHERE oneshop_status='pending' ORDER BY id LIMIT ?", [limit]);
  let n = 0;
  for (const r of rows) { try { await syncContact({ contactId: r.id }); n++; } catch (_) { /* logged on row */ } }
  return n;
}

// ---------------------------------------------------------------- pull transactions
async function importTransactions({ limit = 200, budgetMs = 20 * 60_000 } = {}) {
  const cl = client();
  if (!cl) return { customers: 0, transactions: 0 };
  const started = Date.now();
  // Only customers linked to a party; look back from their earliest party date.
  const customers = await db.query(
    `SELECT c.oneshop_customer_id AS cid, MIN(b.party_date) AS first_party,
            (SELECT value FROM sync_state WHERE name=CONCAT('oneshop_txn:', c.oneshop_customer_id)) AS last_sync
     FROM contacts c JOIN bookings b ON b.id=c.booking_id
     WHERE c.oneshop_status='synced' AND b.status IN ('confirmed','completed')
     GROUP BY c.oneshop_customer_id
     ORDER BY last_sync IS NOT NULL, last_sync LIMIT ?`, [limit]);
  let txCount = 0, done = 0;
  for (const row of customers) {
    if (Date.now() - started > budgetMs) break;
    const since = row.last_sync || new Date(row.first_party + 'T00:00:00Z').toISOString();
    const syncStartedAt = new Date().toISOString();
    const txns = await cl.transactionsSince(row.cid, since);
    for (const t of txns) {
      const amount = t.type === 'return' ? -Math.abs(t.amountCents) : t.type === 'void' ? 0 : t.amountCents;
      await db.query(
        `INSERT INTO oneshop_transactions (oneshop_txn_id, oneshop_customer_id, store_ref, txn_at, amount_cents, txn_type, raw)
         VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE amount_cents=VALUES(amount_cents), txn_type=VALUES(txn_type)`,
        [t.id, row.cid, t.storeRef, new Date(t.at), amount, t.type, t.raw ? JSON.stringify(t.raw) : null]);
      txCount++;
    }
    await db.query('INSERT INTO sync_state (name, value) VALUES (?,?) ON DUPLICATE KEY UPDATE value=VALUES(value)', ['oneshop_txn:' + row.cid, syncStartedAt]);
    done++;
  }
  await db.query("INSERT INTO sync_state (name, value) VALUES ('oneshop_last_import', ?) ON DUPLICATE KEY UPDATE value=VALUES(value)", [new Date().toISOString()]);
  return { customers: done, transactions: txCount };
}

// ---------------------------------------------------------------- attribution report
// Tracked revenue = purchases by matched party attendees (organizer + guest parents) made on/after
// the party date, within each window. Reported separately from party booking fees. This is
// "tracked attendee spending", not proven incremental revenue.
const WINDOWS = { party_day: 0, d30: 30, d90: 90, all: 36500 };

async function attribution({ storeIds = null, from = null, to = null } = {}) {
  const where = ["b.status IN ('confirmed','completed')"];
  const params = [];
  if (storeIds) { where.push('b.store_id IN (?)'); params.push(storeIds.length ? storeIds : [0]); }
  if (from) { where.push('b.party_date >= ?'); params.push(from); }
  if (to) { where.push('b.party_date <= ?'); params.push(to); }

  const sums = Object.entries(WINDOWS).map(([k, days]) =>
    `COALESCE(SUM(CASE WHEN t.txn_at >= b.party_date AND t.txn_at < DATE_ADD(b.party_date, INTERVAL ${days + 1} DAY) THEN t.amount_cents END),0) AS \`${k}\``).join(',\n');

  const rows = await db.query(
    `SELECT b.id, b.reference, b.party_date, b.child_name, b.store_id, s.name AS store_name, b.paid_cents,
       (SELECT COUNT(*) FROM contacts c2 WHERE c2.booking_id=b.id) AS contacts_total,
       (SELECT COUNT(*) FROM contacts c3 WHERE c3.booking_id=b.id AND c3.rewards_opt_in=1) AS rewards_opt_ins,
       COUNT(DISTINCT m.cid) AS matched_customers,
       ${sums}
     FROM bookings b JOIN stores s ON s.id=b.store_id
     LEFT JOIN (SELECT DISTINCT booking_id, oneshop_customer_id AS cid FROM contacts WHERE oneshop_status='synced') m ON m.booking_id=b.id
     LEFT JOIN oneshop_transactions t ON t.oneshop_customer_id=m.cid
     WHERE ${where.join(' AND ')}
     GROUP BY b.id ORDER BY b.party_date DESC`, params);
  const totals = rows.reduce((acc, r) => {
    for (const k of ['paid_cents', 'contacts_total', 'rewards_opt_ins', 'matched_customers', ...Object.keys(WINDOWS)]) acc[k] = (acc[k] || 0) + Number(r[k] || 0);
    return acc;
  }, { parties: rows.length });
  // A family can attend several parties: their purchases show beside each party, but the totals
  // count every purchase (and every customer) once.
  const once = await db.one(
    `SELECT ${Object.keys(WINDOWS).map((k) => `COALESCE(SUM(IF(x.\`${k}\`, x.amount_cents, 0)),0) AS \`${k}\``).join(', ')}
     FROM (SELECT t.id, t.amount_cents, ${Object.entries(WINDOWS).map(([k, days]) =>
    `MAX(t.txn_at >= b.party_date AND t.txn_at < DATE_ADD(b.party_date, INTERVAL ${days + 1} DAY)) AS \`${k}\``).join(', ')}
           FROM bookings b JOIN contacts c ON c.booking_id=b.id AND c.oneshop_status='synced'
           JOIN oneshop_transactions t ON t.oneshop_customer_id=c.oneshop_customer_id
           WHERE ${where.join(' AND ')} GROUP BY t.id, t.amount_cents) x`, params);
  const people = await db.one(
    `SELECT COUNT(DISTINCT c.oneshop_customer_id) AS n FROM bookings b JOIN contacts c ON c.booking_id=b.id AND c.oneshop_status='synced' WHERE ${where.join(' AND ')}`, params);
  for (const k of Object.keys(WINDOWS)) totals[k] = Number(once[k]);
  totals.matched_customers = Number(people.n);
  const lastImport = await db.one("SELECT value FROM sync_state WHERE name='oneshop_last_import'");
  return { mode: config.oneshop.mode, lastImport: lastImport?.value || null, totals, parties: rows };
}

module.exports = { syncContact, syncPendingContacts, importTransactions, attribution, mode: () => config.oneshop.mode };
