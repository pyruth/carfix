'use strict';

/**
 * W1 owns this file (docs/ondemand/PLAN.md): the customer's job routes, on top
 * of jobs.js and payment.js. The fixtures stay available for the screens.
 *
 * Routes (contracts/ondemand.md section 6):
 *   GET   /api/od/services                    services.json
 *   GET   /api/od/q/:code                     QR lookup -> { code, car, customer }
 *   GET   /api/od/fixtures                    fixture names
 *   GET   /api/od/fixtures/:name              one fixture job
 *   GET   /api/od/jobs/:id                    a job (fx-<name>: that fixture)
 *   GET   /api/od/jobs/:id/stream             the customer's live stream
 *   POST  /api/od/jobs                        {opId, service?, car?, location?, qr?, customer?}  a draft
 *   PATCH /api/od/jobs/:id                    {opId, expectedVersion, service?, location?, car?, safety?, details?, customer?}
 *   POST  /api/od/jobs/:id/quote              {opId, expectedVersion}
 *   POST  /api/od/jobs/:id/choose             {opId, optionId, via: "voice"|"screen", expectedVersion?}
 *   POST  /api/od/jobs/:id/show-options       {opId, reason}
 *   POST  /api/od/jobs/:id/pay                {opId, result: "success"|"fail"}
 *   POST  /api/od/jobs/:id/rings/:ringId/answer|decline   {opId}   (CarFix calling, section 9)
 *
 * Later (not in this prototype, 501 not_built): POST .../cancel|rate|extras (the
 * customer's buttons), .../enroute|arrive|start|complete (the partner app),
 * /api/od/desk/jobs/:id/refund|resolve (the desk). Cancel and refund are by
 * voice for now, through agent-client.js (section 7).
 */

const services = require('../data/services.json');
const fixtures = require('./fixtures');
const jobs = require('./jobs');
const payment = require('./payment');

const { qrLookup } = jobs;

const opIdOk = (x) => typeof x === 'string' && x.length > 0 && x.length <= 100;

/** The customer's commands: [method, pattern, (params, body) -> result]. */
const COMMANDS = [
  ['PATCH', '/api/od/jobs/:id', (p, b) => jobs.update({ opId: b.opId, jobId: p.id, expectedVersion: b.expectedVersion, service: b.service, customer: b.customer, location: b.location, car: b.car, safety: b.safety, details: b.details })],
  ['POST', '/api/od/jobs/:id/quote', (p, b) => jobs.quote({ opId: b.opId, jobId: p.id, expectedVersion: b.expectedVersion, by: 'customer' })],
  ['POST', '/api/od/jobs/:id/choose', (p, b) => jobs.choose({ opId: b.opId, jobId: p.id, optionId: b.optionId, via: b.via, expectedVersion: b.expectedVersion })],
  ['POST', '/api/od/jobs/:id/show-options', (p, b) => jobs.showOptions({ opId: b.opId, jobId: p.id, reason: b.reason })],
  ['POST', '/api/od/jobs/:id/pay', (p, b) => payment.pay({ opId: b.opId, jobId: p.id, result: b.result })],
  ['POST', '/api/od/jobs/:id/rings/:ringId/answer', (p, b) => jobs.answerRing({ opId: b.opId, jobId: p.id, ringId: p.ringId })],
  ['POST', '/api/od/jobs/:id/rings/:ringId/decline', (p, b) => jobs.declineRing({ opId: b.opId, jobId: p.id, ringId: p.ringId })],
];

const LATER = /^\/api\/od\/jobs\/[^/]+\/(cancel|rate|extras(\/[^/]+)?|enroute|arrive|start|complete)$|^\/api\/od\/desk\/jobs\/[^/]+\/(refund|resolve)$/;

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
    const job = fixtures.byId(p.id) || jobs.get(p.id);
    return ctx.reply(job ? { ok: true, job } : { ok: false, error: 'not_found', what: 'job' }), true;
  }
  if (ctx.match('POST', '/api/od/jobs')) {
    ctx.limit('desk');
    const b = await ctx.body();
    if (!opIdOk(b.opId)) return ctx.reply({ ok: false, error: 'invalid', fields: ['opId'] }), true;
    return ctx.reply(jobs.create({ opId: b.opId, service: b.service, car: b.car, location: b.location, qr: b.qr, customer: b.customer, by: 'customer' })), true;
  }
  for (const [method, pattern, run] of COMMANDS) {
    if ((p = ctx.match(method, pattern))) {
      ctx.limit('desk');
      const b = await ctx.body();
      if (!opIdOk(b.opId)) return ctx.reply({ ok: false, error: 'invalid', fields: ['opId'] }), true;
      return ctx.reply(run(p, b)), true;
    }
  }
  if (LATER.test(ctx.pathname)) return ctx.notBuilt('later'), true;
  if (ctx.pathname === '/api/od/jobs' || ctx.pathname.startsWith('/api/od/jobs/')) {
    return ctx.reply({ ok: false, error: 'not_found', what: 'route' }), true;
  }
  return false;
}

module.exports = { handle, qrLookup };
