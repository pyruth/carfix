'use strict';

/**
 * The replay set's routes (contracts/ondemand.md section 12; the work is in replay.js).
 * Desk staff only.
 *
 *   GET    /api/od/desk/replay                 { ok, set, runs }  (runs: the newest 10)
 *   POST   /api/od/desk/replay/set             { opId, callIds:[...] } -> { ok, set }   (samples: true saves every sample call, dev tools on)
 *   DELETE /api/od/desk/replay/set/:callId     -> { ok, set }
 *   POST   /api/od/desk/replay/run             { opId } -> { ok, run }
 */

const replay = require('./replay');

const byOf = (who) => (who && (who.displayName || who.name || who.email)) || 'Desk';

async function desk(ctx) {
  ctx.limit('desk');
  return ctx.staff('desk');
}

async function handle(ctx) {
  if (!ctx.pathname.startsWith('/api/od/desk/replay')) return false;
  let m;

  if (ctx.match('GET', '/api/od/desk/replay')) {
    await desk(ctx);
    return ctx.send(200, { ok: true, set: replay.list(), runs: replay.runs({ limit: 10 }) }), true;
  }

  if (ctx.match('POST', '/api/od/desk/replay/set')) {
    const who = await desk(ctx);
    const body = await ctx.body();
    return ctx.reply(replay.add({ opId: body.opId, callIds: body.callIds, samples: body.samples === true, by: byOf(who) })), true;
  }

  if ((m = ctx.match('DELETE', '/api/od/desk/replay/set/:callId'))) {
    await desk(ctx);
    return ctx.reply(replay.remove(m.callId)), true;
  }

  if (ctx.match('POST', '/api/od/desk/replay/run')) {
    const who = await desk(ctx);
    const body = await ctx.body();
    return ctx.reply(await replay.run({ opId: body.opId, by: byOf(who) })), true;
  }

  return false;
}

module.exports = { handle };
