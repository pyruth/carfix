# CarFix voice client: how a page uses it

`public/voice-client.js` lets a web page make a voice call to the CarFix agent, or answer calls at the service desk. Your page asks for a session, calls `CarfixVoice.connect`, and reacts to events. The script handles the microphone, playing the agent's voice, interruptions, hold music, the live line to a person, and the socket protocol (`contracts/voice-socket.md`). Your page never touches audio code.

To try it without writing a page, open `/voice-dev.html`: a caller and a desk side by side, with an event log.

## 1. Add the script

```html
<script src="/voice-client.js"></script>
```

- It defines one global, `CarfixVoice`. No build step, no dependencies.
- `voice-worklet.js` must be served from the same folder as `voice-client.js`. The client finds it next to itself. It is the microphone's audio thread.
- It works under the server's Content-Security-Policy (`script-src 'self'`, `worker-src 'self'`, `connect-src 'self'`). Your own code must also be in a file, not inline.
- The page must be on `https://` or `localhost`, or the browser will not give it the microphone.

## 2. Start a call or open the desk

```js
const call = await CarfixVoice.connect({
  session,   // { wsUrl, token } from POST /api/voice/sessions, or a function that fetches one
  role,      // 'customer' (default) or 'desk'
  lang,      // 'en' | 'hi' | 'kn' | 'ta' | 'te' (default 'en')
  on: { … }, // your event handlers, below
  settings,  // optional: thresholds and timings, section 6
  signal,    // optional: an AbortSignal; aborting hangs up
});
```

- **Call `connect` inside a click or tap handler.** Browsers allow sound and the microphone only after the person has touched the page. If sound is still blocked, you get `error` `audio_blocked`. The client starts the sound again at the next touch.
- `connect` resolves once the server says `ready`. If the call cannot start (bad session, server busy, no network), it rejects, and `on.error` and `on.ended` fire as well.
- If the microphone is refused or missing, the call still starts: you get `error` `no_microphone` (not fatal), the server is told not to listen, and the person types. Show a text box.
- A customer session starts one call. Fetch a new one for every call; a socket is never reconnected. For a signed-in customer, a new call soon after a drop picks up the same call: you get the `resumed` event (section 4).

Getting a session (the server's sign-in rules are in `contracts/voice-socket.md`, section 1):

```js
async function voiceSession(body, headers = {}) {
  const res = await fetch('/api/voice/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { code: data.code });
  return data;
}
// customer:       voiceSession({ lang }, { 'x-customer-token': token })   (the header is optional)
// reminder call:  voiceSession({ ringId }, { 'x-customer-token': token })
// desk:           voiceSession({ role: 'desk', deskUser }, { 'x-staff-pass': passcode })
```

Pass the function itself (`session: () => voiceSession(…)`). The client calls it first thing, then asks for the microphone, and turns any error it throws into `on.error` (with the server's message).

## 3. What you can do with a call

| | Who | What it does |
| :--- | :--- | :--- |
| `call.sendText(text)` | caller | Sends a typed turn. Returns `false` if it was empty or the call is not ready. |
| `call.interrupt()` | caller | Stops the agent now, like talking over it (for a "tap to interrupt" button). Returns `false` if nothing was playing. |
| `call.mute(true / false)` | both | Mutes the microphone. The line stays up and sends silence. `call.mute()` toggles. |
| `call.hangUp()` | both | Caller: ends the call. Desk: goes offline. Returns a promise of the `ended` details. |
| `call.dtmf('1')` | caller | A key press (`0`-`9`, `*`, `#`). |
| `call.accept(ticketId)` | desk | Takes a waiting caller (any waiting ticket, not only the offered one). |
| `call.end(ticketId?)` | desk | Ends your call with the caller (default: the one you are on). The caller goes back to the agent. |
| `call.state`, `call.lane`, `call.muted`, `call.microphone`, `call.onCall`, `call.ticketId`, `call.ended` | | Current values. |
| `call.whenEnded` | both | A promise of `{ reason, caseRef, code }`. |
| `call.stats()` | both | Counters (frames sent, clauses played, interruptions, live-line frames), for a debug panel. |

## 4. Events

All handlers are optional. Each receives one object, which is usually the server's message as it arrived.

**Caller**

| Event | When | Use it to |
| :--- | :--- | :--- |
| `ready` | The call is live | `{ sessionId, lang, direction, limits }` |
| `state` | `listening`, `processing`, `speaking`, `holding`, `with_person`, `ended` | Animate the orb, show "connecting you to a person" |
| `say` | The agent says something: `{ genId, promptId, lang, clauses: [{clauseId, text}] }` | Show the agent's words. Several `say`s with the same `genId` are one reply: append them |
| `caption` | A clause starts playing: `{ genId, clauseId, text, voice }` | Highlight what is being said now. `voice` is `server`, `device` (the browser's voice) or `none` (could not be spoken, so show it) |
| `partial`, `final` | The caller's words: `{ text, lang, turnSeq, source }` | Each carries the whole turn so far: **replace** the line for that `turnSeq`. `local: true` means the browser's own recognition heard it |
| `lane` | Who listens and who speaks: `{ value, reason, listen, speak }` | When `listen` is `client` and you get no `partial`s, show the text box |
| `hold` | `{ state: 'waiting' \| 'callback_offered' \| 'connected', position }` | "You are number 2". The music is played for you |
| `interrupted` | The caller talked over the agent, or you called `interrupt()`: `{ by: 'voice' \| 'tap', genId, clauseId, playedMs }` | |
| `playing` | `{ active }`: the agent's voice started or stopped coming out | Animate while it talks |
| `level` | About 20 times a second: `{ level }`, 0 to 1 | A microphone meter |
| `error` | `{ code, message, retry, fatal }` | Show `message` if `fatal` is true; the call is over. Otherwise it is a passing problem, for a debug panel |
| `resumed` | The call picked up where it dropped: `{ from }`, `from` is `connection_lost` (the line dropped, called back within 2 minutes), `other_device` (this device took the call over from another) or `server_restart` (our side dropped it, called back within 10 minutes) | Show "We got cut off" and keep the earlier transcript if you have it. The agent says "We got cut off … Shall we continue?" itself |
| `ended` | Always last, exactly once: `{ reason, caseRef, code }` | The end screen. `reason` is `caller_done`, `hangup`, `silence`, `callback`, `connection_lost`, `server_busy`, `replaced`, `server_restart`, … (see below) |

`ended` reasons the customer app should handle on its own screen (each also comes with a fatal `error` whose `message` you can show):

| `reason` | `error.code` | `error.message` | What to show |
| :--- | :--- | :--- | :--- |
| `replaced` | `call_replaced` | You called from another device. | This device's call is over; the other device has it. No "call again" button needed |
| `server_restart` | `server_restart` | The call dropped on our side. Tap to call again. | A "Call again" button. A new call within 10 minutes picks up where it was (`resumed { from: 'server_restart' }`) |
| `connection_lost` | `connection_lost` | The connection was lost. Tap to call again. | A "Call again" button. A signed-in customer who calls again within 2 minutes continues the same call (`resumed { from: 'connection_lost' }`) |

**Desk** (also `ready`, `partial`, `final`, `level`, `error` and `ended`)

| Event | When |
| :--- | :--- |
| `queue` | `{ tickets }` after every change: waiting callers first (`position` 1, 2, …), then calls in progress, then recent ones |
| `offer` | `{ ticketId, kind, urgent, lang, waitedMs, packet }`: who to take next, with the agent's summary in `packet` |
| `connected` | You are on the line with the caller. Use headphones |
| `partial`, `final` | The caller's live transcript, with `ticketId` |
| `event` | Call events from the agent, `{ name, data }` |
| `callEnded` | `{ ticketId, reason: 'desk_ended' \| 'caller_left' }` |
| `ended` | The desk socket closed. `reason: 'replaced'` means the desk was opened in another tab |

## 5. Two examples

The customer app (inside the Call button's click handler):

```js
callButton.addEventListener('click', async () => {
  const call = await CarfixVoice.connect({
    session: () => voiceSession({ lang }, customerToken ? { 'x-customer-token': customerToken } : {}),
    role: 'customer',
    lang,
    on: {
      state: (m) => (orb.dataset.state = m.value),
      say: (m) => showAgent(m.genId, m.clauses.map((c) => c.text).join(' ')),
      partial: (m) => showCaller(m.turnSeq, m.text, false),
      final: (m) => showCaller(m.turnSeq, m.text, true),
      hold: (m) => showHold(m.state, m.position),
      error: (e) => e.fatal && showProblem(e.message),
      ended: (e) => showEndScreen(e.reason, e.caseRef),
    },
  }).catch(() => null); // on.error and on.ended have already said why
  if (call) hangUpButton.onclick = () => call.hangUp();
});
```

The desk page (inside the "Go online" click handler):

```js
const desk = await CarfixVoice.connect({
  session: () => voiceSession({ role: 'desk', deskUser: myName }, { 'x-staff-pass': passcode }),
  role: 'desk',
  on: {
    queue: (m) => renderQueue(m.tickets), // a waiting row's button: desk.accept(t.ticketId)
    offer: (m) => showOffer(m),
    connected: (m) => showLiveCall(m),
    final: (m) => showCallerWords(m.turnSeq, m.text),
    callEnded: (m) => closeLiveCall(m.reason),
    ended: (e) => showOffline(e.reason),
  },
});
acceptButton.onclick = () => desk.accept(currentOffer.ticketId);
endButton.onclick = () => desk.end();
```

## 6. What it does for you, and the settings

- **Microphone.** Echo cancellation, noise suppression and auto gain are on. Audio is resampled to 16 kHz in the worklet and sent in 60 ms frames whenever the server listens, and always while a person is on the line.
- **The agent's voice.** Clauses are played in order. A newer reply, or the server's `clear`, stops an older one at once. If the server could not voice a clause, or the lane says the device speaks, the browser's own voice (`speechSynthesis`) says it. The server is told what played, which it needs to count silences.
- **Interruptions.** While the agent talks, the client watches the microphone. After about 100 ms above the threshold it lowers the agent's voice. At 200 ms it stops it and tells the server. If the sound stops first (a cough, a door), the volume comes back. Nothing more of the interrupted reply plays, even audio already on its way; the agent answers what the caller says next.
- **Long descriptions.** The caller can talk as long as they like. After about 40 s the agent says "Okay, I'm listening." once, at a pause, and answers when they stop.
- **Hold.** A quiet music loop, made in the browser (no file, nothing to license). It dips under the agent's waiting lines and stops when a person answers or the wait ends.
- **A person on the line.** The other side's microphone is played through a 100 ms buffer. Late audio is dropped, not queued.
- **No server listening.** If the browser has speech recognition, the client uses it and sends what it hears as typed turns. Otherwise the person types.
- **Every exit** (hang-up, error, lost connection, a closed tab) releases the microphone and the audio.

`settings` (defaults in `CarfixVoice.defaults`):

| Setting | Default | Meaning |
| :--- | :--- | :--- |
| `barge.threshold` | `0.04` | Microphone loudness (RMS, 0 to 1) that counts as talking over the agent. Raise it if the agent's own echo interrupts it |
| `barge.duckMs`, `barge.stopMs` | `100`, `200` | When to lower and when to stop the agent's voice |
| `barge.gapMs` | `60` | A dip shorter than this does not reset the count (gaps between syllables) |
| `duckGain` | `0.25` | The agent's volume while lowered |
| `jitterMs`, `jitterMaxMs` | `100`, `250` | The live line's buffer and how far ahead it may get |
| `holdVolume`, `holdDipVolume` | `0.1`, `0.03` | Music volume, and under a waiting line |
| `recognition` | `true` | Use the browser's recognition when the server cannot listen |

## 7. Good to know

- The interruption thresholds are first guesses. Tune them on the demo laptop and phones with real speakers.
- Use headphones at the desk; the caller's side relies on the browser's echo cancellation.
- A page in a hidden tab, or a phone that sleeps, stays connected. The client calls a connection lost only when one of its pings goes 20 s without an answer while the page is running; it never judges by how long its own timers were held back.
- If the server says `ws://` but the page is on `https://`, the client switches to `wss://` itself.
- Tested in desktop Chrome (headless, with a fake microphone). Not yet tried in Safari, iOS, Firefox or Android web views.
