# The Gemini lane: Gemini talks, our code decides

`CARFIX_VOICE_ENGINE=gemini` puts customer calls on the voice socket through Gemini Live (`gemini-4-live`). Gemini hears the caller and speaks back. Our code makes every decision: prices, times, bookings, the city check, handoffs and the end of the call all come from tools backed by `rules.js`, `bookings.js` and `pricing.js`. Today's cascade (Sarvam STT, then rules or Claude, then fixed sentences, then Sarvam TTS, through `call-conductor.js` and `call.js`) is the backup, and it keeps the same call.

The default is unchanged: without the setting, every call uses the cascade.

## How a call goes

1. The client says `hello` with `out` listing `audio/pcm;rate=16000` (the updated `public/voice-client.js` does this). The session opens no Sarvam ears and passes microphone frames to the conductor.
2. `hybrid-conductor.js` starts a call.js call (`call.startCall`, the same record the cascade makes) and opens one Gemini Live session (`gemini-lane.js`). The system instruction and tools come from `lane-tools.js`.
3. When Gemini is ready, the caller gets `lane native-audio` and Gemini says the greeting (the cascade's own `greet` line, in the caller's language).
4. The caller's audio goes up to Gemini. Gemini's reply comes back as 24 kHz PCM, gets resampled to 16 kHz, and goes down the socket as a stream (`[seq][genId][PCM16]`). The client plays it on a queue-based player (the desk live-line player, with no dropping). Gemini's transcripts become `partial`/`final` for the caller and `say` captions (`lane: "native-audio"`) for the agent.
5. When Gemini hears the caller talk over it (`interrupted`), the client gets `clear` and drops the queued audio at once.
6. Gemini calls the tools. The tools write call.js's own fields: `problemText`, `job`/`jobs`, `car`, `area`, `offer`, `offered`, `booking`, `bookingsMade`, `status`, `step` and the handoff fields. After every turn and tool, the call is saved (`bookings.saveCall`) and the caller's screen gets `call.view`, so the desk, the customer app, Supabase sync and the history see it as they would a cascade call. The transcript has both sides.
7. `end_call` comes first, then Gemini says goodbye. The call ends at the end of that turn (or after 8 s) as `booked` (with the booking id), `not_served`, `quoted` or `abandoned`.

Contract: `contracts/voice-socket.md` section 3.13.

## Tools (`server/voice/lane-tools.js`)

| Tool | Backed by | Returns |
| :--- | :--- | :--- |
| `identify_problem(description, job_code?, caller_language?)` | `rules.ruleUnderstand` / `detectJobs`; Gemini's `job_code` only if it is in our catalogue and the rules found nothing | jobs (added, not replaced, max 3), `needs_inspection`; `emergency`, `wants_person`, `complaint` or `complex`, each with "call transfer_to_desk now" |
| `identify_car(said)` | `rules.detectCar`, `detectCarSize`, `detectYear` | car and segment; after 3 misses the car is `Unclear` and quotes use the range across all sizes (call.js's `carUnclear` rule) |
| `check_area(said, city?)` | `rules.detectArea`, `detectCity`, `pricing.isServed` | served or not. A city we don't serve is told "Bengaluru only" and saved to the not-serviceable list. An unknown area with no city counts as Bengaluru (as call.js does) |
| `get_quote()` | `bookings.estimate` (range for an unclear car) | `₹low`, `₹high`, or the visit fee for inspection jobs |
| `find_slots(day?, part?)` | `bookings.nextFreeSlots` + `holdSlot` (3 minutes) | up to 3 slots with full labels in the caller's language ("today, Tuesday, 1 December, 1 to 3 pm") |
| `book_visit(slot_id)` | `bookings.createBooking`, the same input call.js's `book()` gives | booking id, mechanic first name, full slot label |
| `transfer_to_desk(reason, note?)` | call.js's handoff fields; then the cascade's handoff flow | Gemini is cut off at once (it gets no answer) |
| `end_call()` | | "say one short goodbye" |

Every result carries `say_language` and a short `action`. The caller's language is `en`, `hi` or `ta`. It comes from the tool argument `caller_language` and from the caller's words: Tamil script, Devanagari, or two or more Tanglish words count as that language.

## Into the cascade (fallbacks)

Every switch is a call event `call.lane {lane: 'cascade', reason, from, detail}` and a `lane` message with the reason.

| When | Reason | What the caller hears next |
| :--- | :--- | :--- |
| The client can't play the stream, or the call is in Kannada or Telugu, or it's a reminder call, or there's no `GEMINI_API_KEY` | `client_no_stream`, `language_not_on_lane`, `reminder_call`, `no_gemini_key` | The plain cascade from the start |
| call.js's daily limits say no paid voice | the limit's reason | The cascade in the browser's voice |
| Gemini isn't ready within 6 s, or refuses setup | `gemini_connect_timeout`, `gemini_setup_refused`, … | The cascade's greeting |
| Gemini errors or closes mid-call (no resumption handle, or resuming failed) | `gemini_closed`, `gemini_resume_failed` | The question for the first thing still missing (problem, car, area); or the price and time again with "Shall I book it?" when they were found; or "Is there anything else?" after a booking. call.js is set to that step, so nothing known is asked again |
| `transfer_to_desk` | `transfer` | The cascade's handoff line (plus the safety line for an emergency), then hold music, waiting lines, the 20-minute callback rule, "You're connected" and the live line to a person, as today. With no desk online: the callback statement |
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
| `CARFIX_GEMINI_PREFIX_MS` | `300` | Audio kept before the detected start of speech |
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

- **Only one caller turn per clip was checked live.** A full booking, a transfer and a mid-call fallback are tested only with a fake Gemini (`test/gemini-voice.test.js`), not live.
- **Spend cap.** call.js's per-call listening cap (`MAX_LISTEN_SEC`) applies to Sarvam only. On this lane the open microphone streams to Gemini for the whole call. Only call.js's daily call limits bound it.
- **Echo.** The lane relies on the browser's echo cancellation and Gemini's VAD. The client's own barge-in detector is off on this lane, and the server's echo guard (`echoReason`) only works on Sarvam finals. Laptop speakers without headphones may make Gemini interrupt itself. This is untested on real devices.
- **Gemini isn't forced to wait for a yes before booking.** `book_visit` relies on the instruction ("only after the caller says yes"). The tool doesn't check it.
- **One booking per call.** call.js offers a second car's booking on the same call; `book_visit` refuses a second one.
- **Emergency safety line** comes from the cascade after the transfer (Sarvam TTS, about 1 s or more later), not from Gemini.
- **Silence:** after 9, 20 and 35 s of no caller words, Gemini gets a text nudge ("ask if they're still there"; the third time, a goodbye). This is ignored within 6 s of the agent's last audio. There are no `played` reports on this lane, so the count isn't tied to the end of playback. It's untested live.
- **Timings:** `/api/voice/timing` and `call.timing` don't cover lane turns.
- **Voices:** one voice per call, picked from the language at the start. A caller who switches language keeps it (Gemini still speaks the new language). On `gemini-3.1-flash-live-preview` the `en-in-*` voice was refused (`1007 No matching speaker voice found for name: en-in-csagent-2 and language: en-IN`) and the default voice was used. `gemini-4-live` took all three.
- **Resampling** 24 to 16 kHz is linear with no low-pass filter (fine for speech, not hi-fi).
- **Before Gemini is ready** (1.0 to 2.0 s after `hello` in the check), the caller hears nothing. The cascade's greeting is cached TTS and starts sooner.
- **The customer app** (`public/app.js`) is unchanged. Captions work through `say`. It hasn't been tried in a browser.
- **Session resumption** (a `goAway` at about 10 minutes) is tested against a fake server only.
