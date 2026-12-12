/*
  CarFix service desk: the numbers and the people.

  Analytics     how calls turn into visits (GET /api/desk/analytics?range=)
  AI and cost   what the assistant's services cost today (GET /api/desk/ai)
                and who answers each step of a call (GET /api/desk/routing)
  Team          who is on the desk, what they speak, who gets which call
                (from the desk overview: state.data.team and people)

  Every number comes from the server, counted from saved calls and bookings.
  A line under a chart only shows when the server sent it (enough data).
  Charts are plain elements: thin marks, 2px gaps, direct labels, a legend
  for two or more series, and a hover title on every mark.
*/

import { h, icon, api, state, page, go, pageHead, tabs, tile, card, chip, btn, label, empty, avatar, presence, STATE_TEXT, sinceEl, toast, refreshData, inr, rupees, num, plural, kilo, clockText, timeOf } from './core.js';

const STALE_MS = 20_000;
const COLORS = { green: '#0F7A5A', light: '#9FD0BB', rest: '#D9D2C4', blue: '#5B6FB5', amber: '#C98A1B', plum: '#A0527A' };

/* ---------- fetching, with a short cache ---------- */

const store = (state.cache.insights ||= { analytics: {}, ai: null, routing: null, range: 'week' });

/** Fetch `path` into store[key] unless it is fresh; then call draw if the page is still showing. */
async function load(slot, path, pageId, draw, force = false) {
  const have = slot.get();
  if (have && !force && Date.now() - have.at < STALE_MS) return;
  if (slot.loading) return;
  slot.loading = true;
  try {
    const data = await api(path);
    slot.set({ at: Date.now(), data, error: null });
  } catch (err) {
    slot.set({ at: Date.now(), data: have ? have.data : null, error: err.message });
  } finally {
    slot.loading = false;
  }
  if (state.route.page === pageId) draw();
}

const loading = () => h('div', { class: 'ins-loading' }, h('span', { class: 'ins-spinner' }), 'Counting…');
const failed = (message, retry) => h('div', { class: 'card ins-failed' }, h('b', {}, 'Couldn’t load these numbers'), h('p', {}, message), btn('Try again', { kind: 'outline', size: 'sm', on: retry }));
const sampleNote = (on) => (on ? h('span', { class: 'ins-sample', title: 'Some of these calls are sample data from npm run seed' }, 'Includes sample data') : null);

/* ---------- money and small words ---------- */

/** ₹120, ₹5.50, ₹0.98: whole rupees from ₹10 up. */
const money = (n) => (n == null ? '–' : n >= 10 ? inr(n) : rupees(n, 2));
const dollars = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const secs = (n) => (n == null ? '–' : `${(n >= 10 ? n.toFixed(0) : n.toFixed(1))} s`);
const pctOf = (a, b) => (b ? Math.round((100 * a) / b) : 0);
const listText = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);
/** A line under a chart: the point in bold, then the detail ("…: 40 of the 146 calls"). */
const note = (n) => (n ? h('p', { class: 'ins-note' }, h('b', {}, n.strong), n.text ? (/^[:,;.]/.test(n.text) ? n.text : ` ${n.text}`) : '') : null);
const key = (color, text, value) => h('span', { class: 'ins-key' }, h('span', { class: 'ins-swatch', style: { background: color } }), text, value != null ? h('b', {}, value) : null);
const section = (title, right, ...kids) => card('ins-card', h('div', { class: 'ins-card-head' }, label(title), right || null), ...kids);

/** A round number just above `max`, and the gridlines under it. */
function scale(max, steps = 3) {
  if (max <= 0) return { top: steps, lines: [] };
  const raw = max / steps;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw);
  const top = step * Math.ceil(max / step);
  const lines = [];
  for (let v = step; v <= top + 1e-9; v += step) lines.push(+v.toFixed(6));
  return { top, lines };
}

/**
 * Stacked columns. bars: [{ label, values: [bottom…top], title, strong }]; colors bottom-up.
 * Totals sit on top of each column when there is room; `side` names the
 * segments beside the last column (direct labels).
 */
function columns(bars, colors, { height = 168, prefix = '', totals = true, side = null, format = (v) => num(v) } = {}) {
  const max = Math.max(0, ...bars.map((b) => b.values.reduce((a, v) => a + v, 0)));
  const { top, lines } = scale(max);
  const plot = h('div', { class: 'ins-plot', style: { height: `${height}px` } });
  for (const v of lines) {
    plot.append(h('div', { class: 'ins-grid', style: { bottom: `${(v / top) * 100}%` } }, h('span', {}, `${prefix}${format(v)}`)));
  }
  const cols = h('div', { class: 'ins-cols' });
  bars.forEach((b, i) => {
    const total = b.values.reduce((a, v) => a + v, 0);
    const stack = h('div', { class: 'ins-stack', style: { height: `${(total / top) * 100}%` } });
    const last = b.values.map((v, j) => (v ? j : -1)).filter((j) => j >= 0).pop();
    for (let j = b.values.length - 1; j >= 0; j--) {
      const v = b.values[j];
      if (!v) continue;
      stack.append(h('span', { class: `ins-seg ${j === last ? 'top' : ''}`.trim(), style: { flex: String(v), background: colors[j] } }));
    }
    const col = h(
      'div',
      { class: 'ins-col', title: b.title || `${b.label}: ${prefix}${format(total)}` },
      totals && total ? h('span', { class: 'ins-total' }, `${prefix}${format(total)}`) : null,
      stack,
    );
    if (side && i === bars.length - 1 && total) {
      const tags = h('span', { class: 'ins-side' });
      for (let j = b.values.length - 1; j >= 0; j--) if (b.values[j]) tags.append(h('span', { style: { flex: String(b.values[j]) } }, side[j]));
      tags.style.setProperty('height', `${(total / top) * 100}%`);
      col.append(tags);
    }
    cols.append(col);
  });
  plot.append(cols);
  const axis = h('div', { class: 'ins-axis' }, bars.map((b) => h('span', { class: b.strong ? 'strong' : '' }, b.label)));
  return h('div', { class: 'ins-chart' }, plot, axis);
}

/** Rows of horizontal bars: [{ label, n, sub? }]. */
function barRows(rows, { color = COLORS.green, width = 112, max = null } = {}) {
  const top = max || Math.max(1, ...rows.map((r) => r.n));
  return h(
    'div',
    { class: 'ins-bars', style: { '--name-w': `${width}px` } },
    rows.map((r) =>
      h(
        'div',
        { class: 'ins-bar-row', title: `${r.label}: ${num(r.n)}` },
        h('span', { class: 'ins-bar-name' }, r.label, r.sub ? h('small', {}, r.sub) : null),
        h('span', { class: 'ins-track' }, h('span', { style: { width: `${(r.n / top) * 100}%`, background: color } })),
        h('b', {}, num(r.n)),
      ),
    ),
  );
}

/** A 100% bar split into parts: [{ name, value, color }], 2px gaps. */
function split(parts, heightPx = 22, titleFor = (p) => p.name) {
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  return h(
    'div',
    { class: 'ins-split', style: { height: `${heightPx}px` } },
    parts.filter((p) => p.value > 0).map((p) => h('span', { title: titleFor(p, pctOf(p.value, total)), style: { flex: String(p.value / total), background: p.color } })),
  );
}

/* ---------- Analytics ---------- */

const RANGES = [
  { id: 'today', text: 'Today' },
  { id: 'week', text: 'This week' },
  { id: 'month', text: '30 days' },
];
const BEFORE = { today: 'yesterday', week: 'the week before', month: 'the 30 days before' };

function analyticsSlot() {
  const range = store.range;
  return { get: () => store.analytics[range], set: (v) => (store.analytics[range] = v) };
}

function renderAnalytics(main) {
  const range = store.range;
  const slot = analyticsSlot();
  const have = slot.get();
  const pick = (id) => {
    store.range = id;
    renderAnalytics(main);
  };
  const head = pageHead('Analytics', have && have.data ? `${have.data.label}. How calls turn into visits.` : 'How calls turn into visits.', [sampleNote(have && have.data && have.data.sample), tabs(RANGES, range, pick)]);
  if (!have || !have.data) {
    main.replaceChildren(head, have && have.error ? failed(have.error, () => load(slot, `/api/desk/analytics?range=${range}`, 'analytics', () => renderAnalytics(main), true)) : loading());
    load(slot, `/api/desk/analytics?range=${range}`, 'analytics', () => renderAnalytics(main));
    return;
  }
  const a = have.data;
  const t = a.tiles;
  const change = t.callsBefore ? Math.round((100 * (t.calls - t.callsBefore)) / t.callsBefore) : null;
  const callsSub =
    change == null
      ? 'Nothing to compare with yet'
      : h('span', {}, h('b', { class: change >= 0 ? 'ins-up' : 'ins-down' }, `${change >= 0 ? '↑' : '↓'} ${Math.abs(change)}%`), ` on ${BEFORE[range]} (${num(t.callsBefore)})`);
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile('Calls', num(t.calls), callsSub),
    tile('Booked on the call', num(t.booked), t.calls ? `${t.bookedPct}% of calls${t.bookedPctBefore != null ? ` · ${BEFORE[range]} ${t.bookedPctBefore}%` : ''}` : 'No calls yet'),
    tile('Visits done', num(t.visitsDone), t.coming ? `${num(t.coming)} still to come, today’s included` : 'None booked from today on'),
    tile('Sorted without a person', t.sortedPct == null ? '–' : `${t.sortedPct}%`, t.sortedOf ? `${num(t.sorted)} of ${num(t.sortedOf)} finished calls` : 'No finished calls yet'),
  );

  if (!t.calls) {
    main.replaceChildren(head, tiles, h('div', { class: 'card ins-gap' }, empty('No calls in this period yet', 'The charts fill in as calls come in.')));
    return;
  }

  // Calls each day (or each hour, today).
  const many = a.series.bars.length > 14;
  const last = a.series.bars.length - 1;
  const dayBars = a.series.bars.map((b, i) => ({
    // 30 days: a label every 5th day, counted back from today, with its month ("18 Nov").
    label: !many ? b.label : (last - i) % 5 ? '' : i === last ? b.label : new Date(Date.now() - (last - i) * 86_400_000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }),
    values: [b.booked, b.other],
    strong: b.label === 'Today',
    title: `${b.label}: ${b.booked + b.other} calls, ${b.booked} booked on the call, ${b.other} other endings`,
  }));
  const daily = section(
    a.series.unit === 'hour' ? 'Calls each hour' : 'Calls each day',
    null,
    columns(dayBars, [COLORS.green, COLORS.rest], { totals: !many }),
    h('div', { class: 'ins-keys' }, key(COLORS.green, 'Booked on the call'), key(COLORS.rest, 'Other endings')),
  );

  // Where people drop off.
  const first = a.funnel[0].n || 1;
  const funnel = section(
    'Where people drop off',
    null,
    h(
      'div',
      { class: 'ins-funnel' },
      a.funnel.map((f, i) => {
        const lost = i ? a.funnel[i - 1].n - f.n : 0;
        let right = null;
        if (f.biggest) right = chip(`−${num(f.biggest)} · biggest drop`, 'amber', 'sm');
        else if (i === a.funnel.length - 1 && f.note) right = h('span', { class: 'muted' }, f.note);
        else if (lost > 0) right = h('span', { class: 'muted' }, `−${num(lost)}`);
        return h(
          'div',
          { class: 'ins-funnel-row', title: `${f.label}: ${num(f.n)}${lost > 0 ? ` (${num(lost)} fewer than the step before)` : ''}` },
          h('span', {}, f.label),
          h('span', { class: 'ins-funnel-track' }, h('span', { style: { width: `${(f.n / first) * 100}%` } })),
          h('b', {}, num(f.n)),
          h('span', {}, right),
        );
      }),
    ),
    a.notes.funnel ? h('div', { class: 'ins-callout' }, icon('tag', 18), h('p', {}, h('b', {}, a.notes.funnel.strong), ` ${a.notes.funnel.text}`)) : null,
  );

  // Languages, hours, topics.
  const langs = section('Languages', null, barRows(a.languages.slice(0, 6)), h('div', { class: 'ins-foot' }, note(a.notes.languages)));
  const peak = Math.max(1, ...a.hours.map((x) => x.n));
  const hours = section(
    'When people call',
    null,
    h(
      'div',
      { class: 'ins-hours' },
      a.hours.map((x) =>
        h(
          'div',
          { class: 'ins-hour', title: `${x.label} ${x.hour < 12 ? 'am' : 'pm'}: ${x.n} ${x.n === 1 ? 'call' : 'calls'}` },
          h('span', { class: 'ins-hour-bar', style: { height: `${(x.n / peak) * 100}%`, background: x.n >= 0.75 * peak ? COLORS.green : COLORS.light } }),
          h('span', { class: 'ins-hour-label' }, x.label),
        ),
      ),
    ),
    h(
      'div',
      { class: 'ins-hour-axis' },
      a.hours.map((x, i) => h('span', {}, i === 0 ? `${x.label} am` : x.hour === 12 ? 'noon' : i === a.hours.length - 1 ? `${x.label} pm` : '')),
    ),
    h('div', { class: 'ins-keys' }, key(COLORS.green, 'Busiest hours'), key(COLORS.light, 'Other hours')),
    h('div', { class: 'ins-foot' }, note(a.notes.hours)),
  );
  const topics = section('What people call about', null, barRows(a.topics, { width: 150 }), h('div', { class: 'ins-foot' }, note(a.notes.topics)));

  main.replaceChildren(head, h('div', { class: 'ins-page' }, tiles, h('div', { class: 'ins-row2' }, daily, funnel), h('div', { class: 'ins-row3' }, langs, hours, topics)));
}

page('analytics', {
  render: (main) => renderAnalytics(main),
  refresh: (main) => load(analyticsSlot(), `/api/desk/analytics?range=${store.range}`, 'analytics', () => renderAnalytics(main)),
});

/* ---------- AI and cost ---------- */

const AI_TABS = [
  { id: 'spend', text: 'Spend and tokens' },
  { id: 'routing', text: 'Models and routing' },
];
const aiSlot = { get: () => store.ai, set: (v) => (store.ai = v) };
const routingSlot = { get: () => store.routing, set: (v) => (store.routing = v) };

function aiHead(tab, sub, sample) {
  return pageHead('AI and cost', sub, [sampleNote(sample), tabs(AI_TABS, tab, (id) => (id === 'routing' ? go('ai', 'routing') : go('ai')))]);
}

function renderSpend(main) {
  const have = aiSlot.get();
  if (!have || !have.data) {
    main.replaceChildren(aiHead('spend', 'What the assistant’s AI services cost today.'), have && have.error ? failed(have.error, () => load(aiSlot, '/api/desk/ai', 'ai', () => renderSpend(main), true)) : loading());
    load(aiSlot, '/api/desk/ai', 'ai', () => renderSpend(main));
    return;
  }
  const a = have.data;
  const t = a.tiles;
  const head = aiHead('spend', `What the assistant’s AI services cost today. Prices checked ${a.checked}.`, a.sample);
  const limitShare = t.limit ? Math.min(1, t.used / t.limit) : 0;
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile('Spent on AI today', money(a.spend.total), `About ${dollars(t.usd)} · before GST`),
    tile('Per call', money(t.perCall), t.calls ? `${num(t.calls)} ${t.calls === 1 ? 'call' : 'calls'}${t.reminders ? `, ${num(t.reminders)} of them reminder calls` : ''}` : 'No calls yet today'),
    tile('Per booking', money(t.perBooking), t.booked ? `${num(t.booked)} booked on the call today` : 'No bookings yet today'),
    tile(
      'Daily AI call limit',
      h('span', {}, num(t.used), h('small', {}, ` of ${num(t.limit)}`)),
      'Then the free rules and the browser’s voice take over.',
      h('span', { class: 'ins-meter', title: `${t.used} of ${t.limit} AI calls used today` }, h('span', { style: { width: `${limitShare * 100}%` } })),
    ),
  );

  // Spend by hour.
  const nowHour = Number(new Date().toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }));
  const hourBars = a.hours.map((x) => ({
    label: x.label,
    values: [x.claude, x.speaking, x.listening],
    title: `${x.label}: ${money(x.claude + x.speaking + x.listening)} (Claude ${money(x.claude)}, speaking ${money(x.speaking)}, listening ${money(x.listening)})`,
  }));
  const lastHour = a.hours.length ? a.hours[a.hours.length - 1].hour : null;
  const byHour = section(
    'Spend by hour, in rupees',
    null,
    a.hours.length
      ? columns(hourBars, [COLORS.green, COLORS.amber, COLORS.blue], { height: 190, prefix: '₹' })
      : empty('Nothing spent yet today'),
    h(
      'div',
      { class: 'ins-keys' },
      key(COLORS.green, 'Claude, understanding'),
      key(COLORS.amber, 'Sarvam, speaking'),
      key(COLORS.blue, 'Sarvam, listening'),
      lastHour === nowHour ? h('span', { class: 'ins-keys-end' }, `${a.hours[a.hours.length - 1].label} so far`) : null,
    ),
  );

  // Where the money goes.
  const total = a.spend.total || 1;
  const speakPrices = a.prices.speak;
  const moneyRow = (color, name, model, amount, price) =>
    h(
      'div',
      { class: 'ins-money' },
      h('div', { class: 'ins-money-top' }, h('span', { class: 'ins-swatch lg', style: { background: color } }), h('b', {}, name), h('span', { class: 'muted' }, model), h('b', { class: 'ins-money-amt' }, money(amount))),
      h('span', { class: 'ins-track thin' }, h('span', { style: { width: `${(amount / total) * 100}%`, background: color } })),
      h('span', { class: 'muted' }, `${pctOf(amount, a.spend.total)}% · ${price}`),
    );
  const goes = section(
    'Where the money goes',
    null,
    moneyRow(COLORS.green, 'Understanding', a.model.name, a.spend.claude, `$${a.model.input} in, $${a.model.output} out per million tokens`),
    moneyRow(COLORS.amber, 'Speaking', 'Sarvam Bulbul', a.spend.speaking, `₹${speakPrices['bulbul:v4-flash']} per 1,000 letters; Tamil voice ₹${speakPrices['bulbul:v3']}`),
    moneyRow(COLORS.blue, 'Listening', `Sarvam Saaras${a.listenModel ? ` (${a.listenModel})` : ''}`, a.spend.listening, `₹${a.prices.listenPerHour} per hour of caller audio`),
    h('p', { class: 'ins-small' }, `Claude is billed in dollars, shown at ₹${a.usdInr} to the dollar.`),
  );

  // Claude tokens.
  const tk = a.tokens;
  const usd = a.tokenUsd;
  const tokenTotal = tk.cacheRead + tk.input + tk.cacheWrite + tk.output;
  const usdTotal = usd.cacheRead + usd.input + usd.cacheWrite + usd.output;
  const parts = [
    { id: 'cacheRead', name: 'Cached reads', color: COLORS.green },
    { id: 'input', name: 'New input', color: COLORS.blue },
    { id: 'cacheWrite', name: 'Cache writes', color: COLORS.amber },
    { id: 'output', name: 'Output', color: COLORS.plum },
  ];
  const tokenCard = section(
    `Claude tokens today · ${num(a.claudeTurns)} ${a.claudeTurns === 1 ? 'turn' : 'turns'}`,
    null,
    tokenTotal
      ? [
          h('div', { class: 'ins-split-block' }, h('span', { class: 'muted' }, `By tokens · ${num(tokenTotal)}`), split(parts.map((p) => ({ ...p, value: tk[p.id] })), 22, (p, pc) => `${p.name}: ${num(p.value)} tokens, ${pc}%`)),
          h('div', { class: 'ins-split-block' }, h('span', { class: 'muted' }, `By cost · ${dollars(usdTotal)}`), split(parts.map((p) => ({ ...p, value: usd[p.id] })), 22, (p, pc) => `${p.name}: ${dollars(p.value)}, ${pc}% of the cost`)),
          h(
            'div',
            { class: 'ins-tok-keys' },
            parts.map((p) => h('div', { class: 'ins-tok' }, key(p.color, p.name), h('b', {}, kilo(tk[p.id])), h('span', { class: 'muted' }, `${dollars(usd[p.id])} · ${pctOf(usd[p.id], usdTotal)}%`))),
          ),
          h(
            'p',
            { class: 'ins-foot-line' },
            h('b', {}, `Output is ${pctOf(tk.output, tokenTotal)}% of the tokens and ${pctOf(usd.output, usdTotal)}% of the cost`),
            ': Claude’s thinking plus its reply.',
            a.cachedShare != null ? ` The saved prompt covered ${a.cachedShare}% of what Claude read, which saved about ${money(a.cacheSaved)} today.` : '',
          ),
        ]
      : empty('Claude hasn’t answered any turns today'),
  );

  // A typical turn, and what to try.
  const ty = a.typical;
  const typical = section(
    'A typical Claude turn',
    null,
    ty
      ? [
          h(
            'div',
            { class: 'ins-typical' },
            h('div', { class: 'ins-tok' }, key(COLORS.green, 'Read from cache'), h('b', {}, num(ty.cacheRead)), h('span', { class: 'muted' }, 'tokens')),
            h('div', { class: 'ins-tok' }, key(COLORS.blue, 'New in'), h('b', {}, num(ty.input)), h('span', { class: 'muted' }, 'tokens')),
            h('div', { class: 'ins-tok' }, key(COLORS.plum, 'Out'), h('b', {}, num(ty.output)), h('span', { class: 'muted' }, 'tokens')),
          ),
          h('p', { class: 'muted' }, `About ${money(ty.rupees)}${ty.sec ? ` and ${secs(ty.sec)}` : ''} a turn.${ty.turnsPerCall ? ` Claude answers ${ty.turnsPerCall} ${ty.turnsPerCall === 1 ? 'turn' : 'turns'} in a typical call.` : ''}`),
        ]
      : empty('No Claude turns yet today'),
    a.tryLines.length
      ? h(
          'ul',
          { class: 'ins-try' },
          a.tryLines.map((l) => h('li', {}, icon('arrow', 16), h('span', {}, h('b', {}, l.title), h('span', { class: 'muted' }, l.text)))),
        )
      : null,
  );

  main.replaceChildren(head, h('div', { class: 'ins-page' }, tiles, h('div', { class: 'ins-row2 wide' }, byHour, goes), h('div', { class: 'ins-row2 wide' }, tokenCard, typical)));
}

const SERVICE = {
  on: { text: 'Working', tone: 'green', ok: true },
  off: { text: 'Not set up', tone: 'grey' },
  used_up: { text: 'Out of credit', tone: 'red' },
  daily_limit: { text: 'Daily limit reached', tone: 'amber' },
  key_rejected: { text: 'Key refused', tone: 'red' },
};
const BRAIN_DOWN = {
  off: 'Claude isn’t set up, so the rules answer on their own.',
  used_up: 'Claude is out of credit, so the rules answer until midnight.',
  daily_limit: 'the daily AI limit is reached, so the rules answer until midnight.',
  key_rejected: 'Claude’s key was refused, so the rules answer until a working key is in.',
};
function serviceChip(stateId) {
  const s = SERVICE[stateId] || SERVICE.off;
  return h('span', { class: `chip ${s.tone} sm` }, s.ok ? icon('check', 13, 3) : null, s.text);
}

function stage(iconName, title, status, body, backup) {
  return h(
    'div',
    { class: 'ins-stage' },
    h('div', { class: 'ins-stage-head' }, h('span', { class: 'ins-stage-icon' }, icon(iconName, 18)), h('b', {}, title), h('span', { class: 'ins-stage-status' }, status)),
    h('div', { class: 'ins-stage-body' }, body),
    h('p', { class: 'ins-stage-backup' }, h('b', {}, 'Backup: '), backup),
  );
}
const svc = (name, id, lines) => [h('b', {}, name), id ? h('code', {}, id) : null, lines.filter(Boolean).map((l) => h('span', { class: 'muted' }, l))];
const usedTimes = (n) => (n == null ? '' : n === 0 ? ' Not needed today.' : ` Used on ${n} ${n === 1 ? 'call' : 'calls'} today.`);

function renderRouting(main) {
  const have = routingSlot.get();
  if (!have || !have.data) {
    main.replaceChildren(aiHead('routing', 'What happens each time a caller speaks, and what takes over when a service stops.'), have && have.error ? failed(have.error, () => load(routingSlot, '/api/desk/routing', 'ai', () => renderRouting(main), true)) : loading());
    load(routingSlot, '/api/desk/routing', 'ai', () => renderRouting(main));
    return;
  }
  const r = have.data;
  const st = r.stages;
  const sv = r.services;
  const head = aiHead('routing', 'What happens each time a caller speaks, and what takes over when a service stops.', r.sample);

  const voiceOn = sv.voice === 'on';
  const arrow = () => h('span', { class: 'ins-arrow' }, icon('arrow', 20));
  const pipe = h(
    'div',
    { class: 'ins-pipe' },
    stage(
      'ear',
      'Hear',
      serviceChip(sv.voice),
      svc('Sarvam Saaras', st.hear.model, [`${num(st.hear.lines)} ${st.hear.lines === 1 ? 'line' : 'lines'} heard`, st.hear.ms != null ? `${secs(st.hear.ms / 1000)} typical` : null]),
      st.hear.on ? `the browser listens.${usedTimes(st.hear.backupUsed)}` : 'Sarvam isn’t set up, so the browser listens on every call.',
    ),
    arrow(),
    stage(
      'brain',
      'Understand',
      serviceChip(sv.brain),
      [
        h('div', { class: 'ins-order' }, h('span', {}, '1st'), h('span', {}, h('b', {}, 'Keyword rules'), h('span', { class: 'muted' }, `Free, instant · ${num(st.understand.rules)} ${st.understand.rules === 1 ? 'line' : 'lines'}`))),
        h(
          'div',
          { class: 'ins-order' },
          h('span', {}, '2nd'),
          h('span', {}, h('b', {}, st.understand.model), h('span', { class: 'muted' }, `If the rules aren’t sure · ${num(st.understand.claude)} ${st.understand.claude === 1 ? 'line' : 'lines'}${st.understand.ms ? ` · ${secs(st.understand.ms / 1000)}` : ''}`)),
        ),
      ],
      sv.brain === 'on'
        ? `the rules alone, if Claude fails or takes 12 s.${!st.understand.backupUsed ? ' Not needed today.' : ` Used ${plural(st.understand.backupUsed, 'time')} today.`}`
        : BRAIN_DOWN[sv.brain] || BRAIN_DOWN.off,
    ),
    arrow(),
    stage(
      'speak',
      'Speak',
      serviceChip(sv.voice),
      svc('Sarvam Bulbul v4 Flash', 'bulbul:v4-flash', ['English, Hindi, Kannada, Telugu', 'Tamil: Bulbul v3, voice Ritu', [st.speak.ms != null ? `${secs(st.speak.ms / 1000)} typical` : null, st.speak.savedPct != null ? `${st.speak.savedPct}% saved audio` : null].filter(Boolean).join(' · ')]),
      st.speak.on ? `the browser’s own voice.${usedTimes(st.hear.backupUsed)}` : 'Sarvam isn’t set up, so the browser speaks on every call.',
    ),
    arrow(),
    stage(
      'headset',
      'Hand over',
      h('a', { href: '#team', class: 'ins-link' }, 'Team'),
      svc('To a person on the desk', null, ['Emergency, complaint, or “a person, please”', `${num(st.handover.calls)} ${st.handover.calls === 1 ? 'call' : 'calls'} today${st.handover.pickUp != null ? ` · picked up in ${clockText(st.handover.pickUp)}` : ''}`]),
      'the caller waits on hold; nobody free, or 20 minutes, and we call them back.',
    ),
  );

  const w = r.wait;
  const waitParts = [
    { name: 'Hear', value: w.hear, color: COLORS.blue },
    { name: 'Understand', value: w.understand, color: COLORS.green },
    { name: 'Speak', value: w.speak, color: COLORS.amber },
  ].filter((p) => p.value != null && p.value > 0);
  const waitTotal = waitParts.reduce((a, p) => a + p.value, 0) / 1000;
  const waitRow = waitParts.length
    ? [
        h(
          'div',
          { class: 'ins-wait' },
          h('span', { class: 'ins-wait-text' }, h('b', {}, secs(waitTotal)), h('span', { class: 'muted' }, ' from the caller stopping to CarFix answering')),
          h('div', { class: 'ins-wait-bar' }, split(waitParts, 14, (p) => `${p.name}: ${secs(p.value / 1000)} on average`)),
        ),
        h('div', { class: 'ins-keys end' }, waitParts.map((p) => key(p.color, p.name, secs(p.value / 1000))), h('span', { class: 'ins-keys-end' }, 'Measured on the server; the network and playing the reply add a little more.')),
      ]
    : h('p', { class: 'muted' }, 'Wait times show here once calls have been heard and answered today.');

  const speaks = card('ins-card', h('div', { class: 'ins-card-head' }, label('Each time a caller speaks'), h('span', { class: 'muted' }, `Today · ${num(r.lines)} ${r.lines === 1 ? 'line' : 'lines'}`)), pipe, waitRow);

  // Who answers each step.
  const model = st.understand.model;
  const HOW = { problem: model, car: 'Rules, then Claude', area: 'Rules, then Claude', choose: 'Rules, then Claude', side: model, remind: 'Rules only', handoff: 'Rules, to the desk' };
  const maxLines = Math.max(1, ...r.rows.map((x) => x.rules + x.claude));
  const table = h(
    'section',
    { class: 'card ins-table' },
    h('div', { class: 'ins-card-head pad' }, label('Who answers at each step'), h('span', { class: 'ins-keys' }, key(COLORS.light, 'Rules'), key(COLORS.green, 'Claude'))),
    h('div', { class: 'ins-trow ins-thead' }, h('span', {}, 'Step of the call'), h('span', {}, 'Answered by'), h('span', {}, 'Lines today'), h('span', { class: 'num' }, 'Typical'), h('span', { class: 'num' }, 'Cost')),
    r.rows.map((x) => {
      const lines = x.rules + x.claude;
      const typicalText = x.sec ? secs(x.sec) : x.id === 'handoff' ? 'at once' : x.rules ? 'instant' : '–';
      return h(
        'div',
        { class: 'ins-trow' },
        h('span', { class: 'ins-step' }, h('b', {}, x.label), x.sub ? h('small', {}, x.sub) : null),
        h('span', { class: 'muted' }, HOW[x.id]),
        h(
          'span',
          { class: 'ins-lines' },
          lines
            ? h(
                'span',
                { class: 'ins-split thin', style: { width: `${(lines / maxLines) * 100}%` }, title: `${x.rules} answered by the rules, ${x.claude} by Claude${x.backup ? ` (${x.backup} as Claude’s backup)` : ''}` },
                x.rules ? h('span', { style: { flex: String(x.rules), background: COLORS.light } }) : null,
                x.claude ? h('span', { style: { flex: String(x.claude), background: COLORS.green } }) : null,
              )
            : null,
          h('small', {}, lines ? `${plural(x.rules, 'rule')} · ${num(x.claude)} Claude` : 'None today'),
        ),
        h('span', { class: 'num' }, typicalText),
        h('b', { class: 'num' }, x.rupees ? money(x.rupees) : '₹0'),
      );
    }),
  );

  const hk = r.haiku;
  const worth = h(
    'section',
    { class: 'card ins-card ins-worth' },
    label('Worth trying'),
    hk
      ? [
          h('b', { class: 'ins-worth-title' }, 'Claude Haiku 5.5 for “Pick a time” and “Which car”'),
          h(
            'p',
            { class: 'muted' },
            `Short replies from a fixed list. These ${num(hk.lines)} ${hk.lines === 1 ? 'line' : 'lines'} cost ${money(hk.rupees)} today on ${hk.model}. Haiku 5.5 is ${hk.times} times cheaper to read: $${hk.haikuPrice.input.toFixed(2)} in, $${hk.haikuPrice.output.toFixed(2)} out per million tokens, about ${money(hk.haikuRupees)} for the same lines.`,
          ),
          h('p', {}, 'Try it on recorded calls first, and switch only if it picks the same answers.'),
        ]
      : h('p', { class: 'muted' }, 'Nothing to try yet: Claude hasn’t answered “Pick a time” or “Which car” today.'),
  );

  const stops = h(
    'section',
    { class: 'card ins-card ins-stops' },
    label('If a service stops'),
    h('div', { class: 'ins-now' }, h('span', {}, 'Sarvam voice ', serviceChip(sv.voice)), h('span', {}, 'Claude ', serviceChip(sv.brain))),
    h('p', {}, h('b', {}, 'Out of credit: '), h('span', { class: 'muted' }, 'the free rules and the browser’s voice take over until midnight.')),
    h('p', {}, h('b', {}, 'Key refused: '), h('span', { class: 'muted' }, 'the free rules answer until a working key is in.')),
    h('p', {}, h('b', {}, 'Daily limit reached: '), h('span', { class: 'muted' }, `${num(sv.used)} of ${num(sv.limit)} AI calls used today. After that, new calls use the free rules and the browser’s voice.`)),
  );

  main.replaceChildren(head, h('div', { class: 'ins-page' }, speaks, h('div', { class: 'ins-row2 table' }, table, h('div', { class: 'ins-stack-col' }, worth, stops))));
}

page('ai', {
  render: (main, params) => (params[0] === 'routing' ? renderRouting(main) : renderSpend(main)),
  refresh: (main, params) => (params[0] === 'routing' ? load(routingSlot, '/api/desk/routing', 'ai', () => renderRouting(main)) : load(aiSlot, '/api/desk/ai', 'ai', () => renderSpend(main))),
});

/* ---------- Team ---------- */

function statusText(p) {
  if (p.state === 'call' && p.since) return h('span', {}, 'On a call · ', sinceEl(p.since));
  if (p.state === 'away' && p.awayUntil) return `Away · back ${timeOf(p.awayUntil)}`;
  return STATE_TEXT[p.state];
}

function nowText(p) {
  if (p.onCall) return h('a', { href: `#call/${encodeURIComponent(p.onCall.callId)}`, class: 'ins-link' }, [p.onCall.caller, p.onCall.job].filter(Boolean).join(' · '));
  if (p.state === 'away') return p.awayUntil ? `Back ${timeOf(p.awayUntil)}` : 'Away';
  // The roster says "On till 9 pm" even before they sign in; Status already says they're off.
  if (p.state === 'off') return p.shift && /^On till/.test(p.shift) ? `Shift ${p.shift.slice(3)}` : p.shift || '–';
  return '–';
}

async function decideAlias(item, approve) {
  try {
    await api('/api/desk/aliases', { key: item.key, approve });
    toast(approve ? `The assistant now knows ${item.alias} is in ${item.area}.` : `${item.alias} won’t be learned.`, approve ? 'green' : '');
    refreshData();
  } catch (err) {
    toast(err.message, 'red');
  }
}

function renderTeam(main) {
  const d = state.data;
  const team = d.team;
  const t = team.tiles;
  const meId = state.me && state.me.id;
  const lead = Boolean((state.me && state.me.lead) || (d.people.find((p) => p.id === meId) || {}).lead);

  const states = [t.free && `${t.free} free`, t.call && `${t.call} on a call`, t.away && `${t.away} away`].filter(Boolean).join(' · ') || 'Nobody is signed in';
  const unc = t.uncovered;
  const uncText = unc.length
    ? listText(unc.map((l) => (l.busy.length ? `${l.name} (${listText(l.busy)} on a call)` : l.name)))
    : 'Every call language has someone free';
  const tiles = h(
    'div',
    { class: 'tiles' },
    tile('On the desk now', h('span', {}, num(t.on), h('small', {}, ` of ${num(t.of)}`)), states),
    tile('Typical wait for a person', t.waitToday != null ? clockText(t.waitToday) : '–', t.waitToday != null || t.waitWeek != null ? `Today${t.waitWeek != null ? ` · ${clockText(t.waitWeek)} last week` : ''}` : 'Nobody handed over yet'),
    tile('Calls people took today', num(t.taken), t.handed ? `${num(t.handed)} handed over by the assistant` : 'None handed over yet'),
    tile(unc.length === 1 ? 'Language with no one free' : 'Languages with no one free', num(unc.length), uncText),
  );

  const rows = team.people.map((p) =>
    h(
      'div',
      { class: `ins-prow ${p.state === 'off' ? 'off' : ''}`.trim() },
      h('span', { class: 'ins-person' }, avatar(p, 36), h('span', {}, h('b', {}, p.name, p.id === meId ? h('span', { class: 'muted' }, ' (you)') : null), p.lead ? h('small', {}, 'Desk lead') : null)),
      h('span', { class: 'ins-status' }, presence(p.state), statusText(p)),
      h('span', { class: 'ins-langs' }, p.speaksNames.map((l) => chip(l, 'grey', 'sm'))),
      h('span', { class: 'muted ins-now-col' }, nowText(p)),
      h('span', { class: 'num' }, num(p.taken)),
      h('span', { class: 'num muted' }, p.pickUp != null ? clockText(p.pickUp) : '–'),
    ),
  );
  const people = h(
    'section',
    { class: 'card ins-people' },
    h('div', { class: 'ins-prow ins-thead' }, h('span', {}, 'Person'), h('span', {}, 'Status'), h('span', {}, 'Speaks'), h('span', {}, 'Now'), h('span', { class: 'num' }, 'Taken'), h('span', { class: 'num' }, 'Pick-up')),
    rows,
  );

  const MARK = { free: ['check', 'ok'], busy: ['alert', 'thin'], none: ['x', 'none'] };
  const covered = section(
    'Languages covered right now',
    null,
    h(
      'div',
      { class: 'ins-cover' },
      team.covered.map((l) => {
        const [ic, tone] = MARK[l.state];
        const who = l.state === 'free' ? [h('span', {}, listText(l.free)), ` ${l.free.length === 1 ? 'is' : 'are'} free`] : l.state === 'busy' ? [h('span', {}, listText(l.busy)), ` ${l.busy.length === 1 ? 'is' : 'are'} on a call`] : [h('span', {}, 'No one'), ' signed in speaks it'];
        return h('div', { class: 'ins-cover-row' }, h('span', { class: `ins-mark ${tone}`, 'aria-label': tone === 'ok' ? 'covered' : tone === 'thin' ? 'busy' : 'not covered' }, icon(ic, 16, 2.5)), h('b', {}, l.name), h('span', { class: 'muted' }, who));
      }),
    ),
    !t.free
      ? h('p', { class: 'ins-small' }, 'No one is free: a caller handed over now waits on hold; with nobody on the desk they are told we’ll call them back, and it shows in Callbacks.')
      : unc.length
        ? h('p', { class: 'ins-small' }, `A ${unc[0].name} caller on hold now goes to everyone who is free, since no one free speaks it.`)
        : null,
  );

  const offerFirst = d.offerFirstSeconds || 45;
  const holdMax = d.holdMaxMinutes || 20;
  const RULES = [
    ['The caller waits on hold', `Hold music, and a line every 20 seconds telling them where they are. Take the call and you are on the line with them here.`],
    ['Emergencies go to everyone who is free', 'The first to take it gets it. Everyone else sees who did.'],
    ['Everything else goes first to one person who speaks the language', `Whoever has been free longest, for ${offerFirst} seconds; then to everyone free. If nobody free speaks it, to everyone free at once.`],
    [`Nobody on the desk, or ${holdMax} minutes on hold`, 'The caller is told we’ll call them back on their number, and the call ends. It waits in Callbacks in Needs you.'],
    ['One call, one person', 'Once someone takes a call it leaves everyone else’s list, so no caller is rung twice.'],
  ];
  const rules = section(
    'Who gets which call',
    null,
    h(
      'ol',
      { class: 'ins-rules' },
      RULES.map(([head, sub], i) => h('li', {}, h('span', { class: 'ins-rule-n' }, String(i + 1)), h('span', {}, h('b', {}, head), h('span', { class: 'muted' }, sub)))),
    ),
  );

  // Place names the desk taught the assistant.
  const aliases = d.aliases || [];
  const learned = section(
    'Names the assistant learned',
    lead ? h('span', { class: 'muted' }, 'You approve these as desk lead') : h('span', { class: 'muted' }, 'A desk lead approves these'),
    h(
      'div',
      { class: 'ins-aliases' },
      aliases.map((x) =>
        h(
          'div',
          { class: 'ins-alias' },
          h('span', { class: 'ins-alias-name' }, h('b', {}, x.alias), icon('arrow', 15), h('b', {}, x.area)),
          h('span', { class: 'muted' }, x.approvedAt ? `Taught by ${x.by} · approved by ${x.approvedBy}` : `Taught by ${x.by} · waiting for a desk lead`),
          x.approvedAt
            ? chip('Learned', 'green', 'sm')
            : lead
              ? h('span', { class: 'ins-alias-actions' }, btn('Approve', { kind: 'outline', size: 'sm', on: () => decideAlias(x, true) }), btn('Reject', { kind: 'ghost', size: 'sm', on: () => decideAlias(x, false) }))
              : chip('Waiting', 'amber', 'sm'),
        ),
      ),
    ),
  );

  main.replaceChildren(
    pageHead('Team', 'Who is on the desk, what they speak, and who gets which call.', h('span', { class: 'muted ins-head-note' }, 'Everyone signs in with their own CarFix account. Ask the person who runs CarFix to add someone.')),
    h('div', { class: 'ins-page' }, tiles, people, h('div', { class: 'ins-row2 team' }, covered, rules), aliases.length ? learned : null, settingsCard()),
  );
}

/* ---------- the desk's settings ---------- */

const settingsForm = { value: null, busy: false, error: '', seenAt: undefined };

/** "Minimum notice": how soon a visit can be booked from now. Applies at once, for the assistant too. */
function settingsCard() {
  const st = state.data.settings || {};
  const current = Number(st.minNoticeMinutes);
  // Someone changed it (here or on another screen): show theirs, unless you are typing.
  if (settingsForm.seenAt !== st.updatedAt && document.activeElement?.id !== 'min-notice') settingsForm.value = null;
  settingsForm.seenAt = st.updatedAt;
  if (settingsForm.value == null) settingsForm.value = Number.isFinite(current) ? current : 90;
  const input = h('input', {
    class: 'input',
    type: 'number',
    id: 'min-notice',
    min: 0,
    max: 1440,
    step: 15,
    value: String(settingsForm.value),
    'aria-label': 'Minimum notice in minutes',
    style: { width: '110px' },
    on: { input: (e) => (settingsForm.value = e.target.value) },
  });
  const changed = Number(settingsForm.value) !== current;
  return section(
    'Desk settings',
    st.updatedAt ? h('span', { class: 'muted' }, `Changed ${timeOf(st.updatedAt)}${st.updatedBy ? ` by ${st.updatedBy}` : ''}`) : null,
    h(
      'div',
      { class: 'ins-setting' },
      h('span', {}, h('b', {}, 'Minimum notice'), h('span', { class: 'muted' }, ' The earliest a visit can start, counted from now. The assistant, the app and the desk all use it at once.')),
      h('span', { class: 'ins-setting-field' }, input, h('span', { class: 'muted' }, 'minutes'), btn(settingsForm.busy ? 'Saving…' : 'Save', { kind: changed ? 'primary' : 'outline', size: 'sm', disabled: settingsForm.busy || !changed, on: saveSettings })),
    ),
    settingsForm.error ? h('p', { class: 'form-error', role: 'alert' }, settingsForm.error) : null,
  );
}

async function saveSettings() {
  const n = Math.round(Number(settingsForm.value));
  if (!Number.isFinite(n) || n < 0 || n > 1440) {
    settingsForm.error = 'Between 0 and 1440 minutes (a day).';
    return refreshTeam();
  }
  settingsForm.busy = true;
  settingsForm.error = '';
  refreshTeam();
  try {
    await api('/api/desk/settings', { minNoticeMinutes: n }, 'PUT');
    settingsForm.value = null;
    toast(`Minimum notice is ${n} minutes now.`, 'green');
    await refreshData();
  } catch (err) {
    settingsForm.error = err.message;
  }
  settingsForm.busy = false;
  refreshTeam();
}

function refreshTeam() {
  if (state.route.page === 'team') renderTeam(document.getElementById('main'));
}

page('team', {
  render: (main) => renderTeam(main),
  // Live updates redraw the page; keep the settings field focused while typing.
  refresh: (main) => {
    const focused = document.activeElement && document.activeElement.id;
    renderTeam(main);
    if (focused) document.getElementById(focused)?.focus();
  },
});
