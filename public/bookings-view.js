/*
  The customer's bookings, after the call.

  The list (upcoming, then past), one booking as it moves along (before the
  visit, on the way, the final price to approve, the work, the bill, or a
  visit missed because nobody was there), the team's latest message with what
  to do next (pick a new time, talk to the desk), the "what happens next"
  timeline, and three bottom sheets: change the time, cancel the visit,
  decline the repair.

  Everything the customer typed or the server sent goes in with textContent.
*/

import { el, icon, inr, cap, niceSlot, slotPhrase, hhmm, dayMonth } from './ui.js';

const BEFORE_ARRIVAL = ['booked', 'confirmed', 'on_the_way'];
export const isOpen = (b) => !['done', 'cancelled', 'declined'].includes(b.status);
export const needsSpot = (b) => !b.spot && b.where !== 'workshop' && BEFORE_ARRIVAL.includes(b.status);

const who = (b) => (b.mechanic ? b.mechanic.firstName : 'Your mechanic');
const jobName = (b) => cap(b.jobs.join(' + '));
const place = (b) => [b.area, b.city].filter(Boolean).join(', ');
const TONE = { booked: 'green', confirmed: 'green', on_the_way: 'amber', arrived: 'amber', quoted: 'amber', approved: 'green', missed: 'amber' };

/* ---------- the list ---------- */

export function renderBookingList(box, bookings, h) {
  const upcoming = bookings.filter(isOpen).sort((a, b) => a.slot.startsAt - b.slot.startsAt);
  const past = bookings.filter((b) => !isOpen(b)).sort((a, b) => b.createdAt - a.createdAt);
  box.replaceChildren(
    ...[
      upcoming.length ? el('p', { class: 'label', text: 'Upcoming' }) : null,
      ...upcoming.map((b) => upcomingCard(b, h)),
      past.length ? el('p', { class: 'label', text: 'Past' }) : null,
      ...past.map((b) => pastCard(b, h)),
    ].filter(Boolean),
  );
}

function upcomingCard(b, h) {
  let strip = null;
  if (b.notice && b.notice.action && b.notice.action.kind === 'rebook') {
    strip = el(
      'div',
      { class: 'strip' },
      icon('cal', 18),
      el('span', { text: 'We missed you. Pick a new time.' }),
      el('button', { type: 'button', class: 'pill-sm green', text: 'Pick', onclick: () => h.open(b.id) }),
    );
  } else if (b.status === 'quoted' && b.finalQuote) {
    strip = el(
      'div',
      { class: 'strip' },
      icon('tag', 18),
      el('span', { text: `Final price ready: ${inr(b.finalQuote.total)}` }),
      el('button', { type: 'button', class: 'pill-sm green', text: 'See', onclick: () => h.open(b.id) }),
    );
  } else if (needsSpot(b)) {
    strip = el(
      'div',
      { class: 'strip' },
      icon('pin', 18),
      el('span', { text: `Add your exact spot so ${who(b)} finds the car` }),
      el('button', { type: 'button', class: 'pill-sm green', text: 'Add', onclick: () => h.addSpot(b.id) }),
    );
  }
  return el(
    'div',
    { class: 'card bcard' },
    el(
      'button',
      { type: 'button', class: 'bcard-main', onclick: () => h.open(b.id) },
      el('span', { class: 'bcard-top' }, el('span', { class: `status ${TONE[b.status] || ''}`, text: b.statusText }), el('span', { class: 'bid', text: b.id })),
      el('b', { class: 'bcard-when', text: niceSlot(b.slot.label) }),
      el('span', { class: 'bcard-what', text: [jobName(b), b.mechanic && b.mechanic.firstName].filter(Boolean).join(' · ') }),
      el('span', { class: 'bcard-sub', text: [b.car, b.area].filter(Boolean).join(' · ') }),
    ),
    strip,
  );
}

function paidText(b) {
  const q = b.finalQuote;
  if (b.status === 'cancelled') return 'nothing to pay';
  if (q && q.status === 'approved') return `paid ${inr(q.total)}`;
  if (b.estimate.visitFee) return `${inr(b.estimate.visitFee)} visit fee`;
  return 'nothing to pay';
}

function pastCard(b, h) {
  return el(
    'button',
    { type: 'button', class: 'card bcard past', onclick: () => h.open(b.id) },
    el(
      'span',
      { class: 'bcard-main' },
      el('span', { class: 'bcard-head' }, el('span', { class: 'status', text: b.statusText }), el('span', { text: jobName(b) })),
      el('span', { class: 'bcard-sub', text: [dayMonth(b.slot.startsAt), b.mechanic && b.mechanic.firstName, paidText(b)].filter(Boolean).join(' · ') }),
      el('span', { class: 'bcard-sub', text: [b.car, b.area].filter(Boolean).join(' · ') }),
      el('span', { class: 'chev' }, icon('chev', 20)),
    ),
  );
}

/* ---------- what happens next ---------- */

function step(state, title, sub, time) {
  return el(
    'li',
    { class: state },
    el('span', { class: 'tl-dot' }, state === 'done' ? icon('check', 12) : null),
    el('span', { class: 'tl-text' }, el('b', { text: title }), sub ? el('span', { text: sub }) : null),
    el('span', { class: 'tl-time', text: time || '' }),
  );
}

/** The visit, step by step: done, now, and still to come. */
export function timeline(b, { booked = false } = {}) {
  const t = b.times || {};
  const m = who(b);
  const q = b.finalQuote;
  const fee = b.estimate.visitFee ? `${inr(b.estimate.visitFee)} visit fee at the door` : null;
  const bookedSub = booked ? [b.id, jobName(b), fee].filter(Boolean).join(' · ') : null;
  const bookedStep = step('done', booked ? 'Booked' : 'Booked on the call', bookedSub, hhmm(t.booked));
  const approve = step('todo', 'You approve the final price', 'Work starts only after your yes');
  const checks = step('todo', `${m} checks your car`, niceSlot(b.slot.label));
  const steps = {
    booked: () => [bookedStep, step('todo', `${m} lets you know when leaving`, 'You see it here, on this screen'), checks, approve],
    on_the_way: () => [bookedStep, step('now', `${m} is on the way`, t.on_the_way ? `Left at ${hhmm(t.on_the_way)}` : null), checks, approve],
    arrived: () => [
      bookedStep,
      t.on_the_way ? step('done', `${m} left for your place`, null, hhmm(t.on_the_way)) : null,
      step('now', `${m} is checking your car`, 'The final price comes here next', hhmm(t.arrived)),
      approve,
    ],
    quoted: () => [
      bookedStep,
      t.on_the_way ? step('done', `${m} left for your place`, null, hhmm(t.on_the_way)) : null,
      step('done', 'Reached and checked the car', null, hhmm(t.arrived)),
      step('now', 'Waiting for your OK', null, 'now'),
    ],
    approved: () => [
      bookedStep,
      step('done', `${m} reached and checked the car`, null, hhmm(t.arrived)),
      step('done', `You approved ${inr(q ? q.total : 0)}`, null, hhmm(t.decided)),
      step('now', 'Work in progress', `${m} marks it done here`),
      step('todo', 'Pay the garage', 'After the work is done'),
    ],
    declined: () => [
      bookedStep,
      step('done', `${m} reached and checked the car`, null, hhmm(t.arrived)),
      step('done', 'You declined the repair', null, hhmm(t.decided)),
      step('now', b.estimate.visitFee ? `Pay the ${inr(b.estimate.visitFee)} visit fee` : 'Nothing to pay', b.estimate.visitFee ? 'At your door' : null),
    ],
    done: () => [
      bookedStep,
      step('done', `${m} reached and checked the car`, null, hhmm(t.arrived)),
      q && q.status === 'approved' ? step('done', `You approved ${inr(q.total)}`, null, hhmm(t.decided)) : null,
      step('done', q && q.status === 'approved' ? 'Work done' : 'Visit finished', null, hhmm(t.done)),
    ],
  };
  steps.confirmed = steps.booked;
  return el('ol', { class: 'timeline', 'aria-label': 'Your visit' }, (steps[b.status] || (() => []))().filter(Boolean));
}

/* ---------- one booking ---------- */

function drow(label, value, { sub, warn, action } = {}) {
  return el(
    'div',
    { class: 'drow' },
    el('span', {}, el('small', { text: label }), el('b', { text: value }), sub ? el('span', { class: 'sub', text: sub }) : null, warn ? el('span', { class: 'warn', text: warn }) : null),
    action || null,
  );
}

const pill = (text, onclick, iconName) => el('button', { type: 'button', class: 'pill-sm', onclick }, iconName ? icon(iconName, 16) : null, text);

function quote(b) {
  if (!b.problem) return null;
  return el('div', { class: 'quote' }, el('p', { class: 'label', text: 'What you told us' }), el('p', { lang: b.lang || null, text: `“${b.problem}”` }));
}

function priceRow(b) {
  const e = b.estimate;
  const range = `${inr(e.low)}–${inr(e.high)}`;
  return e.visitFee
    ? drow('Price', `${inr(e.visitFee)} visit, pay at the door`, { sub: `Repairs like this: usually ${range}` })
    : drow('Price', range, { sub: 'The usual price. You approve the final price first.' });
}

function spotText(b) {
  const s = b.spot;
  if (!s) return null;
  return [s.address || 'Pinned on the map', s.landmark].filter(Boolean).join(' · ');
}

function details(b, h) {
  const canSpot = BEFORE_ARRIVAL.includes(b.status) && b.where !== 'workshop';
  return el(
    'div',
    { class: 'card rows' },
    drow(b.where === 'workshop' ? 'Pickup' : 'When', niceSlot(b.slot.label), { action: b.canChangeTime ? pill('Change', h.changeTime) : null }),
    drow('Where', place(b), {
      sub: spotText(b),
      warn: canSpot && !b.spot ? 'Exact spot not added' : null,
      action: canSpot ? pill(b.spot ? 'Change' : 'Add', h.addSpot, b.spot ? null : 'pin') : null,
    }),
    b.mechanic ? drow('Mechanic', `${b.mechanic.firstName} · ${b.mechanic.years} years`) : null,
    priceRow(b),
  );
}

function rangeBar(b, total) {
  const { low, high } = b.estimate;
  const at = high > low ? Math.min(1, Math.max(0, (total - low) / (high - low))) : 0.5;
  const above = total > high;
  const dot = el('span', { class: 'range-dot' });
  dot.style.setProperty('--at', `${(at * 100).toFixed(1)}%`);
  return [
    el(
      'div',
      { class: `range${above ? ' high' : ''}`, role: 'img', 'aria-label': `${inr(total)} against a usual price of ${inr(low)} to ${inr(high)}` },
      el('div', { class: 'range-track' }, dot),
      el('div', { class: 'range-labels' }, el('span', { text: inr(low) }), el('span', { text: 'usual price' }), el('span', { text: inr(high) })),
    ),
    el(
      'p',
      { class: `verdict${above ? ' high' : ''}` },
      icon(above ? 'tag' : 'check', 16),
      above ? `Above the usual price. Ask ${who(b)} why before you approve.` : total < low ? 'Below the usual price for this repair' : 'Within the usual price for this repair',
    ),
  ];
}

const lines = (q) =>
  el(
    'ul',
    { class: 'lines' },
    q.items.map((i) => el('li', {}, el('span', { text: i.label }), el('span', { text: inr(i.amount) }))),
  );

function priceCard(b, { withRange = true } = {}) {
  const q = b.finalQuote;
  return el(
    'div',
    { class: 'card price' },
    el('div', { class: 'price-top' }, el('span', { class: 'price-total', text: inr(q.total) }), el('small', { text: 'Total' })),
    withRange ? rangeBar(b, q.total) : null,
    lines(q),
  );
}

function bill(b) {
  const q = b.finalQuote;
  return el(
    'div',
    { class: 'card price' },
    el('div', { class: 'price-top' }, el('b', { class: 'card-title', text: 'Final bill' }), el('small', { text: `${dayMonth(b.slot.startsAt)} · ${b.id}` })),
    el(
      'ul',
      { class: 'lines' },
      q.items.map((i) => el('li', {}, el('span', { text: i.label }), el('span', { text: inr(i.amount) }))),
      el('li', { class: 'total' }, el('span', { text: 'Total' }), el('span', { text: inr(q.total) })),
    ),
    q.decidedAt && q.status === 'approved' ? el('p', { class: 'fine', text: `You approved this at ${hhmm(q.decidedAt)}` }) : null,
  );
}

/**
 * The team's latest message about this booking (server/messages.js, in the
 * booking's language), with what to do next: pick a new time after a missed
 * visit, or talk to the desk about a final price far above the range.
 */
function noticeCard(b, h) {
  const n = b.notice;
  if (!n || !n.text) return null;
  const run = n.action ? (n.action.kind === 'rebook' ? h.changeTime : n.action.kind === 'talk' ? h.talkToDesk : null) : null;
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  return el(
    'div',
    { class: 'card team-note' },
    el('span', { class: 'tile amber' }, icon('users', 18)),
    el(
      'span',
      { class: 'team-note-text' },
      el('small', { text: `From the CarFix team · ${hhmm(n.at)}` }),
      el('p', { lang: b.lang || null, text: n.text }),
      run ? error : null,
      run ? actionButton('pill-sm green', n.action.label, run, error) : null,
    ),
  );
}

/** The final price is far above the range: the mechanic's reason, and the desk's call-back. */
function overRangeNote(b, h) {
  const o = b.overRange;
  if (!o) return null;
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const waiting = b.deskRequest && b.deskRequest.state === 'open';
  return el(
    'div',
    { class: 'card team-note' },
    el('span', { class: 'tile amber' }, icon('tag', 18)),
    el(
      'span',
      { class: 'team-note-text' },
      el('b', { text: `${o.pct}% above the usual price` }),
      o.reason ? el('p', { text: `${who(b)}'s reason: ${o.reason}` }) : null,
      waiting ? el('p', { class: 'fine', text: 'The desk will call you shortly.' }) : null,
      b.canTalkToDesk && !waiting ? error : null,
      b.canTalkToDesk && !waiting ? actionButton('pill-sm', 'Talk to the desk first', h.talkToDesk, error) : null,
    ),
  );
}

/** One booking, drawn for where it is now. `bottom` holds the screen's fixed buttons. */
export function renderBooking(body, bottom, b, h) {
  const scroll = body.scrollTop;
  const m = who(b);
  const q = b.finalQuote;
  const callUs = (primary = false) =>
    el('button', { type: 'button', class: `btn ${primary ? 'primary' : 'outline'}`, onclick: h.call }, icon('phone', 18), 'Something else? Call CarFix');
  let top = [];
  let foot = [];

  if (b.status === 'booked' || b.status === 'confirmed') {
    top = [
      el('h1', { class: 'title', text: jobName(b) }),
      el('p', { class: 'lede small', text: `${b.car} · booked on the call at ${hhmm(b.times && b.times.booked)}` }),
      details(b, h),
      quote(b),
      el('h2', { class: 'h2', text: 'What happens next' }),
      timeline(b),
    ];
    foot = [b.canCancel ? el('button', { type: 'button', class: 'link center', text: 'Cancel this visit', onclick: h.cancel }) : null];
  } else if (b.status === 'on_the_way') {
    const s = b.spot;
    top = [
      el(
        'div',
        { class: 'hero-card' },
        el('span', { class: 'avatar', text: m.slice(0, 1) }),
        el('span', {}, el('b', { text: `${m} is on the way` }), el('span', { text: `Coming ${slotPhrase(b.slot.label)}` })),
      ),
      el(
        'div',
        { class: 'card addr' },
        icon('pin', 20),
        el(
          'span',
          {},
          el('small', { text: `${m} is coming to` }),
          el('b', { text: s ? s.address || 'The pin you shared' : place(b) }),
          el('span', { class: 'sub', text: s ? s.landmark || place(b) : 'Exact spot not added yet' }),
        ),
        el('button', { type: 'button', class: 'link u', text: s ? 'Change' : 'Add', onclick: h.addSpot }),
      ),
      el('h2', { class: 'h2', text: 'Your visit' }),
      timeline(b),
    ];
    foot = [el('p', { class: 'tip' }, icon('key', 20), el('span', { text: `Keep the car keys handy. ${m} checks the car first, then sends you the price here.` }))];
  } else if (b.status === 'arrived') {
    top = [
      el('h1', { class: 'title', text: `${m} is here` }),
      el('p', { class: 'lede', text: 'Checking your car now. The final price comes here before any work starts.' }),
      timeline(b),
      quote(b),
    ];
  } else if (b.status === 'quoted' && q) {
    const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
    const approve = actionButton('btn primary', `Approve ${inr(q.total)}`, h.approve, error);
    top = [
      el('h1', { class: 'title', text: `${m} checked your car` }),
      el('p', { class: 'lede small', text: `Approve the price and ${m} starts the work.` }),
      timeline(b),
      priceCard(b),
      overRangeNote(b, h),
    ];
    foot = [error, approve, el('button', { type: 'button', class: 'btn outline small', text: 'Decline', onclick: h.decline }), el('p', { class: 'fine center', text: 'Nothing starts until you approve.' })];
  } else if (b.status === 'approved' && q) {
    const sum = el(
      'button',
      { type: 'button', class: 'card price-sum' },
      el('small', { text: 'Final price' }),
      el('b', { text: inr(q.total) }),
      el('small', { text: q.items.map((i) => i.label).join(', ') }),
      el('span', { class: 'chev' }, icon('chev', 20)),
    );
    sum.addEventListener('click', () => sum.replaceWith(priceCard(b, { withRange: false })));
    top = [
      el('span', { class: 'check-badge' }, icon('check', 30)),
      el('h1', { class: 'title', text: `You approved ${inr(q.total)}` }),
      el('p', { class: 'lede', text: `${m} has started the work. Most repairs at home take one to two hours.` }),
      timeline(b),
      sum,
    ];
  } else if (b.status === 'declined') {
    const fee = b.estimate.visitFee;
    top = [
      el('span', { class: 'icon-tile' }, icon('x', 28)),
      el('h1', { class: 'title', text: 'You declined the repair' }),
      el('p', { class: 'lede', text: fee ? `You pay only the ${inr(fee)} visit fee. Nothing else is charged.` : 'Nothing is charged. Your car stays as it is.' }),
      timeline(b),
    ];
    foot = [callUs()];
  } else if (b.status === 'done') {
    const fixed = q && q.status === 'approved';
    top = [
      el('span', { class: 'icon-tile green' }, icon('car', 28)),
      el('h1', { class: 'title', text: fixed ? 'Your car is fixed' : 'Visit finished' }),
      el('p', {
        class: 'lede',
        text: fixed
          ? `${m} finished at ${hhmm(b.times && b.times.done)}. Pay the garage ${inr(q.total)}.`
          : b.estimate.visitFee
            ? `${m} finished the visit. Pay the ${inr(b.estimate.visitFee)} visit fee.`
            : `${m} finished the visit. Nothing to pay.`,
      }),
      fixed ? bill(b) : null,
      quote(b),
    ];
    foot = [callUs(true), el('button', { type: 'button', class: 'link center', text: 'Problem with this repair? Talk to a person', onclick: h.talk })];
  } else if (b.status === 'missed') {
    const fee = b.missed && b.missed.feeCharged && b.missed.fee;
    top = [
      el('span', { class: 'icon-tile amber' }, icon('pin', 28)),
      el('h1', { class: 'title', text: 'We missed you' }),
      el('p', { class: 'lede', text: `${m} came ${slotPhrase(b.slot.label)} but couldn't find you. ${fee ? `The visit fee of ${inr(fee)} is due.` : 'No visit fee is charged.'}` }),
      el('div', { class: 'card rows' }, drow('Was booked for', niceSlot(b.slot.label)), drow('Where', place(b)), drow('Job', `${jobName(b)} · ${b.car}`)),
    ];
    foot = [
      b.canChangeTime ? el('button', { type: 'button', class: 'btn primary', onclick: h.changeTime }, icon('cal', 18), 'Pick a new time') : null,
      callUs(),
    ];
  } else {
    // cancelled
    top = [
      el('span', { class: 'icon-tile' }, icon('cal', 28)),
      el('h1', { class: 'title', text: 'Visit cancelled' }),
      el('p', { class: 'lede', text: 'Nothing to pay. Call us any time you need a mechanic.' }),
      el('div', { class: 'card rows' }, drow('Was booked for', niceSlot(b.slot.label)), drow('Where', place(b)), drow('Job', `${jobName(b)} · ${b.car}`)),
      quote(b),
    ];
    foot = [callUs(true)];
  }

  const note = b.notice && !(b.notice.key === 'priceAbove' && b.overRange) ? noticeCard(b, h) : null;
  body.replaceChildren(...[note, ...top].filter(Boolean));
  bottom.replaceChildren(...foot.filter(Boolean));
  body.scrollTop = scroll;
}

/* ---------- bottom sheets ---------- */

let sheetKey = null;

export function closeSheet(sheet = document.getElementById('sheet')) {
  reloadTimes = null;
  if (!sheet || sheet.hidden) return;
  sheet.hidden = true;
  sheet.textContent = '';
  if (sheetKey) document.removeEventListener('keydown', sheetKey);
  sheetKey = null;
}

function openSheet(sheet, labelId, ...children) {
  closeSheet(sheet);
  const card = el('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': labelId }, ...children);
  sheet.replaceChildren(card);
  sheet.hidden = false;
  sheet.onclick = (e) => e.target === sheet && closeSheet(sheet);
  sheetKey = (e) => e.key === 'Escape' && closeSheet(sheet);
  document.addEventListener('keydown', sheetKey);
  requestAnimationFrame(() => card.querySelector('button')?.focus({ preventScroll: true }));
  return card;
}

const fact = (iconName, text) => el('li', {}, el('span', { class: 'tile' }, icon(iconName, 18)), el('span', { text }));

/** A button that runs once at a time and puts any error in `error`. */
function actionButton(className, text, run, error) {
  const button = el('button', { type: 'button', class: className, text });
  button.addEventListener('click', async () => {
    button.disabled = true;
    error.hidden = true;
    try {
      await run();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  });
  return button;
}

export function openCancelSheet(sheet, b, { cancel, changeTime }) {
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  openSheet(
    sheet,
    'cancelTitle',
    el('div', { class: 'sheet-head' }, el('h2', { id: 'cancelTitle', text: 'Cancel this visit?' })),
    el(
      'ul',
      { class: 'facts' },
      fact('tag', 'You have not paid anything, so there is nothing to pay.'),
      fact('car', `${who(b)} is told right away and will not come.`),
      b.canChangeTime ? fact('cal', 'Need a different time instead? You can change it.') : null,
    ),
    error,
    actionButton(
      'btn ink',
      'Yes, cancel the visit',
      async () => {
        await cancel();
        closeSheet(sheet);
      },
      error,
    ),
    el('button', { type: 'button', class: 'btn outline', text: 'Keep my visit', onclick: () => closeSheet(sheet) }),
    b.canChangeTime ? el('button', { type: 'button', class: 'link center', text: 'Change the time instead', onclick: changeTime }) : null,
  );
}

export function openDeclineSheet(sheet, b, { decline, talk }) {
  const fee = b.estimate.visitFee;
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  openSheet(
    sheet,
    'declineTitle',
    el('div', { class: 'sheet-head' }, el('h2', { id: 'declineTitle', text: 'Decline the repair?' })),
    el(
      'ul',
      { class: 'facts' },
      fact('tag', fee ? `You pay only the ${inr(fee)} visit fee` : 'You pay nothing'),
      fact('car', `${who(b)} leaves. Nothing else is charged.`),
      fact('wrench', 'Your car stays as it is. Call again any time.'),
    ),
    error,
    actionButton(
      'btn ink',
      fee ? `Yes, decline · pay ${inr(fee)}` : 'Yes, decline',
      async () => {
        await decline();
        closeSheet(sheet);
      },
      error,
    ),
    el('button', { type: 'button', class: 'btn outline', text: 'Go back', onclick: () => closeSheet(sheet) }),
    el('button', {
      type: 'button',
      class: 'link center',
      text: 'Not sure? Talk to a person',
      onclick: () => {
        closeSheet(sheet);
        talk();
      },
    }),
  );
}

// The open "Change the time" sheet's reload, so a time taken or held elsewhere disappears from it.
let reloadTimes = null;

/** A time was booked or held somewhere (the live 'slots' event): the open sheet looks again. */
export function refreshTimeSheet() {
  if (reloadTimes) reloadTimes();
}

/** Move the visit (or rebook a missed one): the soonest free times first, then any day in the next two weeks. */
export function openTimeSheet(sheet, b, { load, save }) {
  let days = [];
  let day = null;
  let pick = null;
  const isCurrent = (date, hour) => date === b.slot.date && hour === b.slot.startHour;
  const content = el('div', { class: 'stack' }, el('p', { class: 'fine', text: 'Finding free times…' }));
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const go = el('button', { type: 'button', class: 'btn primary', disabled: true, text: 'Pick a time' });
  openSheet(
    sheet,
    'timeTitle',
    el(
      'div',
      { class: 'sheet-head' },
      el('span', {}, el('h2', { id: 'timeTitle', text: b.status === 'missed' ? 'Pick a new time' : 'Change the time' }), el('p', { text: `${b.status === 'missed' ? 'Was' : 'Now'}: ${niceSlot(b.slot.label)}` })),
      el('button', { type: 'button', class: 'close-btn', 'aria-label': 'Close', onclick: () => closeSheet(sheet) }, icon('x', 20)),
    ),
    content,
    error,
    go,
  );

  const option = (date, w) =>
    el(
      'button',
      {
        type: 'button',
        role: 'radio',
        class: 'opt',
        'aria-checked': String(Boolean(pick && pick.date === date && pick.hour === w.startHour)),
        onclick: () => {
          pick = { date, hour: w.startHour };
          go.disabled = false;
          go.textContent = `Move to ${slotPhrase(w.label)}`;
          draw();
        },
      },
      el('span', {}, el('b', { text: niceSlot(w.label) }), el('small', { text: 'A mechanic is free' })),
      el('span', { class: 'tick' }, icon('check', 16)),
    );

  const draw = () => {
    const quick = [];
    for (const d of days) for (const w of d.windows) if (w.free && !isCurrent(d.date, w.startHour) && quick.length < 3) quick.push({ date: d.date, w });
    const first = days[0] && days[0].date;
    const strip = el(
      'div',
      { class: 'days', role: 'listbox', 'aria-label': 'Another day' },
      days.map((d) => {
        const free = d.windows.filter((w) => w.free && !isCurrent(d.date, w.startHour)).length;
        const date = new Date(`${d.date}T00:00:00Z`);
        return el(
          'button',
          {
            type: 'button',
            role: 'option',
            class: 'day',
            'aria-selected': String(d.date === day),
            disabled: free === 0,
            onclick: () => {
              day = day === d.date ? null : d.date;
              draw();
            },
          },
          el('span', { text: d.date === first ? 'Today' : new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'UTC' }).format(date) }),
          el('b', { text: String(date.getUTCDate()) }),
          el('i', { text: free ? `${free} free` : 'full' }),
        );
      }),
    );
    const chosenDay = days.find((d) => d.date === day);
    content.replaceChildren(
      ...[
        el('p', { class: 'label', text: 'Soonest free' }),
        quick.length ? el('div', { class: 'opts', role: 'radiogroup' }, quick.map((x) => option(x.date, x.w))) : el('p', { class: 'fine', text: 'No other free times in the next two weeks.' }),
        el('p', { class: 'label', text: 'Or another day' }),
        strip,
        chosenDay
          ? el('div', { class: 'opts', role: 'radiogroup' }, chosenDay.windows.filter((w) => w.free && !isCurrent(chosenDay.date, w.startHour)).map((w) => option(chosenDay.date, w)))
          : null,
      ].filter(Boolean),
    );
  };

  go.addEventListener('click', async () => {
    if (!pick) return;
    go.disabled = true;
    error.hidden = true;
    try {
      await save(pick.date, pick.hour);
      closeSheet(sheet);
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      pick = null;
      go.textContent = 'Pick a time';
      days = (await load('', 15).catch(() => ({ days }))).days;
      draw();
    }
  });

  load('', 15)
    .then((data) => {
      days = data.days;
      draw();
    })
    .catch((err) => content.replaceChildren(el('p', { class: 'form-error', text: err.message })));

  let reloading = false;
  reloadTimes = async () => {
    if (sheet.hidden || !content.isConnected || reloading) return;
    reloading = true;
    try {
      days = (await load('', 15)).days;
      // The picked time was just taken: pick again.
      if (pick && !days.some((d) => d.date === pick.date && d.windows.some((w) => w.startHour === pick.hour && w.free))) {
        pick = null;
        go.disabled = true;
        go.textContent = 'Pick a time';
      }
      draw();
    } catch {
      /* keep the times shown */
    } finally {
      reloading = false;
    }
  };
}
