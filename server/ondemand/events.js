'use strict';

/**
 * On-demand events: one list for every screen (contracts/ondemand.md section 5).
 *
 *   publish({ type, jobId?, partnerIds?, data })
 *       saves the event in od_events, tells in-process listeners (on()), and
 *       sends it to the open streams allowed to see it.
 *   subscribe(req, res, { role, id, headers })
 *       keeps a server-sent events response open. role:
 *         customer  id = jobId: that job's events, never offer.* or call.*
 *         partner   id = partnerId: events whose partnerIds include them, never call.*
 *         desk      everything, including call.summary and call.lesson
 *   on(fn) / off(fn)   in-process listeners (dispatch, fleet-sim, metrics)
 *
 * Unlike server/live.js ("something changed, fetch again"), events here carry
 * their data: job.updated carries the whole job, so a screen redraws at once.
 */

const { EventEmitter } = require('node:events');
const store = require('./store');

const TYPES = new Set(['job.updated', 'dispatch.wave', 'dispatch.offer', 'dispatch.answer', 'job.assigned', 'partner.moved', 'job.flagged', 'job.resolved', 'offer.new', 'offer.taken', 'call.summary', 'call.lesson']);
const PARTNER_ONLY = new Set(['offer.new', 'offer.taken']);
// The voice learning archive (contract section 10): transcripts and lessons, for the desk only.
const DESK_ONLY = new Set(['call.summary', 'call.lesson']);
// Saved for the desk's numbers; partner.moved is skipped (every 2 s per job, no use later).
const NOT_SAVED = new Set(['partner.moved']);

const MAX_CLIENTS = 500;
const clients = new Set();
const bus = new EventEmitter();
bus.setMaxListeners(0);

function allowed(client, e) {
  if (client.role === 'desk') return true;
  if (DESK_ONLY.has(e.type)) return false;
  if (client.role === 'customer') return e.jobId === client.id && !PARTNER_ONLY.has(e.type);
  if (client.role === 'partner') return (e.partnerIds || []).includes(client.id);
  return false;
}

function save(e) {
  try {
    store.db().prepare('INSERT INTO od_events (job_id, type, data, at) VALUES (?, ?, ?, ?)').run(e.jobId || null, e.type, JSON.stringify(e), Date.parse(e.at));
  } catch (err) {
    console.warn('[ondemand] could not save event', e.type, err.message);
  }
}

/** Send one event. Unknown types are a bug: they throw, so a test catches them. */
function publish({ type, jobId = null, partnerIds = [], data = {} }) {
  if (!TYPES.has(type)) throw new Error(`Unknown on-demand event type: ${type}`);
  const e = { type, jobId, partnerIds, data, at: new Date().toISOString() };
  if (!NOT_SAVED.has(type)) save(e);
  // Screens first, then in-process listeners: a listener that reacts with its
  // own change (dispatch on "paid") must not reach the screens before this one.
  const line = `event: ${type}\ndata: ${JSON.stringify(e)}\n\n`;
  for (const c of clients) if (allowed(c, e)) c.res.write(line);
  bus.emit('event', e);
  return e;
}

function subscribe(req, res, { role, id = null, headers = {} }) {
  if (clients.size >= MAX_CLIENTS) {
    res.writeHead(503, { ...headers, 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Too many live connections');
  }
  res.writeHead(200, {
    ...headers,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const client = { res, role, id };
  clients.add(client);
  const drop = () => clients.delete(client);
  req.on('close', drop);
  res.on('error', drop);
}

/** Saved events, oldest first: { jobId?, since? (ms), types?, limit? }. */
function history({ jobId = null, since = 0, types = null, limit = 5000 } = {}) {
  // The type filter is in the query, so busy job.updated rows can't push
  // call summaries past the limit.
  const where = ['at >= ?'];
  const args = [since];
  if (jobId) {
    where.push('job_id = ?');
    args.push(jobId);
  }
  if (types && types.length) {
    where.push(`type IN (${types.map(() => '?').join(', ')})`);
    args.push(...types);
  }
  const rows = store.db().prepare(`SELECT data FROM od_events WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...args, limit);
  return rows.map((r) => JSON.parse(r.data));
}

const on = (fn) => bus.on('event', fn);
const off = (fn) => bus.off('event', fn);

// A comment line every 25 s keeps proxies from closing a quiet stream.
setInterval(() => {
  for (const c of clients) c.res.write(': ping\n\n');
}, 25_000).unref();

module.exports = { publish, subscribe, history, on, off, TYPES };
