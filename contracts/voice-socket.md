# CarFix voice socket, protocol version 1

This is the exact protocol between a device (the web page, a mobile app, a phone adapter) and the CarFix voice engine, and between the desk page and the engine. The server side is `server/voice/session.js`. If this file and the code disagree, the code is wrong.

Conventions used below:

- **UP** means device → server; **DOWN** means server → device.
- Every text message is one JSON object with a `type` field and its other fields beside it, for example `{"type":"ping"}`. No envelope, no `data` wrapper.
- Every binary message is little-endian.
- `u32` and `u16` are unsigned integers. IDs in JSON (`genId`, `clauseId`, `turnSeq`, `position`) are plain JSON integers.
- **Clients must ignore message types and fields they do not know.** Version 1 may add optional fields and new DOWN messages. Removing or changing a field means version 2.

---

## 1. Getting a session

A session is one call (customer role) or one desk page (desk role). The server mints it after the app's own sign-in checks; the socket trusts only the token.

### `POST /api/voice/sessions`

The same sign-in rules as the rest of the app (`docs/CONTRACT.md`): a customer is who the `x-customer-token` header says (the token from `POST /api/me`), the desk is whoever has the staff passcode. It shares the per-IP limit of `POST /api/call/start` (a burst of 12, then 2 a minute).

| Body | Headers | Session |
| :--- | :--- | :--- |
| `{ "lang": "kn" }` or `{ "role": "customer", "lang": "kn" }` | `x-customer-token` (optional) | An inbound call as that customer, who is then greeted as a known caller and whose booking is theirs. Without the header: an anonymous caller (as on `/api/call/start`). |
| `{ "ringId": "…" }` | `x-customer-token` (required) | The reminder call the customer's app is ringing for (the `ring` event's `id`). The call's language is the booking's. `401 signed_out` without the header; `404` when that ring is not ringing for this customer (someone else's, declined, timed out or answered). |
| `{ "role": "desk", "deskUser": "asha@carfix.in" }` | `x-staff-pass` (when `STAFF_PASSCODE` is set) | A desk page. `401 passcode` without the right passcode. `deskUser` names the person (default `desk`); one socket per desk user. |

`lang` is one of `en`, `kn`, `hi`, `ta`, `te` (default `en`).

While building (unless `NODE_ENV=production`, or with `VOICE_DEV_TOKENS=1`), a customer body may also carry `phone` (a number for an anonymous caller) and `direction: "outbound"` with any `visitId` (for the in-memory dialogue engine). In production these are ignored.

`200` response:

```json
{ "sessionId": "vs_Xkvt8aWVnZkX", "wsUrl": "ws://localhost:3000/v1/session?token=v1.….…", "token": "v1.….…", "expiresAt": "2026-12-13T05:35:00.000Z" }
```

`400 {"error": "…"}` for an invalid body (an unknown role or language, a bad phone, outbound without `visitId`). `429` when rate limited.

Server side, the same thing is one function call: `voice.createSession(claims, { ttlSeconds })` from `server/index.js` (or `server/voice/session.js`), with claims `{ role: 'customer', sub: customerId | 'anon-…', phone?, lang, direction: 'inbound'|'outbound', visitId? }` or `{ role: 'desk', sub: deskUser, lang }`. It returns `{ sessionId, token, expiresAt, wsPath }` and throws a `TokenError` (`bad_claims`) for invalid claims.

### Which dialogue answers

`CARFIX_VOICE_ENGINE` on the server picks the dialogue behind every socket call. The protocol is the same for all three:

| Value | Dialogue |
| :--- | :--- |
| `call` (default) | V1's `server/call.js` through `server/voice/call-conductor.js`: the same questions, price, time and booking as `/api/call/*`. The call is saved after every reply, so the desk, the customer app and the mechanic app show it live, exactly like a call made over `/api/call/*`. |
| `gemini` | The hybrid lane (`server/voice/hybrid-conductor.js`, `docs/gemini-lane.md`): Gemini Live hears the caller and speaks; every price, time, booking, handoff and ending comes from our tools, on the same call.js call. English, Hindi and Tamil callers whose client plays the stream (section 3.13) get it; everyone else, and any call where Gemini fails, gets the `call` dialogue. |
| `conductor` | The V2 dialogue engine (`server/voice/conductor.js`) on its in-memory app. |
| `stub` | A scripted echo, for testing the socket. |

`wsUrl` is the full URL to open. It is `wss://` when the request came over TLS, or through a proxy that says `x-forwarded-proto: https` and `TRUST_PROXY=true` is set; otherwise `ws://`. A web page on the same host can also build it itself:

```js
const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/v1/session?token=${encodeURIComponent(token)}`;
```

### The token

- Opaque to clients: `v1.<payload>.<signature>`, HMAC-SHA256 with the server's `VOICE_TOKEN_SECRET`.
- It only has to be valid when the socket opens. Default lifetime: 5 minutes. A call can last longer.
- **A customer token starts one call.** After that call ends the token is refused (`4410`). While the call is live, a second socket with the same token is refused (`4409`). There is no reconnecting with the same token: after a lost connection, start a new session. For a signed-in customer the new session picks up the same call (section 7).
- A desk token can be used again until it expires. A new desk socket for the same desk user replaces the older one (the older one is closed with `4409 replaced`).

---

## 2. Connecting

```
GET wss://HOST/v1/session?token=<token>     (WebSocket upgrade)
```

- Any other path is refused at the HTTP level (`404`). Browsers report that as close code `1006`.
- The token is checked **after** the upgrade, so the client always gets a readable answer: on a missing, malformed, tampered or expired token the server sends one `error` message and closes:

| Token problem | `error.code` | Close code | Close reason |
| :--- | :--- | :--- | :--- |
| missing, malformed, wrong signature, invalid claims | `bad_token` | 4401 | `bad_token` |
| expired | `token_expired` | 4401 | `token_expired` |

On `token_expired`, ask the app for a new session and connect again. On `bad_token`, do not retry with the same token.

- The `Origin` header is not checked; the token is the only credential.
- Nothing is compressed (`permessage-deflate` is off).

### Close codes (server → client)

| Code | Reason text | Meaning | What the client does |
| ---: | :--- | :--- | :--- |
| 1000 | the `ended.reason`, e.g. `hangup`, `silence` | The call ended normally, after `ended` | Finish playing, show the end screen |
| 1001 | `server_restart` | Our side is going down (a restart or deploy), after `ended {reason:"server_restart"}` | "The call dropped on our side. Tap to call again." A new call within 10 minutes picks it up (section 7) |
| 1009 | (from the WebSocket library) | A message was over 64 KiB | Fix the client |
| 1011 | `conductor_unavailable` | The agent could not start | Offer to call again later |
| 1013 | `server_busy` | Too many calls at once | Try again in a few seconds with a **new** session |
| 4400 | `protocol_error` | More than 20 bad messages on this socket | Fix the client |
| 4401 | `bad_token` / `token_expired` | See above | See above |
| 4408 | `hello_timeout` | No `hello` within 10 s of connecting | Send `hello` first |
| 4409 | `session_in_use` (customer), `replaced` (customer or desk) | Token already has a live socket / a newer call from the same customer, or a newer desk socket, took over | `session_in_use`: new session. Customer `replaced`: "You called from another device." Desk: stop, the other tab won |
| 4410 | `session_ended` | This customer token's call is over | New session |
| 4426 | `unsupported_version` | `hello.v` is not 1 | Upgrade the client |
| 4429 | `too_many_messages` | More than 600 messages in 5 s | Fix the client |

A client that closes the socket with `1000` or `1001` is treated as hanging up. Any other close, or a dropped connection, is a lost connection: a signed-in caller's call is kept for 2 minutes for them to call back (section 7); otherwise the agent is told `connection_lost` and the call ends.

### Heartbeat

- The server sends a WebSocket **ping frame** every 15 s. Browsers and the `ws` library answer automatically. A socket from which nothing at all (no message, no pong) has arrived for one whole interval is cut off at the next one, so a dead connection is noticed in 15 to 30 s.
- Clients send `{"type":"ping"}` every 10 s (`ready.limits.pingEveryMs`); the server answers `{"type":"pong"}` at once. If no `pong` has arrived for 20 s, treat the connection as lost. `ping` is allowed before `hello`.

### Limits

| Limit | Value | When it is broken |
| :--- | :--- | :--- |
| Any one message | 64 KiB | close `1009` |
| One JSON message | 4096 bytes | `error too_large`, message ignored |
| One UP audio frame | 8 + 3200 bytes (100 ms of PCM16 at 16 kHz) | `error bad_frame`, frame dropped |
| `text.text` | 500 characters (longer is cut) | - |
| Messages | 600 in any 5 s (about 120 a second) | close `4429` |
| Bad messages | 20 per socket | close `4400` |
| `hello` | within 10 s of opening | close `4408` |

The server reports its limits in `ready.limits` (section 3.1); prefer those values to the table.

---

## 3. The caller (customer role)

### 3.1 Starting: `hello` and `ready`

The first message must be `hello` (only `ping` may come before it). Anything else first gets `error hello_required`. Audio frames sent before `hello` are dropped without an error.

UP:

```json
{ "type": "hello", "v": 1, "client": "web", "in": "pcm16/16000", "out": ["audio/mpeg"], "echoCancel": true }
```

| Field | Type | Meaning |
| :--- | :--- | :--- |
| `v` | 1 | Protocol version. Anything else: `error unsupported_version`, close `4426` |
| `client` | `web` \| `ios` \| `android` \| `phone` | What the device is. Unknown values count as `web` |
| `in` | `"pcm16/16000"` | The microphone format the client sends. The only format in v1. Anything else: `error unsupported_input`, and the server will not listen (`lane.listen` is `client`) |
| `out` | array of mime types | What the device can play, e.g. `["audio/mpeg", "audio/wav"]`. `"audio/mp3"` and `"mp3"` count as `"audio/mpeg"`. Missing or empty means `["audio/mpeg"]`. `"audio/pcm;rate=16000"` means the client can play the `native-audio` lane's stream (section 3.13) |
| `echoCancel` | boolean | Whether capture has echo cancellation on. Informational in v1. Capture with it on |

DOWN, in this order:

```json
{ "type": "ready", "v": 1, "sessionId": "vs_…", "callId": "vs_…", "role": "customer", "lang": "kn", "direction": "inbound",
  "limits": { "maxAudioFrameBytes": 3208, "maxMessageBytes": 4096, "maxTextChars": 500, "audioChunkBytes": 16384, "pingEveryMs": 10000 } }
{ "type": "lane", "value": "cascade", "reason": "ok", "listen": "server", "speak": "server" }
```

Then the agent starts: usually `state speaking`, then a `say` with the greeting (or, for an outbound call, the opening line), then its audio.

`callId` equals `sessionId` in v1.

### 3.2 Messages, at a glance

UP (caller → server):

| Message | Fields | Section |
| :--- | :--- | :--- |
| `hello` | `v, client, in, out, echoCancel` | 3.1 |
| *(binary)* audio | `[seq u32][captureMs u32][PCM16 mono 16 kHz]` | 3.3 |
| `played` | `genId, clauseId, state: "started"\|"ended", playedMs` | 3.5 |
| `barge_in` | `genId, clauseId, playedMs` | 3.5 |
| `text` | `text` | 3.6 |
| `dtmf` | `digit` (`0`-`9`, `*`, `#`) | 3.6 |
| `mute` | `on` (true or false) | 3.6 |
| `hangup` | - | 3.11 |
| `ping` | - | 2 |

DOWN (server → caller):

| Message | Fields | Section |
| :--- | :--- | :--- |
| `ready` | `v, sessionId, callId, role, lang, direction, limits` | 3.1 |
| `lane` | `value, reason, listen, speak` | 3.7 |
| `state` | `value` | 3.8 |
| `partial` | `text, lang, turnSeq` | 3.6 |
| `final` | `text, lang, turnSeq, source: "stt"\|"typed"` | 3.6 |
| `say` | `genId, promptId, lang, lane, clauses: [{clauseId, text}]` | 3.4 |
| `audio_start` | `genId, clauseId, mime, chunks, bytes` | 3.4 |
| *(binary)* audio chunk | `[genId u32][clauseId u16][chunk u16][bytes]` | 3.4 |
| `audio_end` | `genId, clauseId, chunks, bytes`, or `failed: true` | 3.4 |
| `clear` | `genId` | 3.5 |
| `hold` | `state: "waiting"\|"connected"\|"callback_offered", position` | 3.9 |
| *(binary, only in `with_person`)* the person's microphone | `[seq u32][captureMs u32][PCM16 mono 16 kHz]` | 3.10 |
| `ended` | `reason, caseRef` | 3.11 |
| `resumed` | `from: "connection_lost"\|"other_device"\|"server_restart"` | 7 |
| `error` | `code, retry` | 3.12 |
| `pong` | - | 2 |
| *(binary, only on lane `native-audio`)* the agent's voice | `[seq u32][genId u32][PCM16 mono 16 kHz]` | 3.13 |
| `caption` | `genId, text` | Reserved; not sent in v1 (the `native-audio` lane's captions are `say`s with `lane: "native-audio"`) |

### 3.3 Microphone audio (UP binary)

```
offset 0   u32  seq         +1 per frame, for the whole call
offset 4   u32  captureMs   ms since the client started capturing (its own clock)
offset 8   ...  PCM16       signed 16-bit little-endian, mono, 16,000 samples a second
```

- One frame holds 20 to 100 ms of audio: 640 to 3200 PCM bytes, an even number. The whole frame is at most `ready.limits.maxAudioFrameBytes` (3208) bytes. A frame shorter than 10 bytes, longer than the limit or with an odd PCM length gets `error bad_frame` and is dropped.
- `seq`: a frame whose `seq` is not newer than the newest one seen, and less than 50 behind it, is dropped as late or repeated. A jump back of 50 or more counts as a restarted counter and is accepted. So restarting capture may restart `seq`, but never send frames out of order.
- Send frames all the time while `lane.listen` is `server`, **including while the agent is speaking** (so the caller can interrupt) and while on hold (the caller may still speak, for example about an emergency). Capture with echo cancellation on.
- While `state` is `with_person`, always send frames, whatever the lane: they go to the person (section 3.10).
- When `lane.listen` is `client`, the server does not hear audio (except to pass it to a person). Don't send frames then.

### 3.4 The agent speaking: `say`, `audio_start`, chunks, `audio_end`

```json
{ "type": "say", "genId": 3, "promptId": "quote_readback", "lang": "kn", "lane": "template",
  "clauses": [ { "clauseId": 0, "text": "…" }, { "clauseId": 1, "text": "…" } ] }
```

- `genId` (u32, starts at 1, only grows within a call) is a playback generation: one thing the agent says. `clauseId` (u16) numbers the clauses within a generation. `promptId` names the line (may be `null`). `lang` is the language of the text. `lane` is `template`, `model` or `native-audio` (which engine wrote the line; show it only for debugging).
- Several `say` messages may share a `genId`: the later ones continue the same generation. Append their clauses and play everything in the order the clauses arrived.
- **A `say` with a `genId` higher than any before replaces all older generations**: stop what is playing, and drop queued and half-received audio of every older `genId`.
- The text is for captions, and for speaking with the device's voice when `lane.speak` is `client`.

When `lane.speak` is `server`, each clause's audio follows, clause by clause in order:

```json
{ "type": "audio_start", "genId": 3, "clauseId": 0, "mime": "audio/mpeg", "chunks": 3, "bytes": 40000 }
```
then `chunks` binary messages:
```
offset 0   u32  genId
offset 4   u16  clauseId
offset 6   u16  chunk       0, 1, 2 … in order
offset 8   ...  up to 16,384 bytes (ready.limits.audioChunkBytes) of the clause's audio file
```
then
```json
{ "type": "audio_end", "genId": 3, "clauseId": 0, "chunks": 3, "bytes": 40000 }
```

- Join the chunk payloads in `chunk` order: the result is one complete audio file of type `mime` (`bytes` long). In v1 that is always `audio/mpeg` (MP3, 24 kHz mono, from Sarvam), and the client must list `audio/mpeg` in `hello.out` to get server audio. Decode it once `audio_end` arrives (for example with `AudioContext.decodeAudioData`), check that you got `chunks` chunks, and play it after the clause before it.
- Other JSON messages may arrive between `audio_start` and `audio_end`.
- **A clause the server could not voice** gets an `audio_end` with no `audio_start` and no chunks:
  ```json
  { "type": "audio_end", "genId": 3, "clauseId": 1, "chunks": 0, "bytes": 0, "failed": true }
  ```
  Speak that clause's text with the device's own voice (or show it), then go on with the next clause.
- When `lane.speak` is `client` (section 3.7), no `audio_start`, chunks or `audio_end` come at all: speak every clause yourself.

### 3.5 Playback reports, interruptions and `clear`

The client reports playback; the server uses it to know when the agent has finished (for silence) and how long replies take.

```json
{ "type": "played", "genId": 3, "clauseId": 0, "state": "started", "playedMs": 0 }
{ "type": "played", "genId": 3, "clauseId": 0, "state": "ended", "playedMs": 2140 }
```

- Send `started` when a clause's first sound actually comes out, and `ended` when it finishes on its own. `playedMs` is how much of that clause has played.
- **Send these for every clause, including clauses spoken with the device's own voice** (use the utterance's start and end events) and failed clauses. If a clause cannot be played at all, send `started` and `ended` with `playedMs` 0. The server only starts counting silence after the newest generation's clauses have all ended; a client that never sends `ended` never gets silence prompts.

When the caller talks over the agent and the client decides to interrupt (by its own voice detection, or a tap), it stops playback **first**, then tells the server:

```json
{ "type": "barge_in", "genId": 3, "clauseId": 1, "playedMs": 870 }
```

`clauseId` is the clause that was playing and `playedMs` how much of it played. Do not also send `played ended` for it. After `barge_in` for a generation the server sends no more of that generation (no `say`, no audio, even for clauses it had already made); drop any that is already on its way. The agent listens and answers what the caller says next; it never picks the cut-off sentence up again. With the default dialogue, call.js is told which prompt was cut off (`call.noteInterrupted(callId, { promptKind })`, for example `choose` for the price offer), so a "yes" said over the price can be confirmed first.

The server can stop the agent's speech too (the caller started a new turn, or something urgent was heard):

```json
{ "type": "clear", "genId": 3 }
```

Stop playing that generation (and anything older) at once, and drop its queued and incoming audio. Nothing more of it is sent. Do not send `played ended` for a cleared clause.

### 3.6 What the caller says: `partial`, `final`, `text`, `dtmf`

When the server listens (`lane.listen` `server`) it sends the live transcript:

```json
{ "type": "partial", "text": "the engine is making noise and the", "lang": "en", "turnSeq": 4 }
{ "type": "final",   "text": "the engine is making noise and the AC too.", "lang": "en", "turnSeq": 4, "source": "stt" }
```

- `turnSeq` numbers the caller's turns, from 1. Every `partial` and `final` with the same `turnSeq` belongs to one turn, and **each carries the whole turn's text so far: replace the line for that `turnSeq`, don't append.**
- A turn can have several `final`s: speech to text sends pieces, and the server waits a moment (about 0.35 s after a finished sentence, about 1.4 s after "and", "um", "aur", "mattu", "aana", "inka"…) to see whether the caller goes on. The turn is over when a message with a higher `turnSeq` arrives, or `state processing`. The server's timings are settings (defaults shown): `CARFIX_STT_SILENCE_MS` (500, the pause speech to text waits for), `CARFIX_TURN_HOLD_SHORT_MS` (350) and `CARFIX_TURN_HOLD_LONG_MS` (1400). With `CARFIX_TURN_FAST_ANSWERS=true`, a lone yes or no word or a bare number ("yes", "illa", "2019") ends the turn at once, with no wait.
- `lang` is the language speech to text heard; it may differ from the session language.

Typed text, and the device's own speech recognition when the server cannot listen:

```json
{ "type": "text", "text": "my brakes squeak" }
```

The server trims it, cuts it to 500 characters, and echoes it so the client learns its `turnSeq`:

```json
{ "type": "final", "text": "my brakes squeak", "lang": "en", "turnSeq": 5, "source": "typed" }
```

A turn the server was still holding is handed on first, so typed text never jumps ahead of speech. An empty `text` gets `error bad_text`.

`{"type":"dtmf","digit":"1"}` is a key press (`0`-`9`, `*`, `#`). In v1 it reaches the agent as a typed turn whose text is the digit (no echo `final`). Anything else gets `error bad_dtmf`.

`{"type":"mute","on":true}` says the caller muted their microphone (to talk to someone in the room). While muted, the server never says "are you there?" and never ends the call for silence; `on:false` restarts the silence count from zero.

While a person is on the call (`with_person`), the transcript and typed text go to the desk, not to the agent.

### 3.7 Lanes: who listens and who speaks

```json
{ "type": "lane", "value": "browser-voice", "reason": "tts_failed", "listen": "client", "speak": "client" }
```

`listen` and `speak` are what the client acts on:

| Field | `server` | `client` |
| :--- | :--- | :--- |
| `listen` | Stream microphone frames (3.3). | The server cannot hear. Use the device's own speech recognition if it has one and send each result as `text`; otherwise show a text box. |
| `speak` | Audio follows each `say` (3.4). | Speak each clause's `text` with the device's own voice (for example `speechSynthesis`, in the `say.lang` language), and report `played` (3.5). |

`value` is the label to show:

| `value` | Meaning |
| :--- | :--- |
| `cascade` | The server listens and speaks. |
| `typing` | The server speaks but cannot listen (`listen: client`). |
| `browser-voice` | The server cannot speak (`speak: client`); it may or may not listen. |
| `native-audio` | Speech to speech (Gemini Live, `CARFIX_VOICE_ENGINE=gemini`): the server listens and the agent's voice comes as a stream (section 3.13). |

`reason` says why (show it in a debug panel): `ok`, `no_stt` (no speech to text configured), `unsupported_input` (`hello.in` was not `pcm16/16000`), `no_tts` (no text to speech configured), `tts_unavailable` (text to speech is out of credit or switched off), `client_cannot_play` (no common mime type), `stt_failed` and `tts_failed` (it broke during the call), `credits_used` (the speech provider's credit ran out; nobody gets server listening for the rest of the day), `call_limit` (this call used its server listening, see below), or a short string from the agent.

**Listening cap.** Server listening is paid by the second, so each call gets as much as `/api/call/stt` allows a call: `MAX_LISTEN_SEC_PER_CALL` on the server (120 s, or 300 s with `EVENT_MODE`). Every microphone frame the server passes to speech to text counts, including while the agent speaks and while the caller is on hold. At the cap the server sends `lane {value:"typing"|"browser-voice", reason:"call_limit", listen:"client", speak:…}` once, with no `error`. The call goes on: use the device's own recognition (sent as `text`) or a text box. A caller on hold keeps their place, and once a person is on the line the microphone frames still go to them (section 3.10), though the desk no longer gets a live transcript.

The agent can also turn the server's voice and ears off for the rest of a call, never back on. With the default dialogue this happens right after `ready`, before the greeting, when today's limits say this call may not use the paid voice: `lane {value:"browser-voice", reason:"daily_limit"|"visitor_limit"|"credits_used", listen:"client", speak:"client"}`. The call goes on with the device's own voice and recognition (or typing).

A `lane` message can come at any time and applies from then on. When `speak` changes to `client` in the middle of a reply, each clause of the newest generation that has not had its audio yet gets an `audio_end` with `failed: true`. One clause failing does not change the lane; two in a row, or the provider being unavailable, do.

### 3.8 States

```json
{ "type": "state", "value": "listening" }
```

| `value` | Sent by | Meaning for the page |
| :--- | :--- | :--- |
| `listening` | agent | The agent waits for the caller. |
| `processing` | agent | The agent is working on what the caller said. |
| `speaking` | agent | The agent is talking. |
| `holding` | server | Waiting for a person (see `hold`). |
| `with_person` | server | A person from the desk is on the line. |
| `ended` | server | The call is over; `ended` follows. |

`state` is sent only when it changes. During `holding` and `with_person` the agent's own states are not sent.

### 3.9 Waiting for a person: `hold`

When the agent hands the call to the desk, `state holding` comes, then `hold`:

```json
{ "type": "hold", "state": "waiting", "position": 2 }
```

| `hold.state` | What the page does |
| :--- | :--- |
| `waiting` | Play the hold-music loop (a file the page has; the server sends no music). `position` is the caller's place in line, 1 = next. The agent's waiting lines (a `say` every 20 s or so) play over the music: lower the music under them. A `hold` with the same state and a new `position` is a position update. |
| `callback_offered` | Stop the music. The wait is over without a person: the agent now **tells** the caller (a statement, not a question) that we will call back on their number once someone is free, or, when we hold no number for them, to call again later; then the call ends (`ended {reason:"callback"}` or `{reason:"no_desk"}`). Nothing the caller says changes that. Sent to a caller who has been waiting, when the wait limit is reached (20 minutes by default, `CARFIX_HOLD_MAX_MIN`) or when the last person signs out of the desk. The name is kept from when this was a question. |
| `connected` | Stop the music. A person accepted; `position` is `null`. The agent's last line comes next (a `say`, "You're connected.", with its audio as usual), then `state with_person`. |

The hold ends when `state` changes from `holding` to something else (for example `speaking` for the callback statement): stop the music then.

**Nobody at the desk when the agent hands over.** The caller is never put on hold and never hears "connecting you": no `state holding`, no `hold` at all. The agent says (in one `say`; after the safety line first if it is an emergency) "Our team isn't available right now. We'll call you back on this number as soon as someone is free." and goodbye, and the call ends with `ended {reason:"callback"}`. Without a number for the caller it says "Please call us again later" instead, and the call ends with `ended {reason:"no_desk"}`. The desk still gets the ticket (section 4.2). A dialogue engine that does queue such a call first gives `state holding`, then `hold callback_offered` (no music), then the same statement.

Hold timings, set on the server: the waiting line every `CARFIX_HOLD_TICK_SEC` seconds (default 20), the wait limit after `CARFIX_HOLD_MAX_MIN` minutes (default 20). Lines driven by the queue (the waiting line, the callback statement) wait until the line the caller is hearing has been reported played (or about 9 s without reports), so an emergency caller always hears "move away from the car and call 112" to the end.

While waiting, the caller can still talk (keep sending microphone frames, or `text`). With the default dialogue: anything said gets "You're in the queue for a person on our team"; an emergency ("there is smoke") moves the caller to the front of the queue as urgent and is answered with the safety line.

### 3.10 A person on the line (`with_person`)

When a person accepts, the order on the caller's socket is always: `clear` (only if the agent was speaking), `hold connected`, the agent's `say` "You're connected." with its `audio_start`, chunks and `audio_end`, then `state with_person`. The live line opens at `state with_person`, at most about 4 s after the person accepted. Play "You're connected." to the end even though the live stream starts right after it.

From `state with_person` until the next `state`:

- **Every binary DOWN message is the person's microphone**, in the UP frame format: `[seq u32][captureMs u32][PCM16 mono 16 kHz]`. Play it as a live stream with a small jitter buffer (about 60 to 100 ms); when behind, drop rather than queue. No agent `say` or agent audio comes in this state.
- Keep sending the caller's microphone frames (3.3), whatever the lane: they go to the person, and to speech to text so the desk sees a live transcript.
- Messages are in order, so switch the binary decoder exactly at the `state` message: TTS chunks before `with_person`, microphone frames during it, TTS chunks again after it.
- When the person ends the call, `state listening` comes and the agent takes over again; with the default dialogue the call then ends (`ended {reason:"desk_ended"}`). If the person's connection drops, `state holding` and `hold waiting` come: the caller is back at the front of the queue.
- The server drops frames for a side that falls more than about a second behind.

### 3.11 Silence, and ending

**Silence.** The server counts silence only after the agent finished speaking (every clause of the newest generation reported `played ended`), while the caller is not speaking and no turn is being worked on, and not during `holding` or `with_person`. At about 5, 12 and 25 s of nobody speaking, the agent is told (silence levels 1, 2, 3); it typically asks, asks again, then ends the call (with the default dialogue: asks again twice, then ends the call or hands it to a person, as `/api/call/*` does). Only the caller resets the count. If the server listens and no microphone frames have arrived for 3 s, the silence is not counted (it is a line problem, not a quiet caller) and the server sends `error no_audio` (`retry: true`) once.

**Ending.** The call ends with

```json
{ "type": "state", "value": "ended" }
{ "type": "ended", "reason": "caller_done", "caseRef": "CF-1042" }
```

then a close (normally `1000`, with the reason as the close reason). `caseRef` may be `null`. If the agent ended the call, its last words' audio is sent **before** `ended`: finish playing everything already received, then tear down.

Reasons from the server: `hangup`, `server_restart` (our side is going down; close `1001`), `replaced` (a newer call from the same customer; close `4409`), `no_hello`, `unsupported_version`, `conductor_unavailable`. Reasons from the default dialogue (`call.js`), with `caseRef`:

| `reason` | Meaning | `caseRef` |
| :--- | :--- | :--- |
| `booked` | A visit was booked on this call. The customer app shows it at once. | the booking id, e.g. `CF1042` |
| `quoted` | The caller heard the price and time and said no. | `null` |
| `not_served` | A city we do not serve yet; saved to the desk's "not serviceable now" list. | `null` |
| `done` | A reminder call finished (kept, moved or cancelled). | the booking the reminder was about |
| `abandoned` | The call ended without a result (for example nobody spoke). | `null` |
| `callback` | Nobody was free (no desk signed in, or the wait limit was reached): the caller was told we will call back on their number. | `null` |
| `no_desk` | Nobody was free and we hold no number for the caller: they were asked to call again later. | `null` |
| `desk_ended` | The person from the desk ended the call. | `null` |
| `ring_ended` | A reminder session whose ring had already ended (timed out or declined). | `null` |

The other dialogue engines use their own reasons (for example `silence`).

**Hanging up.** Send `{"type":"hangup"}`. The server stops the agent's speech, ends the call, sends `state ended` and `ended`, and closes with `1000`. Closing the socket with `1000` or `1001` also counts as hanging up.

### 3.12 Errors

```json
{ "type": "error", "code": "bad_frame", "retry": false }
```

`retry: true` means the call goes on and the same thing may work later; `false` means don't send the same message again unchanged. Errors that end the connection are followed by a close (section 2).

| `code` | `retry` | Meaning |
| :--- | :--- | :--- |
| `bad_token`, `token_expired` | false | Section 2; the socket closes |
| `session_in_use`, `session_ended` | false | The socket closes (`4409`, `4410`) |
| `server_busy` | true | The socket closes (`1013`); try a new session soon |
| `unsupported_version` | false | The socket closes (`4426`) |
| `hello_required` | false | Send `hello` first |
| `already_started` | false | A second `hello` |
| `bad_json`, `bad_message`, `too_large` | false | Not a JSON object with a string `type`, or over 4096 bytes |
| `unknown_type`, `wrong_role` | false | Not a message of this protocol, or a desk message on a caller's socket |
| `bad_frame`, `bad_text`, `bad_played`, `bad_barge_in`, `bad_dtmf` | false | That message's fields are wrong; it was ignored |
| `unsupported_input` | false | `hello.in` is not `pcm16/16000`; the server will not listen |
| `stt_error` | true | Speech to text had a passing problem |
| `stt_unavailable` | false | Speech to text is gone for this call (broken, or its credit ran out); a `lane` with `listen: client` follows (reason `stt_failed` or `credits_used`) |
| `tts_failed`, `tts_unavailable` | false | Text to speech is gone for this call; a `lane` with `speak: client` follows |
| `no_audio` | true | No microphone frames for 3 s while the server listens |
| `conductor_error` | true | The agent had a problem with that turn; the call goes on |
| `conductor_unavailable` | true | The agent could not start; the socket closes (`1011`) |
| `internal` | true | A server bug; the call goes on |

### 3.13 The `native-audio` lane (speech to speech)

Only with `CARFIX_VOICE_ENGINE=gemini`, and only for a client whose `hello` has `in: "pcm16/16000"` and lists `"audio/pcm;rate=16000"` in `out`. Any other client gets the cascade, unchanged.

The call starts as usual (`ready`, then `lane {value:"cascade", reason:"ok"}`). Once the speech-to-speech model is connected (about 1 s), `lane {value:"native-audio", reason:"gemini", listen:"server", …}` comes. From that message until the next `lane`:

- **Every binary DOWN message is the agent's voice**, as one live stream: `[seq u32][genId u32][PCM16 mono 16 kHz]`. `seq` counts the frames of the call; `genId` is the agent's reply it belongs to. Frames come faster than real time: queue them and play them back to back (do not drop late ones, unlike the live line to a person). Start the first one about 80 ms ahead.
- `say` messages carry `lane: "native-audio"`: **captions only**. Never speak them with the device's voice and never wait for `audio_start` for them. They come a sentence at a time; several with one `genId` are one reply. No `played` reports are needed for them.
- `clear {genId}` means the caller talked over the agent: stop the stream at once and drop everything queued. The server decides this (the model hears the caller); the client's own interruption detection is not used on this lane, and `barge_in` is not needed.
- The caller's words come as `partial` and `final` (`source: "stt"`) as usual; `state` goes `speaking`, `listening` and `processing` (while a tool runs) as usual.
- Keep sending microphone frames all the time, including while the agent speaks (that is how the caller interrupts). Capture with echo cancellation on: the model must not hear its own voice.
- Typed `text` still works: it goes to the model as the caller's turn.

**Back to the cascade.** A `lane {value:"cascade"|"browser-voice"|"typing", reason}` ends the stream: from that message, binary DOWN messages are TTS chunks again (3.4). Usually a `clear` comes first. Reasons: `transfer` (the call is being handed to a person: `state holding` and `hold` follow as in 3.9), `gemini_closed`, `gemini_resume_failed`, `gemini_setup_refused`, `gemini_setup_timeout`, `gemini_connect_timeout`, `gemini_http_refused` (the model failed; the same call goes on, and the agent asks only for what it does not know yet), `resumed` (a dropped call picked up again, section 7.3, always on the cascade). Before the stream starts, a call that cannot use it gets `lane cascade` with `language_not_on_lane` (not English, Hindi or Tamil), `no_gemini_key`, `reminder_call`, or a daily-limit reason (`browser-voice`).

**Ending.** The agent ends the call with `state ended` and `ended` as in 3.11 (`booked` with the booking id, `quoted`, `not_served`, `abandoned`). Finish playing the queued stream before tearing down.

---

## 4. The desk page (desk role)

The desk page opens the same URL with a desk token.

### 4.1 Messages

UP (desk → server): `hello {v:1, client?}`, `accept {ticketId}`, `end {ticketId}`, `ping`, and binary microphone frames in the UP format of 3.3 (only used while on a call).

DOWN (server → desk):

| Message | Fields |
| :--- | :--- |
| `ready` | `v, sessionId, role: "desk", deskUser, limits` |
| `queue` | `tickets: [{ticketId, kind, urgent, lang, state, position, waitedMs, deskUser, callId}]` |
| `offer` | `ticketId, kind, urgent, lang, waitedMs, packet` |
| `connected` | `ticketId, callId, kind, urgent, lang, packet` |
| `partial`, `final` | as in 3.6, plus `ticketId`: the live transcript of the call the desk is on |
| `event` | `name, data, ticketId`: call events from the agent (and `call.timing`) for the call the desk is on |
| `call_ended` | `ticketId, reason: "desk_ended"\|"caller_left"` |
| `error`, `pong` | as in 3.12 and 2 |
| *(binary)* | the caller's microphone frames, UP format, while on a call |

A desk message on a caller's socket, or a caller message on a desk's, gets `error wrong_role`.

### 4.2 The queue

After `hello` the desk gets `ready`, then `queue`, and `offer` if someone is waiting. A new `queue` comes after every change (a caller joins, moves, is accepted, leaves, ends).

- `tickets` lists, in order: waiting tickets (urgent first, then first come, first served; `position` 1, 2, …), then calls in progress, then up to 100 recently closed tickets, newest first.
- `state`: `waiting`, `connected`, `callback` (the caller was promised a call back on their number: ring them when someone is free), `missed` (the caller hung up while waiting, or nobody was free and we had no number to promise a call back on), `ended`, `cancelled`. A call handed over while nobody is at the desk still makes a ticket, straight away `callback` (or `missed`), so the desk sees it when it signs in.
- `kind`: why the agent handed over. With the default dialogue these are call.js's reasons: `emergency`, `caller_asked`, `complaint`, `unsure`, `no_coverage`, `turn_limit`, `off_topic`, `frustrated`. The V2 engine uses `emergency`, `wants_human`, `complaint`, `not_found`, `off_topic`, `unsure`. `urgent: true` marks an emergency.
- `callId` is the voice session's id. The packet's own `callId` (default dialogue) is call.js's id: the one `/api/desk`, `/api/desk/take` and the desk's call list use.
- A ticket can change while it waits: an emergency heard from a caller on hold makes it `urgent` with `kind: "emergency"` and moves it ahead of everyone not urgent. A new `queue`, and a new `offer` when the head changed, follow. It is still the same ticket.
- `waitedMs` is measured when the message is sent: count up locally between updates. For connected and closed tickets it stops at the time it was connected or closed.
- `position` is `null` unless waiting. `deskUser` is the desk user on (or who was on) the call.

`offer` is the ticket a free desk should take next (the head of the queue), with its `packet`: the agent's summary of the call so far. Its shape belongs to the dialogue engine. With the default dialogue it is call.js's desk view of the call (`docs/CONTRACT.md`, "agent": `callId`, `status`, `handoffReason`, `handoffNote`, `customer`, `job`, `car`, `area`, `offer`, `transcript`, …), the same object the desk's call list shows. It is sent when the head of the queue changes, and **again for the same `ticketId` when that ticket changes** (for example the caller reported a fire while waiting: `urgent: true`, `kind: "emergency"`, a new `packet`). An `offer` for a `ticketId` already offered replaces the earlier one: show its new kind, urgency and packet. A desk on a call gets no offers.

### 4.3 Taking a call

```json
{ "type": "accept", "ticketId": "tk_9f2c1a0b7d3e" }
```

Any waiting ticket can be accepted, not only the offered one. The caller first hears "You're connected." (section 3.10); when the live line opens, at most about 4 s after `accept`, the desk gets:

```json
{ "type": "connected", "ticketId": "tk_9f2c1a0b7d3e", "callId": "vs_…", "kind": "caller_asked", "urgent": false, "lang": "kn", "packet": { … } }
```

From `connected` on, binary messages both ways are microphone frames (section 3.10): the desk sends its own and plays the caller's. Frames the desk sends before `connected` are dropped. The desk also gets the caller's `partial` and `final` and the call's `event`s from then on. Use headphones at the desk. With the default dialogue, accepting also marks the call as taken in call.js (`agentJoinedAt`), so the desk's call list shows "On the call", as after `/api/desk/take`.

If the caller hangs up, or the desk sends `end`, before `connected`, the desk gets `call_ended` instead.

On failure the desk gets `error` with `code`: `no_such_ticket`, `caller_gone` (the caller already hung up), `desk_busy` (this desk is already on a call: one call at a time), `desk_offline`, or `not_waiting` (someone else took it).

### 4.4 Ending

- The person ends it: send `{"type":"end","ticketId":"…"}`. The desk gets `call_ended {reason:"desk_ended"}` and the caller goes back to the agent. Ending a call the desk is not on gets `error not_on_call`.
- The caller hangs up: the desk gets `call_ended {reason:"caller_left"}`.
- The desk's socket closes or drops during a call: the caller goes back to the front of the queue. If no desk is left, every waiting caller gets `hold callback_offered` and is told we will call back, and their tickets become `callback` (or `missed` without a number).
- A second desk socket for the same desk user replaces the first (`4409 replaced`); a call the first was on goes back to the queue, and the new socket is offered it.

---

## 5. Example sequences

A spoken turn (cascade lane):

```
UP   hello {v:1, client:"web", in:"pcm16/16000", out:["audio/mpeg"], echoCancel:true}
DOWN ready {…}   lane {value:"cascade", reason:"ok", listen:"server", speak:"server"}
DOWN state {value:"speaking"}   say {genId:1, promptId:"greet", clauses:[{clauseId:0,…},{clauseId:1,…}]}
DOWN audio_start {genId:1, clauseId:0, mime:"audio/mpeg", chunks:1, bytes:9120}  <bin 1/0/0>  audio_end {genId:1, clauseId:0, chunks:1, bytes:9120}
DOWN audio_start {genId:1, clauseId:1, …}  <bin 1/1/0>  audio_end {genId:1, clauseId:1, …}
UP   <mic frames, continuously>
UP   played {genId:1, clauseId:0, state:"started"} … played {genId:1, clauseId:1, state:"ended", playedMs:2140}
DOWN state {value:"listening"}
DOWN partial {text:"brake", turnSeq:1}   partial {text:"brake noise and", turnSeq:1}   final {text:"brake noise and", turnSeq:1, source:"stt"}
DOWN partial {text:"brake noise and AC", turnSeq:1}   final {text:"brake noise and AC not cooling.", turnSeq:1, source:"stt"}
DOWN state {value:"processing"}   state {value:"speaking"}   say {genId:2, …}   audio_start / <bin> / audio_end …
```

The caller interrupts:

```
DOWN say {genId:4, clauses:[{clauseId:0,…},{clauseId:1,…}]} …audio…
UP   played {genId:4, clauseId:0, state:"started", playedMs:0}
     (the caller talks; the page stops playback)
UP   barge_in {genId:4, clauseId:0, playedMs:870}
DOWN state {value:"listening"} … partial / final {turnSeq:3} … say {genId:5, …}
```

A booking, typed (default dialogue; `promptId`s of call.js replies are `v1.<step>` or `v1.<status>`):

```
DOWN say {genId:1, promptId:"v1.greet", …}
UP   text {text:"my brakes are squeaking"}   DOWN final {…, turnSeq:1, source:"typed"}  … say {promptId:"v1.car", …}
UP   text {text:"Creta"}                      … say {promptId:"v1.area", …}
UP   text {text:"Koramangala"}                … say {promptId:"v1.choose", …}      (the price and the time)
UP   text {text:"yes"}                        … say {promptId:"v1.booked", …}      (the booking id is in the text)
DOWN state {value:"ended"}   ended {reason:"booked", caseRef:"CF1042"}   close 1000 "booked"
```

Handed to a person:

```
DOWN say {genId:6, promptId:"v1.handoff", …}   state {value:"holding"}   hold {state:"waiting", position:1}
DOWN say {genId:7, promptId:"still_waiting_next", …}      (every ~20 s, over the music)
DOWN hold {state:"connected", position:null}   say {genId:8, promptId:"connected", …} …audio…   state {value:"with_person"}
     <binary both ways: [seq u32][captureMs u32][PCM16]>
DOWN state {value:"listening"}   state {value:"ended"}   ended {reason:"desk_ended", caseRef:null}
```

Nobody at the desk when the agent hands over (default dialogue; no hold at all):

```
UP   text {text:"I want to talk to a person"}
DOWN final {…, turnSeq:1, source:"typed"}   state {value:"processing"}   state {value:"speaking"}
DOWN say {genId:2, promptId:"callback_later+goodbye", clauses:["Our team isn't available right now.",
         "We'll call you back on this number as soon as someone is free.", "Thank you for calling CarFix.", "Goodbye."]}
DOWN audio_start / <bin> / audio_end  (each clause)
DOWN state {value:"ended"}   ended {reason:"callback", caseRef:null}   close 1000 "callback"
     (an emergency: promptId "safety+callback_later+goodbye", the 112 line first)
```

The wait limit reached (20 minutes by default):

```
DOWN state {value:"holding"}   hold {state:"waiting", position:1}
DOWN hold {state:"waiting", position:1}   say {promptId:"still_waiting_next", …} …audio…     (every 20 s)
DOWN hold {state:"callback_offered", position:1}                                          (music off)
     (after the line being heard was reported played)
DOWN state {value:"speaking"}   say {promptId:"callback_later_busy+goodbye", clauses:["Sorry for the long wait.",
         "Our team is still busy.", "We'll call you back on this number as soon as someone is free.", …, "Goodbye."]} …audio…
DOWN state {value:"ended"}   ended {reason:"callback", caseRef:null}   close 1000 "callback"
```

Nobody free and no number for the caller (no `phone` in the session, and the signed-in customer has none):

```
DOWN state {value:"processing"}   state {value:"speaking"}
DOWN say {promptId:"no_desk_sorry+goodbye", clauses:["I'm sorry nobody can take your call right now.",
         "Please call us again later.", "Thank you for calling CarFix.", "Goodbye."]} …audio…
DOWN state {value:"ended"}   ended {reason:"no_desk", caseRef:null}   close 1000 "no_desk"
     (the desk's ticket is "missed")
```

---

## 6. Not in version 1

- Reconnecting a socket with the same token. A dropped call is picked up by a new session instead (section 7).
- Server-side voice-activity detection on the raw frames: the server learns that the caller is speaking from speech to text.
- `caption` (the `native-audio` lane sends its captions as `say`, section 3.13).
- Streaming text to speech: a clause's audio arrives whole. `audio_start` already gives the `mime` before the chunks, so a streaming format (such as `audio/pcm;rate=24000`) can be added later without changing the message shapes.
- Checking the `Origin` header.

---

## 7. Edge cases: interruptions, long descriptions, dropped calls, two devices

These follow the owner's decisions in `docs/edge-cases-plan.md` (rows 20 to 23). Code: `server/voice/session.js` and `server/voice/call-conductor.js`.

### 7.1 Interruptions

See 3.5. After `barge_in`, nothing more of that generation is sent or played, and the next reply answers the new turn only. The cut-off prompt's kind reaches call.js (`noteInterrupted`), and the desk sees a `call.interrupted { promptKind }` event.

### 7.2 A long description

- **No cap on the caller.** Speech-to-text pieces keep merging into one turn while the caller keeps talking (each `partial` keeps the turn open); the turn is handed on when they stop.
- After **40 s** of one turn (`CARFIX_LONG_TURN_MS`, 5,000 to 600,000), the agent says "Okay, I'm listening." (`say` with `promptId: "listening_long"`) **once**, at the caller's next pause, never while they are talking, and their turn goes on. A client may duck or stop it if the caller talks over it, as for any line.
- The text handed to the dialogue is trimmed only past **1,500 characters**, to its first and last parts joined by " … ". The caller's own `final` still shows every word.
- **Sarvam's limits** (realtime speech to text, checked 13 Dec 2026, <https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/realtime-streaming>): no maximum utterance or session length is stated. The socket closes after 60 s with no audio (`1008 inactivity_timeout`), and one `audio_input` frame over 500 ms is refused (`chunk_too_large`, not fatal; we send 100 ms batches). The only listening cap is our own per-call budget (`MAX_LISTEN_SEC_PER_CALL`, 3.7); when it is reached mid-turn, what was heard so far is handed on as the turn.

### 7.3 The caller's line drops

- A signed-in caller (not an anonymous `anon-…` one) whose socket drops while talking with the agent (not while holding or with a person): the server **keeps the call for 2 minutes**. The agent stops speaking; nothing is lost from the call so far.
- If the **same customer** opens a new socket (a **new session token**, same customer) within that time, the new socket takes over the same call. After `ready` and `lane` it gets

  ```json
  { "type": "resumed", "from": "connection_lost" }
  ```

  and the agent says "We got cut off. You were telling me about brake repair for your Creta. Shall we continue?" (`promptId` `resume_job_car`, `resume_job` or `resume_plain`, by what is known). A short "yes" hears the question they were on again (the step is restored); a short "no" ends the call (`ended { reason: "abandoned" }`); anything else is answered as an ordinary turn.
- After 2 minutes without a new socket the call ends as `abandoned`, and its slot holds are released.
- Slot holds are released whenever a call ends, for any reason.

### 7.4 Our side drops (a restart or deploy)

- **Before going down** the server ends every live call with `state ended`, `ended { reason: "server_restart" }` and close `1001 server_restart`, and saves each call as it is (still in progress; the desk's history shows `droppedBy: "server"`). A crash skips this step; the call was already saved after every reply.
- **The client** shows "The call dropped on our side. Tap to call again." (`voice-client.js`: `ended { reason: "server_restart" }`, error `server_restart`, `retry: true`).
- **After the restart** the old call is gone from memory. A new inbound call from the same signed-in customer within **10 minutes** of the saved call's last change, if it was still in progress, starts with the same "We got cut off …" line (`resumed { from: "server_restart" }`): its problem, car and area are restored from the saved call (`bookings.savedCall`), and the old saved call is marked `abandoned` with `resumedAs` set to the new call. With the problem, car and area all known, a "yes" goes straight to the price and time.
- Best practice we follow: never keep a caller's state only in the socket (it is saved after every reply), end calls cleanly with a reason the client can show, and pick up where we were rather than start again.

### 7.5 One live call per customer

A new call from a signed-in customer who already has a live call ends the older socket with `state ended`, `ended { reason: "replaced" }` and close `4409 replaced`; the older device shows "You called from another device." If the older call was with the agent, the newer socket takes it over (`resumed { from: "other_device" }` and the "We got cut off" line); otherwise the newer call starts afresh. Anonymous callers are never matched to each other.
