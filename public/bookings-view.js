/*
  The customer's bookings, after the call.

  The list, one booking (when, where, who is coming, the price), the exact
  spot (typed, or the phone's location; WhatsApp is coming soon), the final
  price from the mechanic to approve, and a calendar to move the visit.

  Everything the customer typed or the server sent goes in with textContent.
*/

const inr = (n) => `₹${new Intl.NumberFormat('en-IN').format(n)}`;
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const h12 = (h) => ((h + 11) % 12) + 1;
const ampm = (h) => (h < 12 ? 'am' : 'pm');
const hours = (start) => {
  const end = start + 2;
  return ampm(start) === ampm(end) ? `${h12(start)}–${h12(end)} ${ampm(end)}` : `${h12(start)} ${ampm(start)}–${h12(end)} ${ampm(end)}`;
};

/** A small element builder: el('p', { class: 'x', text: 'hi' }, child...). */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child != null && child !== false) node.append(child);
  return node;
}

const CHIP = {
  booked: 'blue',
  confirmed: 'blue',
  on_the_way: 'amber',
  arrived: 'amber',
  quoted: 'amber',
  approved: 'green',
  done: 'green',
  declined: 'grey',
  cancelled: 'grey',
};

const isOpen = (b) => !['done', 'cancelled', 'declined'].includes(b.status);

/* ---------- the list ---------- */

export function renderBookingList(list, bookings, onOpen) {
  list.textContent = '';
  const sorted = [...bookings].sort((a, b) => isOpen(b) - isOpen(a) || (isOpen(a) ? a.slot.startsAt - b.slot.startsAt : b.createdAt - a.createdAt));
  for (const b of sorted) {
    const flags = [];
    if (b.status === 'quoted') flags.push(el('span', { class: 'flag', text: 'Final price waiting for you' }));
    else if (['booked', 'confirmed', 'on_the_way'].includes(b.status) && !b.spot) flags.push(el('span', { class: 'flag', text: 'Add the exact spot' }));
    list.append(
      el(
        'li',
        {},
        el(
          'button',
          { type: 'button', class: `bcard${isOpen(b) ? '' : ' past'}`, onclick: () => onOpen(b.id) },
          el('span', { class: 'bcard-top' }, el('span', { class: `chip ${CHIP[b.status] || 'grey'}`, text: b.statusText }), el('span', { class: 'bcard-id', text: b.id })),
          el('b', { class: 'bcard-when', text: cap(b.slot.label) }),
          el('span', { class: 'bcard-what', text: `${cap(b.jobs.join(' + '))} · ${b.car}` }),
          el('span', { class: 'bcard-where', text: [b.area, b.city].filter(Boolean).join(', ') }),
          flags,
        ),
      ),
    );
  }
}

/* ---------- one booking ---------- */

const STEPS = [
  ['booked', 'Booked'],
  ['on_the_way', 'On the way'],
  ['arrived', 'Arrived'],
  ['approved', 'Price approved'],
  ['done', 'Done'],
];
const STEP_OF = { booked: 0, confirmed: 0, on_the_way: 1, arrived: 2, quoted: 2, approved: 3, declined: 3, done: 4 };

function progress(b) {
  if (b.status === 'cancelled') return el('p', { class: 'b-cancelled', text: 'This visit was cancelled.' });
  const at = STEP_OF[b.status] ?? 0;
  return el(
    'ol',
    { class: 'steps', 'aria-label': 'Progress' },
    STEPS.map(([, label], i) => el('li', { class: i < at ? 'done' : i === at ? 'now' : '', 'aria-current': i === at ? 'step' : null, text: label })),
  );
}

function section(title, ...children) {
  return el('section', { class: 'bsec' }, el('h3', { text: title }), ...children);
}

/** A button that asks "are you sure?" in place, never with a browser dialog. */
function confirmButton(label, question, yes, run, { danger = false } = {}) {
  const box = el('div', { class: 'confirm' });
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const first = el('button', {
    type: 'button',
    class: `text-btn${danger ? ' danger' : ''}`,
    text: label,
    onclick: () => {
      box.replaceChildren(
        el('p', { class: 'confirm-q', text: question }),
        el(
          'div',
          { class: 'confirm-row' },
          el('button', { type: 'button', class: 'pill-btn', text: 'No, keep it', onclick: () => box.replaceChildren(first) }),
          el('button', {
            type: 'button',
            class: `pill-btn ${danger ? 'danger' : 'primary'}`,
            text: yes,
            onclick: async (e) => {
              e.target.disabled = true;
              try {
                await run();
              } catch (err) {
                error.textContent = err.message;
                error.hidden = false;
                box.replaceChildren(first, error);
              }
            },
          }),
        ),
      );
    },
  });
  box.append(first);
  return box;
}

function finalPrice(b, h) {
  const q = b.finalQuote;
  if (!q) return null;
  const rows = q.items.map((i) => el('li', {}, el('span', { text: i.label }), el('b', { text: inr(i.amount) })));
  const total = el('li', { class: 'total' }, el('span', { text: 'Total' }), el('b', { text: inr(q.total) }));
  const card = el('div', { class: `final ${q.status}` }, el('p', { class: 'final-title', text: `Final price from ${b.mechanic ? b.mechanic.firstName : 'your mechanic'}` }), el('ul', { class: 'lines' }, rows, total));
  if (q.status === 'pending' && b.status === 'quoted') {
    const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
    const act = async (decision, buttons) => {
      buttons.forEach((x) => (x.disabled = true));
      try {
        await h.decide(decision);
      } catch (err) {
        buttons.forEach((x) => (x.disabled = false));
        error.textContent = err.message;
        error.hidden = false;
      }
    };
    const decline = el('button', { type: 'button', class: 'pill-btn', text: 'Decline' });
    const approve = el('button', { type: 'button', class: 'pill-btn primary', text: `Approve ${inr(q.total)}` });
    decline.addEventListener('click', () => act('decline', [decline, approve]));
    approve.addEventListener('click', () => act('approve', [decline, approve]));
    const estimate = `On the call we said ${inr(b.estimate.low)}–${inr(b.estimate.high)}. No work starts until you approve.`;
    card.append(el('p', { class: 'final-note', text: estimate }), el('div', { class: 'final-actions' }, decline, approve), error);
  } else if (q.status === 'approved') {
    card.append(el('p', { class: 'final-note good', text: 'You approved this price. The work has started.' }));
  } else if (q.status === 'declined') {
    card.append(el('p', { class: 'final-note', text: b.estimate.visitFee ? `You declined the repair. You pay only the ${inr(b.estimate.visitFee)} visit fee.` : 'You declined the repair. No work will be done.' }));
  }
  return card;
}

function spotView(b, h, { focus }) {
  const open = ['booked', 'confirmed', 'on_the_way'].includes(b.status); // no use once the mechanic is there
  const wrap = el('div', { class: 'spot' });
  const showForm = () => wrap.replaceChildren(spotForm(b, h, () => wrap.replaceChildren(...shown())));
  const shown = () => {
    const s = b.spot;
    return [
      el('p', { class: 'spot-text', text: s.address || 'Pinned on the map' }),
      s.landmark ? el('p', { class: 'spot-sub', text: s.landmark }) : null,
      s.lat != null ? el('p', { class: 'spot-sub', text: 'Location pinned on the map' }) : null,
      open ? el('button', { type: 'button', class: 'text-btn', text: 'Change', onclick: showForm }) : null,
    ];
  };
  if (b.spot) wrap.append(...shown());
  else if (open) wrap.append(spotForm(b, h, null, focus));
  else wrap.append(el('p', { class: 'spot-sub', text: 'No exact spot was added.' }));
  return wrap;
}

function spotForm(b, h, onCancel, focus = false) {
  const s = b.spot || {};
  const address = el('textarea', { id: 'spotAddress', rows: '2', maxlength: '200', placeholder: 'House or flat, street', 'data-keep': 'address' });
  address.value = s.address || '';
  const landmark = el('input', { id: 'spotLandmark', type: 'text', maxlength: '100', placeholder: 'Near… (optional)', 'data-keep': 'landmark' });
  landmark.value = s.landmark || '';
  const pin = { lat: s.lat ?? null, lng: s.lng ?? null };
  const pinNote = el('span', { class: 'pin-note', text: pin.lat != null ? 'Location added' : '' });
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const locate = el('button', {
    type: 'button',
    class: 'pill-btn',
    text: 'Use my current location',
    onclick: () => {
      if (!navigator.geolocation) {
        error.textContent = 'This phone cannot share its location here. Type the address instead.';
        error.hidden = false;
        return;
      }
      pinNote.textContent = 'Finding you…';
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          pin.lat = pos.coords.latitude;
          pin.lng = pos.coords.longitude;
          pinNote.textContent = `Location added (within ${Math.max(5, Math.round(pos.coords.accuracy))} m)`;
        },
        () => {
          pinNote.textContent = '';
          error.textContent = 'Could not get your location. Allow it, or type the address.';
          error.hidden = false;
        },
        { enableHighAccuracy: true, timeout: 10000 },
      );
    },
  });
  const save = el('button', { type: 'submit', class: 'pill-btn primary', text: 'Save the spot' });
  const form = el(
    'form',
    {
      class: 'spot-form',
      onsubmit: async (e) => {
        e.preventDefault();
        error.hidden = true;
        save.disabled = true;
        try {
          await h.saveSpot({ address: address.value.trim(), landmark: landmark.value.trim(), lat: pin.lat, lng: pin.lng });
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
          save.disabled = false;
        }
      },
    },
    el('label', { class: 'field', for: 'spotAddress' }, el('span', { text: 'Address' }), address),
    el('label', { class: 'field', for: 'spotLandmark' }, el('span', { text: 'Landmark' }), landmark),
    el('div', { class: 'spot-pin' }, locate, pinNote),
    error,
    el('div', { class: 'spot-actions' }, onCancel ? el('button', { type: 'button', class: 'pill-btn', text: 'Cancel', onclick: onCancel }) : null, save),
    el('button', { type: 'button', class: 'whatsapp', disabled: true }, el('span', { text: 'Send it on WhatsApp' }), el('i', { text: 'Coming soon' })),
    el('p', { class: 'spot-sub', text: 'No time now? The mechanic calls you before setting off.' }),
  );
  if (focus) requestAnimationFrame(() => address.focus({ preventScroll: false }));
  return form;
}

function priceText(b, visitFee) {
  const range = `${inr(b.estimate.low)}–${inr(b.estimate.high)}`;
  if (b.estimate.visitFee) {
    return [
      el('p', { class: 'big', text: `${inr(b.estimate.visitFee)} visit` }),
      el('p', { class: 'spot-sub', text: `Paid at the visit. The mechanic checks the car first; repairs like this are usually ${range}. You approve the final price before any work.` }),
    ];
  }
  return [
    el('p', { class: 'big', text: range }),
    el('p', { class: 'spot-sub', text: `The usual price for ${b.jobs.join(' + ').toLowerCase()}. The mechanic confirms the final price before starting; you approve it here. No visit fee.` }),
  ];
}

export function renderBooking(body, b, h) {
  // Keep anything half-typed in the spot form across live redraws.
  const typed = {};
  body.querySelectorAll('[data-keep]').forEach((i) => (typed[i.dataset.keep] = i.value));
  const hadFocus = document.activeElement && body.contains(document.activeElement) ? document.activeElement.id : null;
  const scroll = body.scrollTop;

  const blocks = [progress(b), finalPrice(b, h)];
  const when = section(
    b.where === 'workshop' ? 'Pickup' : 'When',
    el('p', { class: 'big', text: cap(b.slot.label) }),
    b.where === 'workshop' ? el('p', { class: 'spot-sub', text: 'The garage picks up the car and drops it back.' }) : null,
    b.canChangeTime ? el('button', { type: 'button', class: 'text-btn', text: 'Change time', onclick: h.changeTime }) : null,
  );
  const where = section('Where', el('p', { class: 'spot-sub', text: [b.area, b.city].filter(Boolean).join(', ') || b.city }), spotView(b, h, { focus: h.focusSpot && !b.spot }));
  const who = b.mechanic
    ? section(
        'Your mechanic',
        el('div', { class: 'who' }, el('span', { class: 'avatar', text: b.mechanic.firstName.slice(0, 1) }), el('div', {}, el('b', { text: b.mechanic.firstName }), el('span', { text: `${b.mechanic.years} years of experience` }))),
      )
    : null;
  const price = section('Price', ...priceText(b, h.visitFee));
  const said = section('What you told us', el('p', { class: 'spot-sub quote', text: b.problem || b.jobs.join(', ') }), el('p', { class: 'spot-sub', text: `${cap(b.jobs.join(' + '))} · ${b.car}` }));
  const cancel = b.canCancel ? confirmButton('Cancel this visit', 'Cancel this visit?', 'Yes, cancel', h.cancel, { danger: true }) : null;
  blocks.push(when, where, who, price, said, cancel);
  blocks.push(el('p', { class: 'b-meta', text: `Booking ${b.id} · booked ${new Date(b.createdAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}` }));

  body.replaceChildren(...blocks.filter(Boolean));
  body.querySelectorAll('[data-keep]').forEach((i) => {
    if (typed[i.dataset.keep]) i.value = typed[i.dataset.keep];
  });
  if (hadFocus) document.getElementById(hadFocus)?.focus({ preventScroll: true });
  body.scrollTop = scroll;
}

/* ---------- moving the visit: quick picks, then a calendar ---------- */

export function openTimeSheet(sheet, b, { load, save }) {
  let days = [];
  let day = b.slot.date;
  let pick = null;
  const close = () => {
    sheet.hidden = true;
    sheet.textContent = '';
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => e.key === 'Escape' && close();
  document.addEventListener('keydown', onKey);

  const title = el('h3', { id: 'timeSheetTitle', text: 'Change the time' });
  const closeBtn = el('button', { type: 'button', class: 'sheet-close', 'aria-label': 'Close', text: '×', onclick: close });
  const content = el('div', { class: 'sheet-body' }, el('p', { class: 'spot-sub', text: 'Finding free times…' }));
  const error = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const go = el('button', { type: 'button', class: 'call-btn quiet', disabled: true, text: 'Pick a time' });
  sheet.replaceChildren(el('div', { class: 'sheet-card' }, el('div', { class: 'sheet-head' }, title, closeBtn), content, error, go));
  sheet.hidden = false;
  closeBtn.focus();

  const isCurrent = (date, hour) => date === b.slot.date && hour === b.slot.startHour;

  const choose = (date, hour, label) => {
    pick = { date, hour };
    go.disabled = false;
    go.textContent = `Move to ${label}`;
    draw();
  };

  const draw = () => {
    const quick = [];
    for (const d of days) for (const w of d.windows) if (w.free && !isCurrent(d.date, w.startHour) && quick.length < 4) quick.push({ date: d.date, ...w });
    const strip = el(
      'div',
      { class: 'days', role: 'listbox', 'aria-label': 'Day' },
      days.map((d) => {
        const free = d.windows.filter((w) => w.free && !isCurrent(d.date, w.startHour)).length;
        const date = new Date(`${d.date}T00:00:00Z`);
        return el(
          'button',
          {
            type: 'button',
            role: 'option',
            class: `day${d.date === day ? ' on' : ''}`,
            'aria-selected': String(d.date === day),
            disabled: free === 0 && d.date !== b.slot.date,
            onclick: () => {
              day = d.date;
              draw();
            },
          },
          el('span', { text: new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'UTC' }).format(date) }),
          el('b', { text: String(date.getUTCDate()) }),
          el('i', { text: free ? `${free} free` : 'full' }),
        );
      }),
    );
    const today = days.find((d) => d.date === day) || days[0];
    const grid = el(
      'div',
      { class: 'windows' },
      (today ? today.windows : []).map((w) => {
        const current = isCurrent(today.date, w.startHour);
        const chosen = pick && pick.date === today.date && pick.hour === w.startHour;
        return el(
          'button',
          { type: 'button', class: `win${chosen ? ' on' : ''}${current ? ' current' : ''}`, disabled: !w.free || current, onclick: () => choose(today.date, w.startHour, w.label) },
          el('b', { text: hours(w.startHour) }),
          el('span', { text: current ? 'Your visit' : w.free ? 'Free' : 'Full' }),
        );
      }),
    );
    content.replaceChildren(
      el('p', { class: 'sheet-label', text: 'Soonest free times' }),
      quick.length
        ? el(
            'div',
            { class: 'quick' },
            quick.map((q) =>
              el('button', {
                type: 'button',
                class: `pill-btn${pick && pick.date === q.date && pick.hour === q.startHour ? ' primary' : ''}`,
                text: cap(q.label),
                onclick: () => {
                  day = q.date;
                  choose(q.date, q.startHour, q.label);
                },
              }),
            ),
          )
        : el('p', { class: 'spot-sub', text: 'No other free times in the next two weeks.' }),
      el('p', { class: 'sheet-label', text: 'Or pick a day' }),
      strip,
      grid,
    );
    strip.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  };

  go.addEventListener('click', async () => {
    if (!pick) return;
    go.disabled = true;
    error.hidden = true;
    try {
      await save(pick.date, pick.hour);
      close();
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
      if (!days.some((d) => d.date === day)) day = days[0]?.date;
      draw();
    })
    .catch((err) => {
      content.replaceChildren(el('p', { class: 'form-error', text: err.message }));
    });
}
