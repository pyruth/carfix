'use strict';

/**
 * The on-demand tables (od_jobs, od_events in server/db.js), on their own
 * connection so this code never reaches into bookings.js.
 *
 * Prototype limit: with Supabase on, SQLite is in memory and these tables are
 * not synced (server/sync.js does not know them), so on-demand jobs last until
 * the server restarts. Without Supabase they live in DATABASE_FILE.
 */

const config = require('../config');
const db = require('../db');

let conn = null;

const open = () => conn || (conn = db.open(config.supabaseEnabled ? ':memory:' : config.databaseFile));

/** Tests (and a reset) start from an empty database. */
function useDatabase(file = ':memory:') {
  conn = db.open(file);
  return conn;
}

module.exports = { db: open, useDatabase, parse: db.parse };
