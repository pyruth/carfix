'use strict';

/**
 * W2 owns this file (docs/ondemand/PLAN.md).
 *
 * Routes (contracts/ondemand.md section 6):
 *   GET  /api/od/partners                    the partners (sample data)
 *   GET  /api/od/partner/:partnerId/stream   a partner's live stream (for the later partner app)
 *   POST /api/od/dev/jobs/:id/late           {minutes?: 15} demo trigger: the partner runs late (dev tools on only)
 *   POST /api/od/dev/jobs/:id/partner-cancel demo trigger: the assigned partner cancels (dev tools on only)
 *
 * Later, with the partner app and the desk actions (not in this prototype), these
 * answer 501 not_built: POST /api/od/offers/:offerId/answer,
 * POST /api/od/partner/:partnerId/online|location, POST /api/od/desk/jobs/:id/assign|redispatch
 */

const config = require('../config');
const { partners } = require('../data/partners.json');
const dispatch = require('./dispatch');

/** Before W1 is merged there is no ./jobs: answer 501 for W1 rather than a 500. */
async function withJobs(ctx, fn) {
  try {
    return ctx.reply(await fn());
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && /['"]\.\/jobs['"]/.test(err.message)) return ctx.notBuilt('W1');
    throw err;
  }
}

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
  const late = ctx.match('POST', '/api/od/dev/jobs/:id/late');
  const cancel = late ? null : ctx.match('POST', '/api/od/dev/jobs/:id/partner-cancel');
  if (late || cancel) {
    if (!config.odDevTools) return ctx.send(404, { error: 'Not found' }), true;
    ctx.limit('desk');
    if (late) {
      const body = await ctx.body();
      const minutes = Number(body && body.minutes);
      await withJobs(ctx, () => dispatch.delay(late.id, Number.isFinite(minutes) && minutes > 0 ? minutes : 15));
    } else {
      await withJobs(ctx, () => dispatch.partnerCancel(cancel.id));
    }
    return true;
  }
  if (ctx.pathname.startsWith('/api/od/offers/') || ctx.pathname.startsWith('/api/od/partner/') || /^\/api\/od\/desk\/jobs\/[^/]+\/(assign|redispatch)$/.test(ctx.pathname)) {
    return ctx.notBuilt('W2'), true;
  }
  return false;
}

module.exports = { handle };
