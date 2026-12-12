'use strict';

// The Supabase working copy (server/sync.js) against a fake Supabase:
// loading every table, the ordered outbox, retries, giving up on a bad row, flushing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFakeSupabase } = require('./fake-supabase');
const { createClient } = require('../server/supabase');
const { createSync } = require('../server/sync');
const db = require('../server/db');

const fake = createFakeSupabase();
let client;
const quiet = { log() {}, warn() {}, error() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(10);
  }
  return check();
}

test.before(async () => {
  await fake.listen();
  client = createClient({ url: fake.url, secretKey: fake.SECRET, publishableKey: fake.PUBLISHABLE, timeoutMs: 2000 });
});
test.after(() => fake.close());

const customerRow = (id, phone) => ({ id, phone, data: JSON.stringify({ id, phone }), created_at: 1764547200000, updated_at: 1764547200000 });

test('Loading: every table is read a page at a time, with times turned into milliseconds', async () => {
  fake.tables.customers.push({ id: 'c_1', phone: '9845000001', data: { id: 'c_1', name: 'Asha' }, created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00+00:00' });
  fake.tables.sessions.push({ token_hash: 'h1', customer_id: 'c_1', created_at: '2026-12-01T00:00:00Z' });
  fake.tables.bookings.push({ id: 'CF1234', customer_id: 'c_1', mechanic_id: 'm1', slot_date: '2026-12-03', slot_hour: 9, status: 'booked', data: { id: 'CF1234' }, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
  for (let i = 0; i < 2100; i++) fake.tables.calls.push({ id: `call-${String(i).padStart(5, '0')}`, customer_id: null, status: 'booked', data: { callId: i }, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
  fake.tables.not_serviceable.push({ id: 7, data: { city: 'Lucknow' }, created_at: '2026-12-01T00:00:00Z' });

  const conn = db.open(':memory:');
  const sync = createSync({ client, log: quiet });
  assert.equal(sync.status().loaded, false);
  const rows = await sync.load(conn);
  assert.equal(rows, 2104);
  assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM calls').get().n, 2100, 'three pages of calls');
  const c = conn.prepare('SELECT * FROM customers').get();
  assert.equal(c.created_at, Date.parse('2026-12-01T00:00:00Z'));
  assert.equal(JSON.parse(c.data).name, 'Asha');
  const b = conn.prepare('SELECT * FROM bookings').get();
  assert.equal(b.slot_date, '2026-12-03');
  assert.equal(b.slot_hour, 9);
  assert.equal(conn.prepare('SELECT id FROM not_serviceable').get().id, 7);
  assert.deepEqual(sync.status(), { store: 'supabase', loaded: true, inSync: true, pending: 0, failedWrites: 0, lastError: null, lastSentAt: null });
  for (const t of ['customers', 'sessions', 'bookings', 'calls', 'not_serviceable']) fake.tables[t].length = 0;
});

test('Writes go out in order, as upserts, with times as timestamps; a burst becomes one request', async () => {
  const conn = db.open(':memory:');
  const sync = createSync({ client, log: quiet });
  const before = fake.writes.length;
  conn.prepare('INSERT INTO customers (id, phone, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(...Object.values(customerRow('c_order', '9845000002')));
  sync.track(conn, 'customers', 'c_order');
  conn.prepare('INSERT INTO sessions (token_hash, customer_id, created_at) VALUES (?, ?, ?)').run('h_order', 'c_order', 1764547200000);
  sync.track(conn, 'sessions', 'h_order');
  // The same customer changes twice more before anything is sent: one row goes, the newest.
  for (const name of ['A', 'B']) {
    conn.prepare('UPDATE customers SET data = ? WHERE id = ?').run(JSON.stringify({ id: 'c_order', name }), 'c_order');
    sync.track(conn, 'customers', 'c_order');
  }
  assert.equal(sync.status().pending, 2);
  assert.equal(sync.status().inSync, false);
  assert.ok(await until(() => sync.status().pending === 0));
  const sent = fake.writes.slice(before);
  assert.deepEqual(sent.map((w) => w.table), ['customers', 'sessions'], 'the customer before their session');
  assert.equal(sent[0].rows.length, 1);
  assert.equal(sent[0].rows[0].data.name, 'B', 'the newest version, as JSON');
  assert.equal(sent[0].rows[0].created_at, '2025-12-01T00:00:00.000Z');
  assert.equal(fake.tables.customers.find((c) => c.id === 'c_order').data.name, 'B');
});

test('A failed write is retried with backoff and keeps its place in the queue', async () => {
  const conn = db.open(':memory:');
  const logs = [];
  const sync = createSync({ client, baseBackoffMs: 20, log: { log() {}, warn: (m) => logs.push(m), error: (m) => logs.push(m) } });
  await sync.load(conn);
  fake.failNextWrites(3, 503);
  conn.prepare('INSERT INTO customers (id, phone, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(...Object.values(customerRow('c_retry', '9845000003')));
  sync.track(conn, 'customers', 'c_retry');
  await sleep(5);
  conn.prepare('INSERT INTO sessions (token_hash, customer_id, created_at) VALUES (?, ?, ?)').run('h_retry', 'c_retry', 1);
  sync.track(conn, 'sessions', 'h_retry');
  assert.ok(await until(() => sync.status().pending === 0));
  assert.equal(logs.length, 3, 'each failure is logged');
  assert.match(logs[0], /\[supabase\] writing 1 customers row\(s\) failed .*503/);
  assert.ok(fake.tables.sessions.some((s) => s.token_hash === 'h_retry'), 'the session went once its customer had');
  assert.equal(sync.status().inSync, true);
});

test('A row Supabase keeps refusing is dropped after 5 tries and logged; the rows behind it still go', async () => {
  const conn = db.open(':memory:');
  const errors = [];
  const sync = createSync({ client, baseBackoffMs: 5, log: { log() {}, warn() {}, error: (m) => errors.push(m) } });
  await sync.load(conn);
  // A session whose customer Supabase never got: the foreign key refuses it (409).
  conn.prepare('INSERT INTO sessions (token_hash, customer_id, created_at) VALUES (?, ?, ?)').run('h_orphan', 'c_missing', 1);
  sync.track(conn, 'sessions', 'h_orphan');
  conn.prepare('INSERT INTO sessions (token_hash, customer_id, created_at) VALUES (?, ?, ?)').run('h_fine', 'c_order', 1);
  sync.track(conn, 'sessions', 'h_fine');
  assert.ok(await until(() => sync.status().pending === 0));
  assert.equal(sync.status().failedWrites, 1);
  assert.equal(sync.status().inSync, false, 'health shows it');
  assert.match(errors[0], /gave up writing sessions h_orphan after 5 tries/);
  assert.ok(fake.tables.sessions.some((s) => s.token_hash === 'h_fine'));
});

test('Flush sends everything waiting without the long backoff (for SIGTERM)', async () => {
  const conn = db.open(':memory:');
  const sync = createSync({ client, baseBackoffMs: 60_000, log: quiet });
  fake.failNextWrites(2, 503);
  conn.prepare('INSERT INTO customers (id, phone, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(...Object.values(customerRow('c_flush', '9845000004')));
  sync.track(conn, 'customers', 'c_flush');
  await sleep(30); // the first try fails; the next is a minute away
  assert.equal(sync.status().pending, 1);
  const started = Date.now();
  const result = await sync.flush(5000);
  assert.deepEqual(result, { ok: true, pending: 0 });
  assert.ok(Date.now() - started < 3000);
  assert.ok(fake.tables.customers.some((c) => c.id === 'c_flush'));
});

test('not_serviceable rows are inserted (Supabase numbers them), never upserted', async () => {
  const conn = db.open(':memory:');
  const sync = createSync({ client, log: quiet });
  const { lastInsertRowid } = conn.prepare('INSERT INTO not_serviceable (data, created_at) VALUES (?, ?)').run(JSON.stringify({ city: 'Lucknow' }), 1);
  sync.track(conn, 'not_serviceable', Number(lastInsertRowid));
  assert.ok(await until(() => sync.status().pending === 0));
  const row = fake.tables.not_serviceable.at(-1);
  assert.equal(row.data.city, 'Lucknow');
  assert.equal(typeof row.id, 'number');
});
