/*
 * The developer panel: open the app with ?dev=1 (the server must have CARFIX_DEV_PANEL=1).
 * It lists, live, what one call does: which speech service heard what and how fast, whether
 * the rules or Claude decided and in how many ms, what was decided (step, problem, car, area,
 * offer, handoff), the voice's ms per sentence, ignored echoes, fallbacks, and per-turn timings.
 *   window.CarfixDevPanel.enabled          true with ?dev=1
 *   window.CarfixDevPanel.add({t, name, data})   one event from the voice socket
 *   window.CarfixDevPanel.reset()          a new call
 */
(function () {
  const enabled = new URLSearchParams(location.search).has('dev');
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  let box = null;
  let list = null;
  let count = 0;

  function ensure() {
    if (box) return;
    const style = document.createElement('style');
    style.textContent = `
#devp{position:fixed;right:12px;bottom:12px;width:min(440px,calc(100vw - 24px));max-height:60vh;display:flex;flex-direction:column;
 background:#0b1d33;color:#e8f1fb;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.35);font:12px/1.45 ui-monospace,Menlo,monospace;z-index:9999}
#devp header{display:flex;gap:8px;align-items:center;padding:8px 10px;border-bottom:1px solid #1f3a5c;font:600 13px system-ui,sans-serif}
#devp header span{flex:1}#devp button{background:#1f3a5c;color:#e8f1fb;border:0;border-radius:6px;padding:4px 8px;font:12px system-ui;cursor:pointer}
#devp ol{list-style:none;margin:0;padding:6px 10px;overflow:auto}
#devp li{padding:4px 0;border-bottom:1px dashed #1f3a5c;white-space:pre-wrap;word-break:break-word}
#devp .t{color:#7fa6cc}#devp .n{font-weight:700}#devp .stt{color:#8fd3ff}#devp .brain{color:#ffd479}#devp .tts{color:#b7f09b}
#devp .warn{color:#ff9db5}#devp .time{color:#c9b6ff}#devp.min ol{display:none}`;
    document.head.appendChild(style);
    box = document.createElement('section');
    box.id = 'devp';
    box.innerHTML = '<header><span>Developer panel</span><button data-a="copy">Copy</button><button data-a="clear">Clear</button><button data-a="min">–</button></header><ol></ol>';
    list = box.querySelector('ol');
    box.addEventListener('click', (e) => {
      const a = e.target && e.target.dataset && e.target.dataset.a;
      if (a === 'clear') reset();
      if (a === 'min') box.classList.toggle('min');
      if (a === 'copy') {
        const text = [...list.children].map((li) => li.textContent).join('\n');
        try {
          navigator.clipboard.writeText(text);
        } catch {
          /* not allowed here */
        }
      }
    });
    document.body.appendChild(box);
  }

  const kind = (name) =>
    /^stt|ears|lane\.(input|transcri)/.test(name) ? 'stt'
      : /turn\.decided|claude|tool|lane\.tool|brain/.test(name) ? 'brain'
        : /^tts/.test(name) ? 'tts'
          : /timing/.test(name) ? 'time'
            : /ignored|echo|error|fail|fallback|handoff|limit|faint/.test(name) ? 'warn' : '';

  /** One readable line per event; the common ones get a short summary, the rest their data. */
  function summary(name, d) {
    if (!d || typeof d !== 'object') return d == null ? '' : String(d);
    if (name === 'dev.setup') return `engine ${d.engine} · ears ${d.ears} · brain ${d.brain} · voice ${d.voice} · languages ${(d.languages || []).join(',')}`;
    if (name === 'stt.final') return `${d.provider}: "${d.text}" (${d.lang}, ${d.afterVoiceStopMs ?? '?'} ms after the voice stopped)`;
    if (name === 'call.turn.decided') {
      const who = d.by === 'claude' ? `Claude ${d.model || ''} ${d.brainMs ?? '?'} ms${d.tokens ? `, ${d.tokens.output} tokens out` : ''}` : 'rules (no AI)';
      const what = [`step ${d.step}`, d.jobs && d.jobs.length ? `jobs ${d.jobs.join('+')}` : '', d.car ? `car ${d.car}` : '', d.area ? `area ${d.area}` : '',
        d.offer ? `offer ₹${d.offer.low}–${d.offer.high}` : '', d.handoff ? `→ desk (${d.handoff})` : ''].filter(Boolean).join(' · ');
      return `${who} · turn ${d.totalMs} ms\n${what}\nsays: ${d.reply}`;
    }
    if (name === 'tts.done') return `${d.provider}: ${d.chars} chars in ${d.ms} ms (${d.lang})${d.cached ? ', cached' : ''}`;
    if (name === 'call.timing' && d.spans) {
      const s = d.spans;
      return `turn ${d.turnSeq}: end of speech→text ${s.endpointMs ?? '–'} ms · decide ${s.conductorMs ?? '–'} ms · first audio ${s.firstAudioMs ?? '–'} ms · total ${s.totalMs ?? '–'} ms`;
    }
    if (name === 'call.turn.ignored') return `ignored (${d.reason}), ${d.chars} chars`;
    return JSON.stringify(d);
  }

  function add(m) {
    if (!enabled || !m) return;
    ensure();
    count += 1;
    const li = document.createElement('li');
    const k = kind(m.name || '');
    li.className = k;
    li.innerHTML = `<span class="t">${(Number(m.t) / 1000).toFixed(2)}s</span> <span class="n">${esc(m.name)}</span> ${esc(summary(m.name, m.data))}`;
    list.appendChild(li);
    if (count > 400) list.removeChild(list.firstChild);
    list.scrollTop = list.scrollHeight;
  }

  function reset() {
    if (list) list.innerHTML = '';
    count = 0;
  }

  window.CarfixDevPanel = { enabled, add, reset };
})();
