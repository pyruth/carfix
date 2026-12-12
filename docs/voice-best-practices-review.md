# Voice agent: Google's best practices compared with CarFix

Written 13 Dec 2026 on branch `voice-v2`. Research only; no code was changed. This answers
the questions on rows 20, 21 and 22 of `docs/edge-cases-plan.md`.

Sources were read on 13 Dec 2026. The old `ai.google.dev/gemini-api/docs/live*` links now
redirect to `aistudio.google.com/docs/live-api/...`, and `cloud.google.com/...` doc links
redirect to `docs.cloud.google.com/...`; the pages they land on are cited. Quotes came through
a fetch tool that summarises pages. The ones the answers depend on were checked a second time
(the Sarvam FAQ and Gemini's VAD and interruption text). Check any quote on the live page
before reusing it word for word.

## The three answers

### 1. Is the 40-second cap a Sarvam limit?

No. CarFix uses Sarvam's realtime socket (`server/voice/ears-sarvam.js:10`). Sarvam's FAQ says
that socket offers "Continuous streaming with chunked audio, no duration limit". The
30-second limit is only for the REST endpoint ("Maximum duration: 30 seconds per request"),
and batch allows 2 hours per file
([Sarvam STT FAQ](https://docs.sarvam.ai/api/speech-to-text/faq.md)). The only realtime limits
are closing after 60 s without audio and a concurrency limit per plan.

The 40 s cap and the "last 400 characters" cut are our own choices. These limits already
exist in CarFix:
- `call.js` keeps at most 400 characters of the problem (`server/call.js:1158`).
- The turn merger hands a turn on after 8 s of talking with no new transcript piece
  (`server/voice/turn.js:32`).
- Each call may use Sarvam listening for at most 120 s, or 300 s in event mode
  (`server/config.js:74`). This counts every microphone frame, including silence and the
  time the agent is speaking (`server/voice/session.js:610-617`).

The last one is a bigger risk than a long description. A normal three-minute call can run
out of server listening in the middle and drop to the browser's own recognition.

Google doesn't cut people off either:
- Gemini Live has no limit per turn, only per session: 15 minutes of audio without
  compression ([session management](https://aistudio.google.com/docs/live-api/session-management)).
- Dialogflow CX allows up to 120 s of audio input per turn
  ([Dialogflow quotas](https://docs.cloud.google.com/dialogflow/quotas)).

**Better than a 40 s cap:**
- Let the caller finish.
- Start understanding the description while they speak, piece by piece, so the reply is
  ready when they stop.
- Send Claude the whole description, up to about 2,000 characters. The cost is small, and
  cutting it loses the detail the caller took 40 s to give.
- Keep a soft safety limit for runaway audio (a TV, a crowd): at about 60 s, and only at a
  pause, never mid-word, say "Got it" and go on.

### 2. What happens when the call cuts off on our end, and what is best practice?

**What happens today:**
- **Any socket close ends the call immediately.** `session.js` ends the call on close
  (`server/voice/session.js:418-421` → `endCall`, `:1189-1218`):
  - the desk ticket is abandoned;
  - the session token is marked used, so it can't reconnect (`4410`, `contracts/voice-socket.md:63`);
  - `call.js` marks the call `abandoned` (`server/call.js:1490-1500`).
- **A dead connection takes a while to notice:** 15 to 30 s on the server (ping every
  15 s, `session.js:83`) and 20 s on the browser (`public/voice-client.js:38`).
- **Speech-to-text gets one reconnect with no replay.** If Sarvam drops, `ears-sarvam.js`
  reconnects once and doesn't resend the audio, so words in flight are lost
  (`ears-sarvam.js:43-46, 314-319`).
- **A server restart looks like a hang-up.** On a deploy or a Render sleep, the server
  closes sockets with 1001 (`session.js:201`). The close handler counts 1001 as a hang-up,
  not a lost connection (`session.js:419`), so the call is recorded as the caller hanging up.
- **Live call state is lost on a restart.** Calls live in memory in `call.js`. Only what
  `bookings.saveCall` saved after the last reply survives.

**Best practice:** Google's Live API treats a dropped connection as normal and
expects the client to resume
([session management](https://aistudio.google.com/docs/live-api/session-management),
[Vertex session guide](https://docs.cloud.google.com/gemini/platform/models/live-api/start-manage-session)):
- **Resumption handles:** the server keeps sending a new handle, and the client stores it.
  On reconnect the client passes the last handle back and the conversation continues. Handles
  last 2 h on AI Studio and 24 h on Vertex.
- **GoAway:** before a planned disconnect, the server sends `GoAway` with the time left, and
  the client reconnects before it runs out.
- **Replay (Vertex's "transparent" mode):** the server says which client message it
  consumed last, and the client resends anything after it.
- **Dialogflow** keeps a session alive for 30 minutes after the last request
  ([quotas](https://docs.cloud.google.com/dialogflow/quotas)).

**What CarFix should do, in three layers:**
1. **Hold, don't end.** On a lost connection, suspend the call for about 60 s instead of
   abandoning it.
   - The browser reconnects by itself with backoff, using a one-time resume token that the
     server rotates on every turn (like Gemini's handle).
   - The agent says "Sorry, the line dropped. You were telling me about…" and asks the last
     question again.
   - The desk ticket keeps its place during the grace period.
2. **Warn before planned restarts.** On SIGTERM (`server/index.js:934-940`), send each live
   call a "reconnect" message with a resume token, then close with a code the client treats
   as "reconnect", not as a hang-up.
3. **Row 22's plan as the last resort.** After the grace period, the saved call allows "We
   got cut off… shall we continue?" when the same customer calls again within 10 minutes.

**For Sarvam drops:** keep the last 2 to 3 s of audio since the last final transcript and
resend it on reconnect. Google's endless-streaming tutorial stitches streams this way
([endless streaming](https://docs.cloud.google.com/speech-to-text/docs/endless-streaming-tutorial)).

### 3. How do we reach 800 ms, and is the benchmark measuring the right thing?

**Where the time goes now:**
- **Deployed rules turns (simple turns):** about 2.0 s, mostly end-of-speech detection
  (endpoint, the time from the caller stopping until the turn is handed to the agent), about
  1.5 s. In the Render run, the hold after one-word answers was the largest single waste:
  - "Creta" held 1,573 ms;
  - "Koramangala" held 1,402 ms;
  - "Indiranagar" held 1,405 ms.

  Each is a single word that isn't a yes or no, so `turn.js` gives it the long hold
  (`server/voice/turn.js:108`).
- **Speech-to-text after silence:** another 0.9 to 1.1 s. This includes the 500 ms of
  silence we ask Sarvam to wait for (`ears-sarvam.js:70`) and Sarvam's `balanced` stream type
  (`:68`).

**How to get there:** 800 ms is realistic for rules turns (yes/no, car, area, time) and
for the "Okay, one moment." on Claude turns. It isn't realistic for Claude's actual answer,
which will stay around 2 s even after the changes below. For scale, Gemini Live's own default
end-of-speech wait is "approximately 800ms" before it even starts answering, and Google
recommends 500 to 800 ms ([Live API capabilities](https://aistudio.google.com/docs/live-api/capabilities)).
To reach 800 ms on simple turns we have to:
- remove the long hold whenever the answer is a word we expected (a known car, area or time);
- finish the transcript sooner after a short answer;
- have the reply's audio ready before the turn ends (cached or made ahead);
- run closer to Sarvam and to the callers.

The ranked list below gives the steps.

**Is the benchmark measuring the right thing?** It measures the right interval, from the
caller stopping to the reply, over the real socket. Five things are wrong with it:
1. **The filler hides the answer.** Since the "Okay, one moment." commit (`0e48588`, after
   every saved run), the first `say` on a Claude turn is that filler. The bench takes the
   first new `say` (`scripts/bench-voice.js:763-765`), so "total" for Claude turns now
   measures the filler. Report two numbers: *first sound* (filler included) and *first
   answer* (the first `say` whose `promptId` isn't `v1.thinking_ack`).
2. **"First audio" is when the first byte arrives, not when sound starts.** The browser
   decodes a whole MP3 clause before playing it (`public/voice-client.js:910`), so
   `playable` is the honest number. The target should be measured on it, or on the client's
   `played started`.
3. **Too few turns for a p95.** Each saved run has one run with 1 to 7 turns per group.
   With that few turns, "p95" is just the slowest turn. Use 30 or more turns per kind and
   report p50 and p90.
4. **Clean voices.** All clips are text-to-speech, and "stopped" is found at −40 dBFS
   (`bench-voice.js:42`). Real voices trail off, pause in the middle and have background
   noise. Record 10 to 20 real clips per language from different people on phones.
5. **Cut-offs aren't counted.** The all-fast run (300 ms Sarvam silence) split "It goes to
   the left. There is no noise." into two turns. Its endpoint was −797 ms and only half the
   words were heard, but the turn still counted as a fast one. Add a *premature end-of-turn
   rate* and a *barge-in stop time*.

The server's own timing (`/api/voice/timing`) also starts at the wrong moment. It starts at
Sarvam's `vad.speech_end` (`session.js:647-649`, `server/voice/timing.js:34`). That event
comes after Sarvam's silence wait and the network, so server totals are short by 0.5 s or
more.

## Practice-by-practice table

Effort: S is under a day, M is a few days, L is a week or more.

| Practice (source) | What CarFix does today | Gap | Recommended change | Effort | Expected effect |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **End-of-speech silence.** Gemini's default is about 800 ms; 500 to 800 ms is recommended; shorter values split utterances ([capabilities](https://aistudio.google.com/docs/live-api/capabilities)). Dialogflow: an end-of-speech sensitivity of 75 to 80; low values add "multi-second endpointing delays" ([advanced speech](https://docs.cloud.google.com/dialogflow/cx/docs/concept/advanced-speech)) | Sarvam `silence_duration_ms` is 500 (`ears-sarvam.js:70, 112`); Sarvam's own default is 1000. `CARFIX_STT_SILENCE_MS` changes it for the whole call (`session.js:1421`) | One value for every step. The 300 ms test split a sentence | Use a short silence (300 to 400 ms) on steps that expect a short answer, and 600 to 800 ms on the problem step. First test whether Sarvam's realtime socket accepts a config change mid-call (the socket has a `config.updated` event, `ears-sarvam.js:18`); if not, use `flush` (next row) | M | −200 to −400 ms on short answers, with no more split sentences |
| **Hybrid or client-side end of speech.** The client VAD sends `audio_stream_end`, which the server treats "as an immediate finalization prompt", with server VAD as the fallback ([capabilities](https://aistudio.google.com/docs/live-api/capabilities)) | Only Sarvam's VAD ends speech. The client's level detector is used only for barge-in (`voice-client.js:134-190`) | No early finalising | When the browser (or the server's own level check) hears about 250 ms of quiet after a short answer, send Sarvam `flush` ("force-finalises", [realtime guide](https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/realtime-streaming/llms.txt)) | M | −200 to −300 ms on short answers |
| **Expected short answers.** Google STT's `SUPERSHORT` endpointing is for "Yes", "No", "five dollars" ([EndpointingSensitivity](https://docs.cloud.google.com/ruby/docs/reference/google-cloud-speech-v2/latest/Google-Cloud-Speech-V2-StreamingRecognitionFeatures-EndpointingSensitivity)). Dialogflow smart endpointing uses a short timeout after a match and a longer one otherwise ([agent settings](https://docs.cloud.google.com/dialogflow/cx/docs/concept/agent)) | `turn.js` gives a 0 to 350 ms hold only to yes/no and numbers. Every other single word gets 1,400 ms (`turn.js:32, 108`) | Car and area names wait 1.4 s. This is the biggest measured waste | Make holds depend on the step: if the step asks for a car, area or time and the piece matches a known one (the keyterms list or `rules.ruleUnderstand`), use a hold of 0 to 150 ms | S | −1.0 to −1.4 s on car, area and time turns |
| **Act on partial transcripts** (Gemini's `interimInputTranscription`, "Low latency transcription updated while the user is speaking", [API reference](https://aistudio.google.com/api-reference/live)) | Partials go to the screen only. `call-conductor` ignores `onPartial` (`call-conductor.js:370`) | Nothing starts before the final transcript | At `vad.speech_end`, run the rules on the latest partial and start the reply and its audio. Keep it if the final matches; drop it if not | M | Hides 300 to 700 ms of text-to-speech on rules turns |
| **Barge-in.** On interruption, generation "is canceled and discarded", and "Only the information already sent to the client is retained". The client should drop its playback buffer at once ([capabilities](https://aistudio.google.com/docs/live-api/capabilities), [best practices](https://aistudio.google.com/docs/live-api/best-practices)) | The browser decides on loudness alone (RMS 0.04 for 200 ms, `voice-client.js:45`), stops playback and sends `barge_in` (`session.js:739-744`). The full reply is still recorded as said (`call.js:215`). A reply being made when the caller speaks again still plays later (`call-conductor.js:291-309`) | A cough or a "hmm" stops the agent. `call.js` never learns what was cut off. Stale replies play | Pass the interrupted clause and `playedMs` to `call.js` and record only what was played. Port row 20 (repeat the price before a "yes"). Drop a reply made for an older turn when the caller has started a new one. Confirm a stop with Sarvam's `vad.speech_start` or a transcript of two or more words before treating it as a real interruption; duck the volume meanwhile, as now | M | Fewer false stops, no agent talking over a new question, and the owner's row 20 rule ("pause and listen, don't continue where you left") |
| **What to say after an interruption** (Gemini: only the played part stays in context, see above) | The agent goes to `listening` (`call-conductor.js:356-358`) and then answers whatever comes next | As above | After an interruption, answer the new words. If they are only "yes" or "okay" and the cut-off clause held a price or a time, say that value again (row 20) | S, after the row above | Correctness, not speed |
| **Partial responses, filler and acknowledgements.** Dialogflow "partial response" sends queued messages before a slow webhook ([fulfillment](https://docs.cloud.google.com/dialogflow/cx/docs/concept/fulfillment)). Gemini's thinking mode "speaks intermediate updates" ([thinking](https://aistudio.google.com/docs/live-api/thinking.md)) | "Okay, one moment." is said and cached on turns that ask Claude (`call-conductor.js:115-123`); the reply continues in the same generation | Fine as it is. Always the same words. Claude's answer isn't streamed | Keep the filler, with two or three variants per language, all cached. Stream Claude's output and speak `follow_up_question` as soon as that field is complete (next row) | S | First sound on Claude turns at about the endpoint time plus 50 ms |
| **Keep replies short, one or two sentences a turn** ([voice agent design](https://docs.cloud.google.com/dialogflow/cx/docs/concept/voice-agent-design), [Live best practices](https://aistudio.google.com/docs/live-api/best-practices)) | Templates are short. Claude returns JSON with `max_tokens: 4000` and no streaming (`server/brain.js:206-214`); the default model is Opus unless `CARFIX_CLAUDE_MODEL` is set (`server/config.js:40`) | Claude takes 1.6 to 2.5 s on Haiku | Use Haiku in production. Trim the JSON schema to the fields each step needs. Set `max_tokens` to about 400. Stream the response. Open the Anthropic connection at call start so the first turn doesn't pay for a new connection | M | Think stage −0.5 to −1.0 s (estimate; measure) |
| **No-input handling.** Default no-speech timeout is 5 s. 1st: repeat the question; 2nd: rephrase; at most 3 ([advanced speech](https://docs.cloud.google.com/dialogflow/cx/docs/concept/advanced-speech), [voice agent design](https://docs.cloud.google.com/dialogflow/cx/docs/concept/voice-agent-design)). "Don't say 'I didn't hear you'"; end after 2 ([conversation design: errors](https://developers.google.com/assistant/conversation-design/errors)) | Silence levels at 5, 12 and 25 s (`session.js:100`). Every level says "I could not hear you. Please say that again." (`server/phrases.js`, `noInput`). Goodbye after 3 (`call.js:41, 1132-1154`). A missing microphone is told apart from silence (`session.js:785-793`) | The reprompt doesn't repeat the question | 1st: ask the last question again (`call.lastQuestion`). 2nd: ask it differently, with an example. Keep the goodbye after 3. Give more time on steps that need thinking (choosing a time) | S | Fewer dropped calls; no speed effect |
| **No-match handling.** 1st: shorter restatement; 2nd: full restatement with examples; a person by the 3rd ([voice agent design](https://docs.cloud.google.com/dialogflow/cx/docs/concept/voice-agent-design)) | A person after 2 misses on one question (`call.js:40, 286-289`). The "again" prompts carry examples (`askAreaAgainIn`) | Matches the guidance | No change | – | – |
| **Long utterances.** Sarvam's realtime socket has no duration limit ([FAQ](https://docs.sarvam.ai/api/speech-to-text/faq.md)). Dialogflow caps a turn at 120 s ([quotas](https://docs.cloud.google.com/dialogflow/quotas)) | 8 s speaking hold (`turn.js:32`); 400-character problem text (`call.js:1158`); per-call listening cap that counts silence and agent speech (`session.js:610-617`, `config.js:74`) | Truncation loses detail. The listening budget can run out mid-call | Drop the 40 s cap idea. Keep about 2,000 characters for Claude. Soft limit at about 60 s, at a pause only. Count only voiced audio against the listening budget, or raise the budget | S | Fewer calls falling back to browser recognition; better understanding of long descriptions |
| **Session limits and resumption.** 15 min per audio session, about 10 min per connection, resumption handles, GoAway, transparent replay ([session management](https://aistudio.google.com/docs/live-api/session-management), [Vertex sessions](https://docs.cloud.google.com/gemini/platform/models/live-api/start-manage-session), [Vertex best practices](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/best-practices)) | One socket per call with no resume (`contracts/voice-socket.md:63, 600`). The call is abandoned on close | No grace period, no resume | See answer 2: a 60 s grace period, rotating resume tokens, a reconnect message before shutdown, and row 22 as the fallback | L | Calls survive Wi-Fi to mobile switches and deploys |
| **Connection drop to speech-to-text.** The endless-streaming tutorial resends unfinalised audio after a restart ([tutorial](https://docs.cloud.google.com/speech-to-text/docs/endless-streaming-tutorial)) | One reconnect, no replay (`ears-sarvam.js:43-46, 314-319`) | Words in flight are lost | Keep a ring buffer of audio since the last final and resend it on reconnect. Allow 2 or 3 reconnects with backoff | S–M | The caller doesn't have to repeat themselves |
| **Heartbeat and idle.** Gemini closes after 120 s with no client messages, and pings don't reset that ([session management](https://aistudio.google.com/docs/live-api/session-management)). Sarvam closes after 60 s without audio; `ping` keeps it open ([FAQ](https://docs.sarvam.ai/api/speech-to-text/faq.md)) | Server ping every 15 s; client ping every 10 s with a 20 s pong timeout (`session.js:83-84`, `voice-client.js:38`). Sarvam ping (`ears-sarvam.js:74`). Microphone-gap check at 3 s (`session.js:101`) | A dead line is noticed in 15 to 30 s | Use the microphone frames as the heartbeat: about 3 s with no frames on a socket that should be streaming means the line is suspect, so start the resume path. Keep pings as they are | S | Drops noticed about 10 to 20 s sooner |
| **Region and network.** The Vertex endpoint "is regional". Client-to-server "generally offers better performance" ([Live API overview](https://aistudio.google.com/docs/live-api), [Vertex sessions](https://docs.cloud.google.com/gemini/platform/models/live-api/start-manage-session)). No region advice for latency | Render free plan, Singapore (`render.yaml`). Endpoint is 1.5 s deployed against 0.85 s locally | About 0.6 s more on every turn, deployed | Measure the round trip from the server to Sarvam and to Anthropic. Try a host in India and a paid instance (the free plan sleeps; `server/index.js:935` notes that Render sends SIGTERM before a sleep) | M | Up to −0.5 s a turn (estimate) |
| **Audio chunks.** 20 to 40 ms, or up to 100 ms; "Don't buffer input audio significantly" ([best practices](https://aistudio.google.com/docs/live-api/best-practices), [Vertex best practices](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/best-practices)). Sarvam: about 100 ms ([FAQ](https://docs.sarvam.ai/api/speech-to-text/faq.md)) | 60 ms browser frames (`voice-client.js:34`); batched to 100 ms for Sarvam, a half batch after 250 ms (`ears-sarvam.js:71-72`) | Fine | No change | – | – |
| **Microphone processing.** Google STT: "All noise reduction processing should be disabled", "Don't use automatic gain control" ([STT best practices](https://docs.cloud.google.com/speech-to-text/docs/best-practices-provide-speech-data)) | Echo cancellation, noise suppression and automatic gain control are all on (`voice-client.js:710`) | These may hurt recognition and make end-of-speech later (noise suppression smears the tails of words) | A/B test with noise suppression and gain control off and echo cancellation on (it is needed for barge-in). Measure word match and endpoint on real recordings | S | Unknown; worth one test |
| **Text-to-speech streaming and caching.** Sarvam's streaming TTS: send `flush` at the end of each utterance, and send short text pieces so an interruption wastes less audio ([Sarvam TTS WebSocket](https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/streaming-api/web-socket.md)) | REST TTS per clause, MP3 at 24 kHz (`server/speech.js:133-150`); a small cache (`speech.js:112`); two clauses made at once (`session.js:96`). Warm-up is off unless `CARFIX_TTS_WARMUP` is set (`session.js:1425`). The browser decodes a whole clause first | 0.3 to 0.7 s per uncached first clause | Turn warm-up on in production. Split templates so the first clause is fixed and cached ("Got it.") and the variable part comes next. While the caller speaks, make the audio for the next likely question. Later, try Sarvam's streaming TTS with PCM output so the browser can start before the clause is complete | S, then M | Voice stage to near 0 on most rules turns |
| **Measuring latency** (no Google page defines it; Google gives no absolute latency numbers; see "Could not verify") | See answer 3 | Measures the filler, not the answer. Too few turns. TTS clips. No cut-off rate | Two numbers (first sound, first answer) measured at playable or `played started`. p50 and p90 over 30 or more turns. Real recordings. Premature end-of-turn rate. Barge-in stop time. Server timing starting at the last voiced frame, not at Sarvam's `speech_end` | S | Makes every other row measurable |
| **Confirming critical values.** "You mean $80?": repeat only the critical value ([voice agent design](https://docs.cloud.google.com/dialogflow/cx/docs/concept/voice-agent-design)) | Implicit confirmation of the car ("Got it, {car}.", `phrases.js`). An explicit "Shall I book it?" after the price and time | Lost when the price is cut off (row 20) | Port row 20. Keep implicit confirmation for car and area, and explicit confirmation for the price, time and booking | S | Fewer wrong bookings |
| **DTMF and typed fallback.** Dialogflow DTMF: finish digit, keypad-only option ([DTMF](https://docs.cloud.google.com/dialogflow/cx/docs/concept/dtmf)) | The socket takes `text` and `dtmf` (`session.js:684-706`). Fallback lanes for the browser's voice and for typing (`contracts/voice-socket.md:324-332`) | Already better than most voice agents | Add tap buttons for yes and no, and for the offered times, on noisy lines or after one no-match | S | Fewer failed confirmations |
| **Custom vocabulary.** Gemini `custom_vocabulary` works best with about 100 terms or fewer; putting terms in the prompt "doesn't have the same effect" ([capabilities](https://aistudio.google.com/docs/live-api/capabilities), [Vertex best practices](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/live-api/best-practices)) | Sarvam `keyterms`, up to 50 car models and areas (`ears-sarvam.js:113-116`) | Fine | Make the list depend on the step if Sarvam allows changing it mid-call | S | Better car and area recognition, which also makes the short holds safe |

## Top 8 changes, ranked

First, fix the benchmark (S): two numbers, playable time, 30 or more turns, real
recordings and a cut-off rate. Without that, none of the changes below can be proven.

1. **Step-aware holds for expected answers** (`turn.js`, S). If the step asks for a car,
   area, time or yes/no and the piece matches a known value, hand it on after 0 to 150 ms.
   - Gain: about 1.0 to 1.4 s on car and area turns. This is the largest measured waste.
   - Trade-off: "Maruti… Swift" said with a pause may be taken as "Maruti". That's fixable,
     because a second piece within a short time can still be joined to the turn.
2. **Cached and pre-made reply audio** (S, then M). Turn warm-up on in production. Put a
   fixed, cached clause first. While the caller speaks, make the audio for the likely next
   prompt.
   - Gain: 0.3 to 0.7 s off the voice stage.
   - Trade-off: some wasted text-to-speech calls, which cost Sarvam credit.
3. **Finish the transcript sooner on short answers** (M). Send Sarvam `flush` when the
   client or server hears a short quiet after a short answer, or use a shorter Sarvam
   silence on those steps.
   - Gain: about 0.2 to 0.4 s.
   - Trade-off: more turns ended too early. Keep 600 to 800 ms on the problem step, as
     Google recommends, and watch the new cut-off rate.
4. **Host closer, on an instance that doesn't sleep** (M). Measure first, then try India.
   - Gain: up to about 0.5 s per turn, deployed.
   - Trade-off: the move costs money and time; data placement for Supabase needs checking.
5. **Act on the partial transcript at `speech_end`** (M). Run the rules and start the
   reply's audio before the final transcript arrives; keep the result if the final agrees.
   - Gain: overlaps the voice stage with the endpoint.
   - Trade-off: more code paths; sometimes a reply is thrown away.
6. **Faster Claude turns** (M). Haiku in production, a smaller schema, `max_tokens` of
   about 400, streaming, and a warm connection. Keep "Okay, one moment." (with variants)
   so the first sound is still under about 1 s.
   - Gain: maybe 0.5 to 1.0 s on the answer.
   - Trade-off: a smaller schema needs re-testing of the extraction.
7. **Interruptions done properly** (M).
   - Tell `call.js` what was actually played.
   - Port row 20.
   - Drop replies made for an older turn.
   - Confirm a stop with Sarvam's `speech_start` or two words before treating it as real,
     and duck the volume meanwhile.

   Gain: robustness, not speed. Trade-off: about 100 to 300 ms more before a stop is
   confirmed (the voice still ducks at once).
8. **Survive drops** (L).
   - A 60 s grace period with rotating resume tokens.
   - A reconnect warning before a restart.
   - Replaying Sarvam audio after a reconnect.
   - Counting only voiced audio against the listening budget.
   - Row 22 as the fallback.

   Gain: fewer lost calls. Trade-off: the largest piece of work, and the voice socket
   contract has to change (version 2).

With 1 to 4 done, a deployed simple turn should go from about 2.0 s to roughly 0.8 to
1.0 s. A deployed "yes" should go from about 1.0 s to about 0.6 to 0.7 s. These are
estimates from the measured stages, not measurements. A Claude turn would play its first
sound at about 0.8 s and its answer at about 2 s.

## Where Google's guidance does not apply

- **Gemini Live is one speech-to-speech model.** Its VAD, `interrupted` flag, context window
  compression, session handles and non-blocking tools are features of that single service.
  CarFix chains Sarvam, the rules, Claude and Sarvam again, so each idea has to be rebuilt
  across those services:
  - Gemini's VAD becomes Sarvam's VAD plus `turn.js`.
  - Gemini's "cancel generation" becomes dropping a reply in `call-conductor.js`.
  - Gemini's resumption handle becomes our own resume token.
- **Context window compression doesn't apply.** Each Claude call is stateless, and the
  call's state lives in `call.js`.
- **Tool scheduling doesn't apply.** Gemini's INTERRUPT, WHEN_IDLE and SILENT tool modes
  have no counterpart, because CarFix has no tools running during speech.
- **Telephony settings apply only if we add phone lines.** These are 8 kHz audio,
  Dialogflow's finish digit and inter-digit timeouts, and the telephony VAD in
  `gemini-4-live`. CarFix is a browser app today.
- **Google's microphone advice may not carry over.** Turning off noise suppression and gain
  control is advice for Google's recognisers. Sarvam publishes no such advice, so it needs a
  test, not a rule.

## Could not verify

- Whether Sarvam's realtime socket accepts a change to `silence_duration_ms` or `keyterms`
  in the middle of a session. The socket reports `config.updated`, but I did not find the
  message that asks for it.
- The exact name of the `flush` message on the realtime socket. The guide says `flush`
  force-finalises; check it against a live connection.
- Where Sarvam and the Anthropic API serve from, and whether Render has an India region. The
  region gain above is an estimate; measure the round trips.
- Any official Google latency figure. No Google page gives an end-to-end latency number or a
  definition of "time to first audio". The only number is "Cuts Time to First Audio by over
  3x compared to Gemini 3.8 Live" ([Gemini 4 Live](https://aistudio.google.com/docs/models/gemini-4-live)).
  Developer forum reports of 4 to 12 s responses are anecdotal and are not used here.
- **Google's pages disagree in places:**
  - Resumption handles last 2 h (AI Studio) or 24 h (Vertex).
  - The Gemini code samples use `silence_duration_ms: 100`, while the prose recommends 500 to
    800 ms.
  - Dialogflow allows up to 3 no-inputs, while the Actions conversation design page says to
    end after 2.
- I didn't open Google's Customer Engagement Suite voice guide or the conversation design
  pages on confirmations and barge-in, and I found no separate public "voice UX" guide
  beyond the pages cited.
- The 1.0 s "yes", 2.0 s simple turn and 4.2 s Claude turn are the measurements from
  tonight. The local and Render runs in `bench/results/` have 1 to 7 turns per group, so
  their p95 values are the worst single turn.
