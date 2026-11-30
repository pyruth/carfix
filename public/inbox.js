/*
  The messages that arrive on the caller's phone: the three quotes, the
  booking, and the mechanic's final quote to approve. The text comes from the
  server already in the caller's language.
*/

const rupees = new Intl.NumberFormat('en-IN');
const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function stamp(card, at) {
  const t = el('time', null, time(at));
  t.dateTime = new Date(at).toISOString();
  card.append(t);
}

function quotesCard(m) {
  const card = el('li', 'mcard quotes');
  card.lang = m.lang;
  const head = el('header');
  head.append(el('h4', null, m.title));
  const job = m.job ? m.job.charAt(0).toUpperCase() + m.job.slice(1) : '';
  head.append(el('p', 'meta', [job, m.car, m.area].filter(Boolean).join(' · ')));
  head.append(el('p', 'meta', m.where));
  card.append(head);

  for (const o of m.options) {
    const row = el('div', `qopt${o.suggested ? ' suggested' : ''}`);
    row.append(el('span', 'n', String(o.n)));
    row.append(el('span', 'g', o.garage));
    const price = el('span', 'price');
    if (m.kind === 'inspect') {
      price.append(`₹${rupees.format(o.low)}–${rupees.format(o.high)}`);
      price.append(el('small', null, `+ ₹${m.fee}`));
    } else {
      price.append(`₹${rupees.format(o.price)}`);
      price.append(el('small', null, `₹${rupees.format(o.low)}–${rupees.format(o.high)}`));
    }
    row.append(price);
    row.append(el('span', 'sub', `★ ${o.rating} (${rupees.format(o.reviews)}) · ${o.slot}`));
    const tags = el('span', 'tags');
    for (const label of o.tags) tags.append(el('span', 'tag', label));
    if (o.suggested) tags.append(el('span', 'tag suggested', m.suggestedLabel));
    row.append(tags);
    card.append(row);
  }
  card.append(el('p', 'note', m.note));
  stamp(card, m.at);
  return card;
}

function bookingCard(m) {
  const card = el('li', 'mcard booking');
  card.lang = m.lang;
  const head = el('header');
  const check = el('span', 'check');
  check.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 16.2 5.3 12l-1.4 1.4 5.6 5.6 11-11-1.4-1.4z"/></svg>';
  head.append(check, el('h4', null, m.title));
  card.append(head);
  const kv = el('dl', 'kv');
  const add = (k, v) => {
    if (!v) return;
    kv.append(el('dt', null, k), el('dd', null, v));
  };
  add('#', m.bookingId);
  add('🔧', m.garage);
  add('🕑', m.slot);
  add('📍', m.area);
  add('🚗', m.where);
  card.append(kv);
  stamp(card, m.at);
  return card;
}

function finalQuoteCard(m, onDecide) {
  const card = el('li', 'mcard final');
  card.lang = m.lang;
  const head = el('header');
  head.append(el('h4', null, m.title));
  card.append(head);
  const lines = el('div', 'lines');
  for (const item of m.items) {
    const row = el('div');
    row.append(el('span', null, item.label), el('span', null, `₹${rupees.format(item.amount)}`));
    lines.append(row);
  }
  const total = el('div', 'total');
  total.append(el('span', null, m.totalLabel), el('span', null, `₹${rupees.format(m.total)}`));
  lines.append(total);
  card.append(lines);
  card.append(el('p', 'note', m.note));
  if (m.status === 'pending') {
    const actions = el('div', 'decide');
    const no = el('button', null, m.declineLabel);
    const yes = el('button', 'yes', m.approveLabel);
    no.type = yes.type = 'button';
    no.addEventListener('click', () => onDecide('decline', [no, yes]));
    yes.addEventListener('click', () => onDecide('approve', [no, yes]));
    actions.append(no, yes);
    card.append(actions);
  } else {
    card.append(el('span', `state-pill ${m.status}`, m.status === 'approved' ? `✓ ${m.approveLabel}` : m.declineLabel));
  }
  stamp(card, m.at);
  return card;
}

function infoBubble(m) {
  const b = el('li', `mbubble${m.tone === 'good' ? ' good' : ''}`, m.text);
  b.lang = m.lang;
  return b;
}

/** Re-draw the whole thread. Small, so this stays simple. */
export function renderThread(list, messages, { onDecide }) {
  list.textContent = '';
  for (const m of messages) {
    if (m.type === 'quotes') list.append(quotesCard(m));
    else if (m.type === 'booking') list.append(bookingCard(m));
    else if (m.type === 'final_quote') list.append(finalQuoteCard(m, onDecide));
    else if (m.type === 'info') list.append(infoBubble(m));
  }
  list.scrollTop = list.scrollHeight;
}

/** A one-line preview for the notification banner. */
export function preview(m) {
  if (m.type === 'quotes') return { title: m.title, body: m.options.map((o) => o.garage).join(' · ') };
  if (m.type === 'booking') return { title: m.title, body: `${m.bookingId} · ${m.garage}` };
  if (m.type === 'final_quote') return { title: m.title, body: `₹${rupees.format(m.total)}` };
  return { title: document.getElementById('brand')?.textContent || 'CarFix', body: m.text || '' };
}
