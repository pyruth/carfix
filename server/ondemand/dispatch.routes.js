'use strict';

/**
 * W2 owns this file (docs/ondemand/PLAN.md). Today: a stub.
 *
 * Routes (contracts/ondemand.md section 6):
 *   GET  /api/od/partners                    the partners (sample data)
 *   POST /api/od/dev/jobs/:id/late           {minutes?} demo trigger: the partner runs late (dev tools on only)
 *   POST /api/od/dev/jobs/:id/partner-cancel demo trigger: the assigned partner cancels (dev tools on only)
 *
 * Later, with the partner app and the desk actions (not in this prototype):
 *   GET  /api/od/partner/:partnerId/stream, POST /api/od/offers/:offerId/answer,
 *   POST /api/od/partner/:partnerId/online|location, POST /api/od/desk/jobs/:id/assign|redispatch
 */

const { partners } = require('../data/partners.json');

async function handle(ctx) {
  let p;
  if (ctx.match('GET', '/api/od/partners')) {
    ctx.limit('desk');
    return ctx.send(200, { partners }), true;
  }
  if ((p = ctx.match('GET', '/api/od/partner/:partnerId/stream'))) {
    ctx.limit('desk');
    return ctx.stream('partner', p.partnerId), true;
  }
  if (ctx.pathname.startsWith('/api/od/offers/') || ctx.pathname.startsWith('/api/od/partner/') || /^\/api\/od\/desk\/jobs\/[^/]+\/(assign|redispatch)$/.test(ctx.pathname)) {
    return ctx.notBuilt('W2'), true;
  }
  return false;
}

module.exports = { handle };
