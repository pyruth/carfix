'use strict';

/**
 * Every /api/od/* request comes here (one line in server/index.js). Each
 * workstream owns one route module and edits only that file:
 *
 *   jobs.routes.js      W1  the job, quotes, payment, OTP, extras, partner job steps, desk refund/resolve
 *   dispatch.routes.js  W2  partners, offers and answers, desk assign/redispatch
 *   metrics.routes.js   W6  the desk's job list, live stream and numbers
 *
 * A module exports handle(ctx) and returns true when it answered. ctx:
 *
 *   ctx.method, ctx.pathname, ctx.url, ctx.req, ctx.res
 *   ctx.query(name)              a query string value ('' when missing)
 *   ctx.match(method, pattern)   '/api/od/jobs/:id/pay' -> { id } or null
 *   await ctx.body()             the JSON body (16 KB at most)
 *   ctx.send(status, body)       a JSON reply
 *   ctx.reply(result)            a command's result: { ok: false, error } becomes the
 *                                status for that error (contracts/ondemand.md section 6)
 *   ctx.limit(group)             the per-IP rate limit (server/limits.js groups)
 *   await ctx.staff(need)        staff sign-in check: 'desk' | 'any' | { mechanicId }
 *   ctx.stream(role, id)         open a live stream (events.subscribe)
 *   ctx.notBuilt(workstream)     501 until that workstream is merged
 *
 * Also here (W0): POST /api/od/dev/replay plays fixtures as live job.updated
 * events, so the screens can be built before the backend exists.
 */

const config = require('../config');
const events = require('./events');
const fixtures = require('./fixtures');

const MODULES = [require('./jobs.routes'), require('./dispatch.routes'), require('./replay.routes'), require('./metrics.routes')];

// Typed failures (contracts/app-commands.md) and the HTTP status each gets.
const STATUS_OF = { stale_version: 409, not_allowed: 409, invalid: 400, not_found: 404, unavailable: 503 };

function matcher(pathname) {
  const parts = pathname.split('/');
  return (pattern) => {
    const want = pattern.split('/');
    if (want.length !== parts.length) return null;
    const params = {};
    for (let i = 0; i < want.length; i++) {
      if (want[i].startsWith(':')) {
        if (!parts[i]) return null;
        try {
          params[want[i].slice(1)] = decodeURIComponent(parts[i]);
        } catch {
          return null;
        }
      } else if (want[i] !== parts[i]) return null;
    }
    return params;
  };
}

function makeCtx(req, res, deps) {
  const { url, pathname } = deps;
  const matchPath = matcher(pathname);
  return {
    req,
    res,
    url,
    pathname,
    method: req.method,
    query: (name) => url.searchParams.get(name) || '',
    match: (method, pattern) => (req.method === method ? matchPath(pattern) : null),
    body: () => deps.readJson(req),
    send: (status, body) => deps.sendJson(res, status, body),
    reply(result) {
      if (result && result.ok === false) return deps.sendJson(res, STATUS_OF[result.error] || 409, result);
      return deps.sendJson(res, 200, result);
    },
    limit: (group) => deps.limit(group),
    staff: (need) => deps.needStaff(need),
    stream: (role, id = null) => events.subscribe(req, res, { role, id, headers: deps.headers }),
    notBuilt: (workstream) => deps.sendJson(res, 501, { ok: false, error: 'not_built', workstream, message: `Built in workstream ${workstream} (docs/ondemand/PLAN.md).` }),
  };
}

/* ---------- W0 dev tool: replay fixtures as live events ---------- */

const replays = new Map();

function replay(ctx, body) {
  const names = Array.isArray(body.fixtures) && body.fixtures.length ? body.fixtures.map(String).slice(0, 30) : ['draft', 'quoted', 'paid', 'dispatching', 'assigned-ringing', 'assigned', 'en_route', 'arrived', 'started', 'completed'];
  const jobId = String(body.jobId || 'fx-replay').slice(0, 64);
  const everyMs = Math.min(Math.max(Number(body.everyMs) || 1500, 200), 20_000);
  const jobs = names.map((n) => fixtures.get(n));
  if (jobs.some((j) => !j)) return ctx.reply({ ok: false, error: 'not_found', what: 'fixture', known: fixtures.names() });
  clearInterval(replays.get(jobId));
  let i = 0;
  const step = () => {
    const job = { ...jobs[i], id: jobId, version: i + 1 };
    events.publish({ type: 'job.updated', jobId, partnerIds: job.partner ? [job.partner.id] : [], data: { job } });
    i += 1;
    if (i >= jobs.length) clearInterval(replays.get(jobId));
  };
  step();
  if (jobs.length > 1) replays.set(jobId, setInterval(step, everyMs).unref());
  return ctx.send(200, { ok: true, jobId, fixtures: names, everyMs, stream: `/api/od/jobs/${encodeURIComponent(jobId)}/stream` });
}

/** deps: { url, pathname, readJson, sendJson, limit(group), needStaff(need), headers } from server/index.js. */
async function handle(req, res, deps) {
  const ctx = makeCtx(req, res, deps);
  if (ctx.match('POST', '/api/od/dev/replay')) {
    if (!config.odDevTools) return ctx.send(404, { error: 'Not found' });
    ctx.limit('desk');
    return replay(ctx, await ctx.body());
  }
  for (const mod of MODULES) if (await mod.handle(ctx)) return;
  return ctx.send(404, { error: 'Not found' });
}

/* ---------- W7: the parts that run by themselves (contract section 11) ---------- */

let started = false;
/**
 * Called once from server/index.js start(): dispatch starts on "paid", the
 * simulated partners move, and CarFix rings at worry moments. A part whose
 * file isn't there yet is skipped.
 */
function startServices() {
  if (started) return;
  started = true;
  const fs = require('node:fs');
  const path = require('node:path');
  const has = (name) => fs.existsSync(path.join(__dirname, `${name}.js`));
  if (has('dispatch')) require('./dispatch').attach();
  if (has('fleet-sim')) require('./fleet-sim').startSim();
  if (has('ring')) require('./ring').attach();
}

module.exports = { handle, STATUS_OF, matcher, startServices };
