'use strict';

/**
 * W6 owns this file (docs/ondemand/PLAN.md). Today: a stub. Desk staff only.
 *
 * Routes (contracts/ondemand.md section 6):
 *   GET  /api/od/desk/jobs?state=            every on-demand job (today: the fixtures)
 *   GET  /api/od/desk/stream?staff_token=    every on-demand event, live
 *   GET  /api/od/desk/metrics?range=today|week
 */

const fixtures = require('./fixtures');

async function handle(ctx) {
  if (ctx.match('GET', '/api/od/desk/jobs')) {
    ctx.limit('desk');
    await ctx.staff('desk');
    const state = ctx.query('state');
    const jobs = fixtures.all().filter((j) => !state || j.state === state);
    return ctx.send(200, { ok: true, jobs, source: 'fixtures' }), true;
  }
  if (ctx.match('GET', '/api/od/desk/stream')) {
    ctx.limit('desk');
    await ctx.staff('desk');
    return ctx.stream('desk'), true;
  }
  if (ctx.match('GET', '/api/od/desk/metrics')) {
    await ctx.staff('desk');
    return ctx.notBuilt('W6'), true;
  }
  return false;
}

module.exports = { handle };
