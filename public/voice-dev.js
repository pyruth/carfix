/*
  The voice test bench (voice-dev.html): a caller and a desk on one page, both
  driven through voice-client.js (the CarfixVoice global). Every event is written
  to the event log on the page.

  Query flags, for trying it without clicking (and for a headless smoke test):
    ?auto=1           start a call when the page opens
    &desk=auto        go online first, accept every offer, end each call after deskEndMs
    &deskEndMs=4000   how long the desk stays on an auto-accepted call
    &turns=a|b|c      typed turns, one each time the caller's state becomes "listening"
    &lang=kn          the caller's language
*/
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const started = performance.now();
  const MAX_LOG = 500;
  const CV = window.CarfixVoice;

  /* ---------- the event log ---------- */

  function compact(data) {
    if (data === undefined) return '';
    let s;
    try {
      s = JSON.stringify(data);
    } catch {
      s = String(data);
    }
    return s.length > 400 ? `${s.slice(0, 397)}…` : s;
  }

  function log(side, name, data, isError) {
    const li = document.createElement('li');
    li.dataset.side = side;
    if (isError) li.dataset.error = 'true';
    const t = ((performance.now() - started) / 1000).toFixed(2);
    li.textContent = `${t}s ${side} ${name} ${compact(data)}`.trim();
    const list = $('log');
    list.append(li);
    while (list.children.length > MAX_LOG) list.firstElementChild.remove();
    list.scrollTop = list.scrollHeight;
  }

  $('clearLog').addEventListener('click', () => $('log').replaceChildren());

  if (!CV) {
    log('page', 'error', 'voice-client.js did not load', true);
    return;
  }
  const can = CV.supported();
  $('support').textContent =
    `This browser: microphone ${can.microphone ? 'yes' : 'no'}, audio worklet ${can.worklet ? 'yes' : 'no'}, ` +
    `speech recognition ${can.recognition ? 'yes' : 'no'}, built-in voice ${can.voice ? 'yes' : 'no'}.`;

  /** A token from POST /api/voice/sessions. */
  async function getSession(body, headers) {
    const res = await fetch('/api/voice/sessions', {
      method: 'POST',
      headers: Object.assign({ 'content-type': 'application/json' }, headers || {}),
      body: JSON.stringify(body),
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      throw Object.assign(new Error(data.error || `The server answered ${res.status}.`), {
        code: data.code || (res.status === 429 ? 'rate_limited' : 'session_failed'),
      });
    }
    return data;
  }

  /* ---------- the caller ---------- */

  let call = null;
  let connecting = false;
  const autoTurns = (params.get('turns') || '').split('|').map((s) => s.trim()).filter(Boolean);
  const agentLines = new Map(); // genId -> li
  const callerLines = new Map(); // turnSeq -> li

  if (params.get('lang')) $('lang').value = params.get('lang');

  function setCaller(mode) {
    const live = mode === 'live';
    $('callBtn').disabled = live || mode === 'connecting';
    $('lang').disabled = live || mode === 'connecting';
    $('hangBtn').disabled = !live && mode !== 'connecting';
    for (const id of ['interruptBtn', 'muteBtn', 'textIn', 'sendBtn']) $(id).disabled = !live;
    if (!live) {
      $('muteBtn').setAttribute('aria-pressed', 'false');
      $('muteBtn').textContent = 'Mute';
      $('cLevel').value = 0;
    }
    if (mode === 'connecting') $('cState').textContent = 'connecting…';
  }

  function transcriptLine(list, kind, who, text, tag) {
    const ol = $(list);
    const empty = ol.querySelector('.empty');
    if (empty) empty.remove();
    const li = document.createElement('li');
    li.dataset.kind = kind;
    const w = document.createElement('span');
    w.className = 'who';
    w.textContent = who;
    const t = document.createElement('span');
    t.className = 'text';
    t.textContent = text;
    const g = document.createElement('span');
    g.className = 'tag';
    g.textContent = tag;
    li.append(w, t, g);
    ol.append(li);
    ol.scrollTop = ol.scrollHeight;
    return li;
  }

  /** Each partial and final carries the whole turn so far: replace that turn's line. */
  function callerWords(list, lines, m, kind) {
    const key = m.turnSeq == null ? `local-${kind}` : m.turnSeq;
    let li = lines.get(key);
    if (!li || !li.isConnected) {
      li = transcriptLine(list, kind, 'Caller', m.text, kind);
      lines.set(key, li);
    }
    li.dataset.kind = kind;
    li.querySelector('.text').textContent = m.text;
    li.querySelector('.tag').textContent = `${kind}${m.source === 'typed' ? ' · typed' : ''}${m.local ? ' · this browser' : ''} · ${m.lang || '?'}`;
  }

  function agentSaid(m) {
    const text = m.clauses.map((c) => c.text).join(' ');
    let li = agentLines.get(m.genId);
    if (li && li.isConnected) {
      li.querySelector('.text').textContent += ` ${text}`;
      return;
    }
    li = transcriptLine('cTranscript', 'agent', 'Agent', text, `${m.lane} · ${m.promptId || 'reply'}`);
    agentLines.set(m.genId, li);
  }

  async function startCall() {
    if (call || connecting) return;
    connecting = true;
    setCaller('connecting');
    agentLines.clear();
    callerLines.clear();
    $('cTranscript').replaceChildren();
    const lang = $('lang').value;
    log('caller', 'connecting', { lang });
    try {
      call = await CV.connect({
        session: () => getSession({ role: 'customer', lang }),
        role: 'customer',
        lang,
        on: {
          ready: (m) => log('caller', 'ready', { sessionId: m.sessionId, lang: m.lang, direction: m.direction }),
          lane: (m) => {
            $('cLane').textContent = `${m.value} · listen ${m.listen} · speak ${m.speak} · ${m.reason}`;
            log('caller', 'lane', m);
          },
          state: (m) => {
            $('cState').textContent = m.value;
            log('caller', 'state', m.value);
            if (m.value === 'listening') autoTurn();
          },
          hold: (m) => {
            $('cHold').textContent = m.position ? `${m.state} · number ${m.position}` : m.state;
            log('caller', 'hold', m);
          },
          say: (m) => {
            agentSaid(m);
            log('caller', 'say', { genId: m.genId, promptId: m.promptId, lane: m.lane, clauses: m.clauses.length, text: m.clauses.map((c) => c.text).join(' ') });
          },
          caption: (m) => {
            const li = agentLines.get(m.genId);
            if (li) li.dataset.spoken = 'true';
            log('caller', 'playing', { genId: m.genId, clauseId: m.clauseId, voice: m.voice });
          },
          partial: (m) => callerWords('cTranscript', callerLines, m, 'partial'),
          final: (m) => {
            callerWords('cTranscript', callerLines, m, 'final');
            log('caller', 'final', m);
          },
          clear: (m) => log('caller', 'clear', m),
          interrupted: (m) => log('caller', 'interrupted', m),
          resumed: (m) => log('caller', `resumed (${m.from}): the same call picks up`, m),
          playing: (m) => log('caller', m.active ? 'agent voice on' : 'agent voice off'),
          level: (x) => {
            $('cLevel').value = x.level;
          },
          error: (e) => log('caller', 'error', e, true),
          ended: (e) => {
            log('caller', 'ended', e);
            if (call) log('caller', 'totals', call.stats());
            $('cState').textContent = `ended (${e.reason})`;
            $('cHold').textContent = '-';
            call = null;
            setCaller('idle');
          },
        },
      });
      setCaller('live');
      $('textIn').focus();
    } catch (err) {
      log('caller', 'could not start', { code: err.code, message: err.message }, true);
      call = null;
      setCaller('idle');
      $('cState').textContent = 'not connected';
    } finally {
      connecting = false;
    }
  }

  function autoTurn() {
    if (!autoTurns.length || !call) return;
    const text = autoTurns.shift();
    setTimeout(() => {
      if (!call) return;
      log('caller', 'auto turn', text);
      call.sendText(text);
    }, 400);
  }

  $('callBtn').addEventListener('click', startCall);
  $('hangBtn').addEventListener('click', () => {
    if (call) call.hangUp();
  });
  $('interruptBtn').addEventListener('click', () => {
    if (call && !call.interrupt()) log('caller', 'interrupt', 'nothing is playing');
  });
  $('muteBtn').addEventListener('click', () => {
    if (!call) return;
    const muted = call.mute(!call.muted);
    $('muteBtn').setAttribute('aria-pressed', String(muted));
    $('muteBtn').textContent = muted ? 'Unmute' : 'Mute';
    log('caller', muted ? 'muted' : 'unmuted');
  });
  $('textForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $('textIn').value.trim();
    if (!call || !text) return;
    if (call.sendText(text)) $('textIn').value = '';
  });

  /* ---------- the desk ---------- */

  let desk = null;
  let deskConnecting = false;
  let offer = null; // { msg, at }
  let currentTicket = null;
  const deskAuto = params.get('desk') === 'auto';
  const deskEndMs = Number(params.get('deskEndMs')) || 4000;
  const deskLines = new Map();

  function setDesk(mode) {
    const online = mode === 'online';
    $('onlineBtn').disabled = online || mode === 'connecting';
    $('offlineBtn').disabled = !online;
    $('pass').disabled = online;
    $('deskUser').disabled = online;
    $('dState').textContent = mode === 'connecting' ? 'connecting…' : mode;
    if (!online) {
      $('dLevel').value = 0;
      $('dCall').textContent = '-';
      showOffer(null);
      $('endBtn').disabled = true;
    }
  }

  const seconds = (ms) => `${Math.max(0, Math.round(ms / 1000))} s`;

  function showQueue(tickets) {
    const ol = $('queue');
    ol.replaceChildren();
    if (!tickets.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'The queue is empty.';
      ol.append(li);
      return;
    }
    for (const t of tickets) {
      const li = document.createElement('li');
      const chip = (text, cls) => {
        const s = document.createElement('span');
        s.className = `chip${cls ? ` ${cls}` : ''}`;
        s.textContent = text;
        return s;
      };
      li.append(chip(t.position ? `#${t.position}` : t.state), chip(t.kind), chip(t.lang));
      if (t.urgent) li.append(chip('urgent', 'urgent'));
      li.append(chip(`waited ${seconds(t.waitedMs)}`));
      if (t.deskUser) li.append(chip(t.deskUser));
      if (t.state === 'waiting' && desk && !desk.onCall) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = 'Accept';
        b.addEventListener('click', () => accept(t.ticketId));
        li.append(b);
      }
      ol.append(li);
    }
  }

  function showOffer(msg) {
    offer = msg ? { msg, at: Date.now() } : null;
    const box = $('offer');
    box.replaceChildren();
    $('acceptBtn').disabled = !msg || !desk || desk.onCall;
    if (!msg) {
      const p = document.createElement('p');
      p.className = 'empty';
      p.textContent = 'Nobody is waiting.';
      box.append(p);
      return;
    }
    const dl = document.createElement('dl');
    const row = (k, v, id) => {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      if (id) dd.id = id;
      dl.append(dt, dd);
    };
    row('Ticket', msg.ticketId);
    row('Why', msg.kind + (msg.urgent ? ' · URGENT' : ''));
    row('Language', msg.lang);
    row('Waiting', seconds(msg.waitedMs), 'offerWaited');
    const pre = document.createElement('pre');
    pre.textContent = JSON.stringify(msg.packet, null, 2);
    box.append(dl, pre);
  }

  // waitedMs is measured when sent: count up locally between updates.
  setInterval(() => {
    const el = $('offerWaited');
    if (offer && el) el.textContent = seconds(offer.msg.waitedMs + Date.now() - offer.at);
  }, 1000);

  function accept(ticketId) {
    if (!desk || !ticketId) return;
    log('desk', 'accept', ticketId);
    desk.accept(ticketId);
  }

  function staffHeaders(pass) {
    try {
      const signedIn = JSON.parse(sessionStorage.getItem('carfix-staff') || 'null');
      if (signedIn && signedIn.token) return { 'x-staff-token': signedIn.token };
    } catch {
      /* nothing saved */
    }
    return pass ? { 'x-staff-pass': pass } : {};
  }

  async function goOnline() {
    if (desk || deskConnecting) return desk;
    deskConnecting = true;
    setDesk('connecting');
    const pass = $('pass').value;
    const deskUser = $('deskUser').value.trim() || 'desk';
    log('desk', 'connecting', { deskUser });
    try {
      desk = await CV.connect({
        // The desk's sign-in from /desk in this tab (sessionStorage), else the passcode field (no Supabase).
        session: () => getSession({ role: 'desk', deskUser, lang: 'en' }, staffHeaders(pass)),
        role: 'desk',
        lang: 'en',
        on: {
          ready: (m) => log('desk', 'ready', { deskUser: m.deskUser }),
          queue: (m) => {
            showQueue(m.tickets || []);
            log('desk', 'queue', { tickets: (m.tickets || []).map((t) => `${t.state}:${t.kind}`) });
          },
          offer: (m) => {
            showOffer(m);
            log('desk', 'offer', { ticketId: m.ticketId, kind: m.kind, urgent: m.urgent, lang: m.lang });
            if (deskAuto) setTimeout(() => accept(m.ticketId), 300);
          },
          connected: (m) => {
            currentTicket = m.ticketId;
            showOffer(null);
            $('dCall').textContent = `on a call · ${m.kind} · ${m.lang}`;
            $('endBtn').disabled = false;
            $('acceptBtn').disabled = true;
            deskLines.clear();
            $('dTranscript').replaceChildren();
            log('desk', 'connected', { ticketId: m.ticketId, callId: m.callId, kind: m.kind });
            if (deskAuto) {
              setTimeout(() => {
                if (desk && desk.onCall) {
                  log('desk', 'auto end', m.ticketId);
                  desk.end(m.ticketId);
                }
              }, deskEndMs);
            }
          },
          partial: (m) => callerWords('dTranscript', deskLines, m, 'partial'),
          final: (m) => {
            callerWords('dTranscript', deskLines, m, 'final');
            log('desk', 'final', m);
          },
          event: (m) => log('desk', 'event', { name: m.name }),
          callEnded: (m) => {
            currentTicket = null;
            $('dCall').textContent = `ended · ${m.reason}`;
            $('endBtn').disabled = true;
            log('desk', 'call ended', m);
          },
          level: (x) => {
            $('dLevel').value = x.level;
          },
          error: (e) => log('desk', 'error', e, true),
          ended: (e) => {
            log('desk', 'offline', e);
            if (desk) log('desk', 'totals', desk.stats());
            desk = null;
            setDesk('offline');
            showQueue([]);
          },
        },
      });
      setDesk('online');
      return desk;
    } catch (err) {
      log('desk', 'could not go online', { code: err.code, message: err.message }, true);
      desk = null;
      setDesk('offline');
      return null;
    } finally {
      deskConnecting = false;
    }
  }

  $('deskForm').addEventListener('submit', (event) => {
    event.preventDefault();
    goOnline();
  });
  $('offlineBtn').addEventListener('click', () => {
    if (desk) desk.hangUp();
  });
  $('acceptBtn').addEventListener('click', () => {
    if (offer) accept(offer.msg.ticketId);
  });
  $('endBtn').addEventListener('click', () => {
    if (desk && currentTicket) desk.end(currentTicket);
  });

  /* ---------- numbers, for checking what flowed ---------- */

  setInterval(() => {
    if (!call && !desk) return;
    const out = {};
    if (call) out.caller = Object.assign({ state: call.state, lane: call.lane.value, microphone: call.microphone }, call.stats());
    if (desk) out.desk = Object.assign({ onCall: desk.onCall, microphone: desk.microphone }, desk.stats());
    $('stats').textContent = JSON.stringify(out, null, 1);
  }, 500);

  /* ---------- start without clicking ---------- */

  (async () => {
    if (deskAuto) await goOnline();
    if (params.get('auto') === '1') startCall();
  })();
})();
