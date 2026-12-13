# The Gemini lane: Gemini talks, our code decides

`CARFIX_VOICE_ENGINE=gemini` puts customer calls on the voice socket through Gemini Live (`gemini-4-live`). Gemini hears the caller and speaks back. Our code makes every decision: prices, times, bookings, the city check, handoffs and the end of the call all come from tools backed by `rules.js`, `bookings.js` and `pricing.js`. Today's cascade (Sarvam STT, then rules or Claude, then fixed sentences, then Sarvam TTS, through `call-conductor.js` and `call.js`) is the backup, and it keeps the same call.

The default is unchanged: without the setting, every call uses the cascade.

## How a call goes

1. The client says `hello` with `out` listing `audio/pcm;rate=16000` (the updated `public/voice-client.js` does this). The session opens no Sarvam ears and passes microphone frames to the conductor.
2. `hybrid-conductor.js` opens one Gemini Live session (`gemini-lane.js`) as soon as the conductor is made, then starts a call.js call (`call.startCall`, the same record the cascade makes). The system instruction and tools come from `lane-tools.js`.
3. When Gemini is ready, the caller gets `lane native-audio` and Gemini says the greeting (the cascade's own `greet` line, in the caller's language). If Gemini isn't ready 600 ms after `hello`, the same greeting plays through the cascade's say/TTS path (`promptId v1.greet`, lane `template`, cached), and when Gemini is ready it gets a note that asks for no reply (`turnComplete: false`): the greeting was said, don't greet again, wait for the caller.
4. The caller's audio goes up to Gemini. Gemini's reply comes back as 24 kHz PCM, gets resampled to 16 kHz, and goes down the socket as a stream (`[seq][genId][PCM16]`). The client plays it on a queue-based player (the desk live-line player, with no dropping). Gemini's transcripts become `partial`/`final` for the caller and `say` captions (`lane: "native-audio"`) for the agent.
5. When Gemini hears the caller talk over it (`interrupted`), the client gets `clear` and drops the queued audio at once.
6. Gemini calls the tools. The tools write call.js's own fields: `problemText`, `job`/`jobs`, `car`, `area`, `offer`, `offered`, `booking`, `bookingsMade`, `status`, `step` and the handoff fields. After every turn and tool, the call is saved (`bookings.saveCall`) and the caller's screen gets `call.view`, so the desk, the customer app, Supabase sync and the history see it as they would a cascade call. The transcript has both sides.
7. `end_call` comes first, then Gemini says goodbye. The call ends at the end of that turn (or after 8 s) as `booked` (with the booking id), `not_served`, `quoted` or `abandoned`.

Contract: `contracts/voice-socket.md` section 3.13.

## Tools (`server/voice/lane-tools.js`)

| Tool | Backed by | Returns |
| :--- | :--- | :--- |
| `identify_problem(description, job_code?, caller_language?)` | `rules.ruleUnderstand` / `detectJobs`; Gemini's `job_code` only if it is in our catalogue and the rules found nothing | jobs (added, not replaced, max 3; after a booking the next problem starts a new list), `needs_inspection`; `wants_person`, `complaint` or `complex`, each with "call transfer_to_desk now". `emergency` comes with `safety_line` (prompts.js `safety` in the caller's language) and "say exactly this now, then transfer_to_desk with reason emergency" |
| `identify_car(said)` | `rules.detectCar`, `detectCarSize`, `detectYear` | car and segment; after 3 misses the car is `Unclear` and quotes use the range across all sizes (call.js's `carUnclear` rule) |
| `check_area(said, city?)` | `rules.detectArea`, `detectCity`, `pricing.isServed` | served or not. A city we don't serve is told "Bengaluru only" and saved to the not-serviceable list. An unknown area with no city counts as Bengaluru (as call.js does) |
| `get_quote()` | `bookings.estimate` (range for an unclear car) | `₹low`, `₹high`, or the visit fee for inspection jobs |
| `find_slots(day?, part?)` | `bookings.nextFreeSlots` + `holdSlot` (3 minutes) | up to 3 slots with full labels in the caller's language ("today, Tuesday, 1 December, 1 to 3 pm") |
| `book_visit(slot_id)` | `bookings.createBooking`, the same input call.js's `book()` gives | booking id, mechanic first name, full slot label. Refused (`no_yes_heard`, "ask Shall I book it? first") unless the caller's last turn since `find_slots` is a yes by `rules.ruleUnderstand(…, 'choose').yesNo` (all languages); refused (`caller_said_no`) on a no. Up to 2 bookings per call (call.js `MAX_BOOKINGS`), the second after another car is named; the same car at the same time (this call or the customer's other bookings) is refused (`same_car_same_time`), as call.js `book()` does |
| `transfer_to_desk(reason, note?)` | call.js's handoff fields; then the cascade's handoff flow | Gemini is cut off at once (it gets no answer) |
| `end_call()` | | "say one short goodbye" |

Every result carries `say_language` and a short `action`. The caller's language is `en`, `hi` or `ta`. It comes from the tool argument `caller_language` and from the caller's words: Tamil script, Devanagari, or two or more Tanglish words count as that language.

## Into the cascade (fallbacks)

Every switch is a call event `call.lane {lane: 'cascade', reason, from, detail}` and a `lane` message with the reason.

| When | Reason | What the caller hears next |
| :--- | :--- | :--- |
| The client can't play the stream, or the call is in Kannada or Telugu, or it's a reminder call, or there's no `GEMINI_API_KEY` | `client_no_stream`, `language_not_on_lane`, `reminder_call`, `no_gemini_key` | The plain cascade from the start |
| call.js's daily limits say no paid voice | the limit's reason | The cascade in the browser's voice |
| Gemini isn't ready within 6 s, or refuses setup | `gemini_connect_timeout`, `gemini_setup_refused`, … | The cascade's greeting, or (when the early greeting already played) nothing: the cascade listens for the answer |
| The caller's voiced audio sent to Gemini reaches `call.MAX_LISTEN_SEC` (`MAX_LISTEN_SEC_PER_CALL`, 120 s; 300 s in event mode). Only frames with RMS above 300, or while Gemini is transcribing the caller's words, count, as session.js counts Sarvam | `call_limit` | The question for the first thing still missing, as below |
| Gemini errors or closes mid-call (no resumption handle, or resuming failed) | `gemini_closed`, `gemini_resume_failed` | The question for the first thing still missing (problem, car, area); or the price and time again with "Shall I book it?" when they were found; or "Is there anything else?" after a booking. call.js is set to that step, so nothing known is asked again |
| `transfer_to_desk` | `transfer` | The cascade's handoff line (plus the safety line for an emergency, unless Gemini already said it: then Gemini's audio plays out first, up to 12 s, and the cascade leaves the line out for 20 s), then hold music, waiting lines, the 20-minute callback rule, "You're connected" and the live line to a person, as today. With no desk online: the callback statement |
| The caller's line drops | (parked) | The cascade keeps the call. If they call back within 2 minutes: "We got cut off…" on the cascade |

The cascade adopts the same call.js call: `call-conductor.js` is created with a `call` whose `startCall` returns this call. Its generation ids are shifted past Gemini's.

## Settings

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `CARFIX_VOICE_ENGINE` | `call` | `gemini` turns the lane on |
| `GEMINI_API_KEY` | | Needed; without it every call uses the cascade |
| `GEMINI_LIVE_MODEL` | `gemini-4-live` | **The main `.env` currently sets `gemini-3.1-flash-live-preview` (for the benchmarks): unset it or set `gemini-4-live` before turning the lane on** |
| `CARFIX_GEMINI_START_SENS` | `LOW` | Start-of-speech sensitivity: `LOW` lets less background noise count as speech |
| `CARFIX_GEMINI_END_SENS` | `LOW` | End-of-speech sensitivity |
| `CARFIX_GEMINI_SILENCE_MS` | `500` | Silence that ends the caller's turn (100 to 3000) |
| `CARFIX_GEMINI_PREFIX_MS` | `300` | `prefixPaddingMs`: how long speech must last before its start counts. A shorter burst (a click, the tail of our own voice) is not the caller talking |
| `CARFIX_GEMINI_VOICE_EN`, `_HI`, `_TA` | `en-in-csagent-2`, `hi-in-assistant-2`, `ta-in-assistant-1` | Prebuilt voices (from `GET /v1beta/voices`). `speechConfig.languageCode` is `en-IN`, `hi-IN` or `ta-IN`. A voice the model refuses is retried once with the default voice |

The setup also has input and output transcription, BLOCKING tools, session resumption (a `goAway` or a dropped socket reconnects once with the latest handle) and context window compression (so a call isn't cut at 15 minutes).

## Live check (13 Dec 2026)

`CARFIX_ENV_FILE=…/.env node scripts/try-gemini-lane.js` uses the real voice socket, `server/index.js` in-process with an in-memory database, and `gemini-4-live`. It plays one synthetic caller clip per fresh call. Results are in `bench/gemini-lane-2026-12-13.json`.

| Clip | Greeting first audio (after `hello`) | First reply audio (after end of speech) | Tools (ms after end of speech) | Reply |
| :--- | ---: | ---: | :--- | :--- |
| en1 "My brakes are squeaking when I stop the car" | 1683 | 1459 | identify_problem 1035 → BRK-SVC | "I can help with that. Could you please tell me the brand and model of your car?" |
| ta3 Tanglish "Side mirror udainju pochu Indiranagar la irukken" | 1039 | 1460 | identify_problem 816 → GLASS-DIAG; check_area 817 → Indiranagar | "உங்க காரின் மாடல் என்ன?" (Tamil) |
| qhi "मेरी स्विफ्ट की बैटरी बदलने में कितना खर्चा आएगा" | 1965 | 1804 | identify_problem 993 → BAT-REPL; identify_car 1315 → Maruti Swift | "आपकी गाड़ी बेंगलुरु में कहाँ पर है?" |

Each reply includes a blocking tool round trip. No price was said without `get_quote`: the Hindi caller asked for a price and was asked for the area first. The Tanglish caller was answered in Tamil.

## Not done yet, and risks

Fixed on 13 Dec 2026 (tests: `test/gemini-guards.test.js`):

- **Booking needs the caller's yes.** `book_visit` reads the caller's last turn since `find_slots` (Gemini's input transcription, or a typed turn) with `rules.ruleUnderstand(…, 'choose').yesNo`. No turn or no clear yes: refused, "ask Shall I book it? first". A no: refused. "The first one" or "4 pm is fine" isn't a yes by itself; Gemini has to ask.
- **Spend cap.** The caller's voiced audio streamed to Gemini (RMS above 300 on PCM16, or while Gemini is transcribing their words) counts toward `call.MAX_LISTEN_SEC`, and is added to the call's `listenedSec`. At the cap the cascade takes the call (`call_limit`) and asks for the first thing still missing.
- **Emergency safety line.** `identify_problem` gives Gemini the exact safety line (prompts.js `safety`, in the caller's language) to say at once, then `transfer_to_desk`. Gemini's audio isn't cut: the switch waits until it has played (from the bytes sent, plus 300 ms, at most 12 s). If Gemini's output transcription has 60% or more of the line's words, the cascade's handoff says (handoff line, callback statement) leave the safety line out for 20 s. If Gemini didn't say it, the cascade says it as before.
- **Silence at the start.** The Gemini session opens when the conductor is made. Not ready 600 ms after `hello`: the fixed greeting plays through TTS and Gemini is told not to greet again. Not ready at all: the cascade listens without greeting twice.
- **Echo.** A caller turn of 2 or more words, 60% or more of them in the agent's output transcription of the last 15 s, is ignored: no `final`, not in the transcript, not given to `book_visit`'s yes check, and tool calls it set off get `{ ok: false, error: 'echo' }` instead of running. Each is logged and sent as the call event `lane.echo_ignored`. Activity detection was checked: start-of-speech sensitivity `LOW` and `prefixPaddingMs` 300 (a burst shorter than 300 ms doesn't start a turn).
- **Second booking per call.** Up to 2 (call.js `MAX_BOOKINGS`); after a booking, another car (`identify_car`) and its problem make a new booking. The same car at the same time is refused.

Still open:

- **Only one caller turn per clip was checked live.** A full booking, a transfer, a mid-call fallback and every guard above are tested only with a fake Gemini, not live. In particular: the `turnComplete: false` greeting note, and whether Gemini says the safety line word for word, need a live check.
- **Echo, partly.** The echo check acts on Gemini's transcription, which comes after Gemini has already reacted: an echo can still make Gemini interrupt itself (`interrupted`, the queued reply is dropped) or answer the echo with words. Only tool calls and the record are protected. The `partial` captions of an echo are still shown. Untested on real laptop speakers.
- **Spend after `call_limit`.** The cascade that takes over opens Sarvam ears, and session.js counts its own listening from zero for that socket, so a call can use the cap on Gemini and then the cap again on Sarvam. Closing that needs session.js to start from the call's `listenedSec`.
- **Early greeting.** Caller audio before Gemini is ready isn't kept: words said in that window (normally under 1.5 s, while the greeting still plays) are lost. If the caller talks over the TTS greeting after Gemini is ready, Gemini's reply (a newer generation) replaces it.
- **Silence:** after 9, 20 and 35 s of no caller words, Gemini gets a text nudge ("ask if they're still there"; the third time, a goodbye). This is ignored within 6 s of the agent's last audio. There are no `played` reports on this lane, so the count isn't tied to the end of playback. It's untested live.
- **Timings:** `/api/voice/timing` and `call.timing` don't cover lane turns.
- **Voices:** one voice per call, picked from the language at the start. A caller who switches language keeps it (Gemini still speaks the new language). On `gemini-3.1-flash-live-preview` the `en-in-*` voice was refused (`1007 No matching speaker voice found for name: en-in-csagent-2 and language: en-IN`) and the default voice was used. `gemini-4-live` took all three.
- **Resampling** 24 to 16 kHz is linear with no low-pass filter (fine for speech, not hi-fi).
- **The customer app** (`public/app.js`) is unchanged. Captions work through `say`. It hasn't been tried in a browser.
- **Session resumption** (a `goAway` at about 10 minutes) is tested against a fake server only.
