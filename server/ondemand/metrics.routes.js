'use strict';

/**
 * W6 owns this file (docs/ondemand/PLAN.md). Today: a stub. Desk staff only.
 *
 * Routes (contracts/ondemand.md sections 6 and 10):
 *   GET  /api/od/desk/jobs?state=            every on-demand job (today: the fixtures)
 *   GET  /api/od/desk/stream?staff_token=    every on-demand event, live
 *   GET  /api/od/desk/voice?range=           the voice numbers
 *   GET  /api/od/desk/calls, /calls/:callId  call summaries, worst first, with lessons
 *   POST /api/od/desk/calls/:callId/lessons, /desk/lessons/:lessonId/fixed
 *   GET  /api/od/desk/learning/missed, /learning/export
 *
 * Later (not in this prototype): GET /api/od/desk/metrics, the business numbers.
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
