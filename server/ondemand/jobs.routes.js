'use strict';

/**
 * W1 owns this file (docs/ondemand/PLAN.md). Today: a stub that serves the
 * real price list and QR codes, the fixtures, and the customer's live stream;
 * every command answers 501 not_built until W1 replaces it.
 *
 * Routes (contracts/ondemand.md section 6):
 *   GET  /api/od/services                    services.json
 *   GET  /api/od/q/:code                     QR lookup -> { code, car, customer }
 *   GET  /api/od/fixtures                    fixture names
 *   GET  /api/od/fixtures/:name              one fixture job
 *   GET  /api/od/jobs/:id                    a job (fx-<name>: that fixture)
 *   GET  /api/od/jobs/:id/stream             the customer's live stream
 *   POST /api/od/jobs, PATCH /api/od/jobs/:id, POST .../quote|choose|show-options|pay
 *   POST /api/od/jobs/:id/rings/:ringId/answer|decline               (CarFix calling, section 9)
 *
 * Later (not in this prototype): POST .../cancel|rate|extras/:extraId (the
 * customer's buttons), .../enroute|arrive|start|complete|extras (the partner
 * app), /api/od/desk/jobs/:id/refund|resolve (the desk). Cancel and refund are
 * by voice for now, through agent-client.js (section 7).
 */

const services = require('../data/services.json');
const { catalogue } = require('../pricing');
const fixtures = require('./fixtures');

const CARS = new Map([...catalogue.cars, ...catalogue.moreCars].map((c) => [c.id, c]));

function qrLookup(code) {
  const q = services.qr[String(code).toUpperCase()];
  const c = q && CARS.get(q.carId);
  if (!c) return { ok: false, error: 'not_found', what: 'qr' };
  return { ok: true, code: String(code).toUpperCase(), car: { carId: c.id, name: c.name, segment: c.segment, fuel: q.fuel, year: q.year }, customer: q.customer };
}

async function handle(ctx) {
  let p;
  if (ctx.match('GET', '/api/od/services')) {
    ctx.limit('desk');
    return ctx.send(200, services), true;
  }
  if ((p = ctx.match('GET', '/api/od/q/:code'))) {
    ctx.limit('desk');
    return ctx.reply(qrLookup(p.code)), true;
  }
  if (ctx.match('GET', '/api/od/fixtures')) return ctx.send(200, { fixtures: fixtures.names() }), true;
  if ((p = ctx.match('GET', '/api/od/fixtures/:name'))) {
    const job = fixtures.get(p.name);
    return ctx.reply(job ? { ok: true, job } : { ok: false, error: 'not_found', what: 'fixture' }), true;
  }
  if ((p = ctx.match('GET', '/api/od/jobs/:id/stream'))) {
    ctx.limit('desk');
    return ctx.stream('customer', p.id), true;
  }
  if ((p = ctx.match('GET', '/api/od/jobs/:id'))) {
    ctx.limit('desk');
    const job = fixtures.byId(p.id);
    return job ? ctx.reply({ ok: true, job }) : ctx.notBuilt('W1'), true;
  }
  if (ctx.pathname.startsWith('/api/od/jobs') || /^\/api\/od\/desk\/jobs\/[^/]+\/(refund|resolve)$/.test(ctx.pathname)) {
    return ctx.notBuilt('W1'), true;
  }
  return false;
}

module.exports = { handle, qrLookup };
