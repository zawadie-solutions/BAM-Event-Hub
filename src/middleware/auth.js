const db = require('../db');
const { HttpError } = require('../util');

// Loads the signed-in user and their allowed store ids onto req.user.
async function loadUser(req, _res, next) {
  try {
    if (req.session && req.session.userId) {
      const user = await db.one('SELECT id, email, name, role FROM users WHERE id=? AND is_active=1', [req.session.userId]);
      if (user) {
        if (user.role === 'corporate_admin') {
          user.storeIds = (await db.query('SELECT id FROM stores')).map((r) => r.id);
        } else {
          user.storeIds = (await db.query('SELECT store_id FROM user_stores WHERE user_id=?', [user.id])).map((r) => r.store_id);
        }
        req.user = user;
      }
    }
    next();
  } catch (err) { next(err); }
}

function requireUser(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'Please sign in'));
  next();
}

function requireCorporate(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'Please sign in'));
  if (req.user.role !== 'corporate_admin') return next(new HttpError(403, 'Corporate administrators only'));
  next();
}

// Server-side store isolation: a store user can only touch their assigned stores.
function canAccessStore(user, storeId) {
  return !!user && (user.role === 'corporate_admin' || user.storeIds.includes(Number(storeId)));
}
function assertStore(user, storeId) {
  if (!canAccessStore(user, storeId)) throw new HttpError(403, 'You do not have access to this store');
}

// Simple CSRF defence for cookie-authenticated JSON APIs: state-changing requests must be
// JSON (cross-site forms cannot send application/json without a CORS preflight).
function requireJson(req, _res, next) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !req.is('application/json')) {
    return next(new HttpError(415, 'Content-Type must be application/json'));
  }
  next();
}

module.exports = { loadUser, requireUser, requireCorporate, canAccessStore, assertStore, requireJson };
