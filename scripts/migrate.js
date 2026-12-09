// Creates the database (if permitted) and applies db/schema.sql. Safe to re-run.
// The server also runs this on every start (see server.js).
const { migrate } = require('../src/migrations');

migrate({ createDatabase: true }).catch((e) => { console.error(e.message); process.exit(1); });
