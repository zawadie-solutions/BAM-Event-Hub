const path = require('path');
const fs = require('fs/promises');
const express = require('express');
const helmet = require('helmet');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const config = require('./config');
const db = require('./db');
require('./services/handlers'); // register background job handlers
const { loadUser, requireJson, requireOwnPassword, viewerReadOnly } = require('./middleware/auth');
const { HttpError } = require('./util');

// Changes on every deploy/restart (or set ASSET_VERSION explicitly, e.g. to the git commit).
const ASSET_VERSION = process.env.ASSET_VERSION || `${require('../package.json').version}-${Date.now().toString(36)}`;

function createApp() {
  const app = express();
  app.set('trust proxy', 1); // Hostinger terminates TLS in front of Node
  app.disable('x-powered-by');

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://js.stripe.com', 'https://*.js.stripe.com', 'https://checkout.stripe.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'", 'https://api.stripe.com', 'https://checkout.stripe.com'],
        frameSrc: ["'self'", 'https://js.stripe.com', 'https://*.js.stripe.com', 'https://hooks.stripe.com', 'https://checkout.stripe.com'],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  }));

  // Webhooks first (raw bodies, no session/CSRF).
  app.use('/api/webhooks', require('./routes/webhooks'));

  app.use(express.json({ limit: '200kb' }));

  const store = new MySQLStore({ clearExpired: true, checkExpirationInterval: 15 * 60_000, expiration: 12 * 3600_000, createDatabaseTable: true }, db.pool);
  app.locals.sessionStore = store; // lets tests/shutdown stop its cleanup timer
  app.use(session({
    name: 'bam.sid', secret: config.appSecret, store, resave: false, saveUninitialized: false, rolling: true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: config.baseUrl.startsWith('https://'), maxAge: 12 * 3600_000 },
  }));

  app.get('/api/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ ok: true, time: new Date().toISOString() });
  });

  app.use('/api', requireJson);
  app.use('/api', loadUser);
  app.use('/api/public', require('./routes/public'));
  app.use('/api', requireOwnPassword);
  app.use('/api', viewerReadOnly);
  app.use('/api', require('./routes/admin'));
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  // Static frontend (no build step). HTML pages are served with every /assets/*.css|js URL
  // stamped with ?v=<version>, so a deploy is picked up immediately while the assets
  // themselves can be cached for a long time by browsers and the Hostinger CDN.
  // The pages live in pages/, not public/: Hostinger serves files in public/ itself without
  // asking the app, which would skip the stamp and leave browsers on last week's scripts.
  const PUBLIC = path.join(__dirname, '..', 'public');
  const PAGES = path.join(__dirname, '..', 'pages');
  const htmlCache = new Map();
  // The staff app moved from /admin/ to /login/. Old links (emails already sent, bookmarks, Stripe/Google
  // returns) keep working: /admin/... redirects to /login/... with the query kept. The #fragment is kept by the browser.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    const old = /^\/admin(\/.*)?$/.exec(req.path);
    if (old) return res.redirect(302, '/login' + (old[1] || '/') + q);
    if (req.path === '/login') return res.redirect(302, '/login/' + q);
    next();
  });

  app.use(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let p;
    try { p = decodeURIComponent(req.path); } catch (_) { return next(); }
    if (/^\/s\/[a-z0-9-]+\/?$/.test(p)) p = '/store.html'; // each store's own landing page
    else if (p.endsWith('/')) p += 'index.html';
    else if (!path.extname(p)) p += '.html';
    if (!p.endsWith('.html')) return next();
    const file = path.join(PAGES, p);
    if (!file.startsWith(PAGES + path.sep)) return next();
    let html = config.isProd ? htmlCache.get(file) : null;
    if (!html) {
      try { html = await fs.readFile(file, 'utf8'); } catch (_) { return next(); }
      html = html.replace(/(\/assets\/[\w./-]+\.(?:css|js))(?=["'])/g, `$1?v=${ASSET_VERSION}`);
      htmlCache.set(file, html);
    }
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(html);
  });
  app.use(express.static(PUBLIC, { maxAge: config.isProd ? '30d' : 0 }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
    if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}`, err);
    if (req.originalUrl.startsWith('/api')) {
      res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : err.message, ...(status < 500 && err.code && typeof err.code === 'string' && !err.code.startsWith('ER_') ? { code: err.code } : {}) });
    } else {
      res.status(status).send(status === 404 ? 'Not found' : 'Error');
    }
  });

  return app;
}

module.exports = { createApp };
