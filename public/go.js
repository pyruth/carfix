/*
  CarFix on demand: the customer's page. A QR sticker in the car opens
  /go/<code>; without a code (/go) the call asks for the car.
  W4 owns this file (docs/ondemand/PLAN.md). Today: a stub that reads the QR
  code and shows the car, to prove the wiring.

  ?fixture=<name> opens a sample job (GET /api/od/fixtures/<name>).
*/

const $ = (id) => document.getElementById(id);
const code = (location.pathname.match(/^\/go\/([A-Za-z0-9-]{1,32})$/) || [])[1] || '';

async function getJson(path) {
  const res = await fetch(path, { headers: { accept: 'application/json' }, cache: 'no-store' });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message || json.error || `HTTP ${res.status}`);
  return json;
}

async function boot() {
  const fixture = new URLSearchParams(location.search).get('fixture');
  try {
    if (fixture) {
      const { job } = await getJson(`/api/od/fixtures/${encodeURIComponent(fixture)}`);
      $('status').textContent = `Sample job ${job.ref}: ${job.service}, ${job.state}.`;
      return;
    }
    if (!code) {
      $('status').textContent = 'No QR code: the call will ask which car.';
      return;
    }
    const q = await getJson(`/api/od/q/${encodeURIComponent(code)}`);
    $('status').textContent = `Your ${q.car.name}, ${q.car.year}. The full page comes in workstream W4.`;
  } catch (err) {
    $('status').textContent = `Could not load: ${err.message}`;
  }
}

boot();
