/*
  The staff sign-in, shared by the service desk and the mechanic app.

  POST /api/staff/login with an email and password gives a token; it is kept
  in sessionStorage (this tab only, gone when the tab closes) and sent as
  x-staff-token, or ?staff_token= for live updates (EventSource cannot send
  headers). With Supabase the token lasts about an hour; it is renewed a few
  minutes before it runs out.
*/

const KEY = 'carfix-staff';

function read() {
  try {
    const s = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    return s && typeof s.token === 'string' ? s : null;
  } catch {
    return null;
  }
}

function write(s) {
  try {
    if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* private window: this page only */
  }
}

let current = read();
let refreshTimer = null;

/** { token, role, mechanicId, displayName, email, expiresAt, refreshToken } or null. */
export const staffSession = () => current;

export const staffHeaders = () => (current ? { 'x-staff-token': current.token } : {});

export const staffQuery = () => (current ? `staff_token=${encodeURIComponent(current.token)}` : '');

async function postJson(path, body, headers = {}) {
  let res;
  try {
    res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body || {}), cache: 'no-store' });
  } catch {
    throw Object.assign(new Error("Can't reach CarFix. Check the connection and try again."), { offline: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Something went wrong (${res.status}).`), { status: res.status, code: data.code });
  return data;
}

function keep(session, onExpired) {
  current = session;
  write(session);
  schedule(onExpired);
}

/** Renew the token a few minutes before it runs out (Supabase sign-ins only). */
function schedule(onExpired) {
  clearTimeout(refreshTimer);
  if (!current || !current.refreshToken || !current.expiresAt) return;
  const wait = Math.max(5_000, current.expiresAt - Date.now() - 5 * 60_000);
  refreshTimer = setTimeout(async () => {
    try {
      keep(await postJson('/api/staff/refresh', { refreshToken: current.refreshToken }), onExpired);
    } catch (err) {
      if (err.offline || err.status >= 500 || err.status === 429) {
        refreshTimer = setTimeout(() => schedule(onExpired), 30_000);
        return;
      }
      forget();
      if (onExpired) onExpired();
    }
  }, Math.min(wait, 2 ** 31 - 1));
}

/** Sign in; throws with a message to show. */
export async function staffSignIn(email, password, onExpired) {
  const session = await postJson('/api/staff/login', { email, password });
  keep(session, onExpired);
  return session;
}

/** Start renewing a token saved earlier in this tab. */
export function staffResume(onExpired) {
  schedule(onExpired);
}

/** Drop the token here (after a 401). */
export function forget() {
  clearTimeout(refreshTimer);
  current = null;
  write(null);
}

export async function staffSignOut() {
  const headers = staffHeaders();
  forget();
  await postJson('/api/staff/logout', {}, headers).catch(() => {});
}
