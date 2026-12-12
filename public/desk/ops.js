/*
  CarFix service desk: the day-to-day pages.

  Live calls        every call the assistant is on right now, and what it has so far
  Bookings          the day board: one row per mechanic, one column per visit window;
                    a visit opens in a drawer (#bookings/<id>) to ring, move, reassign or cancel
  Not serviceable   callers from cities we don't serve yet, by city
  All calls         today's calls and how each ended; a call opens with its whole conversation

  Every caller's words go into the page as text (never as HTML).
*/

import {
  h,
  icon,
  api,
  state,
  page,
  go,
  refreshData,
  drawer,
  toast,
  btn,
  chip,
  card,
  tile,
  pageHead,
  tabs,
  empty,
  livePill,
  avatar,
  label,
  callerName,
  wanted,
  ending,
  isBooked,
  phoneLink,
  phoneText,
  inr,
  inrRange,
  when,
  timeOf,
  clockText,
  sinceEl,
  minsText,
  cap,
  isToday,
  REASON_LONG,
  OUTCOME,
  slotWatchers,
} from './core.js';

/** Flags the server puts on a booking for the desk, as chips. */
const FLAG = {
  urgent_reassign: ['Urgent: needs a mechanic', 'red'],
  reassign: ['Needs a mechanic', 'red'],
  price_above_range: ['Price above the range', 'amber'],
  customer_wants_desk: ['Wants the desk to call', 'amber'],
  customer_not_here: ['Customer not here', 'grey'],
};
const flagChips = (b) => (b.flags || []).map((f) => (FLAG[f] ? chip(FLAG[f][0], FLAG[f][1]) : null));
const hasFlag = (b, f) => (b.flags || []).includes(f);

/* ---------- shared bits ---------- */

const LANG = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu' };
/** The call's language in English (the server's name is in the language's own script). */
const langName = (c) => LANG[c.languageId] || (/^[\x00-\x7F]+$/.test(c.language || '') ? c.language : '') || 'Unknown';
const SLOTS = [9, 11, 13, 15, 17];
const OPEN = ['booked', 'confirmed'];
const AT_WORK = ['on_the_way', 'arrived', 'quoted', 'approved'];

const istDate = (ms = Date.now()) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dateName = (date, opts) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', ...opts }).format(new Date(`${date}T00:00:00Z`));
function dayTab(date) {
  const today = istDate();
  if (date === today) return 'Today';
  if (date === addDays(today, 1)) return `${dateName(date, { weekday: 'short' })} ${dateName(date, { day: 'numeric' })}`;
  return `${dateName(date, { weekday: 'short' })} ${dateName(date, { day: 'numeric' })}`;
}
function windowText(hour) {
  const end = hour + 2;
  const n = (x) => x % 12 || 12;
  const ap = (x) => (x < 12 ? 'am' : 'pm');
  return ap(hour) === ap(end) ? `${n(hour)}–${n(end)} ${ap(end)}` : `${n(hour)} ${ap(hour)}–${n(end)} ${ap(end)}`;
}
const startText = (hour) => `${hour % 12 || 12} ${hour < 12 ? 'am' : 'pm'}`;
/** "Today, 3–5 pm" / "Mon 14, 9–11 am"; mid-sentence, "today, 3–5 pm". */
function slotText(slot, inSentence = false) {
  const today = istDate();
  const day = slot.date === today ? 'Today' : slot.date === addDays(today, 1) ? 'Tomorrow' : dayTab(slot.date);
  return `${inSentence && /^To/.test(day) ? day.toLowerCase() : day}, ${windowText(slot.startHour)}`;
}

const digits = (t) => String(t || '').replace(/\D/g, '');
function matches(q, ...fields) {
  const query = String(q || '').trim().toLowerCase();
  if (!query) return true;
  const qd = digits(query);
  return fields.some((f) => {
    if (!f) return false;
    const text = String(f).toLowerCase();
    if (text.includes(query)) return true;
    return qd.length >= 3 && digits(f).includes(qd);
  });
}

/** A search box that keeps its own text across redraws. */
function searchBox(placeholder, value, onInput, id) {
  const input = h('input', { class: 'input', type: 'search', placeholder, value, 'aria-label': placeholder, id, autocomplete: 'off' });
  input.addEventListener('input', () => onInput(input.value));
  return h('label', { class: 'input-icon search' }, icon('search', 17), input);
}

/** Keep focus and the caret in a search box when its page redraws. */
function keepFocus(id, fn) {
  const el = document.getElementById(id);
  const had = el && document.activeElement === el ? el.selectionStart : null;
  fn();
  if (had !== null) {
    const again = document.getElementById(id);
    if (again) {
      again.focus();
      try {
        again.setSelectionRange(had, had);
      } catch {
        /* not a text field */
      }
    }
  }
}

const dot = (tone = '') => h('span', { class: `ops-dot ${tone}`.trim() });

/** Put a list of pieces (nested lists and nulls allowed, as with h()) into an element. */
const fill = (el, kids) => el.replaceChildren(...[kids].flat(Infinity).filter((k) => k != null && k !== false));

/* ====================================================================== */
/* Live calls                                                              */
/* ====================================================================== */

const STEPS = ['Problem', 'Car', 'Where', 'Price', 'Booked'];
const STEP_AT = { problem: 0, car: 1, area: 2, lastArea: 2, city: 2, choose: 3 };

function stepWords(c) {
  switch (c.step) {
    case 'problem':
      return c.followUps ? 'Asking a follow-up about the problem' : 'Asking what’s wrong';
    case 'car':
      return 'Asking which car';
    case 'area':
      return 'Asking where the car is';
    case 'lastArea':
      return 'Checking the car is at the usual place';
    case 'city':
      return 'Asking which city';
    case 'choose':
      return 'Price told, waiting for a yes';
    case 'remind':
      return 'Asked: keep it, change the time or cancel?';
    case 'remindTime':
      return 'Asking for a new time';
    case 'remindMove':
      return 'Offering a new time';
    case 'remindCancel':
      return 'Checking they want to cancel';
    default:
      return 'Finishing the call';
  }
}

function stepper(names, at) {
  return h(
    'ol',
    { class: 'ops-steps' },
    names.map((name, i) =>
      h(
        'li',
        { class: i < at ? 'done' : i === at ? 'on' : '' },
        h('span', { class: 'ops-step-dot' }, i < at ? icon('check', 13, 3) : null),
        h('span', { class: 'ops-step-name' }, name),
      ),
    ),
  );
}

function facts(rows) {
  return h(
    'dl',
    { class: 'ops-facts' },
    rows.map(([k, v]) => [h('dt', {}, k), h('dd', { class: v ? '' : 'none' }, v || 'Not given yet')]),
  );
}

function priceTold(c) {
  const o = c.offer;
  if (!o) return null;
  if (o.kind === 'inspect' && o.visitFee) return `${inr(o.visitFee)} visit fee`;
  return inrRange(o.low, o.high);
}

function lastCallerLine(c) {
  const lines = (c.transcript || []).filter((t) => t.who === 'caller');
  return lines.length ? lines[lines.length - 1].text : null;
}

function liveCard(c) {
  const reminder = c.kind === 'reminder';
  const b = reminder && c.reminderFor ? state.data.bookings.find((x) => x.id === c.reminderFor) : null;
  const sub = reminder
    ? [b ? `Booking ${b.id}` : `Booking ${c.reminderFor || ''}`, b ? `${b.slot.label}${b.mechanic ? ` with ${b.mechanic.firstName}` : ''}` : null].filter(Boolean).join(' · ')
    : c.customer && c.customer.phone
      ? [phoneText(c.customer.phone), c.area && c.area.city].filter(Boolean).join(' · ')
      : 'No number yet';
  const at = reminder ? (c.step === 'remind' ? 1 : c.step === 'done' ? 2 : 1) : STEP_AT[c.step] ?? 0;
  const rows = reminder
    ? [
        ['Visit', b ? cap(b.jobs.join(', ')) : c.job ? cap(c.job.name) : null],
        ['Where', b ? b.area : c.area && c.area.name],
        ['Mechanic', b && b.mechanic ? b.mechanic.firstName : null],
        ['Rang by', b && b.reminder ? `${b.reminder.by === 'desk' ? 'The desk' : 'The assistant'}, ${timeOf(b.reminder.at)}` : 'The assistant'],
      ]
    : [
        ['Job', c.job ? cap(c.job.name) : null],
        ['Car', c.car && c.car.name !== 'Not given' ? c.car.name : null],
        ['Where', c.area && c.area.name !== 'Area not given' ? c.area.name : null],
        ['Price told', priceTold(c)],
        ['Time offered', c.offer && c.offer.slot ? cap(c.offer.slot) : null],
      ];
  const said = lastCallerLine(c);
  return card(
    'ops-live',
    h(
      'div',
      { class: 'ops-live-top' },
      chip(langName(c), 'grey', 'sm'),
      reminder ? chip('Reminder call', 'green', 'sm') : null,
      h('span', { class: 'ops-live-time' }, dot('green'), sinceEl(c.startedAt)),
    ),
    h('div', { class: 'ops-live-who' }, h('b', {}, callerName(c)), h('span', {}, sub)),
    stepper(reminder ? ['Asked', 'Answer', 'Done'] : STEPS, at),
    h('p', { class: 'ops-live-now' }, stepWords(c)),
    facts(rows),
    h('div', { class: 'ops-said' }, label('Just said'), said ? h('p', { class: 'ops-said-text' }, `“${said}”`) : h('p', { class: 'muted' }, 'Nothing yet')),
    h('div', { class: 'ops-live-foot' }, btn('Open the call', { kind: 'link', on: () => openCall(c.callId) }), icon('arrow', 16)),
  );
}

function finishedTable(list) {
  return card(
    'ops-finished',
    h('div', { class: 'ops-card-head' }, label('Just finished'), h('a', { href: '#calls', class: 'ops-head-link' }, 'All calls')),
    list.length
      ? h(
          'table',
          { class: 'ops-table compact' },
          h(
            'tbody',
            {},
            list.map((c) =>
              h(
                'tr',
                { class: 'click', on: { click: () => openCall(c.callId) } },
                h('td', { class: 'muted ops-nowrap' }, timeOf(c.startedAt)),
                h('td', {}, h('b', {}, callerName(c))),
                h('td', { class: 'muted' }, langName(c)),
                h('td', {}, wanted(c)),
                h('td', {}, endingChip(c)),
                h('td', { class: 'num muted' }, clockText(c.durationSec)),
              ),
            ),
          ),
        )
      : h('p', { class: 'muted ops-pad' }, 'No calls have finished yet today.'),
  );
}

function renderLive(main) {
  const calls = state.data.calls;
  const now = calls.filter((c) => c.status === 'in_progress');
  const done = calls.filter((c) => c.status !== 'in_progress' && c.kind !== 'reminder' && isToday(c.startedAt)).slice(0, 5);
  const sub = now.length
    ? `The assistant is talking to ${now.length === 1 ? '1 person' : `${now.length} people`} right now. What it has updates as they speak.`
    : 'Nobody is on a call with the assistant right now.';
  main.replaceChildren(
    pageHead('Live calls', sub, livePill()),
    now.length ? h('div', { class: 'ops-live-grid' }, now.map(liveCard)) : card('ops-quiet', empty('No calls right now', 'When someone calls, you’ll see what the assistant has worked out so far, live.')),
    finishedTable(done),
  );
}

page('live', {
  render: renderLive,
  refresh: (main) => {
    renderLive(main);
    refreshCallDrawer();
  },
});

/* ====================================================================== */
/* All calls, and one call in a drawer                                    */
/* ====================================================================== */

const callsView = { filter: 'all', q: '' };

function endingChip(c) {
  const e = ending(c);
  return chip(e.text, e.tone, 'sm');
}

function endedAs(c) {
  if (c.kind === 'reminder') return 'reminder';
  if (isBooked(c)) return 'booked';
  if (c.status === 'quoted') return 'quoted';
  if (c.status === 'not_served') return 'not_served';
  if (c.status === 'handoff') return 'handoff';
  if (c.status === 'in_progress') return 'live';
  return 'hung_up';
}

const ENDED = [
  { id: 'booked', text: 'Booked', tone: 'g' },
  { id: 'quoted', text: 'Price only', tone: 'lg' },
  { id: 'not_served', text: 'Not serviceable now', tone: 'gr' },
  { id: 'handoff', text: 'Handed to a person', tone: 'am' },
  { id: 'hung_up', text: 'Hung up', tone: 'pa' },
];

function callsBody() {
  const all = state.data.calls;
  const todays = all.filter((c) => isToday(c.startedAt));
  const inbound = todays.filter((c) => c.kind !== 'reminder');
  const reminders = todays.length - inbound.length;
  const booked = inbound.filter(isBooked).length;
  const byDesk = inbound.filter((c) => c.desk && c.desk.outcome === 'booked').length;
  const finished = inbound.filter((c) => c.status !== 'in_progress' && c.status !== 'abandoned');
  const sorted = finished.filter((c) => ['booked', 'quoted', 'not_served'].includes(c.status)).length;
  const lengths = inbound.filter((c) => c.status !== 'in_progress' && Number.isFinite(c.durationSec)).map((c) => c.durationSec);
  const avg = lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : null;
  const t = state.data.today;

  const counts = Object.fromEntries(ENDED.map((e) => [e.id, inbound.filter((c) => endedAs(c) === e.id).length]));
  const total = ENDED.reduce((s, e) => s + counts[e.id], 0);

  const searching = callsView.q.trim().length > 0;
  const pool = searching
    ? all.filter((c) => matches(callsView.q, c.customer && c.customer.name, c.customer && c.customer.phone, c.booking && c.booking.id, c.reminderFor))
    : todays;
  const tabList = [
    { id: 'all', text: 'All', n: pool.length },
    { id: 'booked', text: 'Booked', n: pool.filter((c) => endedAs(c) === 'booked').length },
    { id: 'handoff', text: 'Handed to a person', n: pool.filter((c) => endedAs(c) === 'handoff').length },
    { id: 'not_served', text: 'Not serviceable', n: pool.filter((c) => endedAs(c) === 'not_served').length },
    { id: 'hung_up', text: 'Hung up', n: pool.filter((c) => endedAs(c) === 'hung_up').length },
    { id: 'reminder', text: 'Reminder calls', n: pool.filter((c) => c.kind === 'reminder').length },
  ];
  const rows = pool.filter((c) => (callsView.filter === 'reminder' ? c.kind === 'reminder' : callsView.filter === 'all' || endedAs(c) === callsView.filter));

  return [
    h(
      'div',
      { class: 'tiles' },
      tile('Calls today', String(inbound.length), reminders ? `${reminders} more ${reminders === 1 ? 'was a reminder call' : 'were reminder calls'}` : 'No reminder calls yet'),
      tile('Booked', String(booked), inbound.length ? `${Math.round((100 * booked) / inbound.length)}% of calls${byDesk ? ` · ${byDesk} by the desk` : ''}` : '—'),
      tile('Sorted without a person', t.sortedPct == null ? '–' : `${t.sortedPct}%`, finished.length ? `${sorted} of ${finished.length} finished calls` : 'No finished calls yet'),
      tile('Average call', avg == null ? '–' : clockText(avg), 'From hello to the end'),
    ),
    card(
      'ops-ended',
      label('How the calls ended'),
      total
        ? h(
            'div',
            { class: 'ops-stack', role: 'img', 'aria-label': ENDED.map((e) => `${e.text} ${counts[e.id]}`).join(', ') },
            ENDED.filter((e) => counts[e.id]).map((e) => h('span', { class: `ops-seg ${e.tone}`, title: `${e.text}: ${counts[e.id]}`, style: { flex: String(counts[e.id]) } })),
          )
        : h('div', { class: 'ops-stack empty' }),
      h(
        'div',
        { class: 'ops-legend' },
        ENDED.map((e) => h('span', {}, h('span', { class: `ops-key ${e.tone}` }), e.text, ' ', h('b', {}, String(counts[e.id])))),
      ),
    ),
    h('div', { class: 'ops-filter' }, tabs(tabList, callsView.filter, (id) => {
      callsView.filter = id;
      drawCallsBody();
    }), searching ? h('span', { class: 'muted' }, 'Searching every recent call, not just today') : null),
    card(
      'ops-table-card',
      rows.length
        ? h(
            'table',
            { class: 'ops-table' },
            h('thead', {}, h('tr', {}, ['Time', 'Caller', 'Language', 'What they wanted', 'How it ended', 'Length', 'Understood by'].map((t2, i) => h('th', { class: i === 5 ? 'num' : '' }, t2)))),
            h(
              'tbody',
              {},
              rows.map((c) =>
                h(
                  'tr',
                  { class: 'click', tabindex: '0', on: { click: () => openCall(c.callId), keydown: (e) => e.key === 'Enter' && openCall(c.callId) } },
                  h('td', { class: 'muted ops-nowrap' }, isToday(c.startedAt) ? timeOf(c.startedAt) : when(c.startedAt)),
                  h('td', {}, h('b', {}, callerName(c))),
                  h('td', { class: 'muted' }, langName(c)),
                  h('td', {}, c.kind === 'reminder' ? `Reminder for ${c.reminderFor || 'a booking'}` : wanted(c)),
                  h('td', {}, endingChip(c)),
                  h('td', { class: 'num muted' }, c.status === 'in_progress' ? sinceEl(c.startedAt) : clockText(c.durationSec)),
                  h('td', { class: 'muted' }, c.understoodBy === 'claude' ? 'Claude' : 'Rules'),
                ),
              ),
            ),
          )
        : empty(searching ? 'No calls match' : 'No calls here yet', searching ? 'Try a name, a number or a booking id.' : null),
    ),
  ];
}

function drawCallsBody() {
  const body = document.getElementById('ops-calls-body');
  if (body) keepFocus('ops-calls-q', () => fill(body, callsBody()));
}

function renderCalls(main) {
  const today = new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' });
  main.replaceChildren(
    pageHead(
      'All calls',
      `Today, ${today}. Every call the assistant took, and how it ended.`,
      [
        livePill(),
        searchBox('Name, number or booking', callsView.q, (v) => {
          callsView.q = v;
          drawCallsBody();
        }, 'ops-calls-q'),
      ],
    ),
    h('div', { id: 'ops-calls-body', class: 'ops-stack-page' }, callsBody()),
  );
}

page('calls', {
  render: renderCalls,
  refresh: () => {
    drawCallsBody();
    refreshCallDrawer();
  },
});

/* ---------- one call ---------- */

let openCallId = null;

function openCall(callId) {
  const c = state.data.calls.find((x) => x.callId === callId);
  if (!c) return;
  openCallId = callId;
  const box = h('div', { class: 'ops-drawer', id: 'ops-call-drawer' }, callDrawer(c));
  drawer.open(box, () => {
    openCallId = null;
  });
}

function refreshCallDrawer() {
  if (!openCallId) return;
  const box = document.getElementById('ops-call-drawer');
  const c = state.data.calls.find((x) => x.callId === openCallId);
  if (!box || !c) return;
  const panel = box.closest('.drawer-panel');
  const top = panel ? panel.scrollTop : 0;
  fill(box, callDrawer(c));
  if (panel) panel.scrollTop = top;
}

function callDrawer(c) {
  const e = ending(c);
  const reminder = c.kind === 'reminder';
  const rows = reminder
    ? [
        ['About', c.reminderFor ? `Booking ${c.reminderFor}` : 'A booking'],
        ['Answer', { kept: 'Kept the time', moved: 'Moved the visit', cancelled: 'Cancelled the visit', none: 'No decision' }[c.outcome] || 'Still on the call'],
      ]
    : [
        ['Wanted', c.job ? cap(c.job.name) : c.summary || c.problem || null],
        ['In their words', c.problem ? `“${c.problem}”` : null],
        ['Car', c.car && c.car.name !== 'Not given' ? c.car.name : null],
        ['Where', c.area && c.area.name !== 'Area not given' ? [c.area.name, c.area.city].filter(Boolean).join(', ') : null],
        ['Price told', priceTold(c)],
        ['Time offered', c.offer && c.offer.slot ? cap(c.offer.slot) : null],
      ];
  const handed = c.handoffReason
    ? h(
        'div',
        { class: 'ops-box amber' },
        h('b', {}, REASON_LONG[c.handoffReason] || 'Handed to a person'),
        h(
          'p',
          {},
          [
            c.handedAt ? `Handed over at ${timeOf(c.handedAt)}.` : null,
            c.takenBy ? `${c.takenBy.name} took it${c.takenBy.at && c.handedAt ? ` ${waitWords(c.takenBy.at - c.handedAt)} later` : ''}${c.desk && c.desk.outcome === 'booked' && c.desk.by === c.takenBy.name ? ' and booked it' : ''}.` : 'Nobody has taken it yet.',
            c.desk && c.desk.outcome && !(c.desk.outcome === 'booked' && c.takenBy && c.desk.by === c.takenBy.name)
              ? c.desk.outcome === 'booked'
                ? `${c.desk.by} booked it.`
                : `${c.desk.by}: ${OUTCOME[c.desk.outcome] || 'finished'}.`
              : null,
          ]
            .filter(Boolean)
            .join(' '),
        ),
        c.handoffNote ? h('p', { class: 'muted' }, c.handoffNote) : null,
      )
    : null;
  const lines = c.transcript || [];
  return [
    h('div', { class: 'ops-d-top' }, chip(e.text, e.tone), chip(langName(c), 'grey'), c.booking ? h('span', { class: 'ops-d-id' }, c.booking.id) : null, closeX()),
    h('div', { class: 'ops-d-title' }, h('h2', {}, reminder ? `${callerName(c)} · reminder call` : callerName(c)), h('p', {}, [when(c.startedAt), c.status === 'in_progress' ? 'on the call now' : `${clockText(c.durationSec)} long`, c.understoodBy === 'claude' ? 'understood by Claude' : 'understood by the rules'].join(' · '))),
    c.customer && c.customer.phone ? h('p', { class: 'ops-d-phone' }, icon('phone', 16), phoneLink(c.customer.phone)) : null,
    handed,
    h('div', { class: 'ops-rows' }, rows.map(([k, v]) => h('div', { class: 'ops-row' }, h('span', { class: 'k' }, k), h('span', { class: v ? 'v' : 'v none' }, v || '—')))),
    c.booking || (reminder && c.reminderFor)
      ? h(
          'div',
          { class: 'ops-box green' },
          h('b', {}, `Booking ${c.booking ? c.booking.id : c.reminderFor}`),
          c.booking ? h('p', {}, [c.booking.slot ? cap(c.booking.slot) : null, c.booking.mechanic ? `with ${c.booking.mechanic}` : null, c.booking.by ? `booked by ${c.booking.by}` : null].filter(Boolean).join(' · ')) : null,
          btn('Open the booking', { kind: 'outline', size: 'sm', on: () => go('bookings', c.booking ? c.booking.id : c.reminderFor) }),
        )
      : null,
    label(`The call · ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`),
    lines.length
      ? h(
          'div',
          { class: 'convo' },
          lines.map((t) => [h('span', { class: 'who' }, t.who === 'caller' ? callerName(c) : 'Assistant'), h('div', { class: `bubble ${t.who === 'caller' ? 'caller' : ''}`.trim() }, t.text)]),
        )
      : h('p', { class: 'muted' }, 'Nothing was said.'),
  ];
}

function waitWords(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec} seconds` : sec < 3600 ? `${Math.round(sec / 60)} min` : `${Math.round(sec / 360) / 10} hours`;
}

function closeX() {
  return h('button', { type: 'button', class: 'ops-x', 'aria-label': 'Close', on: { click: () => drawer.close() } }, icon('x', 20));
}

/* ====================================================================== */
/* Bookings: the day board                                                 */
/* ====================================================================== */

const board = { day: null, q: '', highlight: null };
let cityIds = null; // "Bengaluru" -> "bengaluru", from /api/config

async function loadCities() {
  if (cityIds) return cityIds;
  try {
    const cfg = await fetch('/api/config', { cache: 'no-store' }).then((r) => r.json());
    cityIds = new Map((cfg.cities || []).map((c) => [c.name.toLowerCase(), c.id]));
  } catch {
    cityIds = new Map();
  }
  return cityIds;
}
const cityId = (b) => (cityIds && cityIds.get(String(b.city || '').toLowerCase())) || String(b.city || '').toLowerCase();

const noSpot = (b) => !b.spot && [...OPEN, 'on_the_way'].includes(b.status);

function visitLook(b) {
  if (b.status === 'cancelled') return { cls: 'cancelled', text: 'Cancelled', tone: '' };
  if (b.status === 'missed') return { cls: 'done', text: 'Customer not here', tone: 'red' };
  if (b.needsMechanic) return { cls: 'needs', text: hasFlag(b, 'urgent_reassign') ? 'Urgent: needs a mechanic' : b.needsMechanic === 'cant_make' ? 'Needs a mechanic' : 'Not accepted yet', tone: 'red' };
  if (hasFlag(b, 'customer_wants_desk')) return { cls: 'quoted', text: 'Wants the desk to call', tone: 'amber' };
  if (b.status === 'done') return { cls: 'done', text: b.finalQuote ? `Paid ${inr(b.finalQuote.total)}` : 'Done', tone: 'check' };
  if (b.status === 'approved') return { cls: 'approved', text: b.finalQuote ? `Approved ${inr(b.finalQuote.total)}` : 'Approved, working', tone: 'white' };
  if (b.status === 'declined') return { cls: 'done', text: 'Repair declined', tone: '' };
  if (b.status === 'quoted') return { cls: 'quoted', text: `${b.finalQuote ? inr(b.finalQuote.total) : 'Price'} · ${minsText(Date.now() - (b.finalQuote ? b.finalQuote.sentAt : b.createdAt))}`, tone: 'amber' };
  if (b.status === 'arrived') return { cls: 'arrived', text: `At the car${b.times && b.times.arrived ? ` · ${minsText(Date.now() - b.times.arrived)}` : ''}`, tone: 'green' };
  if (b.status === 'on_the_way') return { cls: 'way', text: `On the way${b.times && b.times.on_the_way ? ` · ${minsText(Date.now() - b.times.on_the_way)}` : ''}`, tone: 'green' };
  if (noSpot(b)) return { cls: 'nospot', text: 'No exact spot', tone: 'red' };
  if (b.reminderDue) return { cls: 'remind', text: 'Reminder due', tone: 'amber' };
  if (b.acceptedAt === null) return { cls: 'booked', text: `Waiting for ${b.mechanic ? b.mechanic.firstName : 'the mechanic'}`, tone: 'grey' };
  return { cls: 'booked', text: b.status === 'confirmed' ? 'Confirmed' : 'Booked', tone: b.status === 'confirmed' ? 'green' : 'grey' };
}

function visitCard(b) {
  const look = visitLook(b);
  const faded = board.highlight && !board.highlight(b);
  return h(
    'button',
    { type: 'button', class: `ops-visit ${look.cls} ${faded ? 'faded' : ''}`.trim(), on: { click: () => go('bookings', b.id) }, title: `${callerName(b)} · ${b.jobs.join(', ')}` },
    h('span', { class: 'ops-v-top' }, h('b', {}, callerName(b)), h('span', { class: 'ops-v-id' }, b.id)),
    h('span', { class: 'ops-v-job' }, cap(b.jobs.join(', '))),
    h('span', { class: 'ops-v-area' }, icon('pin', 13), b.area || 'Area not given'),
    h('span', { class: `ops-v-state ${look.tone}` }, look.tone === 'check' ? icon('check', 14, 2.5) : dot(look.tone), h('span', { class: 'ops-v-text' }, look.text)),
  );
}

function nowFraction() {
  const parts = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', minute: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).formatToParts(new Date());
  const hh = Number(parts.find((p) => p.type === 'hour').value);
  const mm = Number(parts.find((p) => p.type === 'minute').value);
  const f = (hh + mm / 60 - 9) / 10;
  return f >= 0 && f <= 1 ? f : null;
}

function alertCards(day, list) {
  const out = [];
  // Urgent first: a mechanic dropped out within 3 hours of the visit.
  const needs = state.data.bookings.filter((b) => b.needsMechanic).sort((x, y) => hasFlag(y, 'urgent_reassign') - hasFlag(x, 'urgent_reassign') || x.slot.startsAt - y.slot.startsAt);
  if (needs.length) {
    const b = needs[0];
    const urgent = hasFlag(b, 'urgent_reassign');
    out.push(
      alertCard('red', 'wrench', needs.length === 1 ? `${urgent ? 'Urgent: ' : ''}${b.mechanic ? b.mechanic.firstName : 'A mechanic'} ${b.needsMechanic === 'cant_make' ? 'can’t make it' : 'hasn’t accepted'}` : `${needs.length} visits need a mechanic${urgent ? ', one urgent' : ''}`, `${callerName(b)}, ${slotText(b.slot, true)}`, btn('Find someone', { kind: 'outline', size: 'sm', on: () => go('bookings', b.id) })),
    );
  }
  const wantsDesk = state.data.bookings.filter((b) => hasFlag(b, 'customer_wants_desk'));
  if (wantsDesk.length) {
    const b = wantsDesk[0];
    out.push(alertCard('amber', 'phone', `${wantsDesk.length === 1 ? `${callerName(b)} wants` : `${wantsDesk.length} customers want`} the desk to call`, b.overRange ? `Final price ${b.overRange.pct}% above the range` : 'About the final price', btn('Open', { kind: 'outline', size: 'sm', on: () => go('bookings', b.id) })));
  }
  const spotless = list.filter(noSpot);
  if (spotless.length) {
    out.push(
      alertCard(
        'red',
        'pinOff',
        `${spotless.length} ${spotless.length === 1 ? 'visit has' : 'visits have'} no exact spot`,
        spotless
          .slice(0, 3)
          .map((b) => `${callerName(b)} at ${startText(b.slot.startHour)}`)
          .join(', '),
        btn(board.highlight === noSpot ? 'Show all' : 'Show', {
          kind: 'outline',
          size: 'sm',
          on: () => {
            board.highlight = board.highlight === noSpot ? null : noSpot;
            drawBoard();
          },
        }),
      ),
    );
  }
  const due = state.data.bookings.filter((b) => b.reminderDue);
  if (due.length) {
    const b = due[0];
    out.push(
      alertCard(
        'amber',
        'bell',
        `${due.length} ${due.length === 1 ? 'reminder' : 'reminders'} not rung`,
        `${callerName(b)}${b.mechanic ? ` with ${b.mechanic.firstName}` : ''}, in ${minsText(b.slot.startsAt - Date.now())}`,
        btn('Ring', { kind: 'outline', size: 'sm', icon: 'bell', on: () => ring(b) }),
      ),
    );
  }
  const waitingPrice = state.data.bookings.filter((b) => b.status === 'quoted' && b.finalQuote);
  if (waitingPrice.length) {
    const b = waitingPrice.sort((x, y) => x.finalQuote.sentAt - y.finalQuote.sentAt)[0];
    out.push(
      alertCard(
        'amber',
        'tag',
        `Price waiting ${minsText(Date.now() - b.finalQuote.sentAt)}`,
        `${b.mechanic ? b.mechanic.firstName : 'The mechanic'} sent ${b.customer.name || 'the customer'} ${inr(b.finalQuote.total)} at ${timeOf(b.finalQuote.sentAt)}`,
        btn('Open', { kind: 'outline', size: 'sm', on: () => go('bookings', b.id) }),
      ),
    );
  }
  // Keep three slots: say plainly what is fine when nothing is waiting.
  const calm = [
    !spotless.length && alertCard('calm', 'pin', 'Every visit has an exact spot', day === istDate() ? 'Mechanics know where to go today' : 'Nothing to chase for this day', null),
    !due.length && alertCard('calm', 'bell', 'No reminders waiting', 'The assistant rings customers 4 hours before', null),
    !waitingPrice.length && alertCard('calm', 'tag', 'No price waiting', 'Customers have answered every final price', null),
  ].filter(Boolean);
  return h('div', { class: 'ops-alerts' }, out.concat(calm).slice(0, 3));
}

function alertCard(tone, ic, title, sub, action) {
  return card(`ops-alert ${tone}`, h('span', { class: 'ops-alert-icon' }, icon(ic, 20)), h('div', { class: 'ops-alert-text' }, h('b', {}, title), h('span', {}, sub)), action);
}

async function ring(b) {
  try {
    const r = await api('/api/desk/remind', { bookingId: b.id });
    toast(r.online ? `Ringing ${b.customer.name || 'the customer'}’s app now.` : `${b.customer.name || 'The customer'}’s app isn’t open, so it will ring when they open it. You can also call them.`, r.online ? 'green' : '');
    refreshData();
  } catch (err) {
    toast(err.message, 'red');
  }
}

function boardGrid(day, list) {
  const mechs = new Map();
  for (const b of list) {
    const key = b.mechanic ? b.mechanic.id : 'none';
    if (!mechs.has(key)) mechs.set(key, { m: b.mechanic, garage: b.garage, visits: [] });
    mechs.get(key).visits.push(b);
  }
  const rows = [...mechs.values()].sort((a, b) => Math.min(...a.visits.map((v) => v.slot.startHour)) - Math.min(...b.visits.map((v) => v.slot.startHour)) || String(a.m && a.m.firstName).localeCompare(String(b.m && b.m.firstName)));
  const f = day === istDate() ? nowFraction() : null;
  const nowLabel = new Date().toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }).toLowerCase();
  return card(
    'ops-board',
    h(
      'div',
      { class: 'ops-grid', role: 'table', 'aria-label': 'Visits by mechanic and time' },
      h('div', { class: 'ops-gh first', role: 'columnheader' }, 'Mechanic'),
      SLOTS.map((s) => h('div', { class: 'ops-gh', role: 'columnheader' }, windowText(s))),
      rows.map((r) => [
        h(
          'div',
          { class: 'ops-mech', role: 'rowheader' },
          avatar(r.m ? r.m.firstName : '?', 36),
          h('span', { class: 'ops-mech-text' }, h('b', {}, r.m ? r.m.firstName : 'No mechanic'), h('span', { title: r.garage ? [r.garage.name, r.garage.base].filter(Boolean).join(', ') : '' }, r.garage ? r.garage.name : '')),
        ),
        SLOTS.map((s) => {
          const here = r.visits.filter((v) => v.slot.startHour === s).sort((a, b) => (a.status === 'cancelled') - (b.status === 'cancelled'));
          return h('div', { class: 'ops-cell', role: 'cell' }, here.map(visitCard));
        }),
      ]),
      f != null
        ? h(
            'div',
            { class: 'ops-now', style: { left: `calc(var(--ops-head) + (100% - var(--ops-head)) * ${f.toFixed(4)})` }, 'aria-hidden': 'true' },
            h('span', {}, nowLabel),
          )
        : null,
    ),
  );
}

const LEGEND = [
  ['booked', 'Booked'],
  ['way', 'On the way'],
  ['arrived', 'At the car'],
  ['quoted', 'Price waiting for the customer'],
  ['approved', 'Approved, working'],
  ['done', 'Done'],
  ['nospot', 'No exact spot'],
];

function boardBody() {
  const today = istDate();
  const day = board.day || today;
  const days = [today, addDays(today, 1), addDays(today, 2)];
  if (!days.includes(day)) days.push(day);
  const onDay = (d) => state.data.bookings.filter((b) => b.slot.date === d);
  const list = onDay(day);
  const live = list.filter((b) => b.status !== 'cancelled');
  return [
    alertCards(day, live),
    live.length || list.length
      ? boardGrid(day, list)
      : card('ops-quiet', empty(`No visits ${day === today ? 'today' : `on ${dateName(day, { weekday: 'long', day: 'numeric', month: 'long' })}`}`, 'Bookings from calls, the app and the desk show up here.')),
    h('div', { class: 'ops-legend board' }, LEGEND.map(([cls, text]) => h('span', {}, h('span', { class: `ops-swatch ${cls}` }), text))),
  ].concat(dayTabsHolder(days, onDay));
}

// The day tabs live in the header; this keeps their counts fresh.
function dayTabsHolder(days, onDay) {
  const slot = document.getElementById('ops-day-tabs');
  if (slot) slot.replaceChildren(dayTabs(days, onDay));
  return [];
}

function dayTabs(days, onDay) {
  return tabs(
    days.map((d) => ({ id: d, text: dayTab(d), n: onDay(d).filter((b) => b.status !== 'cancelled').length })),
    board.day || istDate(),
    (d) => {
      board.day = d;
      board.highlight = null;
      drawBoard();
      drawBookingsSub();
    },
  );
}

function bookingsSub() {
  const day = board.day || istDate();
  const list = state.data.bookings.filter((b) => b.slot.date === day && b.status !== 'cancelled');
  const done = list.filter((b) => b.status === 'done').length;
  const work = list.filter((b) => AT_WORK.includes(b.status)).length;
  const name = dateName(day, { weekday: 'long', day: 'numeric', month: 'long' });
  return [name, `${list.length} ${list.length === 1 ? 'visit' : 'visits'}`, done ? `${done} done` : null, work ? `${work} at work now` : null].filter(Boolean).join(' · ');
}

function drawBookingsSub() {
  const p = document.querySelector('.ops-bookings-head .page-title p');
  if (p) p.textContent = bookingsSub();
}

function drawBoard() {
  const body = document.getElementById('ops-board-body');
  if (body) fill(body, boardBody());
}

function searchResults() {
  const q = board.q.trim();
  if (!q) return null;
  const hits = state.data.bookings.filter((b) => matches(q, b.id, b.customer.name, b.customer.phone)).slice(0, 8);
  return h(
    'div',
    { class: 'menu ops-results' },
    hits.length
      ? hits.map((b) =>
          h(
            'button',
            { type: 'button', on: { click: () => { board.q = ''; go('bookings', b.id); } } },
            h('span', {}, h('b', {}, `${callerName(b)} · ${b.id}`), h('small', {}, `${cap(b.jobs.join(', '))} · ${slotText(b.slot)} · ${b.statusText}`)),
          ),
        )
      : h('p', { class: 'muted ops-pad' }, 'No booking matches.'),
  );
}

function drawResults() {
  const slot = document.getElementById('ops-results');
  if (slot) fill(slot, searchResults());
}

function renderBookings(main, params) {
  const id = params[0] || null;
  const b = id ? state.data.bookings.find((x) => x.id === id) : null;
  if (b && board.openedFor !== id) board.day = b.slot.date;
  board.openedFor = id;
  const search = searchBox('Name, number or booking', board.q, (v) => {
    board.q = v;
    drawResults();
  }, 'ops-bk-q');
  const head = pageHead('Bookings', bookingsSub(), [h('div', { id: 'ops-day-tabs' }), h('div', { class: 'ops-search-wrap' }, search, h('div', { id: 'ops-results' }))]);
  head.classList.add('ops-bookings-head');
  main.replaceChildren(head, h('div', { id: 'ops-board-body', class: 'ops-stack-page' }));
  drawBoard();
  drawResults();
  if (id) {
    if (b) openBooking(b.id);
    else toast(`Booking ${id} isn’t in the recent list.`, 'red');
  } else if (openBookingId) {
    drawer.close();
  }
}

page('bookings', {
  render: renderBookings,
  refresh: () => {
    drawBoard();
    drawBookingsSub();
    keepFocus('ops-bk-q', drawResults);
    refreshBookingDrawer();
  },
});

/* ---------- one booking, in a drawer ---------- */

let openBookingId = null;
const bk = { mode: null, choices: null, times: null, error: '', busy: false };

function openBooking(id) {
  if (openBookingId !== id) Object.assign(bk, { mode: null, choices: null, times: null, error: '', busy: false });
  openBookingId = id;
  const b = state.data.bookings.find((x) => x.id === id);
  if (!b) return;
  if (drawer.isOpen && document.getElementById('ops-bk-drawer')) return refreshBookingDrawer();
  const box = h('div', { class: 'ops-drawer', id: 'ops-bk-drawer' }, bookingDrawer(b));
  drawer.open(box, () => {
    openBookingId = null;
    if (/^#bookings\/./.test(location.hash)) location.hash = '#bookings';
  });
}

function refreshBookingDrawer() {
  if (!openBookingId) return;
  const box = document.getElementById('ops-bk-drawer');
  const b = state.data.bookings.find((x) => x.id === openBookingId);
  if (!box || !b) return;
  const panel = box.closest('.drawer-panel');
  const top = panel ? panel.scrollTop : 0;
  fill(box, bookingDrawer(b));
  if (panel) panel.scrollTop = top;
}

const STATUS_TONE = { booked: 'grey', confirmed: 'green', on_the_way: 'green', arrived: 'green', quoted: 'amber', approved: 'green', declined: 'grey', done: 'grey', cancelled: 'red' };

function bookingSteps(b) {
  const t = b.times || {};
  const reminderAt = b.reminder && b.reminder.at;
  const steps = [
    { name: 'Booked', at: b.createdAt },
    { name: 'Spot added', at: b.spot ? b.spot.at : null },
    { name: 'Reminder', at: reminderAt, due: b.reminderDue },
    { name: 'On the way', at: t.on_the_way },
    { name: 'At the car', at: t.arrived },
    { name: 'Final price', at: b.finalQuote ? b.finalQuote.sentAt : null },
    { name: 'Done', at: t.done || (b.status === 'done' ? b.updatedAt || null : null), done: b.status === 'done' },
  ];
  let last = -1;
  steps.forEach((s, i) => {
    if (s.at || s.done) last = i;
  });
  // A later step means the mechanic went and arrived, even if no time was kept for it.
  steps.forEach((s, i) => {
    if (i >= 3 && i < last && !s.at) s.done = true;
  });
  return h(
    'ol',
    { class: 'ops-steps wide' },
    steps.map((s, i) => {
      const done = Boolean(s.at || s.done);
      const next = !done && i === last + 1 && b.status !== 'cancelled';
      return h(
        'li',
        { class: done ? 'done' : s.due ? 'on' : next ? 'next' : '' },
        h('span', { class: 'ops-step-dot' }, done ? icon('check', 13, 3) : null),
        h('span', { class: 'ops-step-name' }, s.name),
        h('span', { class: 'ops-step-when' }, s.at ? timeOf(s.at) : s.due ? 'due now' : ''),
      );
    }),
  );
}

function priceRows(b) {
  if (b.finalQuote) {
    const word = { approved: 'approved', declined: 'declined', pending: 'waiting for the customer' }[b.finalQuote.status] || '';
    return [`Final price ${inr(b.finalQuote.total)}, ${word}`, `Estimate on the call: ${inrRange(b.estimate.low, b.estimate.high)}`];
  }
  if (b.kind === 'inspect' && b.estimate.visitFee) return [`${inr(b.estimate.visitFee)} visit fee, paid at the door`, `Repairs like this usually cost ${inrRange(b.estimate.low, b.estimate.high)}`];
  return [inrRange(b.estimate.low, b.estimate.high), 'No visit fee. The mechanic confirms the price at the car.'];
}

function bookingDrawer(b) {
  const name = callerName(b);
  const job = b.jobs.join(' and ');
  const others = b.customer.id ? state.data.bookings.filter((x) => x.customer.id === b.customer.id).length : 1;
  const open = OPEN.includes(b.status);
  const mech = b.mechanic ? b.mechanic.firstName : 'the mechanic';
  const [price, priceSub] = priceRows(b);
  const callouts = [];

  if (b.needsMechanic) {
    const cm = b.cantMake;
    const urgent = hasFlag(b, 'urgent_reassign');
    callouts.push(
      h(
        'div',
        { class: 'ops-callout red' },
        h('span', { class: 'ops-callout-icon' }, icon('wrench', 20)),
        h(
          'div',
          {},
          h('b', {}, `${urgent ? 'Urgent: ' : ''}${b.needsMechanic === 'cant_make' ? `${mech} can’t make it` : `${mech} hasn’t accepted in 15 minutes`}`),
          cm && cm.reason ? h('p', {}, `“${cm.reason}”`) : null,
          urgent ? h('p', {}, `Within 3 hours of the visit: ${name} was told their mechanic changed. They hear who is coming as soon as you pick someone.`) : null,
          h('p', {}, `Give the visit to someone else at the same time. ${name} keeps ${slotText(b.slot, true)}.`),
          bk.mode === 'reassign' ? null : btn('Give it to someone else', { kind: 'primary', size: 'sm', on: () => startReassign(b) }),
        ),
      ),
    );
  }
  if (b.reminderDue) {
    callouts.push(
      h(
        'div',
        { class: 'ops-callout amber' },
        h('span', { class: 'ops-callout-icon' }, icon('bell', 20)),
        h(
          'div',
          {},
          h('b', {}, 'Check the visit is still on'),
          h('p', {}, `It’s in ${minsText(b.slot.startsAt - Date.now())} and nobody has rung ${name} yet. The assistant asks: keep the time, change it, or cancel.`),
          h('div', { class: 'ops-callout-actions' }, btn(`Ring ${name}’s app`, { kind: 'primary', icon: 'bell', on: () => ring(b) }), b.customer.phone ? h('a', { class: 'btn outline', href: `tel:+91${digits(b.customer.phone).slice(-10)}` }, icon('phone', 18), `Call ${phoneText(b.customer.phone)}`) : null),
        ),
      ),
    );
  }
  if (b.overRange) {
    const o = b.overRange;
    callouts.push(h('div', { class: 'ops-callout amber' }, h('span', { class: 'ops-callout-icon' }, icon('tag', 20)), h('div', {}, h('b', {}, `Final price ${o.pct}% above the range`), h('p', {}, `${inr(o.total)} against the top of ${inr(o.top)}. ${mech}’s reason: ${o.reason ? `“${o.reason}”` : 'none given'}.`))));
  }
  if (b.deskRequest && b.deskRequest.state === 'open') {
    callouts.push(
      h(
        'div',
        { class: 'ops-callout amber' },
        h('span', { class: 'ops-callout-icon' }, icon('phone', 20)),
        h(
          'div',
          {},
          h('b', {}, `${name} asked the desk to call`),
          h('p', {}, `They pressed “Talk to the desk” at ${timeOf(b.deskRequest.at)}${b.overRange ? ', about the final price' : ''}.`),
          h(
            'div',
            { class: 'ops-callout-actions' },
            b.customer.phone ? h('a', { class: 'btn outline', href: `tel:+91${digits(b.customer.phone).slice(-10)}` }, icon('phone', 18), `Call ${phoneText(b.customer.phone)}`) : null,
            btn('Called them back', { kind: 'primary', icon: 'check', on: () => deskRequestDone(b) }),
          ),
        ),
      ),
    );
  }
  if (b.status === 'missed' || b.missed) {
    const m = b.missed || {};
    callouts.push(h('div', { class: 'ops-callout red' }, h('span', { class: 'ops-callout-icon' }, icon('pinOff', 20)), h('div', {}, h('b', {}, 'Customer not here'), h('p', {}, `${mech} was at the spot${m.at ? ` at ${timeOf(m.at)}` : ''} and nobody came. ${m.feeCharged ? `Visit fee charged: ${inr(m.fee)}.` : 'No fee charged.'} ${name}’s app offers a new time.`))));
  }
  if (b.status === 'quoted' && b.finalQuote) {
    callouts.push(h('div', { class: 'ops-callout amber' }, h('span', { class: 'ops-callout-icon' }, icon('tag', 20)), h('div', {}, h('b', {}, `${inr(b.finalQuote.total)} waiting for ${name}`), h('p', {}, `${mech} sent it at ${timeOf(b.finalQuote.sentAt)}. Nothing starts until ${name} approves it in the app.`))));
  }

  const accept =
    b.acceptedAt === null && open && !b.needsMechanic
      ? h('span', { class: 'ops-accept wait' }, icon('clock', 14), `Waiting for ${mech} to accept`)
      : b.acceptedAt && open && !b.needsMechanic
        ? h('span', { class: 'ops-accept ok' }, icon('check', 14, 2.5), `${mech} accepted at ${timeOf(b.acceptedAt)}`)
        : null;

  const rows = [
    ['Customer', [h('b', {}, name, b.customer.phone ? [' · ', phoneLink(b.customer.phone)] : null), h('span', {}, `${others > 1 ? `${others} bookings with us` : 'First booking'}. Speaks ${LANG[b.lang] || 'English'}.`)]],
    [
      'Where',
      b.spot
        ? [
            h('b', {}, b.spot.address || 'Location pin shared'),
            h('span', {}, [b.spot.landmark ? `Landmark: ${b.spot.landmark}` : null, b.spot.address && b.area && b.spot.address.includes(b.area) ? b.city : `${b.area || 'Area not given'}, ${b.city}`, b.spot.via === 'app' ? 'added in the app' : null].filter(Boolean).join(' · ')),
          ]
        : open || b.status === 'on_the_way'
          ? [h('b', { class: 'red' }, 'No exact spot yet'), h('span', {}, `${b.area || 'Area not given'}, ${b.city}. ${name} adds it in the app after the call.`)]
          : [h('b', {}, `${b.area || 'Area not given'}, ${b.city}`), h('span', {}, 'No exact spot was added')],
    ],
    ['Car and job', [h('b', {}, `${b.car}${b.carYear ? ` (${b.carYear})` : ''} · ${cap(job)}`), b.problem ? h('span', {}, `In their words: “${b.problem}”`) : null]],
    ['This car', [b.carHistory && b.carHistory.length ? h('b', {}, 'Last 12 months') : h('b', {}, 'No visits before'), b.carHistory && b.carHistory.length ? h('span', {}, b.carHistory.map((x) => x.text || String(x)).join('; ')) : h('span', {}, 'New car for us')]],
    b.contact && (b.contact.name || b.contact.phone) ? ['Contact', [h('b', {}, b.contact.name || 'Someone else', b.contact.phone ? [' · ', phoneLink(b.contact.phone)] : null), h('span', {}, `${mech} calls them, not the caller`)]] : null,
    ['Price', [h('b', {}, price), h('span', {}, priceSub)]],
    ['Mechanic', [h('b', {}, b.mechanic ? `${b.mechanic.firstName} · ${b.mechanic.years} years` : 'Not assigned'), h('span', {}, b.garage ? `${b.garage.name}${b.garage.base ? `, ${b.garage.base}` : ''} · not shown to the customer` : ''), accept]],
    b.note ? ['Note', [h('b', {}, b.note), h('span', {}, `From ${b.bookedBy || 'the desk'}, for ${mech}`)]] : null,
    b.bookedBy ? ['Booked by', [h('b', {}, b.bookedBy), h('span', {}, 'On the phone, after the assistant handed the call over')]] : null,
  ].filter(Boolean);

  const history = [...(b.history || [])].reverse();
  const BY = { assistant: 'Assistant', customer: 'Customer', mechanic: 'Mechanic', desk: 'Desk', auto: 'Assistant' };

  return [
    h(
      'div',
      { class: 'ops-d-top' },
      chip(b.statusText, STATUS_TONE[b.status] || 'grey'),
      b.reminderDue ? chip('Reminder due', 'amber') : null,
      b.flags && b.flags.length ? flagChips(b) : b.needsMechanic ? chip('Needs a mechanic', 'red') : null,
      !b.spot && open ? chip('No exact spot', 'red') : null,
      h('span', { class: 'ops-d-id' }, b.id),
      closeX(),
    ),
    h('div', { class: 'ops-d-title' }, h('h2', {}, `${name} · ${cap(job)}`), h('p', {}, [slotText(b.slot), b.area, b.mechanic ? `${b.mechanic.firstName}${b.garage ? ` from ${b.garage.name}` : ''}` : null].filter(Boolean).join(' · '))),
    callouts,
    // When the mechanic has dropped out, the choice list sits right under that news.
    bk.mode === 'reassign' && b.needsMechanic ? reassignPanel(b) : null,
    b.status === 'cancelled' ? null : bookingSteps(b),
    h('div', { class: 'ops-rows' }, rows.map(([k, v]) => h('div', { class: 'ops-row' }, h('span', { class: 'k' }, k), h('div', { class: 'v' }, v)))),
    bk.error ? h('p', { class: 'form-error', role: 'alert' }, bk.error) : null,
    bk.mode === 'reassign' && !b.needsMechanic ? reassignPanel(b) : null,
    bk.mode === 'time' ? timePanel(b) : null,
    open && !bk.mode
      ? h(
          'div',
          { class: 'ops-d-actions' },
          btn('Change the time', { kind: 'outline', size: 'sm', icon: 'clock', on: () => startTime(b) }),
          b.needsMechanic ? null : btn('Give it to someone else', { kind: 'outline', size: 'sm', icon: 'wrench', on: () => startReassign(b) }),
          b.callId ? btn('Open the call', { kind: 'ghost', size: 'sm', icon: 'phone', on: () => openCall(b.callId) }) : null,
        )
      : null,
    label('What happened'),
    h(
      'div',
      { class: 'hist' },
      history.map((x) => h('div', { class: 'hist-row ops-hist' }, h('span', { class: 't' }, when(x.at)), h('span', {}, x.text), h('span', { class: 'by' }, BY[x.by] || cap(x.by || '')))),
    ),
    h(
      'div',
      { class: 'ops-d-foot' },
      b.canCancel
        ? bk.mode === 'cancel'
          ? h(
              'span',
              { class: 'ops-confirm' },
              h('b', {}, `Cancel ${name}’s visit?`),
              btn(bk.busy ? 'Cancelling…' : 'Yes, cancel it', { kind: 'red', size: 'sm', disabled: bk.busy, on: () => cancelBooking(b) }),
              btn('Keep it', { kind: 'ghost', size: 'sm', on: () => setMode(null) }),
            )
          : btn('Cancel this booking', { kind: 'danger-link', on: () => setMode('cancel') })
        : h('span', {}),
      b.canCancel || b.canChangeTime ? h('span', { class: 'muted' }, `${name} and ${mech} both see any change right away.`) : null,
    ),
  ];
}

function setMode(mode) {
  bk.mode = mode;
  bk.error = '';
  refreshBookingDrawer();
}

const areaQuery = (b) => `city=${encodeURIComponent(cityId(b))}&area=${encodeURIComponent(b.area || '')}`;

async function startReassign(b) {
  bk.mode = 'reassign';
  bk.choices = null;
  bk.error = '';
  refreshBookingDrawer();
  await loadCities();
  try {
    const r = await api(`/api/desk/choices?${areaQuery(b)}&date=${b.slot.date}&hour=${b.slot.startHour}&booking=${encodeURIComponent(b.id)}`);
    bk.choices = r.mechanics.filter((m) => !b.mechanic || m.id !== b.mechanic.id);
  } catch (err) {
    bk.error = err.message;
    bk.choices = [];
  }
  refreshBookingDrawer();
}

function reassignPanel(b) {
  return card(
    'ops-panel',
    h('div', { class: 'ops-panel-head' }, h('b', {}, `Who else can come ${slotText(b.slot, true)}?`), btn('Close', { kind: 'ghost', size: 'sm', on: () => setMode(null) })),
    bk.choices == null
      ? h('p', { class: 'muted' }, 'Finding free mechanics…')
      : bk.choices.length
        ? h(
            'div',
            { class: 'choices' },
            bk.choices.slice(0, 6).map((m) =>
              h(
                'button',
                { type: 'button', disabled: bk.busy, on: { click: () => reassign(b, m) } },
                avatar(m.firstName, 32),
                h('span', {}, h('b', {}, `${m.firstName} · ${m.years} years`), h('small', {}, `${m.garage}${m.base ? `, ${m.base}` : ''}${m.near ? ' · near the car' : ''}`)),
              ),
            ),
          )
        : h('p', { class: 'muted' }, 'Nobody else near the car is free then. Change the time instead.'),
  );
}

async function reassign(b, m) {
  bk.busy = true;
  refreshBookingDrawer();
  try {
    await api('/api/desk/reassign', { bookingId: b.id, mechanicId: m.id });
    toast(`${m.firstName} has the visit now. It’s in their app.`, 'green');
    Object.assign(bk, { mode: null, choices: null, busy: false, error: '' });
    refreshData();
  } catch (err) {
    bk.busy = false;
    bk.error = err.message;
    refreshBookingDrawer();
  }
}

async function deskRequestDone(b) {
  try {
    await api(`/api/desk/bookings/${encodeURIComponent(b.id)}/desk-request-done`, {});
    toast('Marked as called back.', 'green');
    refreshData();
  } catch (err) {
    toast(err.message, 'red');
  }
}

// A time booked or held elsewhere: an open "Pick a new time" looks again.
slotWatchers.add(async () => {
  if (bk.mode !== 'time' || !openBookingId || bk.busy) return;
  const b = state.data.bookings.find((x) => x.id === openBookingId);
  if (!b) return;
  try {
    bk.times = await api(`/api/desk/times?${areaQuery(b)}&days=3`);
    refreshBookingDrawer();
  } catch {
    /* keep the old ones */
  }
});

async function startTime(b) {
  bk.mode = 'time';
  bk.times = null;
  bk.error = '';
  refreshBookingDrawer();
  await loadCities();
  try {
    bk.times = await api(`/api/desk/times?${areaQuery(b)}&days=3`);
  } catch (err) {
    bk.error = err.message;
    bk.times = { days: [] };
  }
  refreshBookingDrawer();
}

function timePanel(b) {
  return card(
    'ops-panel',
    h('div', { class: 'ops-panel-head' }, h('b', {}, 'Pick a new time'), btn('Close', { kind: 'ghost', size: 'sm', on: () => setMode(null) })),
    bk.times == null
      ? h('p', { class: 'muted' }, 'Finding free times…')
      : h(
          'div',
          { class: 'days' },
          bk.times.days.map((d) =>
            h(
              'div',
              { class: 'day-row' },
              h('span', { class: 'day' }, d.label),
              d.windows.map((w) => {
                const current = d.date === b.slot.date && w.startHour === b.slot.startHour;
                const can = w.state === 'free' && !current;
                return h(
                  'button',
                  { type: 'button', class: `win ${current ? 'on' : w.state === 'free' ? '' : w.state}`.trim(), disabled: !can || bk.busy, on: can ? { click: () => reschedule(b, d.date, w.startHour) } : null },
                  h('b', {}, w.text),
                  h('small', {}, current ? 'Now' : w.state === 'free' ? w.mechanic.firstName : w.state === 'gone' ? 'Gone' : w.state === 'soon' ? 'Too soon' : 'Full'),
                );
              }),
            ),
          ),
        ),
    h('p', { class: 'muted ops-small' }, 'The same mechanic keeps it if free; otherwise the nearest free one takes it.'),
  );
}

async function reschedule(b, date, startHour) {
  bk.busy = true;
  refreshBookingDrawer();
  try {
    const r = await api('/api/desk/reschedule', { bookingId: b.id, date, startHour });
    toast(`Moved to ${slotText(r.booking.slot, true)}. ${b.customer.name || 'The customer'} sees it now.`, 'green');
    Object.assign(bk, { mode: null, times: null, busy: false, error: '' });
    if (board.day !== r.booking.slot.date) board.day = r.booking.slot.date;
    refreshData();
  } catch (err) {
    bk.busy = false;
    bk.error = err.message;
    refreshBookingDrawer();
  }
}

async function cancelBooking(b) {
  bk.busy = true;
  refreshBookingDrawer();
  try {
    await api('/api/desk/cancel', { bookingId: b.id });
    toast(`Cancelled ${b.id}. ${b.customer.name || 'The customer'} and the mechanic see it now.`);
    Object.assign(bk, { mode: null, busy: false, error: '' });
    refreshData();
  } catch (err) {
    bk.busy = false;
    bk.error = err.message;
    refreshBookingDrawer();
  }
}

/* ====================================================================== */
/* Not serviceable now                                                     */
/* ====================================================================== */

const ns = { city: null, q: '' };
const cityKey = (x) => String(x.city || 'Not given').trim().toLowerCase();

function cityGroups() {
  const groups = new Map();
  for (const x of state.data.notServiceable) {
    const k = cityKey(x);
    if (!groups.has(k)) groups.set(k, { key: k, name: cap(String(x.city || 'Not given').trim()), list: [] });
    groups.get(k).list.push(x);
  }
  return [...groups.values()].sort((a, b) => b.list.length - a.list.length || a.name.localeCompare(b.name));
}

function nsBody() {
  const groups = cityGroups();
  const all = state.data.notServiceable;
  if (!all.length) return [card('ops-quiet', empty('Nobody yet', 'When someone calls from a city we don’t serve, they’re saved here, so we can call them first when we open there.'))];
  if (ns.city && !groups.some((g) => g.key === ns.city)) ns.city = null;
  const sel = ns.city ? groups.find((g) => g.key === ns.city) : null;
  const max = groups[0].list.length;
  const top = groups[0];
  const since = top.list.reduce((m, x) => Math.min(m, x.at), Infinity);
  const days = Math.max(1, Math.round((Date.now() - since) / 86400000));
  const insight =
    groups.length > 1 && top.list.length >= 2
      ? `${top.name} has asked ${top.list.length} times in ${days === 1 ? 'a day' : `${days} days`}: the strongest case for the next city.`
      : top.list.length >= 2
        ? `${top.list.length} people from ${top.name} have asked.`
        : null;
  const rows = (sel ? sel.list : all).filter((x) => matches(ns.q, x.name, x.phone, x.city, x.problem));
  const phones = [...new Set(rows.map((x) => x.phone).filter(Boolean))];

  return [
    h(
      'div',
      { class: 'ops-ns' },
      card(
        'ops-cities',
        label(`Where they are · ${all.length} ${all.length === 1 ? 'person' : 'people'}`),
        h(
          'div',
          { class: 'ops-city-list' },
          groups.slice(0, 12).map((g, i) =>
            h(
              'button',
              { type: 'button', class: g.key === ns.city ? 'on' : '', 'aria-pressed': String(g.key === ns.city), on: { click: () => { ns.city = ns.city === g.key ? null : g.key; drawNs(); } } },
              h('span', { class: 'ops-city-name' }, g.name),
              h('span', { class: 'hbar' }, h('span', { class: `fill ${g.key === ns.city || (!ns.city && i === 0) ? '' : 'light'}`.trim(), style: { width: `${(100 * g.list.length) / max}%` } })),
              h('b', {}, String(g.list.length)),
            ),
          ),
        ),
        insight ? h('p', { class: 'muted ops-insight' }, insight) : null,
      ),
      card(
        'ops-ns-table',
        h(
          'div',
          { class: 'ops-ns-head' },
          h('div', {}, h('h2', {}, sel ? `${sel.name} · ${sel.list.length} ${sel.list.length === 1 ? 'person' : 'people'}` : `Everyone · ${all.length}`), h('p', { class: 'muted' }, sel ? 'Newest first. Ring or message them when we open there.' : 'Newest first. Pick a city on the left to see only them.')),
          h('div', { class: 'ops-ns-tools' }, sel ? btn('Show everyone', { kind: 'ghost', size: 'sm', on: () => { ns.city = null; drawNs(); } }) : null, phones.length ? btn(`Copy ${phones.length} ${phones.length === 1 ? 'number' : 'numbers'}`, { kind: 'outline', size: 'sm', icon: 'copy', on: () => copyNumbers(phones) }) : null),
        ),
        rows.length
          ? h(
              'table',
              { class: 'ops-table' },
              h('thead', {}, h('tr', {}, ['Who', 'What they needed', sel ? null : 'City', 'Language', 'When'].filter(Boolean).map((t) => h('th', {}, t)))),
              h(
                'tbody',
                {},
                rows.map((x) =>
                  h(
                    'tr',
                    {},
                    h('td', {}, h('b', { class: 'ops-block' }, x.name || 'New caller'), x.phone ? phoneLink(x.phone) : h('span', { class: 'muted' }, 'No number')),
                    h('td', {}, x.problem || '—'),
                    sel ? null : h('td', {}, cap(String(x.city || '—'))),
                    h('td', { class: 'muted' }, LANG[x.lang] || '—'),
                    h('td', { class: 'muted ops-nowrap' }, when(x.at)),
                  ),
                ),
              ),
            )
          : empty('Nobody matches', 'Try another name or number.'),
      ),
    ),
  ];
}

async function copyNumbers(phones) {
  const text = phones.map((p) => phoneText(p)).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${phones.length} ${phones.length === 1 ? 'number' : 'numbers'}.`, 'green');
  } catch {
    toast('Couldn’t copy here. Select the numbers in the table instead.', 'red');
  }
}

function drawNs() {
  const body = document.getElementById('ops-ns-body');
  if (body) keepFocus('ops-ns-q', () => fill(body, nsBody()));
}

function renderNs(main) {
  main.replaceChildren(
    pageHead('Not serviceable now', 'People who called from cities we don’t serve yet. When we open there, they are our first customers.', [
      livePill(),
      searchBox('Name, number or city', ns.q, (v) => {
        ns.q = v;
        drawNs();
      }, 'ops-ns-q'),
    ]),
    h('div', { id: 'ops-ns-body' }, nsBody()),
  );
}

page('notserv', { render: renderNs, refresh: drawNs });
