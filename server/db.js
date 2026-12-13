'use strict';

/**
 * The database: SQLite, built into Node (no server to run, no package).
 *
 * Each table keeps the whole record as JSON in `data`, plus the few columns
 * we search by. Locally the file is db/carfix.sqlite; on a host, point
 * DATABASE_FILE at a persistent disk. Tests use ':memory:'.
 */

const fs = require('node:fs');
const path = require('node:path');

// node:sqlite prints an "experimental" warning when it loads. It works and
// is stable enough for us, so keep that one line out of the logs.
const emitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String(warning?.message || warning).includes('SQLite')) return;
  return emitWarning.call(process, warning, ...rest);
};
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = emitWarning;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    phone TEXT UNIQUE,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    customer_id TEXT,
    mechanic_id TEXT,
    slot_date TEXT NOT NULL,
    slot_hour INTEGER NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bookings_by_mechanic ON bookings (mechanic_id, slot_date, slot_hour);
  CREATE INDEX IF NOT EXISTS bookings_by_customer ON bookings (customer_id);
  CREATE TABLE IF NOT EXISTS calls (
    id TEXT PRIMARY KEY,
    customer_id TEXT,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS calls_by_time ON calls (created_at);
  CREATE TABLE IF NOT EXISTS area_aliases (
    key TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS not_serviceable (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS od_jobs (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    service TEXT NOT NULL,
    partner_id TEXT,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS od_jobs_by_state ON od_jobs (state, updated_at);
  CREATE INDEX IF NOT EXISTS od_jobs_by_partner ON od_jobs (partner_id);
  CREATE TABLE IF NOT EXISTS od_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT,
    type TEXT NOT NULL,
    data TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS od_events_by_job ON od_events (job_id, id);
  CREATE INDEX IF NOT EXISTS od_events_by_time ON od_events (at);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

function open(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  return db;
}

const parse = (row) => (row ? JSON.parse(row.data) : null);

module.exports = { open, parse };
