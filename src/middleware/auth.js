const db = require('../db');
const { HttpError } = require('../util');

// Loads the signed-in user and their allowed store ids onto req.user.
async function loadUser(req, _res, next) {
  try {
    if (req.session && req.session.userId) {
      const user = await db.one('SELECT id, email, name, role, must_change_password FROM users WHERE id=? AND is_active=1', [req.session.userId]);
      if (user) {
        user.mustChangePassword = !!user.must_change_password;
        delete user.must_change_password;
        if (user.role === 'corporate_admin' || user.role === 'viewer') {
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

// Someone signed in with a temporary password may only choose a new one (or sign out) first.
function requireOwnPassword(req, _res, next) {
  if (req.user && req.user.mustChangePassword && !req.path.startsWith('/auth/')) {
    const err = new HttpError(403, 'Please choose your own password first');
    err.code = 'password_change_required';
    return next(err);
  }
  next();
}

// Super admin (Zawadie) only. Viewers may also read (GET) what the super admin sees.
function requireCorporate(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'Please sign in'));
  if (req.user.role === 'corporate_admin') return next();
  if (req.user.role === 'viewer' && (req.method === 'GET' || req.method === 'HEAD')) return next();
  next(new HttpError(403, 'Super administrators only'));
}

// Viewers can look at everything but change nothing (besides their own password and signing out).
// GET routes that change things (OAuth / Stripe returns) are listed explicitly.
const VIEWER_BLOCKED_GETS = [/\/google\/callback$/, /\/payments\/(return|onboard)$/];
function viewerReadOnly(req, _res, next) {
  if (!req.user || req.user.role !== 'viewer') return next();
  if (req.path.startsWith('/auth/')) return next();
  const read = req.method === 'GET' || req.method === 'HEAD';
  if (read && !VIEWER_BLOCKED_GETS.some((re) => re.test(req.path))) return next();
  const err = new HttpError(403, 'Your account can view reports but not make changes');
  err.code = 'read_only';
  next(err);
}

// Server-side store isolation: a store user can only touch their assigned stores.
function canAccessStore(user, storeId) {
  return !!user && (user.role === 'corporate_admin' || user.role === 'viewer' || user.storeIds.includes(Number(storeId)));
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

module.exports = { loadUser, requireUser, requireOwnPassword, requireCorporate, viewerReadOnly, canAccessStore, assertStore, requireJson };
