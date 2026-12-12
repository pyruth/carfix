'use strict';

/**
 * A small Supabase client over plain fetch (no @supabase/supabase-js): the
 * database through PostgREST, and Auth for the staff sign-in.
 *
 * Keys (https://supabase.com/docs/guides/api/api-keys):
 *   The secret key (sb_secret_...) reads and writes every table. It is sent on
 *   the `apikey` header only: "Send publishable and secret keys on the apikey
 *   header, not on Authorization: Bearer" (they are not JWTs). It never leaves
 *   this server. RLS is on with no policies, so nothing else can read the tables.
 *   The publishable key is used for Auth calls made on a staff member's behalf
 *   (the password grant and "who is this token"), with their access token on
 *   `Authorization: Bearer`.
 *
 * PostgREST (https://supabase.com/docs/guides/api, https://docs.postgrest.org/en/stable/references/api/tables_views.html):
 *   GET  /rest/v1/<table>?select=*&order=<col>&limit=&offset=     read, a page at a time
 *   POST /rest/v1/<table>?on_conflict=<col>                         insert; with
 *        Prefer: resolution=merge-duplicates   an upsert (insert or update by that column)
 *        Prefer: return=minimal                nothing sent back
 *   A JSON array in the body writes many rows in one request (all with the same keys).
 *
 * Auth (https://supabase.com/docs/reference/javascript/auth-signinwithpassword,
 *       https://github.com/supabase/auth/blob/master/openapi.yaml):
 *   POST /auth/v1/token?grant_type=password {email, password}
 *        -> {access_token, token_type, expires_in, expires_at, refresh_token, user}
 *   POST /auth/v1/token?grant_type=refresh_token {refresh_token}   same shape
 *   GET  /auth/v1/user  (Authorization: Bearer <access_token>)     -> the user, or 401
 *   POST /auth/v1/logout (Authorization: Bearer <access_token>)
 *   Admin, with the secret key (https://supabase.com/docs/reference/javascript/auth-admin-createuser):
 *   POST /auth/v1/admin/users {email, password, email_confirm: true, user_metadata} -> the user
 *   GET  /auth/v1/admin/users?page=&per_page=                     -> {users: [...]}
 *   PUT  /auth/v1/admin/users/<id> {password?, email_confirm?}     -> the user
 */

class SupabaseError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
  /** Worth trying again later: the network, a timeout, rate limits, the server. */
  get retryable() {
    return !this.status || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

function createClient({ url, secretKey, publishableKey, timeoutMs = 10000, fetchImpl = globalThis.fetch } = {}) {
  if (!url) throw new Error('Supabase URL is missing');
  const base = url.replace(/\/+$/, '');

  async function request(method, path, { key, bearer, body, prefer, query } = {}) {
    const qs = query ? `?${new URLSearchParams(query)}` : '';
    const headers = { apikey: key, accept: 'application/json' };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (prefer) headers.prefer = prefer;
    let res;
    try {
      res = await fetchImpl(base + path + qs, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new SupabaseError(0, `cannot reach Supabase (${err.name === 'TimeoutError' ? 'timed out' : err.message})`);
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    if (!res.ok) {
      // Error bodies: PostgREST {code, message, details, hint}; Auth {error_code, msg} or {error, error_description}.
      const why = (data && (data.message || data.msg || data.error_description || data.error)) || res.statusText || 'error';
      throw new SupabaseError(res.status, `${res.status} ${String(why).slice(0, 200)}`, data);
    }
    return data;
  }

  const rest = (method, table, opts = {}) => request(method, `/rest/v1/${table}`, { key: secretKey, ...opts });

  return {
    /** Every row of a table, read in pages so a large table never times out. */
    async selectAll(table, { order, pageSize = 1000 } = {}) {
      const out = [];
      for (let offset = 0; ; offset += pageSize) {
        const page = await rest('GET', table, { query: { select: '*', order: `${order}.asc`, limit: String(pageSize), offset: String(offset) } });
        out.push(...(page || []));
        if (!page || page.length < pageSize) return out;
      }
    },
    /** Rows matching `column = value`. */
    select(table, column, value) {
      return rest('GET', table, { query: { select: '*', [column]: `eq.${value}` } });
    },
    /** Insert or update by `onConflict` (the primary key). */
    upsert(table, rows, onConflict) {
      return rest('POST', table, { body: rows, query: { on_conflict: onConflict }, prefer: 'resolution=merge-duplicates,return=minimal' });
    },
    insert(table, rows) {
      return rest('POST', table, { body: rows, prefer: 'return=minimal' });
    },

    auth: {
      password: (email, password) => request('POST', '/auth/v1/token', { key: publishableKey, query: { grant_type: 'password' }, body: { email, password } }),
      refresh: (refreshToken) => request('POST', '/auth/v1/token', { key: publishableKey, query: { grant_type: 'refresh_token' }, body: { refresh_token: refreshToken } }),
      user: (accessToken) => request('GET', '/auth/v1/user', { key: publishableKey, bearer: accessToken }),
      logout: (accessToken) => request('POST', '/auth/v1/logout', { key: publishableKey, bearer: accessToken }),
      admin: {
        createUser: (attrs) => request('POST', '/auth/v1/admin/users', { key: secretKey, body: attrs }),
        listUsers: (page = 1, perPage = 200) => request('GET', '/auth/v1/admin/users', { key: secretKey, query: { page: String(page), per_page: String(perPage) } }),
        updateUser: (id, attrs) => request('PUT', `/auth/v1/admin/users/${encodeURIComponent(id)}`, { key: secretKey, body: attrs }),
      },
    },
  };
}

module.exports = { createClient, SupabaseError };
