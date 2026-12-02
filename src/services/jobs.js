// Durable MySQL-backed job queue. The stack has no always-on workers, so jobs are:
//   1) attempted right after the web request that created them (best effort, fast), and
//   2) guaranteed by the hPanel cron job (scripts/cron-jobs.js) which drains the table.
const db = require('../db');

const handlers = {};
const MAX_ATTEMPTS = 6;

function register(type, fn) { handlers[type] = fn; }

async function enqueue(type, payload, conn = null, delaySeconds = 0) {
  const sql = 'INSERT INTO jobs (type, payload, run_after) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND))';
  const params = [type, JSON.stringify(payload || {}), delaySeconds];
  const [res] = conn ? await conn.query(sql, params) : await db.pool.query(sql, params);
  return res.insertId;
}

async function claim(id) {
  // Atomic claim: only one process can move a job from pending -> running.
  const [res] = await db.pool.query(
    `UPDATE jobs SET status='running', locked_at=UTC_TIMESTAMP(), attempts=attempts+1
     WHERE id=? AND (status='pending' OR (status='running' AND locked_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 10 MINUTE)))`,
    [id]
  );
  return res.affectedRows === 1;
}

async function runOne(job) {
  const fn = handlers[job.type];
  try {
    if (!fn) throw new Error('No handler for job type ' + job.type);
    const payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
    await fn(payload);
    await db.query("UPDATE jobs SET status='done', finished_at=UTC_TIMESTAMP(), last_error=NULL WHERE id=?", [job.id]);
    return true;
  } catch (err) {
    const attempts = job.attempts + 1;
    const failed = err.permanent || attempts >= MAX_ATTEMPTS;
    const backoff = Math.min(3600, 30 * 2 ** attempts); // 60s, 120s, ... capped at 1h
    await db.query(
      `UPDATE jobs SET status=?, last_error=?, run_after=DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND), locked_at=NULL
       ${failed ? ', finished_at=UTC_TIMESTAMP()' : ''} WHERE id=?`,
      [failed ? 'failed' : 'pending', String(err.message || err).slice(0, 1000), backoff, job.id]
    );
    console.error(`[jobs] ${job.type}#${job.id} attempt ${attempts} failed: ${err.message}`);
    return false;
  }
}

// Process due jobs in a bounded batch (fits within hPanel cron 30-min cap and 120s request limit).
async function processDue({ limit = 25, budgetMs = 60_000, ids = null } = {}) {
  const started = Date.now();
  const rows = ids && ids.length
    ? await db.query("SELECT * FROM jobs WHERE id IN (?) AND status='pending'", [ids])
    : await db.query(
      `SELECT * FROM jobs WHERE (status='pending' AND run_after <= UTC_TIMESTAMP())
         OR (status='running' AND locked_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 10 MINUTE))
       ORDER BY id LIMIT ?`, [limit]);
  let ok = 0, fail = 0;
  for (const job of rows) {
    if (Date.now() - started > budgetMs) break;
    if (!(await claim(job.id))) continue;
    (await runOne(job)) ? ok++ : fail++;
  }
  return { ok, fail, seen: rows.length };
}

// Fire-and-forget: run specific jobs right after the HTTP response is sent.
function kick(ids) {
  const list = [].concat(ids || []).filter(Boolean);
  if (!list.length) return;
  setImmediate(() => {
    processDue({ ids: list, budgetMs: 20_000 }).catch((e) => console.error('[jobs] kick failed', e.message));
  });
}

module.exports = { register, enqueue, processDue, kick };
