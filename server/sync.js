'use strict';

/**
 * Supabase is where the data lives; SQLite in memory is the working copy.
 *
 * bookings.js and call.js read and write the store synchronously, many times
 * a turn, so they keep using SQLite. When Supabase is configured:
 *
 *   start   every table is read from Supabase (a page at a time) into an
 *           in-memory SQLite database, before the server takes any request.
 *   write   each change goes to SQLite at once and is queued here: an ordered
 *           outbox of upserts sent to Supabase in the background. A request
 *           never waits for Supabase. A failed send is retried with backoff
 *           (and logged); the outbox keeps its order, so a customer is always
 *           written before their sessions and bookings.
 *   stop    on SIGTERM (Render sends it before a restart or sleep) the outbox
 *           is flushed before the process exits.
 *
 * ONE SERVER INSTANCE ONLY. Each instance holds its own copy in memory and
 * never sees another's writes, so two instances would drift apart. On Render
 * keep the service at one instance (the free plan always is).
 *
 * Times: SQLite keeps milliseconds; Supabase keeps timestamptz. They are
 * converted here, at the edge, and nowhere else.
 */

const TABLES = {
  customers: { key: 'id', times: ['created_at', 'updated_at'] },
  sessions: { key: 'token_hash', times: ['created_at'] },
  bookings: { key: 'id', times: ['created_at', 'updated_at'] },
  calls: { key: 'id', times: ['created_at', 'updated_at'] },
  // Insert-only; Supabase numbers the rows itself (an identity column).
  not_serviceable: { key: 'id', times: ['created_at'], insertOnly: true },
  // The desk's settings (minimum notice): one row per key. Optional: until the
  // migration supabase/migrations/20261213120000_settings.sql is applied, the
  // server starts with the defaults instead of refusing to start.
  settings: { key: 'key', times: ['updated_at'], optional: true },
  // Place names the desk teaches the assistant ("Halasuru is in Indiranagar"), approved
  // by a desk lead. Optional until supabase/migrations/20261213130000_area_aliases.sql is applied.
  area_aliases: { key: 'key', times: ['created_at'], optional: true },
};
// The order tables are read in (and the order foreign keys need).
const LOAD_ORDER = ['customers', 'sessions', 'bookings', 'calls', 'not_serviceable', 'settings', 'area_aliases'];

const MAX_BATCH = 200; // rows in one request
const MAX_ATTEMPTS = 5; // for a row Supabase refuses (a 4xx): then it is dropped and logged
const MAX_BACKOFF_MS = 60_000;

const toIso = (ms) => (ms == null ? null : new Date(Number(ms)).toISOString());
const toMs = (iso) => (iso == null ? null : typeof iso === 'number' ? iso : Date.parse(iso));

/** A local SQLite row in the shape Supabase stores. */
function toRemote(table, row) {
  const spec = TABLES[table];
  const out = {};
  for (const [col, value] of Object.entries(row)) {
    if (spec.insertOnly && col === spec.key) continue;
    if (spec.times.includes(col)) out[col] = toIso(value);
    else if (col === 'data') out[col] = typeof value === 'string' ? JSON.parse(value) : value;
    else out[col] = value;
  }
  return out;
}

/** A Supabase row in the shape SQLite keeps, only the columns SQLite has. */
function toLocal(table, row, columns) {
  const spec = TABLES[table];
  const out = {};
  for (const col of columns) {
    if (!(col in row)) continue;
    const value = row[col];
    if (spec.times.includes(col)) out[col] = toMs(value);
    else if (col === 'data') out[col] = typeof value === 'string' ? value : JSON.stringify(value ?? {});
    else if (col === 'slot_date' && typeof value === 'string') out[col] = value.slice(0, 10);
    else out[col] = value;
  }
  return out;
}

function createSync({ client, log = console, maxBatch = MAX_BATCH, baseBackoffMs = 1000 }) {
  const outbox = []; // [{ table, key, row, attempts }]
  const pending = new Map(); // "table|key" -> the queued entry not yet being sent (so a newer write replaces it)
  let pumping = false;
  let scheduled = false;
  let timer = null;
  let failures = 0;
  let oneAtATime = false; // after Supabase refused a batch: find the bad row
  let flushing = false;
  const stats = { loaded: false, loadedRows: 0, sent: 0, dropped: 0, lastError: null, lastErrorAt: null, lastSentAt: null };

  /** Read every table from Supabase into `db` (an empty in-memory SQLite). */
  async function load(db) {
    let total = 0;
    for (const table of LOAD_ORDER) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      let rows;
      try {
        rows = await client.selectAll(table, { order: TABLES[table].key });
      } catch (err) {
        if (!TABLES[table].optional) throw err;
        log.warn(`[supabase] could not read ${table} (${err.message}); using the defaults. Apply the migration in supabase/migrations/.`);
        continue;
      }
      db.exec('BEGIN');
      try {
        for (const remote of rows) {
          const row = toLocal(table, remote, columns);
          const cols = Object.keys(row);
          db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      total += rows.length;
    }
    stats.loaded = true;
    stats.loadedRows = total;
    return total;
  }

  /** A row changed in SQLite: read it back and queue it for Supabase. */
  function track(db, table, key) {
    const spec = TABLES[table];
    if (!spec) return;
    const row = db.prepare(`SELECT * FROM ${table} WHERE ${spec.key} = ?`).get(key);
    if (row) queue(table, row[spec.key], toRemote(table, row));
  }

  function queue(table, key, row) {
    const id = `${table}|${key}`;
    const waiting = !TABLES[table].insertOnly && pending.get(id);
    if (waiting) waiting.row = row; // still unsent: send the newest version in its place
    else {
      const entry = { table, key, row, attempts: 0 };
      outbox.push(entry);
      if (!TABLES[table].insertOnly) pending.set(id, entry);
    }
    if (!scheduled && !timer) {
      // Let a burst of writes from one request go out as one request.
      scheduled = true;
      setImmediate(() => {
        scheduled = false;
        pump();
      });
    }
  }

  function send(table, rows) {
    return TABLES[table].insertOnly ? client.insert(table, rows) : client.upsert(table, rows, TABLES[table].key);
  }

  async function pump() {
    if (pumping || timer || !outbox.length) return;
    pumping = true;
    try {
      while (outbox.length) {
        const { table } = outbox[0];
        const batch = [];
        for (const e of outbox) {
          if (e.table !== table || batch.length >= (oneAtATime ? 1 : maxBatch)) break;
          batch.push(e);
        }
        // From here a newer write to one of these rows goes in a new entry after them.
        for (const e of batch) if (pending.get(`${e.table}|${e.key}`) === e) pending.delete(`${e.table}|${e.key}`);
        try {
          await send(table, batch.map((e) => e.row));
          outbox.splice(0, batch.length);
          stats.sent += batch.length;
          stats.lastSentAt = Date.now();
          if (failures) log.log(`[supabase] writes are going through again (${outbox.length} waiting)`);
          failures = 0;
          stats.lastError = null;
          if (batch.length === 1) oneAtATime = false;
        } catch (err) {
          // Still unsent: a newer write may replace them again, unless one is already queued behind.
          for (const e of batch) if (!TABLES[e.table].insertOnly && !pending.has(`${e.table}|${e.key}`)) pending.set(`${e.table}|${e.key}`, e);
          failures += 1;
          stats.lastError = err.message;
          stats.lastErrorAt = Date.now();
          if (err.retryable === false) {
            if (batch.length > 1) oneAtATime = true; // retry row by row to find the one Supabase refuses
            else if (++batch[0].attempts >= MAX_ATTEMPTS) {
              outbox.shift();
              pending.delete(`${batch[0].table}|${batch[0].key}`);
              stats.dropped += 1;
              oneAtATime = false;
              log.error(`[supabase] gave up writing ${table} ${batch[0].key} after ${MAX_ATTEMPTS} tries: ${err.message}`);
              continue;
            }
          }
          const wait = flushing ? 200 : Math.min(MAX_BACKOFF_MS, baseBackoffMs * 2 ** (failures - 1));
          log.warn(`[supabase] writing ${batch.length} ${table} row(s) failed (try ${failures}, ${outbox.length} waiting), again in ${wait < 1000 ? `${wait} ms` : `${Math.round(wait / 1000)}s`}: ${err.message}`);
          timer = setTimeout(() => {
            timer = null;
            pump();
          }, wait);
          timer.unref();
          return;
        }
      }
    } finally {
      pumping = false;
    }
  }

  /** Send everything still waiting, for up to `timeoutMs`. Resolves { ok, pending }. */
  async function flush(timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    flushing = true;
    try {
      while (outbox.length && Date.now() < deadline) {
        if (timer && !pumping) {
          clearTimeout(timer);
          timer = null;
        }
        pump();
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      flushing = false;
    }
    return { ok: outbox.length === 0, pending: outbox.length };
  }

  function status() {
    return {
      store: 'supabase',
      loaded: stats.loaded,
      inSync: stats.loaded && outbox.length === 0 && stats.dropped === 0,
      pending: outbox.length,
      failedWrites: stats.dropped,
      lastError: stats.lastError,
      lastSentAt: stats.lastSentAt,
    };
  }

  return { load, track, queue, flush, status, _outbox: outbox };
}

/* ---------- the one in use (bookings.js calls changed() after each write) ---------- */

let active = null;
const use = (sync) => {
  active = sync;
};
const changed = (db, table, key) => active && active.track(db, table, key);
const status = () => (active ? active.status() : { store: 'sqlite', inSync: true, pending: 0 });

module.exports = { createSync, use, changed, status, active: () => active, TABLES, toRemote, toLocal };
