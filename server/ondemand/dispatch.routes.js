'use strict';

/**
 * W2 owns this file (docs/ondemand/PLAN.md). Today: a stub.
 *
 * Routes (contracts/ondemand.md section 6):
 *   GET  /api/od/partners                    the partners (sample data), for the desk and the partner screen
 *   GET  /api/od/partner/:partnerId/stream   a partner's live stream: offer.new, offer.taken, their job's events
 *   POST /api/od/offers/:offerId/answer      {opId, accept, reason?}
 *   POST /api/od/partner/:partnerId/online   {online}
 *   POST /api/od/partner/:partnerId/location {lat, lng}
 *   POST /api/od/desk/jobs/:id/assign|redispatch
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
