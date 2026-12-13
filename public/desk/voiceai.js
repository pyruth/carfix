/*
  CarFix service desk: Voice AI (the default page). Shown side by side with the
  customer's phone in the pitch: is the voice agent booking, what does a call
  cost, how long do callers wait, and what should we fix next.

  #voiceai, #voiceai/live              the jobs board (from ondemand.js) and the latest call
  #voiceai/calls, #voiceai/calls/<id>  every call; one call: transcript, cost, delay per turn
  #voiceai/quality                     booking rate by service, language and prompt; fix next; lessons
  #voiceai/replay                      the replay set, rerun it with the current prompt, before/after

  The strip on top (every tab) is GET /api/od/desk/overview?range=. The live
  line is ondemand.js's /api/od/desk/stream: each call.summary updates
  "Latest call" and the numbers.

  The server routes come from other work in progress: every fetch shows
  "Not ready yet" on a 404/501 instead of breaking. ?mock=1 in the address
  answers every fetch from voiceai-mock.js (to check the layout).
*/

import { h, icon, api, state, page, go, card, empty, tabs, chip, btn, label, drawer, toast, timeOf, when, clockText, num, rupees, plural } from './core.js';
import { ensureStream, pill, loadJobs, loadPartners, jobsBody, refresh as jobsRefresh, summaryListeners, lessonsCard, loadLessons, whyBox, transcriptBlock, OUTCOME, LANG, SERVICE } from './ondemand.js';

const COLORS = { green: '#0F7A5A', light: '#9FD0BB', rest: '#D9D2C4', blue: '#5B6FB5', amber: '#C98A1B', plum: '#A0527A', red: '#C8372D' };
const TABS = [
  { id: 'live', text: 'Live' },
  { id: 'calls', text: 'Calls' },
  { id: 'quality', text: 'Quality' },
  { id: 'replay', text: 'Replay' },
];
const RANGES = [
  { id: 'today', text: 'Today' },
  { id: 'week', text: 'Week' },
  { id: 'all', text: 'All' },
];

const view = (state.cache.voiceai ||= {
  tab: 'live',
  range: 'week',
  overview: null, // { data } | { error, notReady }
  overviewAt: 0,
  calls: null, // { data } | { error, notReady }
  latest: null, // a call summary or a calls row
  latestAt: 0, // when it arrived on the live line (0: loaded)
  worst: null,
  lessons: null,
  replay: null,
  running: false,
  openCall: null,
});

/* ---------- small words ---------- */

const ms = (iso) => (iso ? Date.parse(iso) : 0);
const pct = (x) => (x == null || Number.isNaN(x) ? '–' : `${Math.round(x * 100)}%`);
const secs = (v) => (v == null ? '–' : `${(v / 1000).toFixed(1)} s`);
/** AI money: ₹1.84; a sliver shows as under a paisa. */
const ai = (n) => (n == null ? '–' : n > 0 && n < 0.005 ? '<₹0.01' : rupees(n, 2));
const words = (id) => String(id || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
const outcomeText = (k) => (OUTCOME[k] ? OUTCOME[k][0] : words(k) || '—');
const outcomeTone = (k) => (OUTCOME[k] ? OUTCOME[k][1] : 'grey');
const langText = (k) => LANG[k] || (k ? String(k).toUpperCase() : '—');
const serviceText = (k) => SERVICE[k] || (k && k !== 'unknown' ? words(k) : 'No service yet');
const opId = () => (crypto.randomUUID ? crypto.randomUUID() : `op-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const fill = (el, kids) => el && el.replaceChildren(...[kids].flat(Infinity).filter((k) => k != null && k !== false));
const section = (title, right, ...kids) => card('ins-card', h('div', { class: 'ins-card-head' }, label(title), right || null), ...kids);
const closeX = () => h('button', { type: 'button', class: 'ops-x', 'aria-label': 'Close', on: { click: () => drawer.close() } }, icon('x', 20));
const loading = (t) => h('div', { class: 'ins-loading' }, h('span', { class: 'ins-spinner' }), t);
const onPage = () => state.route.page === 'voiceai';

/* ---------- fetching: real server, or the mocks with ?mock=1 ---------- */

const MOCK = new URLSearchParams(location.search).has('mock');
let mockMod = null;

async function get(path, body, method) {
  if (MOCK) {
    mockMod ||= await import('./voiceai-mock.js');
    return mockMod.answer(path, body, method);
  }
  return api(path, body, method);
}

/** { data } or { error, notReady }: a route that isn't on this server yet is "not ready", not an error. */
async function load(path, body, method) {
  try {
    return { data: await get(path, body, method) };
  } catch (err) {
    // A 404 that names what's missing (an unknown call) is a real answer, not a missing route.
    return { error: err.message, status: err.status, reason: err.reason, notReady: [405, 501].includes(err.status) || (err.status === 404 && !err.what) };
  }
}

function problem(res, what, retry) {
  if (res.notReady)
    return card('va-wait', h('span', { class: 'va-wait-ic' }, icon('clock', 20)), h('div', {}, h('b', {}, 'Not ready yet'), h('p', { class: 'muted' }, `${what} come from a server change that isn’t on this server yet.`)));
  return card('va-wait', h('span', { class: 'va-wait-ic red' }, icon('alert', 20)), h('div', {}, h('b', {}, `Couldn’t load ${what.toLowerCase()}`), h('p', { class: 'muted' }, res.status === 404 ? 'Not found on this server.' : res.error)), retry ? btn('Try again', { kind: 'outline', size: 'sm', on: retry }) : null);
}

/* ---------- loading ---------- */

async function loadOverview() {
  view.overviewAt = Date.now();
  view.overview = await load(`/api/od/desk/overview?range=${view.range}`);
  drawStrip();
  if (onPage() && view.tab === 'quality') drawBody();
}

async function loadCalls() {
  view.calls = await load(`/api/od/desk/calls?range=${view.range}&sort=newest&limit=100`);
  const rows = view.calls.data && view.calls.data.calls;
  if (rows && rows.length && !view.latestAt) view.latest = rows[0];
  if (!onPage()) return;
  if (view.tab === 'calls') drawBody();
  if (view.tab === 'live') drawLatest();
}

async function loadWorst() {
  view.worst = await load(`/api/od/desk/calls?range=${view.range}&sort=worst&limit=5`);
  if (onPage() && view.tab === 'quality') drawBody();
}

async function loadLessonsList() {
  try {
    if (MOCK) {
      mockMod ||= await import('./voiceai-mock.js');
      view.lessons = { data: mockMod.answer('/api/od/desk/lessons').lessons };
      state.cache.ondemand.lessonsOnly = view.lessons.data;
    } else view.lessons = { data: await loadLessons() };
  } catch (err) {
    view.lessons = { error: err.message, notReady: [404, 501].includes(err.status) };
  }
  if (onPage() && view.tab === 'quality') drawBody();
}

async function loadReplay() {
  view.replay = await load('/api/od/desk/replay');
  if (onPage() && view.tab === 'replay') drawBody();
}

/* ---------- the live line: a call.summary updates the latest call and the numbers ---------- */

let numbersTimer = null;
summaryListeners.add((summary) => {
  if (!summary || !summary.callId) return;
  view.latest = summary;
  view.latestAt = Date.now();
  if (onPage() && view.tab === 'live') drawLatest(true);
  clearTimeout(numbersTimer);
  numbersTimer = setTimeout(() => {
    if (!onPage()) return;
    loadOverview();
    loadCalls();
    if (view.tab === 'quality') loadWorst();
  }, 400);
});

// With ?mock=1 there is no live line: a made-up call ends every 20 seconds so the page moves.
if (MOCK) {
  setInterval(async () => {
    if (!onPage()) return;
    mockMod ||= await import('./voiceai-mock.js');
    for (const fn of summaryListeners) fn(mockMod.nextSummary());
  }, 20_000);
}

/* ---------- the page ---------- */

function render(main, params) {
  const [tab, id] = params;
  view.tab = TABS.some((t) => t.id === tab) ? tab : 'live';
  if (!MOCK) ensureStream();
  main.replaceChildren(
    h(
      'header',
      { class: 'va-head' },
      h('div', { class: 'va-title' }, h('h1', {}, 'Voice AI'), h('p', {}, 'Is the agent booking, what does a call cost, how long do callers wait.')),
      h('div', { class: 'va-tools', id: 'va-tools' }, toolsKids()),
    ),
    h('div', { id: 'va-strip', class: 'va-strip' }, strip()),
    h('div', { class: 'va-tabs' }, tabs(TABS, view.tab, (t) => go('voiceai', t))),
    h('div', { id: 'va-body', class: 'va-page' }, body()),
  );
  if (!view.overview || Date.now() - view.overviewAt > 15_000) loadOverview();
  if (view.tab === 'live') {
    if (!state.cache.ondemand.jobs) loadJobs();
    loadPartners();
    if (!view.calls) loadCalls();
  } else if (view.tab === 'calls') {
    loadCalls();
    if (id) openCall(id);
  } else if (view.tab === 'quality') {
    loadWorst();
    loadLessonsList();
  } else if (view.tab === 'replay') loadReplay();
}

/** The desk's 10 s refresh: the jobs (when the live line is down) and the numbers every 30 s. */
function refresh() {
  if (view.tab === 'live' && !MOCK) jobsRefresh();
  if (Date.now() - view.overviewAt > 30_000) loadOverview();
}

page('voiceai', { render, refresh });

function pickRange(id) {
  view.range = id;
  view.overview = null;
  view.calls = null;
  view.worst = null;
  fill(document.getElementById('va-tools'), toolsKids());
  drawStrip();
  drawBody();
  loadOverview();
  if (view.tab === 'calls' || view.tab === 'live') loadCalls();
  if (view.tab === 'quality') loadWorst();
}

function drawStrip() {
  fill(document.getElementById('va-strip'), strip());
  fill(document.getElementById('va-sample'), sampleTag());
}
const sampleTag = () => (view.overview && view.overview.data && view.overview.data.sample ? h('span', { class: 'ins-sample', title: 'No real calls yet: these are the sample calls' }, 'Sample data') : null);
const toolsKids = () => [h('span', { id: 'va-sample' }, sampleTag()), MOCK ? h('span', { class: 'ins-sample', title: 'Every number on this page comes from public/desk/voiceai-mock.js' }, 'Mock data') : pill(), tabs(RANGES, view.range, pickRange, 'va-range')];
function drawBody() {
  fill(document.getElementById('va-body'), body());
}

function body() {
  if (view.tab === 'calls') return callsBody();
  if (view.tab === 'quality') return qualityBody();
  if (view.tab === 'replay') return replayBody();
  return liveBody();
}

/* ====================================================================== */
/* The strip on top                                                        */
/* ====================================================================== */

function strip() {
  const res = view.overview;
  if (!res) return h('div', { class: 'va-strip-wait' }, loading('Counting…'));
  if (!res.data) return problem(res, 'The numbers', loadOverview);
  const o = res.data;
  const r = o.replay;
  const d = o.delay || {};
  const stat = (name, value, sub, extra = '') => h('div', { class: `va-stat ${extra}`.trim() }, h('span', { class: 'va-stat-name' }, name), h('b', { class: 'va-stat-value' }, value), h('span', { class: 'va-stat-sub' }, sub || ' '));
  return [
    stat('Booking rate', pct(o.bookingRate), o.calls ? `${num(o.booked)} of ${plural(o.bookingCalls ?? o.calls, 'booking call')} booked` : 'No calls yet', 'lead'),
    stat('₹ per call', ai(o.costPerCall), o.costTotal != null ? `${ai(o.costTotal)} in all` : ''),
    stat('₹ per booking', ai(o.costPerBooking), o.costSplit ? `Claude ${ai(o.costSplit.claude)} · voice ${ai((o.costSplit.listening || 0) + (o.costSplit.speaking || 0))}` : ''),
    stat('Delay', d.medianMs == null ? '–' : secs(d.medianMs), d.p90Ms == null ? 'typical' : `typical · worst 10% ${secs(d.p90Ms)}`, d.p90Ms > 2500 ? 'warn' : ''),
    stat('Handover rate', pct(o.handoverRate), o.fallbackRate != null ? `fallback replies ${pct(o.fallbackRate)}` : 'to a person'),
    stat('Replay score', r ? `${r.passed}/${r.total}` : '–', r ? `prompt ${r.promptVersion} · ${when(ms(r.at))}` : 'No replay run yet', r && r.passed < r.total ? 'warn' : ''),
  ];
}

/* ====================================================================== */
/* Live                                                                    */
/* ====================================================================== */

function liveBody() {
  return [h('div', { id: 'va-latest' }, latestCard()), section('Jobs', h('span', { class: 'muted od-small' }, 'Every on-demand job, live'), h('div', { id: 'va-jobs', class: 'va-jobs' }, jobsBody()))];
}

function drawLatest(flash = false) {
  const box = document.getElementById('va-latest');
  if (!box) return;
  fill(box, latestCard());
  if (flash) {
    const c = box.firstElementChild;
    if (c) c.classList.add('va-flash');
  }
}

function latestCard() {
  const s = view.latest;
  if (!s) {
    if (view.calls && !view.calls.data) return problem(view.calls, 'The calls', loadCalls);
    return card('va-latest', h('div', { class: 'va-latest-head' }, label('Latest call'), h('span', { class: 'va-live-dot' }), h('span', { class: 'muted od-small' }, 'Waiting for a call to end…')));
  }
  const cost = s.cost ? s.cost.total : s.costTotal;
  const median = s.delays ? s.delays.medianMs : s.medianMs;
  const ended = ms(s.endedAt) || ms(s.startedAt);
  const fresh = view.latestAt && Date.now() - view.latestAt < 90_000;
  const fact = (k, v, cls = '') => h('div', { class: `va-fact ${cls}`.trim() }, h('span', {}, k), h('b', {}, v));
  return card(
    `va-latest ${fresh ? 'fresh' : ''}`.trim(),
    h(
      'div',
      { class: 'va-latest-head' },
      label('Latest call'),
      fresh ? h('span', { class: 'va-new' }, h('span', { class: 'va-live-dot' }), 'Just ended') : h('span', { class: 'muted od-small' }, ended ? `Ended ${when(ended)}` : ''),
      h('span', { class: 'od-grow' }),
      btn('Open', { kind: 'link', on: () => go('voiceai', 'calls', s.callId) }),
    ),
    h(
      'div',
      { class: 'va-facts' },
      fact('Booked', s.booked == null ? '–' : s.booked ? 'Yes' : 'No', s.booked ? 'yes' : s.booked === false ? 'no' : ''),
      h('div', { class: 'va-fact' }, h('span', {}, 'Outcome'), chip(outcomeText(s.outcome), outcomeTone(s.outcome), 'sm')),
      fact('Cost', ai(cost)),
      fact('Delay', secs(median)),
      fact('Language', langText(s.lang)),
      fact('Service', serviceText(s.service)),
    ),
  );
}

/* ====================================================================== */
/* Calls                                                                   */
/* ====================================================================== */

function callsBody() {
  const res = view.calls;
  if (!res) return loading('Loading the calls…');
  if (!res.data) return problem(res, 'The calls', loadCalls);
  const rows = res.data.calls || [];
  if (!rows.length) return card('', empty('No calls in this range', 'Every on-demand call shows here when it ends.'));
  const yes = (v) => (v == null ? h('span', { class: 'muted' }, '–') : v ? h('span', { class: 'va-yes', title: 'Booked' }, '✓') : h('span', { class: 'va-no', title: 'Not booked' }, '✗'));
  return card(
    'ops-table-card va-scroll',
    h(
      'table',
      { class: 'ops-table va-calls' },
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          [
            ['Time', ''],
            ['Language', ''],
            ['Service', 'va-n1'],
            ['Booked', 'center'],
            ['Cost', 'num'],
            ['Delay', 'num'],
            ['Handed over', 'va-n2'],
            ['Prompt', 'va-n2'],
            ['Points', 'num'],
          ].map(([t, c]) => h('th', { class: c }, t)),
        ),
      ),
      h(
        'tbody',
        {},
        rows.map((s) => {
          const open = () => go('voiceai', 'calls', s.callId);
          return h(
            'tr',
            { class: `click ${view.openCall === s.callId ? 'va-sel' : ''}`.trim(), tabindex: '0', on: { click: open, keydown: (e) => e.key === 'Enter' && open() } },
            h('td', { class: 'od-nowrap' }, timeOf(ms(s.startedAt)), h('span', { class: 'od-sub' }, when(ms(s.startedAt)).split(',')[0])),
            h('td', {}, langText(s.lang)),
            h('td', { class: 'va-n1' }, serviceText(s.service), h('span', { class: 'od-sub' }, outcomeText(s.outcome))),
            h('td', { class: 'center' }, yes(s.booked)),
            h('td', { class: 'num' }, ai(s.costTotal)),
            h('td', { class: `num ${s.p90Ms > 2500 ? 'od-bad' : ''}`.trim(), title: s.p90Ms != null ? `Worst 10%: ${secs(s.p90Ms)}` : null }, secs(s.medianMs)),
            h('td', { class: 'va-n2' }, s.handover ? h('span', {}, 'Yes', h('span', { class: 'od-sub' }, words(s.handover.reason || ''))) : h('span', { class: 'muted' }, 'No')),
            h('td', { class: 'va-n2' }, s.promptVersion ? h('code', { class: 'va-ver' }, s.promptVersion) : h('span', { class: 'muted' }, '–')),
            h('td', { class: 'num' }, chip(String(s.points ?? 0), s.points >= 5 ? 'red' : s.points >= 2 ? 'amber' : s.points > 0 ? 'grey' : 'green-soft', 'sm')),
          );
        }),
      ),
    ),
  );
}

/* ---------- one call ---------- */

async function openCall(callId) {
  view.openCall = callId;
  const box = h('div', { class: 'ops-drawer od-drawer va-drawer', id: 'va-call-drawer' }, loading('Opening the call…'));
  drawer.open(box, () => {
    view.openCall = null;
    if (location.hash.startsWith(`#voiceai/calls/${encodeURIComponent(callId)}`)) go('voiceai', 'calls');
  });
  const res = await load(`/api/od/desk/calls/${encodeURIComponent(callId)}`);
  if (view.openCall !== callId || !document.getElementById('va-call-drawer')) return;
  if (!res.data) return fill(box, [h('div', { class: 'ops-d-top' }, closeX()), problem(res, 'This call')]);
  fill(box, callDrawer(res.data.call || res.data.summary || res.data));
}

function callDrawer(s) {
  const add = btn('Add to replay set', { kind: 'outline', size: 'sm', icon: 'plus' });
  add.addEventListener('click', async () => {
    add.disabled = true;
    const res = await load('/api/od/desk/replay/set', { opId: opId(), callIds: [s.callId] });
    if (res.data) {
      toast('Added to the replay set');
      add.lastChild.textContent = 'In the replay set';
      view.replay = null;
    } else {
      toast(res.notReady ? 'The replay set isn’t ready on this server yet.' : res.status === 404 ? 'That call isn’t saved on the server, so it can’t be replayed.' : res.error, 'red');
      add.disabled = false;
    }
  });
  return [
    h(
      'div',
      { class: 'ops-d-top' },
      chip(outcomeText(s.outcome), outcomeTone(s.outcome)),
      chip(langText(s.lang), 'grey'),
      s.booked != null ? chip(s.booked ? 'Booked' : 'Not booked', s.booked ? 'green' : 'amber') : null,
      s.sample ? h('span', { class: 'ins-sample' }, 'Sample') : null,
      closeX(),
    ),
    h(
      'div',
      { class: 'ops-d-title' },
      h('h2', {}, serviceText(s.service)),
      h('p', {}, [when(ms(s.startedAt)), s.seconds != null ? `${clockText(s.seconds)} long` : null, `in ${langText(s.lang)}`, s.promptVersion ? `prompt ${s.promptVersion}` : null].filter(Boolean).join(' · ')),
    ),
    h('div', { class: 'va-d-actions' }, add, h('span', { class: 'muted od-small' }, 'Replays rerun this caller’s words with the current prompt.')),
    s.breakdown ? whyBox(s) : null,
    costBlock(s),
    delayBlock(s),
    transcriptBlock(s),
  ];
}

/** Claude's share by token kind: the server's split if it sends one, else by the price ratios (cache read 0.1, write 1.25, output 5 x input). */
function claudeParts(usage, cost) {
  const c = (usage && usage.claude) || {};
  if (cost && cost.claudeParts) return cost.claudeParts;
  const w = { input: (c.input || 0) * 1, cacheRead: (c.cacheRead || 0) * 0.1, cacheWrite: (c.cacheWrite || 0) * 1.25, output: (c.output || 0) * 5 };
  const sum = w.input + w.cacheRead + w.cacheWrite + w.output;
  const total = (cost && cost.claude) || 0;
  return Object.fromEntries(Object.entries(w).map(([k, v]) => [k, sum ? (total * v) / sum : 0]));
}

function costBlock(s) {
  const u = s.usage;
  const c = s.cost;
  if (!c) return [label('What this call cost'), h('p', { class: 'muted od-p' }, 'No cost saved for this call (calls before the cost tracking was added).')];
  const cl = (u && u.claude) || {};
  const parts = claudeParts(u, c);
  const spoken = (u && u.spoken) || {};
  const chars = Object.values(spoken).reduce((a, n) => a + (n || 0), 0);
  const line = (name, amount, value, cls = '') => h('tr', { class: cls }, h('td', {}, name), h('td', { class: 'num muted' }, amount), h('td', { class: 'num' }, value));
  const total = c.total || 0;
  return [
    h('div', { class: 'va-d-head' }, label('What this call cost'), h('b', { class: 'va-d-total' }, ai(total))),
    h(
      'div',
      { class: 'va-costbar', title: 'Claude · listening · speaking' },
      [
        [c.claude, COLORS.blue],
        [c.listening, COLORS.green],
        [c.speaking, COLORS.amber],
      ]
        .filter(([v]) => v > 0)
        .map(([v, color]) => h('span', { style: { flex: String(v), background: color } })),
    ),
    h(
      'table',
      { class: 'ops-table compact va-cost' },
      h('tbody', {},
        h('tr', { class: 'va-group' }, h('td', {}, h('span', { class: 'ins-swatch', style: { background: COLORS.blue } }), `Claude${cl.model ? ` · ${cl.model}` : ''}${cl.calls ? ` · ${plural(cl.calls, 'request')}` : ''}`), h('td', {}), h('td', { class: 'num' }, ai(c.claude))),
        line('Tokens in', `${num(cl.input)} tokens`, ai(parts.input), 'va-sub'),
        line('Cached (read)', `${num(cl.cacheRead)} tokens`, ai(parts.cacheRead), 'va-sub'),
        line('Written to cache', `${num(cl.cacheWrite)} tokens`, ai(parts.cacheWrite), 'va-sub'),
        line('Tokens out', `${num(cl.output)} tokens`, ai(parts.output), 'va-sub'),
        h('tr', { class: 'va-group' }, h('td', {}, h('span', { class: 'ins-swatch', style: { background: COLORS.green } }), 'Sarvam listening'), h('td', { class: 'num muted' }, u && u.listenSec != null ? `${(+u.listenSec).toFixed(1)} s` : '–'), h('td', { class: 'num' }, ai(c.listening))),
        h('tr', { class: 'va-group' }, h('td', {}, h('span', { class: 'ins-swatch', style: { background: COLORS.amber } }), `Sarvam speaking${Object.keys(spoken).length ? ` · ${Object.keys(spoken).join(', ')}` : ''}`), h('td', { class: 'num muted' }, `${num(chars)} characters`), h('td', { class: 'num' }, ai(c.speaking))),
        h('tr', { class: 'va-total' }, h('td', {}, 'Total'), h('td', {}), h('td', { class: 'num' }, ai(total))),
      ),
    ),
  ];
}

const PHASES = [
  { key: 'endpointMs', name: 'Hearing the end', color: COLORS.rest },
  { key: 'conductorMs', name: 'Thinking', lane: true },
  { key: 'firstAudioMs', name: 'First audio', color: COLORS.amber },
  { key: 'deliveryMs', name: 'Delivery', color: COLORS.light },
];
const laneColor = (lane) => (lane === 'claude' ? COLORS.blue : lane === 'rules' ? COLORS.green : COLORS.plum);

function delayBlock(s) {
  const d = s.delays;
  const turns = (d && d.turns) || [];
  if (!turns.length) return [label('Delay per turn'), h('p', { class: 'muted od-p' }, 'No timings saved for this call.')];
  const total = (t) => t.totalMs || PHASES.reduce((a, p) => a + (t[p.key] || 0), 0);
  const top = Math.max(1, ...turns.map(total));
  return [
    h('div', { class: 'va-d-head' }, label('Delay per turn'), h('span', { class: 'muted od-small' }, `typical ${secs(d.medianMs)} · worst 10% ${secs(d.p90Ms)}`)),
    h(
      'div',
      { class: 'ins-keys' },
      h('span', { class: 'ins-key' }, h('span', { class: 'ins-swatch', style: { background: COLORS.rest } }), 'Hearing the end'),
      h('span', { class: 'ins-key' }, h('span', { class: 'ins-swatch', style: { background: COLORS.green } }), 'Thinking: rules'),
      h('span', { class: 'ins-key' }, h('span', { class: 'ins-swatch', style: { background: COLORS.blue } }), 'Thinking: Claude'),
      h('span', { class: 'ins-key' }, h('span', { class: 'ins-swatch', style: { background: COLORS.amber } }), 'First audio'),
      h('span', { class: 'ins-key' }, h('span', { class: 'ins-swatch', style: { background: COLORS.light } }), 'Delivery'),
    ),
    h(
      'div',
      { class: 'va-turns' },
      turns.map((t, i) => {
        const tot = total(t);
        return h(
          'div',
          { class: 'va-turn', title: PHASES.map((p) => `${p.name}: ${secs(t[p.key] || 0)}`).join(' · ') },
          h('span', { class: 'va-turn-name' }, `Turn ${t.turnSeq ?? i + 1}`, h('small', {}, t.lane === 'claude' ? 'Claude' : t.lane === 'rules' ? 'Rules' : 'Other')),
          h(
            'span',
            { class: 'va-turn-track' },
            h(
              'span',
              { class: 'va-turn-bar', style: { width: `${(tot / top) * 100}%` } },
              PHASES.filter((p) => t[p.key] > 0).map((p) => h('span', { style: { flex: String(t[p.key]), background: p.lane ? laneColor(t.lane) : p.color } })),
            ),
          ),
          h('b', { class: tot > 2500 ? 'od-bad' : '' }, secs(tot)),
        );
      }),
    ),
  ];
}

/* ====================================================================== */
/* Quality                                                                 */
/* ====================================================================== */

/** Bars for a rate (0..1), scaled to 100%: [{ label, sub, rate }]. */
function rateRows(list) {
  if (!list.length) return h('p', { class: 'ins-small' }, 'No calls yet.');
  return h(
    'div',
    { class: 'ins-bars va-rates' },
    list.map((r) =>
      h(
        'div',
        { class: 'ins-bar-row', title: `${r.label}: ${pct(r.rate)} booked` },
        h('span', { class: 'ins-bar-name' }, r.label, r.sub ? h('small', {}, r.sub) : null),
        h('span', { class: 'ins-track thin va-track' }, h('span', { style: { width: `${Math.max(0, Math.min(1, r.rate || 0)) * 100}%`, background: r.rate < 0.5 ? COLORS.amber : COLORS.green } })),
        h('b', {}, pct(r.rate)),
      ),
    ),
  );
}

function qualityBody() {
  const res = view.overview;
  if (!res) return loading('Counting…');
  const o = res.data;
  const parts = [];
  if (!o) parts.push(problem(res, 'The quality numbers', loadOverview));
  else {
    parts.push(
      h(
        'div',
        { class: 'va-grid2' },
        section('Booking rate by service', null, rateRows((o.byService || []).map((r) => ({ label: serviceText(r.key), sub: `${plural(r.calls, 'call')} · ${ai(r.costPerCall)} a call`, rate: r.bookingRate })))),
        section('Booking rate by language', null, rateRows((o.byLang || []).map((r) => ({ label: langText(r.key), sub: `${plural(r.calls, 'call')}${r.medianMs != null ? ` · ${secs(r.medianMs)}` : ''}`, rate: r.bookingRate })))),
      ),
      promptCard(o.byPrompt || []),
      fixNextCard(o.fixNext || []),
    );
  }
  parts.push(h('div', { class: 'va-grid2' }, worstCard(), lessonsBlock()));
  return parts;
}

function promptCard(list) {
  return section(
    'Before and after a prompt change',
    h('span', { class: 'muted od-small' }, 'Newest prompt first'),
    list.length
      ? h(
          'div',
          { class: 'va-scroll' },
          h(
            'table',
            { class: 'ops-table compact va-prompts' },
            h('thead', {}, h('tr', {}, ['Prompt', 'First used', 'Calls', 'Booking rate', '₹ per call', 'Delay'].map((t, i) => h('th', { class: i > 1 ? 'num' : '' }, t)))),
            h(
              'tbody',
              {},
              list.map((p, i) => {
                const prev = list[i + 1];
                const delta = prev && p.bookingRate != null && prev.bookingRate != null ? Math.round((p.bookingRate - prev.bookingRate) * 100) : null;
                return h(
                  'tr',
                  { class: i === 0 ? 'va-now' : '' },
                  h('td', {}, h('code', { class: 'va-ver' }, p.version), i === 0 ? chip('Now', 'green', 'sm') : null),
                  h('td', { class: 'muted od-nowrap' }, p.firstAt ? when(ms(p.firstAt)) : '–'),
                  h('td', { class: 'num' }, num(p.calls)),
                  h('td', { class: 'num' }, h('b', {}, pct(p.bookingRate)), delta ? h('span', { class: delta > 0 ? 'ins-up va-delta' : 'ins-down va-delta' }, `${delta > 0 ? '+' : ''}${delta}`) : null),
                  h('td', { class: 'num' }, ai(p.costPerCall)),
                  h('td', { class: 'num' }, secs(p.medianMs)),
                );
              }),
            ),
          ),
        )
      : h('p', { class: 'muted od-p' }, 'Only one prompt so far. Change the prompt and the next calls show here against this one.'),
  );
}

function fixNextCard(list) {
  return section(
    'Fix next',
    h('span', { class: 'muted od-small' }, 'The problems that hit the most calls'),
    list.length
      ? h(
          'ol',
          { class: 'va-fix' },
          list.map((f, i) =>
            h(
              'li',
              {},
              h('span', { class: 'va-fix-n' }, String(i + 1)),
              h('span', { class: 'va-fix-what' }, h('b', {}, f.reason), h('small', {}, `${plural(f.calls, 'call')} hit${f.costTotal != null ? ` · ${ai(f.costTotal)} spent on them` : ''}`)),
              f.exampleCallId ? btn('See a call', { kind: 'link', on: () => go('voiceai', 'calls', f.exampleCallId) }) : null,
            ),
          ),
        )
      : h('p', { class: 'muted od-p' }, 'Nothing to fix: no call scored points in this range.'),
  );
}

function worstCard() {
  const res = view.worst;
  if (!res) return section('Worst calls', null, loading('Loading…'));
  if (!res.data) return problem(res, 'The worst calls', loadWorst);
  const rows = (res.data.calls || []).filter((c) => c.points > 0);
  return section(
    'Worst calls',
    h('span', { class: 'muted od-small' }, 'Most points first'),
    rows.length
      ? h(
          'ul',
          { class: 'od-calls-list va-worst' },
          rows.map((c) =>
            h(
              'li',
              { class: 'click', tabindex: '0', on: { click: () => go('voiceai', 'calls', c.callId), keydown: (e) => e.key === 'Enter' && go('voiceai', 'calls', c.callId) } },
              chip(String(c.points), c.points >= 5 ? 'red' : 'amber', 'sm'),
              h('span', {}, h('b', {}, `${serviceText(c.service)} · ${langText(c.lang)}`), h('span', { class: 'od-sub' }, (c.reasons || []).join(' · ') || outcomeText(c.outcome))),
              icon('chev', 16),
            ),
          ),
        )
      : h('p', { class: 'muted od-p' }, 'No call scored points in this range.'),
  );
}

function lessonsBlock() {
  const res = view.lessons;
  if (!res) return section('Lessons', null, loading('Loading…'));
  if (res.error) return problem(res, 'The lessons', loadLessonsList);
  return lessonsCard();
}

/* ====================================================================== */
/* Replay                                                                  */
/* ====================================================================== */

function replayBody() {
  const res = view.replay;
  if (!res) return loading('Loading the replay set…');
  if (!res.data) return problem(res, 'The replay set', loadReplay);
  const set = res.data.set || [];
  const runs = [...(res.data.runs || [])].sort((a, b) => ms(b.at) - ms(a.at));
  const run = btn(view.running ? 'Running…' : 'Rerun all with the current prompt', { kind: 'primary', size: 'sm', icon: view.running ? null : 'arrow', disabled: view.running || !set.length, on: runAll });
  return [
    beforeAfter(runs),
    section(
      `Replay set · ${set.length}`,
      h('div', { class: 'va-run' }, view.running ? h('span', { class: 'ins-spinner' }) : null, run),
      set.length
        ? h(
            'ul',
            { class: 'va-set' },
            set.map((x) =>
              h(
                'li',
                {},
                h(
                  'button',
                  { type: 'button', class: 'va-set-open', on: { click: () => go('voiceai', 'calls', x.callId) } },
                  h('b', {}, `${serviceText(x.service)} · ${langText(x.lang)}`),
                  h('span', { class: 'od-sub' }, [lineCount(x.lines), expectText(x.expect), x.savedAt ? `saved ${when(ms(x.savedAt))}${x.by ? ` by ${x.by}` : ''}` : null].filter(Boolean).join(' · ')),
                ),
                x.sample ? h('span', { class: 'ins-sample' }, 'Sample') : null,
                btn('Remove', { kind: 'ghost', size: 'sm', on: (e) => removeFromSet(x.callId, e.currentTarget) }),
              ),
            ),
          )
        : h(
            'div',
            { class: 'va-empty-set' },
            h('p', { class: 'muted od-p' }, 'Empty. Open a call in Calls and press “Add to replay set”: good calls keep the agent honest, bad ones show the fix worked.'),
            btn('Load sample calls', { kind: 'outline', size: 'sm', on: (e) => loadSamples(e.currentTarget) }),
          ),
    ),
    section(
      'Runs',
      h('span', { class: 'muted od-small' }, 'Newest first'),
      runs.length ? h('div', { class: 'va-runs' }, runs.map((r, i) => runItem(r, i === 0))) : h('p', { class: 'muted od-p' }, 'No runs yet.'),
    ),
  ];
}

function beforeAfter(runs) {
  const [now, before] = runs;
  if (!now) return null;
  const side = (r, name) =>
    r
      ? h('div', { class: 'va-ba-side' }, h('span', { class: 'label' }, name), h('b', { class: `va-ba-score ${r.passed < r.total ? 'warn' : 'ok'}` }, `${r.passed}/${r.total}`), h('span', { class: 'va-ba-sub' }, h('code', { class: 'va-ver' }, r.promptVersion), ` · ${when(ms(r.at))}`))
      : h('div', { class: 'va-ba-side' }, h('span', { class: 'label' }, name), h('b', { class: 'va-ba-score muted' }, '–'), h('span', { class: 'va-ba-sub' }, 'No earlier run'));
  const diff = before ? now.passed / Math.max(1, now.total) - before.passed / Math.max(1, before.total) : 0;
  const verdict = !before ? 'The first run: the next one shows the change.' : diff > 0 ? 'Better than the run before.' : diff < 0 ? 'Worse than the run before: check the failed calls.' : before.promptVersion === now.promptVersion ? 'Same prompt, same score.' : 'Same score with the new prompt.';
  return card(
    'va-ba',
    side(before, 'Before'),
    h('span', { class: 'va-ba-arrow' }, icon('arrow', 22)),
    side(now, 'Latest run'),
    h('p', { class: `va-ba-verdict ${diff > 0 ? 'ins-up' : diff < 0 ? 'ins-down' : ''}`.trim() }, verdict),
  );
}

/** case.lines is the caller's lines (an array); a calls row has a number. */
function lineCount(lines) {
  if (Array.isArray(lines)) return plural(lines.filter((l) => l.who === 'caller').length, 'caller line');
  return lines != null ? plural(lines, 'line') : null;
}
function optionText(o) {
  if (o == null) return '';
  if (typeof o === 'object') return o.title || (o.index != null ? `option ${o.index + 1}` : o.id || '');
  return `option ${o}`;
}
function expectText(e) {
  if (!e) return null;
  const opt = optionText(e.option);
  return `expects ${e.booked ? 'a booking' : 'no booking'}${opt ? `, ${opt}` : ''}`;
}

function runItem(r, open) {
  const results = r.results || [];
  return h(
    'details',
    { class: 'va-runitem', open: open || null },
    h(
      'summary',
      {},
      h('b', { class: r.passed < r.total ? 'va-no' : 'va-yes' }, `${r.passed}/${r.total} passed`),
      h('code', { class: 'va-ver' }, r.promptVersion),
      r.claude != null ? chip(r.claude ? 'Claude on' : 'Rules only', r.claude ? 'blue' : 'grey', 'sm') : null,
      h('span', { class: 'muted od-small' }, [when(ms(r.at)), r.by ? `by ${r.by}` : null, r.ms != null ? `took ${r.ms < 1000 ? `${Math.round(r.ms)} ms` : secs(r.ms)}` : null].filter(Boolean).join(' · ')),
    ),
    h(
      'ul',
      { class: 'va-results' },
      results.map((x) =>
        h(
          'li',
          { class: x.pass ? 'pass' : 'fail' },
          h('span', { class: x.pass ? 'va-yes' : 'va-no' }, x.pass ? '✓' : '✗'),
          h('span', {}, btn(x.callId, { kind: 'link', on: () => go('voiceai', 'calls', x.callId) }), (x.diffs || []).length ? h('ul', { class: 'va-diffs' }, x.diffs.map((d) => h('li', {}, d))) : x.pass ? null : h('span', { class: 'od-sub' }, 'Failed')),
        ),
      ),
    ),
  );
}

async function runAll() {
  if (view.running) return;
  view.running = true;
  drawBody();
  const res = await load('/api/od/desk/replay/run', { opId: opId() });
  view.running = false;
  if (res.data && res.data.run) toast(`Replay done: ${res.data.run.passed}/${res.data.run.total} passed`, res.data.run.passed < res.data.run.total ? '' : 'green');
  else if (res.status === 409) toast(res.reason === 'empty' ? 'The replay set is empty: add a call first.' : 'A replay is already running. It shows here when it ends.');
  else if (!res.data) toast(res.notReady ? 'Replay isn’t ready on this server yet.' : res.error, 'red');
  await loadReplay();
  loadOverview();
}

/** Save every sample call to the set (the server allows it with dev tools on). */
async function loadSamples(button) {
  if (button) button.disabled = true;
  const res = await load('/api/od/desk/replay/set', { opId: opId(), samples: true });
  if (!res.data) {
    toast(res.notReady ? 'Replay isn’t ready on this server yet.' : res.status === 404 ? 'No sample calls on this server (dev tools are off).' : res.error, 'red');
    if (button) button.disabled = false;
    return;
  }
  if (view.replay && view.replay.data) view.replay.data.set = res.data.set || [];
  toast(`${plural((res.data.set || []).length, 'call')} in the replay set`);
  drawBody();
}

async function removeFromSet(callId, button) {
  if (button) button.disabled = true;
  const res = await load(`/api/od/desk/replay/set/${encodeURIComponent(callId)}`, {}, 'DELETE');
  if (!res.data) {
    toast(res.notReady ? 'Replay isn’t ready on this server yet.' : res.error, 'red');
    if (button) button.disabled = false;
    return;
  }
  if (view.replay && view.replay.data) view.replay.data.set = res.data.set || view.replay.data.set.filter((x) => x.callId !== callId);
  drawBody();
}
