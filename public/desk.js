/*
  The service desk: what the team sees.

  Live call   The job card for the call on the phone, filling in turn by turn.
  All calls   Every call from this browser, with outcomes and a few numbers.

  After a booking, the "Mechanic on site" form sends the real price to the
  caller's phone. Nothing starts until the caller approves it.
*/

const $ = (id) => document.getElementById(id);
const rupees = new Intl.NumberFormat('en-IN');
const inr = (n) => `₹${rupees.format(n)}`;
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const clockTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const duration = (sec) => (sec == null ? '' : sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s`);

const SEGMENT = { hatchback: 'Hatchback', sedan: 'Sedan', suv: 'SUV' };
const ZONE = { north: 'North', south: 'South', east: 'East', west: 'West', central: 'Central' };
const TAG = { cheapest: 'Lowest price', best_rated: 'Best rated', earliest: 'Earliest' };
const REASON = {
  emergency: 'Emergency',
  complaint: 'Complaint',
  caller_asked: 'Caller asked for a person',
  unsure: 'Assistant could not understand',
  no_coverage: 'No partner garages in that city yet',
  turn_limit: 'Demo call reached 20 turns',
  off_topic: 'Caller kept going off topic',
};

function statusOf(a) {
  if (a.status === 'in_progress') return { cls: 'live', label: 'Live' };
  if (a.status === 'booked') {
    if (a.finalQuote?.status === 'approved') return { cls: 'booked', label: 'Work approved' };
    if (a.finalQuote?.status === 'pending') return { cls: 'live', label: 'Waiting for approval' };
    return { cls: 'booked', label: 'Booked by AI' };
  }
  if (a.status === 'handoff') {
    return a.handoffReason === 'emergency' ? { cls: 'handoff urgent', label: 'Urgent · sent to team' } : { cls: 'handoff', label: 'Sent to team' };
  }
  if (a.status === 'quoted') return { cls: 'quoted', label: 'Quotes sent, not booked' };
  return { cls: 'abandoned', label: 'Caller hung up' };
}

function titleOf(a) {
  if (a.status === 'handoff' && !a.job) return REASON[a.handoffReason] || 'Sent to team';
  if (a.job) return cap(a.job.name);
  return a.status === 'in_progress' ? 'Listening to the caller…' : 'No problem identified';
}

export function createDesk({ api }) {
  const state = {
    liveId: null, // the call on the phone
    viewId: null, // an earlier call opened from the list
    agents: new Map(),
    rendered: '', // last rendered job card, to avoid redrawing over the mechanic's typing
    seen: new Map(), // cell values, to flash the ones that change
    drafts: new Map(),
    list: null,
    tab: 'live',
    timer: null,
  };

  const card = $('jobcard');
  const empty = $('liveEmpty');

  /* ---------- tabs ---------- */

  function setTab(tab) {
    state.tab = tab;
    $('tabLive').setAttribute('aria-selected', String(tab === 'live'));
    $('tabAll').setAttribute('aria-selected', String(tab === 'all'));
    $('panelLive').hidden = tab !== 'live';
    $('panelAll').hidden = tab !== 'all';
    if (tab === 'all') refreshList();
  }
  $('tabLive').addEventListener('click', () => setTab('live'));
  $('tabAll').addEventListener('click', () => setTab('all'));

  /* ---------- job card ---------- */

  function cell(key, label, inner, { wide = false, extra = '' } = {}) {
    const fresh = state.seen.has(key) && state.seen.get(key) !== inner ? ' fresh' : '';
    state.seen.set(key, inner);
    return `<div class="cell${wide ? ' wide' : ''}${fresh}${extra}"><p class="label">${label}</p>${inner}</div>`;
  }

  function stepsHtml(a) {
    const done = [!!a.job, !!a.car, !!a.area, !!a.quote, !!a.booking];
    const names = ['Problem', 'Car', 'Area', 'Estimate', 'Booked'];
    const nowIndex = a.status === 'in_progress' ? done.indexOf(false) : -1;
    return `<div class="steps" aria-label="Progress">${names
      .map((n, i) => `<span class="step${done[i] ? ' done' : ''}${i === nowIndex ? ' now' : ''}">${n}</span>`)
      .join('')}</div>`;
  }

  function quotesHtml(a) {
    const q = a.quote;
    const rows = q.options
      .map((o) => {
        const selected = o.n === (a.booking ? a.booking.n : q.selectedN);
        const price = q.kind === 'inspect' ? `${inr(o.low)}–${rupees.format(o.high)}` : inr(o.price);
        return `<tr class="${selected ? 'selected' : ''}">
          <td><span class="g">${esc(o.garage)}</span>${a.booking && a.booking.n === o.n ? '<span class="booked-mark">Booked</span>' : ''}
            <div class="tagline">${[...o.tags.map((t) => TAG[t]), o.suggested && 'suggested'].filter(Boolean).join(' · ')}</div></td>
          <td>★ ${o.rating} <span class="dim">(${rupees.format(o.reviews)})</span></td>
          <td>${esc(o.slot)}</td>
          <td class="price">${price}</td>
        </tr>`;
      })
      .join('');
    return `<table class="qtable"><thead><tr><th>Garage</th><th>Rating</th><th>Earliest visit</th><th>Estimate</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function mechanicHtml(a) {
    if (!a.booking) return '';
    const fq = a.finalQuote;
    if (fq && fq.status !== 'declined') {
      const lines = fq.items.map((i) => `${esc(i.label)} ${inr(i.amount)}`).join(' · ');
      const msg =
        fq.status === 'approved'
          ? `<span class="status booked">Approved</span> The customer approved ${inr(fq.total)}. Work has started.`
          : `<span class="status live">Waiting</span> Sent ${inr(fq.total)} to the customer's phone. Nothing starts until they approve.`;
      return `<section class="mech"><h4>Mechanic on site</h4><p class="help">${lines}</p><div class="mech-state">${msg}</div></section>`;
    }
    const draft = state.drafts.get(a.callId);
    const rows = draft
      ? draft
          .map(
            (it, i) => `<div class="mech-row" data-i="${i}">
              <input type="text" aria-label="Item" value="${esc(it.label)}" maxlength="40" data-field="label">
              <input type="number" aria-label="Price in rupees" value="${esc(it.amount)}" min="0" max="500000" step="50" data-field="amount">
              <button type="button" class="rm" data-act="rm" aria-label="Remove line">×</button>
            </div>`,
          )
          .join('')
      : '<p class="dim">Loading…</p>';
    const total = draft ? draft.reduce((s, it) => s + (Number(it.amount) || 0), 0) : 0;
    const declined = fq && fq.status === 'declined' ? '<p class="help"><b>The customer declined the last quote.</b> You can send a revised one.</p>' : '';
    return `<section class="mech" data-call="${esc(a.callId)}">
      <h4>Mechanic on site</h4>
      <p class="help">Enter the real price after inspecting the car. It goes to the customer's phone, and nothing starts until they approve.</p>
      ${declined}
      <div class="mech-items">${rows}</div>
      <div class="mech-foot">
        <button type="button" class="btn ghost" data-act="add">+ Add line</button>
        <span class="mech-total">Total ${inr(total)}<span class="dim">estimate was ${inr(a.booking.estimate)}</span></span>
        <button type="button" class="btn primary" data-act="send" ${draft ? '' : 'disabled'}>Send to customer</button>
      </div>
    </section>`;
  }

  function render(a) {
    const s = statusOf(a);
    const urgent = a.handoffReason === 'emergency';
    const parts = [];

    if (state.viewId) {
      parts.push(`<div class="back-live"><span>Viewing an earlier call</span><button type="button" class="btn ghost" data-act="back">Back to live call</button></div>`);
    }

    parts.push(`<header class="jc-top">
      <div class="jc-title">
        <h3>${esc(titleOf(a))}</h3>
        <div class="jc-sub">
          <span>Call ${esc(a.callId.slice(0, 6).toUpperCase())}</span>
          <span>${clockTime(a.startedAt)}</span>
          <span>${duration(a.durationSec)}</span>
          <span>${esc(a.language)}${a.languagesHeard.length > 1 ? ` <span class="dim">(also ${esc(a.languagesHeard.filter((l) => l !== a.language).join(', '))})</span>` : ''}</span>
        </div>
      </div>
      <span class="status ${s.cls}">${s.label}</span>
    </header>`);

    if (a.status === 'handoff') {
      const joined = a.agentJoinedAt
        ? `<p class="joined"><span class="status booked">On the call</span> You joined at ${clockTime(a.agentJoinedAt)}. The caller sees that you are on the line.</p>`
        : `<div class="take"><button type="button" class="btn primary" data-act="take" data-call="${esc(a.callId)}">Take this call</button><span class="dim">The caller is waiting on the line.</span></div>`;
      parts.push(`<div class="handoff-box${urgent ? ' urgent' : ''}">
        <h4>${urgent ? 'Urgent' : 'Needs a person'} · ${esc(REASON[a.handoffReason])}</h4>
        <p>${esc(a.handoffNote)}</p>
        <p class="who">Handover note written by ${a.understoodBy === 'claude' ? 'Claude' : 'the built-in rules'}. The caller will not need to repeat themselves.</p>
        ${joined}
      </div>`);
    } else {
      parts.push(stepsHtml(a));
    }

    const missing = a.status === 'in_progress' ? 'Not yet' : 'Not given';
    const cells = [];
    const words = a.problem
      ? `<p class="value quote">“${esc(a.problem)}”</p>`
      : `<p class="value dim">${a.status === 'in_progress' ? 'Waiting for the caller…' : 'Nothing said'}</p>`;
    const summary = a.summary ? `<p class="ai-line"><b>AI summary</b><span>${esc(a.summary)}</span></p>` : '';
    cells.push(cell('words', "In the caller's words", words + summary, { wide: true }));

    let diag = `<p class="value dim">${missing}</p>`;
    if (a.job) {
      const others = a.jobCandidates.filter((j) => j.code !== a.job.code);
      diag = `<div class="chips"><span class="chip main">${esc(cap(a.job.name))} <code>${esc(a.job.code)}</code></span>${others
        .map((j) => `<span class="chip">${esc(cap(j.name))} <code>${esc(j.code)}</code></span>`)
        .join('')}</div>
        <p class="dim diag-note">${a.job.kind === 'inspect' ? 'Needs inspection' : 'Fixed-price job'} · ${a.job.where === 'workshop' ? 'Pickup and drop' : 'Doorstep'}${a.confidence ? ` · ${a.confidence} confidence` : ''}${a.followUps ? ` · ${a.followUps} follow-up question${a.followUps > 1 ? 's' : ''}` : ''}</p>`;
    }
    cells.push(cell('diag', 'Diagnosis', diag));

    const engine = `<div class="chips">
      <span class="chip ${a.understoodBy === 'claude' || a.brain === 'claude' ? 'ai' : 'rules'}">${a.brain === 'claude' ? 'Claude' : 'Built-in rules'}${a.claudeMs ? ` · ${(a.claudeMs / 1000).toFixed(1)}s` : ''}</span>
      <span class="chip ${a.speech === 'sarvam' ? 'ai' : 'rules'}">${a.speech === 'sarvam' ? 'Sarvam voice' : 'Browser voice'}</span>
    </div>`;
    cells.push(cell('engine', 'Understood by', engine));

    const car = a.car
      ? `<p class="value">${esc(a.car.name)} <span class="dim">${SEGMENT[a.car.segment] || ''}${a.car.known ? '' : ' · not in catalogue'}</span></p>`
      : `<p class="value dim">${missing}</p>`;
    cells.push(cell('car', 'Car', car));
    const area = a.area
      ? `<p class="value">${esc(a.area.name)} <span class="dim">${esc([a.area.zone && ZONE[a.area.zone], a.area.city || 'city not known'].filter(Boolean).join(' '))}${a.area.known ? '' : ' · not in catalogue'}</span></p>`
      : `<p class="value dim">${missing}</p>`;
    cells.push(cell('area', 'Area', area));

    if (a.quote) {
      const est = `<p class="value big">${inr(a.quote.low)} – ${inr(a.quote.high)}</p><p class="dim">${
        a.quote.kind === 'inspect' ? `Repair estimate · visit fee ${inr(a.quote.fee)}` : 'Usual price for this car size'
      } · sent to the caller as three quotes</p>`;
      cells.push(cell('est', 'Estimate', est, { wide: true }));
      cells.push(cell('quotes', 'Three quotes', quotesHtml(a), { wide: true }));
    }

    if (a.booking) {
      const b = a.booking;
      const book = `<div class="booking-line"><span class="booking-id">${esc(b.id)}</span><span class="value">${esc(b.garage)}</span><span class="dim">${esc(b.slot)} · ${
        b.where === 'workshop' ? 'pickup' : 'doorstep'
      } · estimate ${inr(b.estimate)}</span></div>`;
      cells.push(cell('booking', 'Booking', book, { wide: true }));
    }

    parts.push(`<div class="jc-grid">${cells.join('')}</div>`);
    parts.push(mechanicHtml(a));

    if (a.transcript && a.transcript.length) {
      const open = card.querySelector('details.transcript')?.open ? ' open' : '';
      parts.push(`<details class="transcript"${open}><summary>Full conversation (${a.transcript.length})</summary><ol>${a.transcript
        .map((t) => `<li><b>${t.who === 'caller' ? 'Caller' : 'Assistant'}</b><span>${esc(t.text)}</span></li>`)
        .join('')}</ol></details>`);
    }

    const html = parts.join('');
    if (html === state.rendered) return;
    state.rendered = html;
    card.innerHTML = html;
    card.hidden = false;
    empty.hidden = true;
  }

  function current() {
    const id = state.viewId || state.liveId;
    return id ? state.agents.get(id) : null;
  }

  function redraw() {
    const a = current();
    if (!a) {
      card.hidden = true;
      empty.hidden = false;
      return;
    }
    if (a.booking && !a.finalQuote && !state.drafts.has(a.callId)) loadDraft(a.callId);
    else if (a.booking && a.finalQuote?.status === 'declined' && !state.drafts.has(a.callId)) loadDraft(a.callId);
    render(a);
  }

  async function loadDraft(callId) {
    state.drafts.set(callId, null);
    try {
      const { items } = await api.draft(callId);
      state.drafts.set(callId, items);
    } catch {
      state.drafts.set(callId, [{ label: 'Parts', amount: 0 }, { label: 'Labour', amount: 0 }]);
    }
    state.rendered = '';
    redraw();
  }

  /* ---------- mechanic form ---------- */

  card.addEventListener('input', (event) => {
    const row = event.target.closest('.mech-row');
    const mech = event.target.closest('.mech');
    if (!row || !mech) return;
    const items = state.drafts.get(mech.dataset.call);
    const item = items && items[Number(row.dataset.i)];
    if (!item) return;
    item[event.target.dataset.field] = event.target.dataset.field === 'amount' ? event.target.value : event.target.value;
    const total = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
    const totalEl = mech.querySelector('.mech-total');
    const est = state.agents.get(mech.dataset.call)?.booking?.estimate || 0;
    if (totalEl) totalEl.innerHTML = `Total ${inr(total)}<span class="dim">estimate was ${inr(est)}</span>`;
  });

  card.addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'back') {
      state.viewId = null;
      state.rendered = '';
      redraw();
      return;
    }
    if (act === 'take') {
      btn.disabled = true;
      try {
        const result = await api.take(btn.dataset.call);
        state.agents.set(result.agent.callId, result.agent);
        api.onTaken(result.agent.callId);
      } catch (err) {
        btn.disabled = false;
      }
      state.rendered = '';
      redraw();
      return;
    }
    const mech = btn.closest('.mech');
    if (!mech) return;
    const id = mech.dataset.call;
    const items = state.drafts.get(id);
    if (!items) return;
    if (act === 'add') items.push({ label: '', amount: 0 });
    if (act === 'rm') items.splice(Number(btn.closest('.mech-row').dataset.i), 1);
    if (act === 'send') {
      btn.disabled = true;
      try {
        const result = await api.sendFinal(id, items.map((it) => ({ label: it.label, amount: Number(it.amount) })));
        state.drafts.delete(id);
        state.agents.set(id, result.agent);
        api.onInbox(id, result.inbox);
      } catch (err) {
        btn.disabled = false;
        alertInline(mech, err.message);
        return;
      }
    }
    state.rendered = '';
    redraw();
  });

  function alertInline(mech, message) {
    let p = mech.querySelector('.mech-error');
    if (!p) {
      p = document.createElement('p');
      p.className = 'help mech-error';
      mech.append(p);
    }
    p.textContent = message;
  }

  /* ---------- all calls ---------- */

  function renderList(data) {
    state.list = data;
    $('allCount').textContent = String(data.stats.calls);
    for (const a of data.calls) {
      const known = state.agents.get(a.callId);
      if (!known || a.callId !== state.liveId || a.status !== 'in_progress') state.agents.set(a.callId, a);
    }
    const s = data.stats;
    const kpi = (value, label, cls = '') => `<div class="kpi ${cls}"><b>${value}</b><span>${label}</span></div>`;
    $('kpis').innerHTML = [
      kpi(s.calls, 'Calls'),
      kpi(s.booked, 'Booked by AI', 'good'),
      kpi(s.handoff, 'Sent to the team'),
      kpi(s.aiResolvedPct == null ? '–' : `${s.aiResolvedPct}%`, 'Finished without an agent'),
      kpi(s.avgCallSec == null ? '–' : duration(s.avgCallSec), 'Average call'),
    ].join('');

    $('callsList').innerHTML = data.calls.length
      ? data.calls
          .map((a) => {
            const st = statusOf(a);
            const what = a.summary || a.problem || (a.status === 'in_progress' ? 'On the call now' : 'Nothing said');
            const sub = [a.language, cap(a.job?.name), a.car?.name, a.area?.name, a.booking?.id].filter(Boolean).join(' · ');
            return `<button type="button" class="row" data-call="${esc(a.callId)}">
              <time>${clockTime(a.startedAt)}</time>
              <span class="what"><b>${esc(what)}</b><span>${esc(sub)}</span></span>
              <span class="status ${st.cls}">${st.label}</span>
            </button>`;
          })
          .join('')
      : '<p class="none">No calls yet. Calls made from this browser appear here.</p>';
  }

  $('callsList').addEventListener('click', (event) => {
    const row = event.target.closest('.row');
    if (!row) return;
    const id = row.dataset.call;
    state.viewId = id === state.liveId ? null : id;
    state.rendered = '';
    setTab('live');
    redraw();
  });

  async function refreshList() {
    try {
      renderList(await api.list());
    } catch {
      /* the next refresh will try again */
    }
  }

  // Keep the desk fresh: new calls, and approvals made on the phone.
  state.timer = setInterval(() => {
    if (document.hidden) return;
    if (state.tab === 'all' || state.viewId) refreshList().then(() => state.viewId && redraw());
  }, 4000);

  return {
    /** The phone started a new call. */
    startCall(callId) {
      state.liveId = callId;
      state.viewId = null;
      state.seen.clear();
      state.rendered = '';
      setTab('live');
    },
    /** A new version of a call's job card. */
    update(agent) {
      if (!agent) return;
      state.agents.set(agent.callId, agent);
      if (agent.callId === (state.viewId || state.liveId)) redraw();
    },
    refreshList,
  };
}
