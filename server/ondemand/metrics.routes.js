'use strict';

/**
 * W6 owns this file (docs/ondemand/PLAN.md). Every route here is for desk staff only.
 *
 * Routes (contracts/ondemand.md sections 6 and 10; the work is in learning.js):
 *   GET  /api/od/desk/jobs?state=                      every on-demand job, newest first
 *                                                      (jobs.js once W1 is merged, the fixtures until then)
 *   GET  /api/od/desk/stream?staff_token=              every on-demand event, live
 *   GET  /api/od/desk/voice?range=today|week|all       the voice numbers, overall and per language
 *   GET  /api/od/desk/overview?range=today|week|all    the Voice AI page: booking rate, cost, delay, by
 *                                                      service / language / prompt version, fix next, replay
 *   GET  /api/od/desk/calls?sort=worst|newest&range=&lang=&outcome=&limit=
 *                                                      call summaries with points and reasons, no transcript
 *   GET  /api/od/desk/calls/:callId                    one call: summary, transcript, points, lessons
 *   POST /api/od/desk/calls/:callId/lessons {opId, text, tag}   write a lesson (a call.lesson event)
 *   POST /api/od/desk/lessons/:lessonId/fixed {opId}   mark it fixed (another call.lesson event)
 *   GET  /api/od/desk/lessons?state=open|fixed         every lesson (added for the page: not in section 6)
 *   GET  /api/od/desk/learning/missed?range=           the words the agent missed, grouped
 *   GET  /api/od/desk/learning/export?format=md|json&range=   the archive as one file
 *
 * Later (not in this prototype): GET /api/od/desk/metrics, the business numbers.
 */

const learning = require('./learning');

const rangeOf = (ctx, fallback) => (learning.RANGES.includes(ctx.query('range')) ? ctx.query('range') : fallback);
const byOf = (who) => (who && (who.displayName || who.name || who.email)) || 'Desk';
const limitOf = (ctx, fallback, max) => Math.min(Math.max(Number(ctx.query('limit')) || fallback, 1), max);

/** Desk staff, under the desk rate limit. Throws 401/403 before anything else runs. */
async function desk(ctx) {
  ctx.limit('desk');
  return ctx.staff('desk');
}

async function handle(ctx) {
  if (!ctx.pathname.startsWith('/api/od/desk/')) return false;
  let m;

  if (ctx.match('GET', '/api/od/desk/jobs')) {
    await desk(ctx);
    const { jobs, source } = learning.deskJobs({ state: ctx.query('state') });
    return ctx.send(200, { ok: true, jobs, source }), true;
  }

  if (ctx.match('GET', '/api/od/desk/stream')) {
    await desk(ctx);
    return ctx.stream('desk'), true;
  }

  if (ctx.match('GET', '/api/od/desk/voice')) {
    await desk(ctx);
    return ctx.send(200, { ok: true, ...learning.numbers({ range: rangeOf(ctx, 'week') }) }), true;
  }

  if (ctx.match('GET', '/api/od/desk/overview')) {
    await desk(ctx);
    const out = learning.overview({ range: rangeOf(ctx, 'week') });
    out.replay = await Promise.resolve(out.replay).catch(() => null);
    return ctx.send(200, { ok: true, ...out }), true;
  }

  if (ctx.match('GET', '/api/od/desk/calls')) {
    await desk(ctx);
    const sort = ctx.query('sort') === 'newest' ? 'newest' : 'worst';
    const lang = learning.LANGS.includes(ctx.query('lang')) ? ctx.query('lang') : '';
    const { calls, sample } = learning.list({ sort, range: rangeOf(ctx, 'week'), lang, outcome: ctx.query('outcome').slice(0, 40), limit: limitOf(ctx, 100, 500) });
    return ctx.send(200, { ok: true, sort, calls, sample }), true;
  }

  if ((m = ctx.match('GET', '/api/od/desk/calls/:callId'))) {
    await desk(ctx);
    const found = learning.call(m.callId);
    if (!found) return ctx.reply({ ok: false, error: 'not_found', what: 'call' }), true;
    return ctx.send(200, { ok: true, ...found }), true;
  }

  if ((m = ctx.match('POST', '/api/od/desk/calls/:callId/lessons'))) {
    const who = await desk(ctx);
    const body = await ctx.body();
    return ctx.reply(learning.addLesson({ opId: body.opId, callId: m.callId, text: body.text, tag: body.tag || undefined, by: byOf(who) })), true;
  }

  if ((m = ctx.match('POST', '/api/od/desk/lessons/:lessonId/fixed'))) {
    const who = await desk(ctx);
    const body = await ctx.body();
    return ctx.reply(learning.markFixed({ opId: body.opId, lessonId: m.lessonId, by: byOf(who) })), true;
  }

  if (ctx.match('GET', '/api/od/desk/lessons')) {
    await desk(ctx);
    const state = ['open', 'fixed'].includes(ctx.query('state')) ? ctx.query('state') : '';
    return ctx.send(200, { ok: true, lessons: learning.lessons({ state }), tags: learning.TAGS }), true;
  }

  if (ctx.match('GET', '/api/od/desk/learning/missed')) {
    await desk(ctx);
    return ctx.send(200, { ok: true, range: rangeOf(ctx, 'week'), missed: learning.missed({ range: rangeOf(ctx, 'week') }) }), true;
  }

  if (ctx.match('GET', '/api/od/desk/learning/export')) {
    await desk(ctx);
    const format = ctx.query('format') === 'json' ? 'json' : 'md';
    const out = learning.exportArchive({ format, range: rangeOf(ctx, 'all') });
    if (format === 'json') {
      ctx.res.setHeader('content-disposition', `attachment; filename="${out.filename}"`);
      return ctx.send(200, { ok: true, ...out.body }), true;
    }
    const text = out.body;
    ctx.res.writeHead(200, {
      'content-type': 'text/markdown; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'content-disposition': `attachment; filename="${out.filename}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    ctx.res.end(text);
    return true;
  }

  if (ctx.match('GET', '/api/od/desk/metrics')) {
    await ctx.staff('desk');
    return ctx.notBuilt('W6'), true;
  }

  return false;
}

module.exports = { handle };
