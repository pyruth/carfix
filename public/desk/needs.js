/*
  Needs you, and the call: what the desk is for.

  The assistant books most calls itself. When it gets stuck it hands the call
  over. The caller waits on hold (music, and a line every 20 seconds), and
  the call is offered first to one free person who speaks their language
  (server/team.js); after 45 seconds, or for an emergency, to everyone free.
  That person takes it and talks to the caller on the live line (or, if the
  caller was told we'll call back, rings them from their own phone), fixes
  what the assistant was stuck on, picks a time (the mechanic is picked the
  same way the assistant picks one, and can be changed), and books. The
  booking shows in the caller's app, and the job in the mechanic's app.

  Nobody on the desk, or 20 minutes on hold: the caller is told we'll call
  them back and the call ends. Those are in Callbacks.

    #needs            the queue, and the first call that rings you
    #needs/<callId>   the queue, with that call open
    #call/<callId>    taking it: book the visit, then "Booked and sent"
*/

import {
  h, icon, btn, chip, label, card, avatar, empty, pageHead, livePill, api, state, go, page, toast, refreshData, rerender,
  me, person, waiting, ringsMe, needsMechanic, isOpenHandoff, callerName, REASON, REASON_LONG, OUTCOME, isToday, timeOf, sinceEl, leftEl,
  phoneText, phoneLink, inrRange, cap, hooks, slotWatchers, minsText,
} from './core.js';

/* ---------- on hold, or to ring back ---------- */

const onHold = (c) => Boolean(c.ticket && c.ticket.state === 'waiting');
const ringBack = (c) => Boolean(c.route && c.route.stage === 'ring_back');
/** Open callbacks (the voice queue told them we'll call back), by ticket. */
const openCallbacks = () => ((state.data && state.data.callbacks) || []).filter((x) => !x.done);
const callbackOf = (c) => (c.ticket ? openCallbacks().find((x) => x.ticketId === c.ticket.ticketId) : null);
/** Offered to me on the live line right now. */
const offeredToMe = (c) => Boolean(state.voice.offer && state.voice.offer.packet && state.voice.offer.packet.callId === c.callId);

async function callbackDone(ticketId, quiet = false) {
  try {
    await api(`/api/desk/callbacks/${encodeURIComponent(ticketId)}/done`, {});
    if (!quiet) toast('Marked done.', 'green');
    refreshData();
  } catch (err) {
    if (!quiet) toast(err.message, 'red');
  }
}

/* ---------- reading a handed-over call ---------- */

const handedAt = (c) => c.handedAt || c.endedAt || c.startedAt;
const areaKnown = (c) => Boolean(c.area && c.area.name && !c.area.missing && c.area.known !== false && c.area.name !== 'Area not given');
const firstWords = (c) => ((c.transcript || []).find((t) => t.who === 'caller') || {}).text || c.problem || '';
const phoneOf = (c) => (c.customer && c.customer.phone) || null;
/** For sentences: "Priya", or "the caller" when we don't have a name. */
const who = (c) => (c.customer && c.customer.name) || 'the caller';
const Who = (c) => cap(who(c));

/** The one thing the assistant was stuck on: problem, car or area (or nothing). */
function stuckOn(c) {
  if (!['unsure', 'turn_limit', 'no_coverage'].includes(c.handoffReason)) return null;
  if (c.handoffReason === 'no_coverage') return 'when';
  if (!c.job) return 'problem';
  if (!c.car || c.car.name === 'Not given') return 'car';
  if (!areaKnown(c)) return 'area';
  return null;
}

const STUCK_TITLE = { problem: 'The assistant couldn’t work out the problem', car: 'The assistant couldn’t make out the car', area: 'The assistant couldn’t place the area', when: 'No mechanic free near the car' };

function titleOf(c) {
  const name = who(c);
  if (ringBack(c)) return `Ring ${name} back: we told them we’d call`;
  if (c.handoffReason === 'emergency') return `Emergency${c.summary ? `: ${c.summary.replace(/\.$/, '').toLowerCase()}` : ''}`;
  if (c.handoffReason === 'caller_asked') return `${name} asked for a person`;
  if (c.handoffReason === 'complaint') return `A complaint${c.summary ? `: ${c.summary.replace(/\.$/, '').toLowerCase()}` : ''}`;
  const stuck = stuckOn(c);
  if (stuck) return STUCK_TITLE[stuck];
  return REASON_LONG[c.handoffReason] || 'Handed to a person';
}

function reasonChip(c) {
  if (c.handoffReason === 'emergency') return chip(ringBack(c) ? 'Emergency · ring back' : 'Emergency · on hold', 'red');
  if (ringBack(c)) return chip('Ring back', 'amber');
  if (onHold(c) && !c.takenBy) return chip(`On hold · ${REASON[c.handoffReason] || 'needs a person'}`, 'amber');
  const stuck = stuckOn(c);
  if (stuck === 'area') return chip('Couldn’t place the area', 'amber');
  if (stuck === 'car') return chip('Couldn’t get the car', 'amber');
  return chip(REASON[c.handoffReason] || 'Needs a person', 'amber');
}

/** "Car in Indiranagar" with a pin, then the language and what it's about. */
function metaLine(c) {
  const bits = [];
  if (areaKnown(c)) bits.push(h('span', { class: 'q-meta' }, icon('pin', 15), `Car in ${c.area.name}`));
  const about = c.booking ? `booking ${c.booking.id}` : c.job ? cap(c.job.name) : 'no booking yet';
  return h('span', { class: 'q-meta' }, ...bits, bits.length ? ' · ' : null, `${c.language} · ${about}`);
}

/* ---------- the queue ---------- */

function groups() {
  const list = waiting().sort((a, b) => (a.handoffReason === 'emergency' ? -1 : 0) - (b.handoffReason === 'emergency' ? -1 : 0) || handedAt(a) - handedAt(b));
  const mine = list.filter((c) => (ringsMe(c) && c.route.stage === 'ringing') || offeredToMe(c));
  // A ring-back with an open callback ticket is listed under Callbacks instead.
  const back = list.filter((c) => !mine.includes(c) && ringBack(c) && !callbackOf(c));
  const others = list.filter((c) => !mine.includes(c) && !back.includes(c));
  const onIt = state.data.calls.filter((c) => isOpenHandoff(c) && c.takenBy && Date.now() - (c.takenBy.at || 0) < 2 * 3600 * 1000);
  const done = state.data.calls.filter((c) => c.status === 'handoff' && c.desk && c.desk.outcome && isToday(c.desk.at)).sort((a, b) => b.desk.at - a.desk.at).slice(0, 8);
  const mechanics = needsMechanic().sort((a, b) => (b.flags || []).includes('urgent_reassign') - (a.flags || []).includes('urgent_reassign'));
  const callbacks = openCallbacks().sort((a, b) => b.urgent - a.urgent || (a.calledAt || 0) - (b.calledAt || 0));
  return { mine, back, others, mechanics, onIt, done, callbacks };
}

function ownerLine(c) {
  if (c.takenBy) {
    const p = person(c.takenBy.id) || c.takenBy;
    const mine = state.me && c.takenBy.id === state.me.id;
    return h('span', { class: 'q-owner' }, avatar(p, 24), mine ? 'You have this call' : `${c.takenBy.name} is talking to ${callerName(c)}`);
  }
  const ring = (c.route ? c.route.ringing : []).map(person).filter(Boolean);
  if (offeredToMe(c) || (ringsMe(c) && c.route.stage === 'ringing')) return h('span', { class: 'q-owner' }, avatar(me() || state.me, 24), `On hold for you · you speak ${c.language}`);
  if (ringsMe(c)) return h('span', { class: 'q-owner' }, avatar(me() || state.me, 24), `Yours to ring back · you speak ${c.language}`);
  const verb = c.route && c.route.stage === 'ringing' ? 'On hold for' : 'For';
  if (ring.length === 1) return h('span', { class: 'q-owner' }, avatar(ring[0], 24), `${verb} ${ring[0].name} · speaks ${c.language}`);
  if (ring.length > 1) return h('span', { class: 'q-owner' }, avatar(ring[0], 24), `${verb} everyone free (${ring.length})`);
  return h('span', { class: 'q-owner' }, icon('clock', 18), 'Waiting for someone to be free');
}

function timeBit(c) {
  if (c.takenBy) return h('span', { class: 'q-time' }, sinceEl(c.takenBy.at));
  if (ringBack(c)) return h('span', { class: 'q-time' }, 'Since ', timeOf(handedAt(c)));
  if (onHold(c) && c.route && c.route.deadline) return h('span', { class: 'q-time' }, 'On hold ', sinceEl(handedAt(c)));
  return h('span', { class: `q-time ${c.handoffReason === 'emergency' ? 'red' : ''}`.trim() }, 'Waiting ', sinceEl(handedAt(c)));
}

function queueItem(c, selected) {
  const ringing = ((ringsMe(c) && c.route.stage === 'ringing') || offeredToMe(c)) && !c.takenBy;
  const cls = ['q-item', selected ? 'sel' : '', ringing ? 'ringing' : '', c.handoffReason === 'emergency' && !c.takenBy ? 'emergency' : ''].filter(Boolean).join(' ');
  const target = c.takenBy && state.me && c.takenBy.id === state.me.id ? () => go('call', c.callId) : () => go('needs', c.callId);
  const words = firstWords(c);
  return h(
    'button',
    { type: 'button', class: cls, on: { click: target } },
    h('span', { class: 'q-top' }, reasonChip(c), timeBit(c)),
    h('span', { class: 'q-who' }, callerName(c)),
    words ? h('span', { class: 'q-quote' }, `“${words}”`) : null,
    metaLine(c),
    ownerLine(c),
  );
}

function mechanicItem(b) {
  const cm = b.cantMake;
  const urgent = (b.flags || []).includes('urgent_reassign');
  const why = b.needsMechanic === 'cant_make' ? `${cm ? cm.name : 'The mechanic'} can’t make it${cm && cm.reason ? `: ${cm.reason}` : ''}` : 'Not accepted in 15 minutes';
  return h(
    'button',
    { type: 'button', class: `q-item ${urgent ? 'emergency' : ''}`.trim(), on: { click: () => go('bookings', b.id) } },
    h('span', { class: 'q-top' }, chip(urgent ? 'Urgent: within 3 hours' : 'Needs a mechanic', 'red'), h('span', { class: 'q-time' }, b.slot.label)),
    h('span', { class: 'q-who' }, (b.customer && b.customer.name) || 'Customer'),
    h('span', { class: 'q-quote' }, why),
    h('span', { class: 'q-meta' }, icon('pin', 15), `Car in ${b.area || b.city}`, ` · ${b.jobs.join(', ')} · ${b.id}`),
  );
}

/** A caller the voice queue told we'd call back: their number, what it was about, how long they waited. */
function callbackItem(x) {
  const c = x.callId ? state.data.calls.find((y) => y.callId === x.callId) : null;
  const open = c && isOpenHandoff(c) && !c.takenBy ? () => go('needs', c.callId) : null;
  return h(
    'div',
    { class: `q-item cb-item ${x.urgent ? 'emergency' : ''}`.trim() },
    h('span', { class: 'q-top' }, chip(x.urgent ? 'Emergency · call back now' : 'Call back', x.urgent ? 'red' : 'amber'), h('span', { class: 'q-time' }, x.calledAt ? `Called ${timeOf(x.calledAt)}` : '')),
    h('span', { class: 'q-who' }, x.name || (x.phone ? phoneText(x.phone) : 'Caller'), x.phone && x.name ? h('span', { class: 'muted', style: { 'font-weight': '400' } }, ' · ', phoneLink(x.phone)) : null),
    x.problem ? h('span', { class: 'q-quote' }, cap(x.problem)) : null,
    h('span', { class: 'q-meta' }, [x.language || 'Language not known', `waited ${minsText(x.waitedMs || 0)} on hold`, x.phone ? null : 'no number: they were asked to call again'].filter(Boolean).join(' · ')),
    h(
      'span',
      { class: 'cb-actions' },
      x.phone && !x.name ? phoneLink(x.phone) : null,
      open ? btn('Open the call', { kind: 'outline', size: 'sm', icon: 'phone', on: open }) : null,
      btn('Mark done', { kind: 'ghost', size: 'sm', icon: 'check', on: () => callbackDone(x.ticketId) }),
    ),
  );
}

function doneItem(c) {
  const d = c.desk;
  const text = d.outcome === 'booked' ? `Booked ${c.booking ? c.booking.id : ''} by ${d.by}` : `${d.by}: ${OUTCOME[d.outcome] || 'done'}`;
  return h(
    'button',
    { type: 'button', class: 'q-item done', on: { click: () => go('call', c.callId) } },
    h('span', { class: 'q-top' }, reasonChip({ ...c, route: null }), h('span', { class: 'q-time muted' }, timeOf(d.at))),
    h('span', { class: 'q-who' }, callerName(c), areaKnown(c) ? h('span', { class: 'muted', style: { 'font-weight': '400' } }, ` · car in ${c.area.name}`) : null),
    h('span', { class: 'q-meta' }, text),
  );
}

/* ---------- the open call ---------- */

const CIRC = {
  ok: () => h('span', { class: 'circ ok' }, icon('check', 15, 3)),
  stuck: () => h('span', { class: 'circ stuck' }, icon('alert', 20)),
  todo: () => h('span', { class: 'circ todo' }),
};

function haveRows(c) {
  const stuck = stuckOn(c);
  const rows = [];
  const add = (kind, k, value, sub) => rows.push(h('div', { class: `have-row ${kind}` }, CIRC[kind](), h('span', { class: 'k' }, k), h('span', { class: 'v' }, h('b', {}, value), sub ? h('span', {}, sub) : null)));
  if (c.job) add('ok', 'Problem', cap(c.job.name), c.summary || null);
  else add(stuck === 'problem' ? 'stuck' : 'todo', 'Problem', firstWords(c) ? `“${firstWords(c)}”` : 'Not worked out', stuck === 'problem' ? 'The assistant couldn’t match it to a repair.' : null);
  if (c.car && c.car.name && c.car.name !== 'Not given') add('ok', 'Car', c.car.name, null);
  else add(stuck === 'car' ? 'stuck' : 'todo', 'Car', 'Not given yet', stuck === 'car' ? 'The assistant asked twice.' : null);
  if (areaKnown(c)) add('ok', 'Where', c.area.name, c.area.city || null);
  else if (c.areaSaid) add(stuck === 'area' ? 'stuck' : 'todo', 'Where', `“${c.areaSaid}”`, `${c.area && c.area.city ? `In ${c.area.city}, but not` : 'Not'} one of our areas. The assistant asked twice.`);
  else if (c.area && c.area.name && c.area.name !== 'Area not given') add(stuck === 'area' ? 'stuck' : 'todo', 'Where', `“${c.area.name}”`, 'Not one of our areas. The assistant asked twice.');
  else add(stuck === 'area' ? 'stuck' : 'todo', 'Where', 'Not asked yet', null);
  if (c.offer && c.offer.slot) add(stuck === 'when' ? 'stuck' : 'todo', 'When', `Offered ${c.offer.slot}`, stuck === 'when' ? 'No mechanic near the car was free.' : 'Not booked yet');
  else add(stuck === 'when' ? 'stuck' : 'todo', 'When', 'Not asked yet', null);
  if (phoneOf(c)) add('ok', 'Number', phoneText(phoneOf(c)), 'From the caller’s app');
  else add('todo', 'Number', 'No number yet', 'Their app is asking for it now');
  const have = rows.filter((r) => r.classList.contains('ok')).length;
  return { rows, have };
}

/** What else the assistant heard on the call: safety, who to call, the car's past, notes for the team. */
function dialogueFacts(c) {
  const rows = [];
  const add = (tone, k, v) => rows.push(h('div', { class: `fact-row ${tone}`.trim() }, h('span', { class: 'k' }, k), h('span', { class: 'v' }, v)));
  if (c.peopleAtRisk) add('red', 'Safety', 'A person, child or animal is with the car.');
  else if (c.urgent && c.handoffReason !== 'emergency') add('red', 'Safety', 'Urgent: the assistant heard danger.');
  if (c.driving) add('amber', 'Driving', 'The caller was driving.');
  if (c.contact && (c.contact.name || c.contact.phone)) add('', 'Contact', h('span', {}, `Call ${c.contact.name || 'this number'}`, c.contact.phone ? [' on ', phoneLink(c.contact.phone)] : ' (no number yet)', ' for the car'));
  if (c.carYear) add('', 'Model year', String(c.carYear));
  if (c.carHistory && c.carHistory.length) add('', 'This car, last 12 months', c.carHistory.map((x) => x.text || String(x)).join('; '));
  else if (c.carIsNew) add('', 'This car', 'New car for us: no visits before.');
  if (c.otherCar) add('', 'Another car', `Also has a ${c.otherCar}, not booked on this call.`);
  if (c.managing) add('', 'Called about', `Booking ${c.managing}`);
  if (c.offeredTimes && c.offeredTimes.length) add('', 'Times offered', c.offeredTimes.join(' · '));
  if (c.bookings && c.bookings.length) add('green', 'Booked on this call', c.bookings.map((b) => `${b.id} (${b.car}, ${b.slot})`).join(' · '));
  if (c.languageEnded && c.languageEnded !== c.language) add('', 'Language', `Ended in ${c.languageEnded}`);
  if (c.notes && c.notes.length) add('amber', 'For the team', h('ul', { class: 'fact-notes' }, c.notes.map((n) => h('li', {}, typeof n === 'string' ? n : n.text || ''))));
  return rows.length ? [label('Also from the call'), h('div', { class: 'facts' }, rows)] : null;
}

function convo(c, max = 30) {
  const list = (c.transcript || []).slice(-max);
  return h(
    'div',
    { class: 'convo' },
    list.map((t) => [h('span', { class: 'who' }, t.who === 'caller' ? callerName(c) : 'Assistant'), h('span', { class: `bubble ${t.who === 'caller' ? 'caller' : ''}`.trim() }, t.text)]),
  );
}

let passMenu = null; // callId whose "Pass to" menu is open

function passOptions(c) {
  return state.data.people
    .filter((p) => p.id !== (state.me && state.me.id) && p.state !== 'off')
    .map((p) => ({ p, speaks: p.speaks.includes(c.languageId), free: p.state === 'free' }))
    .sort((a, b) => b.free - a.free || b.speaks - a.speaks || (a.p.since || 0) - (b.p.since || 0));
}

async function take(c) {
  // On hold on the live line: pick them up there, then the call is yours here too.
  if (onHold(c)) {
    if (!hooks.voiceAccept(c.ticket.ticketId, c.callId)) {
      toast('Go online for calls (in the left rail) to talk to callers on hold.', 'red');
      hooks.voiceConnect();
      return;
    }
  }
  try {
    await api('/api/desk/take', { callId: c.callId });
    await refreshData();
    go('call', c.callId);
  } catch (err) {
    toast(err.message, 'red');
    refreshData();
  }
}

async function passTo(c, to) {
  passMenu = null;
  try {
    await api('/api/desk/pass', { callId: c.callId, to: to.id });
    toast(`Passed to ${to.name}. It rings ${to.name} now.`);
    refreshData();
  } catch (err) {
    toast(err.message, 'red');
  }
}

function detail(c) {
  const name = who(c);
  const stage = c.route ? c.route.stage : 'taken';
  const tone = c.handoffReason === 'emergency' ? 'red' : stage === 'ring_back' ? 'amber' : '';
  const ic = c.handoffReason === 'emergency' ? 'alert' : stage === 'ring_back' ? 'clock' : 'phone';
  const custBits = [callerName(c), `handed over at ${timeOf(handedAt(c))}`, `speaks ${c.language}`];
  if (stage === 'ring_back') custBits.splice(1, 1, `the call ended at ${timeOf(handedAt(c))} and they were told we’ll call them back`);
  else if (onHold(c)) custBits.splice(1, 1, `on hold since ${timeOf(handedAt(c))}`);
  const cb = callbackOf(c);

  let actions;
  if (c.takenBy) {
    const mine = state.me && c.takenBy.id === state.me.id;
    actions = mine
      ? h('div', { class: 'd-actions' }, btn('Open the call', { icon: 'phone', on: () => go('call', c.callId) }))
      : h('div', { class: 'd-actions' }, avatar(person(c.takenBy.id) || c.takenBy, 28), h('span', {}, `${c.takenBy.name} took this call at ${timeOf(c.takenBy.at)}.`));
  } else {
    const opts = passOptions(c);
    const best = opts[0];
    const menu =
      passMenu === c.callId
        ? h(
            'div',
            { class: 'menu', style: { top: '52px', left: '170px' } },
            h('span', { class: 'menu-head label' }, 'Hand to a teammate'),
            opts.length
              ? opts.map((o, i) =>
                  h(
                    'button',
                    { type: 'button', class: i === 0 && o.speaks && o.free ? 'best' : '', on: { click: () => passTo(c, o.p) } },
                    avatar(o.p, 28),
                    h('span', {}, o.p.name, h('small', {}, [o.speaks ? `Speaks ${c.language}` : `Doesn’t speak ${c.language}`, o.free ? 'free' : o.p.state === 'call' ? 'on a call' : 'away'].join(' · '))),
                  ),
                )
              : h('span', { class: 'menu-head muted' }, 'Nobody else is on the desk.'),
          )
        : null;
    const offerFirst = (state.data.offerFirstSeconds || 45) * 1000;
    const note =
      stage === 'ringing'
        ? [
            ringsMe(c) || offeredToMe(c) ? `${cap(name)} is on hold for you.` : `${cap(name)} is on hold.`,
            Date.now() - handedAt(c) < offerFirst && c.handoffReason !== 'emergency' ? `At ${timeOf(handedAt(c) + offerFirst)} it goes to everyone free.` : null,
            c.route.deadline ? `If nobody takes it by ${timeOf(c.route.deadline)}, ${name} is told we’ll call back.` : null,
          ].filter(Boolean).join(' ')
        : phoneOf(c)
          ? `Ring ${phoneText(phoneOf(c))} from your phone.`
          : `${cap(name)} left no number, so they were asked to call again.`;
    const lineOff = stage === 'ringing' && state.voice.status !== 'online';
    actions = h(
      'div',
      { class: 'd-actions' },
      btn(stage === 'ringing' ? (lineOff ? 'Go online and take it' : 'Take this call') : `Ring ${name} now`, { icon: stage === 'ringing' ? 'headset' : 'phone', on: () => (lineOff ? hooks.voiceConnect() : take(c)) }),
      cb ? btn('Mark the callback done', { kind: 'ghost', icon: 'check', on: () => callbackDone(cb.ticketId) }) : null,
      best
        ? btn(opts.length === 1 || (best.speaks && best.free) ? `Pass to ${best.p.name}` : 'Pass to…', {
            kind: 'outline',
            on: (e) => {
              e.stopPropagation();
              passMenu = passMenu === c.callId ? null : c.callId;
              rerender();
            },
          })
        : null,
      h('span', { class: 'note' }, note),
      menu,
    );
  }

  const { rows, have } = haveRows(c);
  const why = c.route && c.route.why ? c.route.why : '';
  const asideBits = [];
  if (!c.takenBy) {
    asideBits.push(label(ringsMe(c) || offeredToMe(c) ? 'Why it’s for you' : 'Who it goes to'), h('p', {}, why || 'Nobody is free right now.'));
  }
  asideBits.push(
    label('When you take it'),
    h(
      'p',
      {},
      onHold(c)
        ? `You’re on the line with ${name} here, through your headphones. ${Who(c)} hears “You’re connected” and the music stops.`
        : phoneOf(c)
          ? `Ring ${name} on ${phoneText(phoneOf(c))} from your phone. ${Who(c)}’s app shows the booking as soon as you make it.`
          : `${Who(c)} gave no number, so they were asked to call again. It shows here if they add one.`,
    ),
    h('p', {}, 'Then finish the booking here. What the assistant already has is filled in.'),
  );
  if (c.handoffNote) asideBits.push(label('The assistant’s note'), h('p', {}, c.handoffNote));

  return card(
    'detail',
    h(
      'div',
      { class: 'd-head' },
      h('span', { class: `d-icon ${tone}`.trim() }, icon(ic, 26)),
      h('div', { class: 'd-title' }, h('h2', {}, titleOf(c)), h('p', {}, custBits.join(' · ')), actions),
    ),
    h(
      'div',
      { class: 'd-body' },
      h('div', { class: 'd-main' }, label(`What the assistant has · ${have} of 5`), h('div', { class: 'have' }, rows), dialogueFacts(c), label(`The call · ${Math.floor((c.durationSec || 0) / 60)}:${String((c.durationSec || 0) % 60).padStart(2, '0')}`), convo(c)),
      h('aside', { class: 'd-aside' }, asideBits),
    ),
  );
}

document.addEventListener('click', () => {
  if (passMenu) {
    passMenu = null;
    rerender();
  }
});

function renderNeeds(main, params) {
  const g = groups();
  const all = [...g.mine, ...g.back, ...g.others, ...g.onIt];
  let sel = params[0] ? state.data.calls.find((c) => c.callId === params[0]) : null;
  if (!sel) sel = g.mine[0] || g.back.find(ringsMe) || g.back[0] || g.others[0] || null;
  const section = (title, list, fn) => (list.length ? [label(`${title} · ${list.length}`), list.map(fn)] : null);
  const queue = h(
    'div',
    { class: 'queue' },
    section('On hold for you', g.mine, (c) => queueItem(c, sel && c.callId === sel.callId)),
    section('Callbacks to make', g.callbacks, callbackItem),
    section('Ring back', g.back, (c) => queueItem(c, sel && c.callId === sel.callId)),
    section('Waiting', g.others, (c) => queueItem(c, sel && c.callId === sel.callId)),
    section('A mechanic can’t make it', g.mechanics, mechanicItem),
    section('The team is on it', g.onIt, (c) => queueItem(c, sel && c.callId === sel.callId)),
    section('Done today', g.done, doneItem),
    !all.length && !g.done.length && !g.mechanics.length && !g.callbacks.length ? empty('Nothing needs you', 'The assistant is handling every call. When it hands one over, the caller waits on hold here.') : null,
  );
  const right = sel ? detail(sel) : card('', empty(all.length ? 'Pick a call' : 'All quiet', all.length ? 'Pick a call on the left to see what the assistant has.' : 'Handed-over calls show here, with everything the assistant collected.'));
  const search = h('label', { class: 'search input-icon' }, icon('search', 17), h('input', { class: 'input', type: 'search', placeholder: 'Name, number or booking', on: { keydown: (e) => e.key === 'Enter' && findAnything(e.target.value) } }));
  main.replaceChildren(
    pageHead('Needs you', 'The assistant books most calls itself. These are the ones it handed to a person: callers on hold, and callers we promised to call back.', [livePill(), search]),
    h('div', { class: 'needs' }, queue, right),
  );
}

/** Search from the header: a booking id opens the booking; a name or number, the latest call. */
function findAnything(text) {
  const q = String(text || '').trim().toLowerCase();
  if (!q) return;
  const digits = q.replace(/\D/g, '');
  const b = state.data.bookings.find((x) => x.id.toLowerCase() === q || (digits.length >= 6 && String(x.customer && x.customer.phone).includes(digits)));
  if (b) return go('bookings', b.id);
  const c = state.data.calls.find((x) => (x.customer && ((x.customer.name || '').toLowerCase().includes(q) || (digits.length >= 6 && String(x.customer.phone || '').includes(digits)))));
  if (c) return c.status === 'handoff' ? go('needs', c.callId) : go('calls', c.callId);
  toast('Nothing found for that.');
}

page('needs', { render: renderNeeds });

/* ---------- the call: book the visit ---------- */

const works = new Map(); // callId -> what the person has filled in so far

function workFor(c) {
  if (works.has(c.callId)) return works.get(c.callId);
  const cityName = c.area && c.area.city;
  const city = (state.data.cities.find((x) => x.name === cityName) || {}).id || 'bengaluru';
  const w = {
    callId: c.callId,
    codes: c.job ? c.job.codes || [c.job.code] : [],
    car: c.car && c.car.name !== 'Not given' ? { name: c.car.name, segment: c.car.segment || 'hatchback' } : { name: '', segment: 'hatchback' },
    city,
    area: areaKnown(c) ? { name: c.area.name, zone: c.area.zone || null } : null,
    said: areaKnown(c) ? '' : c.areaSaid || (c.area && c.area.name && c.area.name !== 'Area not given' && c.area.name !== c.area.city ? c.area.name : ''),
    search: null,
    covers: null,
    teach: true,
    otherArea: false,
    spot: '',
    phone: '',
    note: '',
    open: null, // which step is being changed: problem | car | where | when
    days: 2,
    times: null,
    timesKey: '',
    slot: null, // { date, startHour, text, dayLabel }
    mechanic: null, // the picked mechanic
    picked: true, // picked for you (not changed by hand)
    choices: null,
    estimate: null,
    estimateKey: '',
    busy: false,
    error: '',
  };
  works.set(c.callId, w);
  return w;
}

const stepsDone = (w, c) => ({
  problem: w.codes.length > 0,
  car: Boolean(w.car.name.trim()),
  where: Boolean(w.area),
  when: Boolean(w.slot && w.mechanic),
  number: Boolean(phoneOf(c) || /^\D*(\+?91)?\D*[6-9](\D*\d){9}\D*$/.test(w.phone)),
});

/** The open step stays open until its Next button; the time grid is the last step and stays open. */
function activeStep(w, c) {
  if (w.open) return w.open;
  const d = stepsDone(w, c);
  const next = ['problem', 'car', 'where'].find((k) => !d[k]);
  if (next) w.open = next;
  return next || 'when';
}

// A time was booked or held elsewhere: the open workspace looks again (its pick stays if still free).
slotWatchers.add(() => {
  if (state.route.page !== 'call') return;
  const w = works.get(state.route.params[0]);
  if (!w || !w.area || !w.times) return;
  w.timesKey = '';
  loadTimes(w, { again: true });
});

async function loadTimes(w, { again = false } = {}) {
  if (!w.area) return;
  const key = `${w.city}|${w.area.name}|${w.days}`;
  if (w.timesKey === key && w.times) return;
  w.timesKey = key;
  try {
    const r = await api(`/api/desk/times?city=${encodeURIComponent(w.city)}&area=${encodeURIComponent(w.area.name)}&zone=${encodeURIComponent(w.area.zone || '')}&days=${w.days}`);
    if (w.timesKey !== key) return;
    w.times = r;
    // The picked time was just taken: pick again.
    if (again && w.slot) {
      const day = r.days.find((d) => d.date === w.slot.date);
      const win = day && day.windows.find((x) => x.startHour === w.slot.startHour);
      if (!win || win.state !== 'free') {
        w.slot = null;
        w.mechanic = null;
        toast('That time was just taken by another caller. Pick another.');
      }
    }
    // Pick the first free window, the way the assistant would.
    if (!w.slot) {
      for (const d of r.days) {
        const win = d.windows.find((x) => x.state === 'free');
        if (win) {
          w.slot = { date: d.date, startHour: win.startHour, text: win.text, dayLabel: d.label };
          w.mechanic = win.mechanic;
          w.picked = true;
          break;
        }
      }
    }
  } catch (err) {
    w.error = err.message;
  }
  redrawWork();
}

async function loadEstimate(w) {
  if (!w.codes.length) return;
  const key = `${w.codes.join(',')}|${w.car.segment}|${w.city}`;
  if (w.estimateKey === key) return;
  w.estimateKey = key;
  try {
    const r = await api(`/api/desk/estimate?codes=${encodeURIComponent(w.codes.join(','))}&segment=${encodeURIComponent(w.car.segment)}&city=${encodeURIComponent(w.city)}`);
    if (w.estimateKey === key) w.estimate = r.estimate;
  } catch {
    w.estimate = null;
  }
  redrawWork();
}

let searchTimer = null;
function searchAreas(w, text) {
  w.search = text;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    try {
      const r = await api(`/api/desk/areas?q=${encodeURIComponent(text)}&city=${encodeURIComponent(w.city)}`);
      if (w.search !== text) return;
      w.results = r.areas;
      w.covers = r.covers;
      if (r.covers) w.said = r.covers.said;
      redrawWork({ keepFocus: 'area-search' });
    } catch (err) {
      w.error = err.message;
    }
  }, 220);
}

async function loadAllAreas(w) {
  if (w.loadingAreas) return;
  w.loadingAreas = true;
  try {
    const r = await api(`/api/desk/areas?city=${encodeURIComponent(w.city)}`);
    w.allAreas = r.areas;
  } catch {
    w.allAreas = [];
  }
  redrawWork();
}

async function loadChoices(w) {
  if (!w.slot || !w.area) return;
  try {
    const r = await api(`/api/desk/choices?city=${encodeURIComponent(w.city)}&area=${encodeURIComponent(w.area.name)}&zone=${encodeURIComponent(w.area.zone || '')}&date=${w.slot.date}&hour=${w.slot.startHour}`);
    w.choices = r.mechanics;
  } catch (err) {
    w.error = err.message;
  }
  redrawWork();
}

function setArea(w, area) {
  w.area = area ? { name: area.name, zone: area.zone || null } : null;
  if (area && area.city) w.city = area.city;
  w.slot = null;
  w.mechanic = null;
  w.times = null;
  w.timesKey = '';
  w.choices = null;
}

/* the pieces of the form */

function doneRow(k, value, sub, onChange) {
  return h('div', { class: 'step-done' }, h('span', { class: 'circ' }, icon('check', 15, 3)), h('span', { class: 'k' }, k), h('span', { class: 'v' }, h('b', {}, value), sub ? h('span', {}, sub) : null), onChange ? btn('Change', { kind: 'link', on: onChange }) : h('span'));
}
const todoRow = (k, text) => h('div', { class: 'step-todo' }, h('span', { class: 'circ' }), h('span', {}, k), h('span', {}, text));

function problemStep(w) {
  const jobs = state.data.jobs;
  return h(
    'div',
    { class: 'step-on' },
    h('h3', {}, 'What needs fixing?'),
    h('p', { class: 'muted' }, 'Pick up to three. The price and the mechanic follow from these.'),
    h(
      'div',
      { class: 'job-list' },
      jobs.map((j) =>
        h(
          'button',
          {
            type: 'button',
            'aria-pressed': String(w.codes.includes(j.code)),
            on: {
              click: () => {
                w.codes = w.codes.includes(j.code) ? w.codes.filter((x) => x !== j.code) : [...w.codes, j.code].slice(-3);
                w.estimateKey = '';
                redrawWork();
              },
            },
          },
          cap(j.name),
        ),
      ),
    ),
    btn('Next', { disabled: !w.codes.length, on: () => { w.open = null; redrawWork(); } }),
  );
}

function carStep(w) {
  const input = h('input', { class: 'input', id: 'car-name', value: w.car.name, placeholder: 'Maruti Swift', on: { input: (e) => (w.car.name = e.target.value) } });
  return h(
    'div',
    { class: 'step-on' },
    h('h3', {}, 'Which car?'),
    h('label', { class: 'field' }, h('span', {}, 'Make and model'), input),
    h(
      'div',
      { class: 'seg', role: 'group', 'aria-label': 'Size' },
      [['hatchback', 'Hatchback'], ['sedan', 'Sedan'], ['suv', 'SUV']].map(([id, text]) =>
        h('button', { type: 'button', 'aria-pressed': String(w.car.segment === id), on: { click: () => { w.car.segment = id; w.estimateKey = ''; redrawWork(); } } }, text),
      ),
    ),
    btn('Next', { on: () => { if (!w.car.name.trim()) return toast('Type the car first.'); w.open = null; redrawWork(); } }),
  );
}

function whereStep(w) {
  if (w.search == null && w.said) searchAreas(w, w.said);
  const searchBox = h('input', {
    class: 'input',
    id: 'area-search',
    type: 'search',
    value: w.search != null ? w.search : w.said,
    placeholder: 'Type what the caller said',
    on: { input: (e) => searchAreas(w, e.target.value) },
  });
  const parts = [h('h3', {}, 'Where is the car?'), h('label', { class: 'field' }, h('span', {}, 'Search our areas'), h('span', { class: 'input-icon' }, icon('search', 17), searchBox))];
  if (w.covers && w.covers.area) {
    const a = w.covers.area;
    parts.push(
      h('p', { class: 'warn-line' }, icon('alert', 18), `${w.covers.said} isn’t one of our areas. The area that covers it:`),
      h(
        'div',
        { class: 'radios' },
        h('button', { type: 'button', class: 'radio', 'aria-checked': String(Boolean(w.area && w.area.name === a.name && !w.otherArea)), on: { click: () => { setArea(w, a); w.otherArea = false; redrawWork(); } } }, h('span', { class: 'ring' }), h('span', {}, h('b', {}, a.name), h('small', {}, `${cap(a.zone || '')} ${a.cityName} · next to ${w.covers.said}`))),
        h('button', { type: 'button', class: 'radio', 'aria-checked': String(w.otherArea), on: { click: () => { w.otherArea = true; setArea(w, null); loadAllAreas(w); } } }, h('span', { class: 'ring' }), h('span', {}, h('b', {}, 'Another area'), h('small', {}, 'Pick from the list'))),
      ),
    );
  } else if (w.results && w.results.length) {
    parts.push(
      h(
        'div',
        { class: 'radios' },
        w.results.slice(0, 4).map((a) =>
          h('button', { type: 'button', class: 'radio', 'aria-checked': String(Boolean(w.area && w.area.name === a.name)), on: { click: () => { setArea(w, a); redrawWork(); } } }, h('span', { class: 'ring' }), h('span', {}, h('b', {}, a.name), h('small', {}, `${cap(a.zone || '')} ${a.cityName}`))),
        ),
      ),
    );
  } else if (w.search && w.search.length >= 2 && w.results) {
    parts.push(h('p', { class: 'warn-line' }, icon('alert', 18), 'No area matches. Pick the nearest one:'));
    if (!w.allAreas) loadAllAreas(w);
    w.otherArea = true;
  }
  if (w.otherArea && w.allAreas) {
    parts.push(h('div', { class: 'area-list' }, w.allAreas.map((a) => h('button', { type: 'button', style: w.area && w.area.name === a.name ? { 'border-color': 'var(--green)', background: 'var(--tint)' } : {}, on: { click: () => { setArea(w, a); redrawWork(); } } }, a.name))));
  }
  parts.push(
    h('label', { class: 'field' }, h('span', {}, 'Exact spot, for the mechanic'), h('span', { class: 'input-icon' }, icon('pin', 17), h('input', { class: 'input', id: 'spot', value: w.spot, placeholder: 'House, street, landmark', on: { input: (e) => (w.spot = e.target.value) } }))),
  );
  if (teachPlace(w)) {
    const place = teachPlace(w);
    parts.push(
      h(
        'label',
        { class: 'check-row' },
        h('input', { type: 'checkbox', checked: w.teach, on: { change: (e) => (w.teach = e.target.checked) } }),
        h('span', {}, h('b', {}, `Teach the assistant: ${place} is in ${w.area.name}`), h('small', {}, `Next time a caller says ${place}, the assistant books it. A desk lead checks it first.`)),
      ),
    );
  }
  parts.push(btn('Next: pick a time', { disabled: !w.area, on: () => { w.open = null; redrawWork(); } }));
  return h('div', { class: 'step-on' }, parts);
}

function whenStep(w) {
  if (!w.times) {
    loadTimes(w);
    return h('div', { class: 'step-on' }, h('h3', {}, 'When can a mechanic come?'), h('p', { class: 'muted' }, 'Finding free times near the car…'));
  }
  const rows = w.times.days.map((d) =>
    h(
      'div',
      { class: 'day-row' },
      h('span', { class: 'day' }, d.label),
      d.windows.map((win) => {
        const on = w.slot && w.slot.date === d.date && w.slot.startHour === win.startHour;
        // Held for another caller who is on a call right now (first come, first served).
        const held = (state.data.holds || []).some((x) => x.date === d.date && x.startHour === win.startHour && x.holder !== w.callId);
        const sub = win.state === 'gone' ? 'Gone' : win.state === 'soon' ? 'Too soon' : win.state === 'full' ? (held ? 'Held on a call' : 'Full') : on && w.mechanic ? w.mechanic.firstName : held ? `${win.mechanic.firstName} · 1 held` : win.mechanic.firstName;
        return h(
          'button',
          {
            type: 'button',
            class: `win ${win.state === 'free' ? '' : win.state} ${on ? 'on' : ''}`.trim(),
            disabled: win.state !== 'free',
            'aria-pressed': String(on),
            on: {
              click: () => {
                w.slot = { date: d.date, startHour: win.startHour, text: win.text, dayLabel: d.label };
                w.mechanic = win.mechanic;
                w.picked = true;
                w.choices = null;
                redrawWork();
              },
            },
          },
          h('b', {}, win.text),
          h('small', {}, sub),
        );
      }),
    ),
  );
  const m = w.mechanic;
  const pick = m
    ? h(
        'div',
        { class: 'pick-card' },
        avatar(m.firstName, 40),
        h(
          'div',
          { class: 'who' },
          h('span', {}, h('b', {}, `${m.firstName} · ${m.garage}${m.base ? `, ${m.base}` : ''}`), ' ', w.picked ? chip('Picked for you', 'green', 'sm') : chip('Changed by you', 'grey', 'sm')),
          h('p', {}, w.picked ? [m.near ? 'Nearest free mechanic for this time.' : 'The earliest anyone can come.', w.times.note && !m.near ? ` ${w.times.note}` : ''].join('') : `${m.years} years · rated ${m.rating}`),
        ),
        btn('Change', { kind: 'link', on: () => { w.choices = w.choices ? null : []; if (!w.choices.length) loadChoices(w); else redrawWork(); } }),
      )
    : null;
  const choices =
    w.choices && w.choices.length
      ? h(
          'div',
          { class: 'choices' },
          w.choices.map((x) =>
            h(
              'button',
              { type: 'button', 'aria-pressed': String(Boolean(m && m.id === x.id)), on: { click: () => { w.mechanic = x; w.picked = false; w.choices = null; redrawWork(); } } },
              avatar(x.firstName, 32),
              h('span', {}, h('b', {}, `${x.firstName} · ${x.garage}`), h('small', {}, `${x.base || ''}${x.near ? ' · near the car' : ''} · ${x.years} years · rated ${x.rating}`)),
            ),
          ),
        )
      : null;
  return h(
    'div',
    { class: 'step-on' },
    h('h3', {}, 'When can a mechanic come?'),
    h('div', { class: 'days' }, rows),
    w.days < 5 ? btn('Show more days', { kind: 'link', extra: 'more-days', on: () => { w.days = 5; w.times = null; w.timesKey = ''; loadTimes(w); } }) : null,
    pick,
    choices,
  );
}

function stepsCard(w, c) {
  const d = stepsDone(w, c);
  const on = activeStep(w, c);
  const jobNames = w.codes.map((code) => cap((state.data.jobs.find((j) => j.code === code) || {}).name || code)).join(', ');
  const parts = [];
  const change = (k) => () => {
    w.open = k;
    if (k === 'where') w.search = w.area ? w.area.name : w.said;
    redrawWork();
  };
  parts.push(on === 'problem' ? problemStep(w) : d.problem ? doneRow('Problem', jobNames, c.summary || null, change('problem')) : todoRow('Problem', 'Not worked out'));
  parts.push(on === 'car' ? carStep(w) : d.car ? doneRow('Car', w.car.name, cap(w.car.segment), change('car')) : todoRow('Car', 'Not given yet'));
  parts.push(on === 'where' ? whereStep(w) : d.where ? doneRow('Where', w.area.name, w.spot || null, change('where')) : todoRow('Where', 'Pick the area'));
  parts.push(on === 'when' ? whenStep(w) : d.when ? doneRow('When', `${w.slot.dayLabel}, ${w.slot.text}`, `${w.mechanic.firstName} · ${w.mechanic.garage}`, change('when')) : todoRow('When', d.where ? 'Pick a time' : 'Pick the area first'));
  if (!phoneOf(c)) {
    parts.push(
      h(
        'label',
        { class: 'field', style: { 'margin-top': '14px' } },
        h('span', {}, 'Their mobile number', d.number ? h('span', { class: 'muted', style: { 'font-weight': '400' } }, '  ✓') : null),
        h('span', { class: 'muted', style: { 'font-size': '14px', 'font-weight': '400' } }, 'The mechanic rings this number. Their app is asking for it too: it fills in here if they add it.'),
        h('input', { class: 'input', id: 'phone', inputmode: 'tel', value: w.phone, placeholder: '98450 12345', on: { input: (e) => { w.phone = e.target.value; redrawSummary(); } } }),
      ),
    );
  }
  parts.push(
    h('label', { class: 'field', style: { 'margin-top': '14px' } }, h('span', {}, 'Note for the mechanic'), h('textarea', { class: 'input', id: 'note', rows: 2, placeholder: 'Anything the mechanic should know', on: { input: (e) => (w.note = e.target.value) } }, w.note)),
  );
  return card('steps', h('div', { class: 'steps-head' }, label(`Book ${who(c)}’s visit`), h('small', {}, on === 'when' ? 'Same times and mechanics the assistant would offer' : 'Filled in by the assistant. Fix what’s missing.')), parts);
}

function summaryCard(w, c) {
  const d = stepsDone(w, c);
  const name = who(c);
  if (!(d.problem && d.car && d.where && d.when)) return null;
  const needNumber = !d.number;
  if (w.codes.length) loadEstimate(w);
  const e = w.estimate;
  const jobNames = w.codes.map((code) => cap((state.data.jobs.find((j) => j.code === code) || {}).name || code)).join(', ');
  const price = e ? inrRange(e.low, e.high) : '…';
  const priceNote = e ? (e.visitFee ? `₹${e.visitFee} visit fee, paid at the visit. ${w.mechanic.firstName} confirms the price at the car.` : `${w.mechanic.firstName} confirms the price at the car. No visit fee.`) : '';
  const say = `${w.mechanic.firstName} from ${w.mechanic.garage} comes ${w.slot.dayLabel.toLowerCase() === 'today' || w.slot.dayLabel.toLowerCase() === 'tomorrow' ? w.slot.dayLabel.toLowerCase() : `on ${w.slot.dayLabel}`} between ${w.slot.text.replace('–', ' and ')}. ${jobNames} is ${e ? (e.low === e.high ? `₹${e.low.toLocaleString('en-IN')}` : `₹${e.low.toLocaleString('en-IN')} to ₹${e.high.toLocaleString('en-IN')}`) : 'priced at the car'}${e && e.visitFee ? `, with a ₹${e.visitFee} visit fee` : ''}.`;
  return card(
    'side-card',
    label('The booking'),
    h(
      'div',
      { class: 'summary' },
      sumRow('Problem', jobNames, w.car.name),
      sumRow('Where', w.area.name, w.spot || null),
      sumRow('When', `${w.slot.dayLabel}, ${w.slot.text}`),
      sumRow('Mechanic', w.mechanic.firstName, w.mechanic.garage),
      sumRow('Price', price, priceNote),
    ),
    h('div', { class: 'say-this' }, h('b', {}, `Tell ${name}`), h('p', {}, say)),
    learns(w),
    w.error ? h('p', { class: 'form-error', role: 'alert' }, w.error) : null,
    h(
      'div',
      { class: 'book-foot' },
      btn(w.busy ? 'Booking…' : `Book and send to ${w.mechanic.firstName}`, { size: 'lg', extra: 'block', disabled: w.busy || needNumber, on: () => book(w, c) }),
      h('span', {}, needNumber ? `Add ${name}’s number first: ${w.mechanic.firstName} rings it before coming.` : `${Who(c)}’s app shows it at once, and ${w.mechanic.firstName} gets the job.`),
    ),
  );
}
/** "Teach the assistant" shows in the summary too, so it isn't forgotten once the Where step closes. */
/** The place name to teach: the one we matched, or what the caller said if it's a short name, not a sentence. */
function teachPlace(w) {
  const said = (w.covers && w.covers.said) || (w.said && w.said.trim().split(/\s+/).length <= 3 ? w.said.trim() : '');
  return said && w.area && said.toLowerCase() !== w.area.name.toLowerCase() ? said : '';
}

function learns(w) {
  if (!teachPlace(w)) return null;
  const place = teachPlace(w);
  return h(
    'label',
    { class: 'check-row', style: { 'margin-top': '12px' } },
    h('input', { type: 'checkbox', checked: w.teach, on: { change: (e) => (w.teach = e.target.checked) } }),
    h('span', {}, h('b', {}, `Teach the assistant: ${place} is in ${w.area.name}`), h('small', {}, 'A desk lead checks it first.')),
  );
}
function dialogueCard(c) {
  const facts = dialogueFacts(c);
  return facts ? card('side-card', facts) : null;
}
const sumRow = (k, v, sub) => h('div', { class: 'sum-row' }, h('span', { class: 'k' }, k), h('span', {}, h('b', {}, v), sub ? h('span', {}, sub) : null));

/** On the live line with this caller: mute, end, and their words as they speak. */
function lineCard(c) {
  const v = state.voice;
  const here = v.onCall && (v.onCall.callId === c.callId || (c.ticket && v.onCall.ticketId === c.ticket.ticketId));
  if (!here) return null;
  return card(
    'side-card line-on',
    h('div', { class: 'line-head' }, h('span', { class: 'presence call' }), h('b', {}, `On the line with ${callerName(c)}`), sinceEl(v.onCall.at)),
    h('p', { class: 'muted' }, 'Use headphones. When you end, the call ends for them too; book first.'),
    h('div', { class: 'line-words', id: 'line-words', 'aria-live': 'polite' }, v.words.map((x) => h('span', { class: `bubble caller ${x.final ? '' : 'partial'}`.trim() }, x.text))),
    h(
      'div',
      { class: 'd-actions' },
      btn(v.muted ? 'Unmute' : 'Mute', { kind: 'outline', size: 'sm', on: () => hooks.voiceMute() }),
      btn('End call', { kind: 'red', size: 'sm', icon: 'phone', on: () => hooks.voiceEnd() }),
    ),
  );
}

/** What the caller's own screen shows now: on the line with you, told we'll call back, or the call over. */
function appSaysText(c, live, phone) {
  const t = c.ticket ? c.ticket.state : null;
  if (live) return [h('b', {}, 'You’re with the CarFix team'), h('p', {}, 'They hear you now, and can see everything they told the assistant.')];
  if (t === 'waiting') return [h('b', {}, 'Connecting you to a person'), h('p', {}, 'They hear hold music while they wait for you.')];
  if (t === 'ended' || t === 'missed') return [h('b', {}, 'Call ended'), h('p', {}, phone ? `Anything you book shows in their app at once. Ring them on ${phoneText(phone)} if you need them.` : 'Anything you book shows in their app at once.')];
  return [h('b', {}, 'The team will call you back'), h('p', {}, phone ? `They were told we’ll call them on ${phoneText(phone)}. They can see everything they said.` : 'They can see everything they said.')];
}

function appSays(c) {
  const name = Who(c);
  const phone = phoneOf(c);
  const live = state.voice.onCall && state.voice.onCall.callId === c.callId;
  return card(
    'side-card',
    h('div', { class: 'app-says' }, label(`${name}’s app says`), ...appSaysText(c, live, phone)),
    label('What they told the assistant'),
    convo({ ...c, transcript: (c.transcript || []).filter((t) => t.who === 'caller') }, 12),
  );
}

async function book(w, c) {
  if (w.busy) return;
  w.busy = true;
  w.error = '';
  redrawWork();
  try {
    await api('/api/desk/book', {
      callId: c.callId,
      codes: w.codes,
      car: w.car,
      city: w.city,
      area: w.area,
      spot: w.spot,
      note: w.note,
      date: w.slot.date,
      startHour: w.slot.startHour,
      mechanicId: w.mechanic.id,
      phone: phoneOf(c) ? undefined : w.phone,
    });
    if (w.teach && teachPlace(w)) {
      const place = teachPlace(w);
      await api('/api/desk/teach', { alias: place, area: w.area.name, city: w.city }).catch(() => null);
      w.taught = { alias: place, area: w.area.name };
    }
    w.busy = false;
    const cb = callbackOf(c);
    if (cb) callbackDone(cb.ticketId, true);
    await refreshData();
    rerender();
  } catch (err) {
    w.busy = false;
    w.error = err.message;
    if (/just taken/.test(err.message)) {
      w.slot = null;
      w.mechanic = null;
      w.times = null;
      w.timesKey = '';
    }
    redrawWork();
  }
}

async function closeCall(c, outcome) {
  closeMenu = false;
  try {
    if (outcome === 'release') await api('/api/desk/release', { callId: c.callId });
    else await api('/api/desk/close', { callId: c.callId, outcome });
    const cb = outcome === 'release' ? null : callbackOf(c);
    if (cb) callbackDone(cb.ticketId, true);
    works.delete(c.callId);
    toast(outcome === 'release' ? 'Put back in Needs you.' : 'Done. Back to Needs you.');
    go('needs');
    refreshData();
  } catch (err) {
    toast(err.message, 'red');
  }
}

let closeMenu = false;
document.addEventListener('click', () => {
  if (closeMenu) {
    closeMenu = false;
    redrawWork();
  }
});

function callHead(c, right) {
  const name = callerName(c);
  const bits = [phoneOf(c) ? phoneText(phoneOf(c)) : 'No number yet', `speaks ${c.language}`, `handed over ${timeOf(handedAt(c))}`];
  return h(
    'header',
    { class: 'call-head' },
    h('button', { type: 'button', class: 'back', on: { click: () => go('needs') } }, icon('back', 18), 'Needs you'),
    h('span', { class: 'sep' }, '/'),
    avatar(name, 40),
    h('span', { class: 'who' }, h('b', {}, name), h('span', {}, bits.join(' · '))),
    right,
  );
}

function callTools(c) {
  const menu = closeMenu
    ? h(
        'div',
        { class: 'menu', style: { right: '0', top: '48px' } },
        h('span', { class: 'menu-head label' }, 'Finish without a booking'),
        ['no_booking', 'no_answer', 'call_later', 'not_car', 'duplicate'].map((k) => h('button', { type: 'button', on: { click: () => closeCall(c, k) } }, OUTCOME[k])),
        h('button', { type: 'button', on: { click: () => closeCall(c, 'release') } }, icon('back', 18), h('span', {}, 'Put it back', h('small', {}, 'It rings the next person'))),
      )
    : null;
  return h(
    'div',
    { class: 'page-tools tools-rel' },
    c.takenBy ? h('span', { class: 'on-phone' }, 'On the phone · ', sinceEl(c.takenBy.at)) : null,
    btn('Not booking', {
      kind: 'outline',
      icon: 'chevD',
      on: (e) => {
        e.stopPropagation();
        closeMenu = !closeMenu;
        redrawWork();
      },
    }),
    menu,
  );
}

/* after booking: what everyone sees now */

function sentView(c) {
  const b = state.data.bookings.find((x) => c.booking && x.id === c.booking.id);
  const name = who(c);
  const w = works.get(c.callId);
  const mech = b && b.mechanic ? b.mechanic.firstName : c.booking ? c.booking.mechanic : 'The mechanic';
  const head = card(
    'sent-head',
    h('span', { class: 'ok' }, icon('check', 28, 3)),
    h('div', { style: { flex: '1' } }, h('h2', {}, c.desk && c.desk.outcome === 'booked' ? `Booked and sent to ${mech}` : 'Finished'), h('p', {}, b ? `${b.id} · ${b.jobs.join(', ')} · ${b.slot.label} · ${b.area || ''}. Tell ${name} it’s done: it’s in their app now.` : c.desk ? `${c.desk.by}: ${OUTCOME[c.desk.outcome] || 'done'}` : '')),
    b ? btn('Open the booking', { kind: 'outline', on: () => go('bookings', b.id) }) : null,
  );
  if (!b) return [head];
  const accepted = b.acceptedAt;
  const back = new Date(b.createdAt + 15 * 60000);
  const minis = h(
    'div',
    { class: 'sent-grid' },
    card(
      'mini',
      label(`In ${who(c) === 'the caller' ? 'the caller' : name}’s app`),
      h('div', { class: 'mini-body' }, h('span', { style: { display: 'flex', gap: '8px', 'align-items': 'center' } }, h('span', { class: 'circ ok', style: { width: '22px', height: '22px', 'border-radius': '50%', background: 'var(--green)', color: '#fff', display: 'inline-flex', 'align-items': 'center', 'justify-content': 'center' } }, icon('check', 14, 3)), h('b', {}, 'You’re booked')), h('b', {}, cap(b.slot.label)), h('span', { class: 'muted' }, `${mech} comes to you. ${b.jobs.join(', ')} · ${inrRange(b.estimate.low, b.estimate.high)}`), b.spot && b.spot.address ? h('span', { class: 'muted' }, b.spot.address) : null),
      h('span', { class: 'mini-foot' }, icon('check', 16), `Showing since ${timeOf(b.createdAt)}`),
    ),
    card(
      'mini',
      label(`In ${mech}’s app`),
      h('div', { class: 'mini-body' }, h('span', { style: { display: 'flex', 'justify-content': 'space-between' } }, chip('New job', 'green', 'sm'), h('b', {}, cap(b.slot.label))), h('b', {}, `${b.jobs.join(', ')} · ${b.car}`), h('span', { class: 'muted' }, `${(b.customer && (b.customer.name || phoneText(b.customer.phone))) || 'No name'} · ${b.area || ''} · speaks ${c.language}`), b.note ? h('span', { class: 'muted' }, `Note: ${b.note}`) : null),
      h('span', { class: 'mini-foot' }, icon(accepted ? 'check' : 'clock', 16), accepted ? `${mech} accepted at ${timeOf(accepted)}` : b.cantMake ? `${mech} can’t make it. Pick someone else from the booking.` : `Waiting for ${mech} to accept. Back to the desk at ${timeOf(back.getTime())} if not.`),
    ),
    card(
      'mini',
      label('On the day board'),
      h('div', { class: 'mini-body' }, h('span', { style: { display: 'flex', gap: '10px', 'align-items': 'center' } }, avatar(mech, 32), h('span', {}, h('b', {}, mech), h('br'), h('span', { class: 'muted' }, b.garage ? `${b.garage.name}${b.garage.base ? ` · ${b.garage.base}` : ''}` : ''))), h('span', {}, `${cap(b.slot.label)}: ${callerName(c)}, ${b.jobs.join(', ')}`), h('span', { class: 'muted' }, `Booked by ${b.bookedBy || (c.desk && c.desk.by) || 'the desk'}, not the assistant`)),
      h('span', { class: 'mini-foot' }, icon('check', 16), 'Everyone on the desk sees it'),
    ),
  );
  const happened = [
    [handedAt(c), `Handed over: ${(REASON[c.handoffReason] || 'needs a person').toLowerCase()}`, 'The assistant'],
    c.takenBy ? [c.takenBy.at, `Took the call and rang ${name}`, c.takenBy.name] : null,
    ...(b.history || []).filter((x) => x.at >= handedAt(c)).map((x) => [x.at, x.text, x.by === 'desk' ? (b.bookedBy || 'Desk') : cap(x.by)]),
  ].filter(Boolean);
  const learned = (state.data.aliases || []).find((a) => (w && w.taught && a.alias === w.taught.alias) || (a.by === (c.takenBy && c.takenBy.name) && a.at >= handedAt(c)));
  const lower = h(
    'div',
    { class: 'lower' },
    card('mini', label('What happened'), h('div', { class: 'hist' }, happened.map(([at, text, by]) => h('div', { class: 'hist-row' }, h('span', { class: 't' }, timeOf(at)), h('span', {}, text), h('span', { class: 'by' }, by))))),
    learned
      ? card(
          'mini',
          label('The assistant learns'),
          h('span', { style: { display: 'flex', gap: '10px', 'align-items': 'center', 'font-size': '17px' } }, h('b', {}, learned.alias), icon('arrow', 16), h('b', {}, learned.area)),
          h('p', { class: 'muted' }, learned.approvedAt ? `Approved by ${learned.approvedBy}. A caller who says ${learned.alias} is now booked without a person.` : `Waiting for a desk lead to check. After that, a caller who says ${learned.alias} is booked without a person.`),
          !learned.approvedAt && state.me && state.me.lead ? h('div', { style: { display: 'flex', gap: '8px', 'align-items': 'center', 'margin-top': 'auto' } }, btn('Approve', { kind: 'outline', size: 'sm', on: () => approve(learned.key) }), h('span', { class: 'muted', style: { 'font-size': '14px' } }, 'You’re a desk lead')) : null,
        )
      : card('mini', label('Next'), h('p', { class: 'muted' }, `${mech} gets a reminder in the app, and ${name}’s app shows when ${mech} is on the way.`)),
  );
  return [head, minis, lower];
}

async function approve(key) {
  try {
    await api('/api/desk/aliases', { key, approve: true });
    toast('Approved. The assistant knows it now.', 'green');
    refreshData();
  } catch (err) {
    toast(err.message, 'red');
  }
}

/* drawing the call page, and keeping typing intact on live updates */

let workMain = null;

function renderCall(main, params) {
  workMain = main;
  const c = state.data.calls.find((x) => x.callId === params[0]);
  if (!c) {
    main.replaceChildren(pageHead('Call not found', 'It may be older than the desk keeps.'), btn('Back to Needs you', { kind: 'outline', on: () => go('needs') }));
    return;
  }
  if (c.desk && c.desk.outcome) {
    main.replaceChildren(callHead(c, h('div', { class: 'page-tools' }, btn('Done, back to Needs you', { on: () => go('needs') }))), ...sentView(c));
    return;
  }
  if (!c.takenBy || !state.me || c.takenBy.id !== state.me.id) {
    go('needs', c.callId);
    return;
  }
  const w = workFor(c);
  main.replaceChildren(callHead(c, callTools(c)), h('div', { class: 'work' }, h('div', { id: 'work-steps' }, stepsCard(w, c)), h('div', { class: 'side', id: 'work-side' }, lineCard(c), summaryCard(w, c), appSays(c), dialogueCard(c))));
}

/** Redraw the form part only, keeping the focused field and the caret. */
function redrawWork({ keepFocus } = {}) {
  if (!workMain || state.route.page !== 'call') return;
  const c = state.data.calls.find((x) => x.callId === state.route.params[0]);
  if (!c || (c.desk && c.desk.outcome)) return renderCall(workMain, state.route.params);
  const w = workFor(c);
  const focused = document.activeElement && document.activeElement.id ? document.activeElement.id : keepFocus || null;
  const caret = document.activeElement && 'selectionStart' in document.activeElement ? document.activeElement.selectionStart : null;
  renderCall(workMain, state.route.params);
  if (focused) {
    const el = document.getElementById(focused);
    if (el) {
      el.focus();
      if (caret != null && el.setSelectionRange) {
        try {
          el.setSelectionRange(caret, caret);
        } catch {
          /* not a text field */
        }
      }
    }
  }
  void w;
}
const redrawSummary = () => redrawWork();

page('call', {
  render: renderCall,
  refresh: (main, params) => {
    workMain = main;
    redrawWork();
  },
});
