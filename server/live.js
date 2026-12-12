'use strict';

/**
 * Live updates for the three screens, over server-sent events (a plain HTTP
 * response that stays open). The server only says "this changed"; each
 * screen then fetches what it is allowed to see. If the stream drops, the
 * browser reconnects by itself, and the screens also refresh every few
 * seconds as a fallback.
 *
 *   desk      every change
 *   mechanic  changes to their own jobs
 *   customer  changes to their own bookings and calls, and reminder rings, and
 *             "slots" (a window was held, freed or booked; no personal data) so an
 *             open calendar looks again
 */

// Events with no personal data that every customer screen gets.
const FOR_EVERY_CUSTOMER = ['slots', 'settings'];

const MAX_CLIENTS = 500;
const clients = new Set();

function matches(client, event) {
  if (client.role === 'desk') return true;
  if (client.role === 'mechanic') return (event.mechanicIds || []).includes(client.id);
  if (client.role === 'customer') return event.customerId === client.id || (FOR_EVERY_CUSTOMER.includes(event.type) && !event.customerId);
  return false;
}

/** Keep `res` open and send it the events this viewer may see. */
function subscribe(req, res, { role, id = null, headers = {} }) {
  if (clients.size >= MAX_CLIENTS) {
    res.writeHead(503, { ...headers, 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Too many live connections');
  }
  res.writeHead(200, {
    ...headers,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no', // no proxy buffering, so events arrive at once
  });
  res.write('retry: 3000\n\n');
  const client = { res, role, id };
  clients.add(client);
  const drop = () => clients.delete(client);
  req.on('close', drop);
  res.on('error', drop);
}

function publish(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const c of clients) if (matches(c, event)) c.res.write(data);
}

/** Is this customer's app open right now (so a reminder can ring it)? */
const isOnline = (customerId) => [...clients].some((c) => c.role === 'customer' && c.id === customerId);

// A comment line every 25 s keeps proxies from closing a quiet stream.
setInterval(() => {
  for (const c of clients) c.res.write(': ping\n\n');
}, 25 * 1000).unref();

module.exports = { subscribe, publish, isOnline };
