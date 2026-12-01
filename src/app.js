const path = require('path');
const express = require('express');
const helmet = require('helmet');
const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const config = require('./config');
const db = require('./db');
require('./services/handlers'); // register background job handlers
const { loadUser, requireJson } = require('./middleware/auth');
const { HttpError } = require('./util');

function createApp() {
  const app = express();
  app.set('trust proxy', 1); // Hostinger terminates TLS in front of Node
  app.disable('x-powered-by');

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        formAction: ["'self'", 'https://checkout.stripe.com'],
        frameAncestors: ["'none'"],
      },
    },
  }));

  // Webhooks first (raw bodies, no session/CSRF).
  app.use('/api/webhooks', require('./routes/webhooks'));

  app.use(express.json({ limit: '200kb' }));

  const store = new MySQLStore({ clearExpired: true, checkExpirationInterval: 15 * 60_000, expiration: 12 * 3600_000, createDatabaseTable: true }, db.pool);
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
  app.use('/api', require('./routes/admin'));
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found')));

  // Static frontend (no build step; served by Node, cached by Hostinger CDN).
  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'], maxAge: config.isProd ? '1h' : 0 }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
    if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}`, err);
    if (req.originalUrl.startsWith('/api')) {
      res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : err.message });
    } else {
      res.status(status).send(status === 404 ? 'Not found' : 'Error');
    }
  });

  return app;
}

module.exports = { createApp };
