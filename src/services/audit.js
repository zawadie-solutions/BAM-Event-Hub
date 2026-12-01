const db = require('../db');

async function audit({ userId = null, actor, action, entity, entityId = null, details = null }, conn = null) {
  const sql = 'INSERT INTO audit_log (user_id, actor, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)';
  const params = [userId, actor, action, entity, entityId == null ? null : String(entityId), details ? JSON.stringify(details) : null];
  try {
    if (conn) await conn.query(sql, params); else await db.query(sql, params);
  } catch (err) {
    console.error('[audit] failed', err.message);
    if (conn) throw err;
  }
}

module.exports = { audit };
