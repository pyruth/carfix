'use strict';

/**
 * A fake Supabase on a local port, for tests: PostgREST under /rest/v1 and
 * Auth under /auth/v1, holding everything in memory. It checks the keys the
 * way the real one does (the secret key for tables and admin calls, the
 * publishable key plus a Bearer access token for a user), and can be told to
 * fail the next few writes.
 */

const http = require('node:http');
const crypto = require('node:crypto');

const SECRET = 'sb_secret_test_0123456789';
const PUBLISHABLE = 'sb_publishable_test_0123456789';
const KEYS = { customers: 'id', sessions: 'token_hash', bookings: 'id', calls: 'id', not_serviceable: 'id', staff: 'email', settings: 'key', area_aliases: 'key' };

function fakeJwt(sub, email, expSec) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub, email, exp: expSec, role: 'authenticated' })}.${crypto.randomBytes(8).toString('base64url')}`;
}

function createFakeSupabase() {
  const tables = Object.fromEntries(Object.keys(KEYS).map((t) => [t, []]));
  const users = new Map(); // email -> { id, email, password, email_confirmed_at, user_metadata }
  const tokens = new Map(); // access token -> { email, exp (sec) }
  const refreshTokens = new Map(); // refresh token -> email
  const writes = []; // { table, rows } in the order they arrived
  const calls = { user: 0, password: 0 };
  let failWrites = []; // statuses for the next writes
  let nextIdentity = 1;
  let delayReadsMs = 0;

  const json = (res, status, body) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(text);
  };

  function issue(email, expiresIn = 3600) {
    const user = users.get(email);
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    const access = fakeJwt(user.id, email, exp);
    const refresh = crypto.randomBytes(16).toString('hex');
    tokens.set(access, { email, exp });
    refreshTokens.set(refresh, email);
    return { access_token: access, token_type: 'bearer', expires_in: expiresIn, expires_at: exp, refresh_token: refresh, user: publicUser(user) };
  }
  const publicUser = (u) => ({ id: u.id, email: u.email, email_confirmed_at: u.email_confirmed_at, user_metadata: u.user_metadata || {} });

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    const apikey = req.headers.apikey;
    const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');

    /* ---------- PostgREST ---------- */
    let m = /^\/rest\/v1\/(\w+)$/.exec(url.pathname);
    if (m) {
      if (apikey !== SECRET) return json(res, 401, { message: 'Invalid API key' });
      const table = m[1];
      if (!tables[table]) return json(res, 404, { code: '42P01', message: `relation "${table}" does not exist` });
      if (req.method === 'GET') {
        if (delayReadsMs) await new Promise((r) => setTimeout(r, delayReadsMs));
        let rows = [...tables[table]];
        for (const [k, v] of url.searchParams) {
          if (['select', 'order', 'limit', 'offset'].includes(k)) continue;
          const eq = /^eq\.(.*)$/.exec(v);
          if (eq) rows = rows.filter((r) => String(r[k]) === eq[1]);
        }
        const order = (url.searchParams.get('order') || '').split('.')[0];
        if (order) rows.sort((a, b) => (String(a[order]) < String(b[order]) ? -1 : String(a[order]) > String(b[order]) ? 1 : 0));
        const offset = Number(url.searchParams.get('offset') || 0);
        const limit = Number(url.searchParams.get('limit') || 1000);
        return json(res, 200, rows.slice(offset, offset + limit));
      }
      if (req.method === 'POST') {
        if (failWrites.length) return json(res, failWrites.shift(), { message: 'injected failure' });
        const rows = Array.isArray(body) ? body : [body];
        const merge = String(req.headers.prefer || '').includes('resolution=merge-duplicates');
        const key = url.searchParams.get('on_conflict') || KEYS[table];
        // Foreign keys, as in the real schema: a session or booking needs its customer first.
        for (const r of rows) {
          if (['sessions', 'bookings', 'calls'].includes(table) && r.customer_id && !tables.customers.some((c) => c.id === r.customer_id)) {
            return json(res, 409, { code: '23503', message: `insert on ${table} violates foreign key (customer ${r.customer_id})` });
          }
        }
        for (const r of rows) {
          if (table === 'not_serviceable') {
            tables[table].push({ id: nextIdentity++, ...r });
            continue;
          }
          const i = tables[table].findIndex((x) => x[key] === r[key]);
          if (i >= 0 && !merge) return json(res, 409, { code: '23505', message: 'duplicate key' });
          if (i >= 0) tables[table][i] = { ...tables[table][i], ...r };
          else tables[table].push({ ...r });
        }
        writes.push({ table, rows });
        return json(res, 201);
      }
      return json(res, 405, { message: 'method' });
    }

    /* ---------- Auth ---------- */
    if (url.pathname === '/auth/v1/token' && req.method === 'POST') {
      if (apikey !== PUBLISHABLE && apikey !== SECRET) return json(res, 401, { message: 'Invalid API key' });
      const grant = url.searchParams.get('grant_type');
      if (grant === 'password') {
        calls.password += 1;
        const u = users.get(String(body.email || '').toLowerCase());
        if (!u || u.password !== body.password) return json(res, 400, { code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
        if (!u.email_confirmed_at) return json(res, 400, { code: 400, error_code: 'email_not_confirmed', msg: 'Email not confirmed' });
        return json(res, 200, issue(u.email, u.expiresIn || 3600));
      }
      if (grant === 'refresh_token') {
        const email = refreshTokens.get(body.refresh_token);
        if (!email) return json(res, 400, { code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
        refreshTokens.delete(body.refresh_token);
        return json(res, 200, issue(email));
      }
      return json(res, 400, { msg: 'unsupported grant' });
    }
    if (url.pathname === '/auth/v1/user' && req.method === 'GET') {
      calls.user += 1;
      const t = tokens.get(bearer);
      if (!t || t.exp * 1000 <= Date.now()) return json(res, 401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' });
      return json(res, 200, publicUser(users.get(t.email)));
    }
    if (url.pathname === '/auth/v1/logout' && req.method === 'POST') {
      tokens.delete(bearer);
      return json(res, 204);
    }
    m = /^\/auth\/v1\/admin\/users(?:\/([\w-]+))?$/.exec(url.pathname);
    if (m) {
      if (apikey !== SECRET) return json(res, 401, { message: 'This endpoint requires a valid service role key' });
      if (req.method === 'POST' && !m[1]) {
        const email = String(body.email || '').toLowerCase();
        if (users.has(email)) return json(res, 422, { code: 422, error_code: 'email_exists', msg: 'A user with this email address has already been registered' });
        const u = { id: crypto.randomUUID(), email, password: body.password, email_confirmed_at: body.email_confirm ? new Date().toISOString() : null, user_metadata: body.user_metadata || {} };
        users.set(email, u);
        return json(res, 200, publicUser(u));
      }
      if (req.method === 'GET' && !m[1]) {
        const page = Number(url.searchParams.get('page') || 1);
        const per = Number(url.searchParams.get('per_page') || 50);
        return json(res, 200, { aud: 'authenticated', users: [...users.values()].slice((page - 1) * per, page * per).map(publicUser) });
      }
      if (req.method === 'PUT' && m[1]) {
        const u = [...users.values()].find((x) => x.id === m[1]);
        if (!u) return json(res, 404, { msg: 'User not found' });
        if (body.password) u.password = body.password;
        if (body.email_confirm) u.email_confirmed_at = u.email_confirmed_at || new Date().toISOString();
        return json(res, 200, publicUser(u));
      }
    }
    return json(res, 404, { message: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => json(res, 500, { message: err.message }));
  });

  return {
    SECRET,
    PUBLISHABLE,
    tables,
    users,
    writes,
    calls,
    url: null,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      this.url = `http://127.0.0.1:${server.address().port}`;
      return this.url;
    },
    close: () => new Promise((r) => server.close(r)),
    /** The next `n` writes fail with `status`. */
    failNextWrites(n, status = 503) {
      failWrites = Array(n).fill(status);
    },
    delayReads(ms) {
      delayReadsMs = ms;
    },
    addUser(email, password, { confirmed = true, expiresIn } = {}) {
      users.set(email, { id: crypto.randomUUID(), email, password, email_confirmed_at: confirmed ? new Date().toISOString() : null, expiresIn });
    },
    addStaff(email, role, mechanicId = null, { active = true, displayName = null } = {}) {
      tables.staff.push({ email, role, mechanic_id: mechanicId, display_name: displayName, active, created_at: new Date().toISOString() });
    },
    /** An access token for `email` that runs out in `expiresIn` seconds. */
    tokenFor: (email, expiresIn = 3600) => issue(email, expiresIn).access_token,
    expireToken(token) {
      const t = tokens.get(token);
      if (t) t.exp = Math.floor(Date.now() / 1000) - 1;
    },
  };
}

module.exports = { createFakeSupabase, SECRET, PUBLISHABLE };
