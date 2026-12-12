# CarFix voice engine: independent review

Reviewer: Fable 5.2, 12 Dec 2026. Repo at b3a96d1. Parts 1 and 2 were written before I opened `src.html`; Part 3 was written after.

How to read the evidence tags:

- **[V]** I checked this myself in the named source (file:line, or `provider-facts.md`, which I treat as verified).
- **[D]** Taken from the digest (ID given) and spot-checked where it carries a finding.
- **[I]** My inference or estimate. Not a fact.
- **[U]** Unverified: not in the provider facts or the sources. Check before relying on it.

Short names: **brief** = `docs/v2/CarFix-Design.md` (D:line) and `CarFix-Project-Idea.md` (PI:line). **HY** = the hybrid voice engine doc (HY:line).

---

## Verdict

The brief's voice sections are a good specification. The hybrid doc is not a plan for a hybrid: it is a cascade-only sketch with no speech-to-speech part, sample code that breaks six of the brief's own rules, and provider claims that fail on Tamil, the demo language. The code that already exists (`server/rules.js`, `server/brain.js`, `server/phrases.js`) is closer to the brief than HY's sample is, so the sprint should extend that code and take from HY only a few ideas.

For a one-day sprint the cascade is what scores. Speech-to-speech should be a guest lane with narrow speaking rights, built last, behind a flag, and only if a spike works tonight.

---

# Part 1. Review of the existing plan

## 1.1 What is sound and should be kept

From the brief:

1. **Rules first, a constrained model only for what rules leave open, output validated against enums** (D:68). The code already does this: `needsClaude` skips the model when rules are sure (call.js:548-555 [V]) and `sanitize` whitelists codes and drops any follow-up that mentions money (brain.js:149, 160-187 [D: C26]).
2. **Templates speak every number, date, total and consequence** (D:70). Already the code's rule: "the AI never writes a number the caller hears" (phrases.js:7-9 [V]).
3. **Partials flag, finals execute** (D:68, D:89). The right split. Keep it exactly.
4. **Every turn carries call ID, sequence number, expected case version and prompt ID, and playback carries a generation ID** (D:70, D:91). This is the whole defence against late replies and stale audio.
5. **A turn is not an audio chunk, and each segment is screened before truncation and before the turn cap** (D:68, D:90).
6. **The degrade ladder.** It exists and is tested: model off falls to rules (brain.js:209-238 [V]); Sarvam off falls to the browser voice, then typing (app.js:587-631 [V]; index.js:213-241 [V]).
7. **Honest framing.** "These are budgets, not measured provider guarantees" (D:116); "No V2 performance, speech accuracy or payment result has been measured" (D:273); simulate and label (D:312).
8. **Voice Lab** (PI:385-389): same recordings through every configuration, and "reject any configuration that allows unauthorized actions". This is the right frame for the speech-to-speech lane.
9. **The 112 text scenarios and the sweep harness** (test/sweep, scripts/sweep.js [D: C48]). They are the cheapest regression gate for a new dialogue core and for a model swap.

From HY:

10. **A transport adapter in front of one runtime** (HY:12, HY:40-47). Keep it as an interface, not as three built adapters.
11. **`playbackGenId`** on audio and on the flush message (HY:219-225).
12. **Per-symptom records with `rawPhrase` and an operation** (ADD / REPLACE_LAST / REMOVE) in a strict schema (HY:304-316). Fix the types (see 1.2, defect 8).
13. **Haiku 5.5 for extraction.** The price is right ($0.10 / $0.50, cache read $0.01) [V: provider-facts]. The speed claim is not verified (see defect 7).
14. **Stage timeouts with a fallback per stage** (HY:23-30). Good shape; most of the named fallbacks are wrong.

From the code, where it is right and HY is wrong:

15. **The per-language voice table** (speech.js:23-29 [V]): Tamil on `bulbul:v3` "ritu", the other four on `bulbul:v4-flash`. HY's single `v4-flash` + "meera" would fail at the first Tamil sentence.
16. **Whole-word matching for Latin keywords, substring for Indic** (rules.js:37-45 [V]). HY's `includes()` is a step back.
17. **A rules "no" always beats the model; danger is rules OR model** (call.js:480-497 [V]).

## 1.2 Defects, ranked

Severity: **S1** breaks a hard rule or the demo. **S2** likely visible failure, or hours wasted. **S3** wrong but cheap or safe to defer.

### S1-1. The hybrid has no speech-to-speech half, and the obvious ways to add one collide with the price rule

Evidence:
- HY contains no speech-to-speech model. The only "native audio" phrase refers to Smart Turn (HY:13, HY:205) [D: H25, confirmed by reading HY end to end].
- The only place speech-to-speech appears is one sentence in PI:385, as a Voice Lab alternative.
- Gemini Live replies in audio only, has no tool-only mode, has proactive audio always on, and calls functions without blocking by default [V: provider-facts]. So text cannot be checked before the caller hears it, the model cannot be made to wait for a fact, and it cannot be told to stay quiet.
- The brief: the voice runtime "cannot commit a price or approve work" (D:33); templates for numbers (D:70); "never invent an exact repair total" (D:60); "do not imply that help has been dispatched" (D:255).

Change: write the lane design down before coding. My choice is in 1.3.

### S1-2. Urgency handling is unsafe in the code and in HY, in different ways

Evidence, code:
- The turn cap runs before screening and before the text is saved: `call.turns += 1; if (call.turns > MAX_TURNS) return handoff(call, 'turn_limit')` (call.js:727-728 [V]). The replay in the digest gives `turn_limit` and "Sorry, I could not understand" for "my car is on fire", with "fire" missing from the transcript and the note [D: C50].
- The live site runs `EVENT_MODE`, which sets the cap to 30 (config.js:62 [V]; render.yaml [V]). So the brief's drill "after 20 repeats, report a fire" (D:289) **passes on the live site without the bug being fixed**. The bug moves to turn 31.
- No "smoke" in any language (rules.js:178-186 [V]).
- I ran `rules.ruleUnderstand` in memory with keys blanked. Results [V]:

| Said | Rules say emergency? | Comment |
|---|---|---|
| "smoke is coming from the bonnet" | no | missed |
| "என் கார்ல புகை வருது" (smoke, Tamil) | no | missed |
| "கார்ல ஃபயர் ஆயிடுச்சு" ("fire" in Tamil script) | no | missed. Sarvam partials are plain transcription and code-mixed output applies to finals only [V: provider-facts], so English loanwords may arrive in Indic script on partials [I] |
| "car la fire aagiduchu" | yes | |
| "engine misfire aaguthu" | no | correct, whole-word match |
| "there is no fire, just a noise" | yes | no negation check |
| "accident aagala, just scratch" | yes | no negation check |

  The model catches smoke when it is on (brain.js:76 prompt [V]), but the demo's last step disables the model (D:320).

Evidence, HY:
- `detectUrgency` is `lower.includes(kw)` over `["fire","smoke","brake fail","accident","refund","human","agent"]` (HY:113, 227-230 [V]). "engine **misfire**" and "back**fire**" trip it. English only. "refund", "human" and "agent" produce `URGENT_DANGER_DETECTED`, while the brief sends refunds to the desk after an identity check (D:64).
- It runs on every 20 ms frame against the partial and transfers at once (HY:185-188 [V]). No flag stops it firing 50 times a second while the keyword stays in the partial [D: H30]. The brief says partials flag and finals execute (D:68).

Change:
1. One screener module that sits outside both lanes and outside the model. Order inside a turn: screen, save to transcript, then caps.
2. Separate outcomes: `emergency`, `wants_human`, `complaint`. Never one bucket.
3. Lists: add smoke, and the transliterated forms of fire, smoke, accident and brake in each script. Keep whole-word matching for Latin. A native speaker should check the hi, kn and te additions.
4. On a partial hit: stop playback, shorten the end-of-turn wait, send the desk a "possible urgent" event. On the final: act. If a negation word sits next to the keyword, ask one confirming question instead of transferring or ignoring.
5. Drill at cap + 1, not at a literal 21, and in rules-only mode.

### S1-3. Barge-in as written cannot meet 150 ms and will interrupt itself

Evidence:
- HY decides on the server, then sends `CLEAR_AUDIO_BUFFER` to the client (HY:190-199, 219-225 [V]). A round trip to the host is added before audio stops. `render.yaml` names no region [V]; where the free service runs is [U].
- HY cuts playback on the **first** voiced 20 ms frame (HY:194-198 [V]) while its comment says "sustained". The brief wants: lower on likely speech, stop on sustained speech, restore on a false alarm, "mm" is only an acknowledgement (D:91, D:102).
- No echo guard. Today's client avoids the problem by not listening during playback at all (app.js:551-569 [V]) and by ignoring the first 700 ms of each recording because "it can hold the echo of our own reply" (voice.js:201-207 [V]). Full duplex removes both protections.
- `interruptPlayback` does not cancel synthesis or the model call (HY:219-225 [V]). Sarvam streaming TTS has **no** server-side cancel: stop playback yourself, or close and reconnect [V: provider-facts].
- The existing detector needs 5 blocks of about 43 ms, so about 215 ms, to call speech (voice.js:214-220, capture-worklet.js:9 [V]).

Change:
1. Decide at the edge. The browser (later the mobile app) detects and stops locally, then tells the server: `barge_in {genId, clauseId, playedMs}`. The server is informed, not asked.
2. Two stages: duck after about 80 to 100 ms of energy above a raised in-playback threshold; stop at about 200 ms sustained or at the first recognised word; restore if neither arrives. These numbers are [I]; tune them with the demo laptop.
3. Generation ID checked at both ends. The server drops late synthesis; the client drops late chunks.
4. Send TTS one clause at a time so a cancelled reply wastes one clause.
5. Use headphones for the demo and keep tap-to-interrupt (app.js:962-966 [D: C38]) as the labelled fallback.
6. Phones cannot run this code, so define the detector as an interface with an edge version now and a server version later.
7. Report the measured stop time. Do not claim 150 ms.

### S1-4. End-of-turn detection is wrong for three of the five languages and wrong in the sample code

Evidence:
- Smart Turn v3.2 supports 23 languages including Hindi and English, **not Tamil, Telugu or Kannada** [V: provider-facts]. The demo call is Tamil-English (D:316).
- It needs Whisper log-mel features and there is no JavaScript reference implementation [V: provider-facts]. Inference is 12.6 ms on a c7a.2xlarge and 94.8 ms on a t3.medium [V: provider-facts]; HY quotes only "~12 ms" (HY:13). The 0.82 threshold and 1,300 ms cap have no source; the reference code commits above 0.5 [V: provider-facts].
- Silero VAD needs exactly 512 samples (32 ms) at 16 kHz and rejects 20 ms frames [V: provider-facts]. HY feeds it 20 ms frames (HY:25, HY:168).
- The sample checks Smart Turn once, at exactly `silenceMs === 220`, evaluates nothing from 240 to 1,280 ms, then force-finalises at 1,300 ms (HY:206-215 [V]). The brief says 700 to 1,300 ms, "extend when needed. Do not talk over a thinking pause" (D:99).
- The `await` inside the per-frame handler has no re-entrancy guard (HY:207 [V]). Frames keep arriving during it; if speech resumes, the stale decision still finalises.
- It finalises on `partialTranscript` (HY:209, 214 [V]). The brief executes only on finals (D:68).
- Sarvam's own endpointing defaults to 1,000 ms of silence [V: provider-facts], which already blows HY's 260 ms line if used untuned.

Change for the sprint:
1. No Smart Turn, no server Silero, no ai-coustics.
2. Treat Sarvam's finals as **segments**. The engine holds and merges segments into a turn, and decides the hold from text: short hold when the active prompt expects a closed answer and the text is one (yes, no, a channel, a number); long hold when the text ends in a connector or filler ("and", "um", "aana", "aur", "mattu", a trailing "-um") or is one or two words under an open prompt; a middle default otherwise.
3. Set Sarvam `silence_duration_ms` lower than the default and measure. The usable minimum is [U].
4. This passes the "pause after 'engine and'" drill (D:287) in all five languages with no model. Smart Turn can be added later for Hindi and English only.

### S1-5. The rules fast path drops intents and gives a wrong answer

Evidence:
- `matchTenantRulebook` returns the template of the first service whose alias appears anywhere in the text (HY:247-260 [V]). For the brief's own example, "Wash available-a? Also mechanic varala" (D:80), it answers the wash question and loses the missed visit, which the brief says to prioritise.
- Any utterance that merely mentions a wash alias short-circuits, so "engine sound varudhu, car wash um venum" loses the symptom.
- HY:14 puts "also / instead" edits on the fast path. The matcher has no such logic [D: H34].
- The wash template says "Inspection-ku ₹200 advance. Booking link anuppalaama?" (HY:124 [V]). The brief: "Never invent a rate or force a consultation" (D:78). The catalogue has WASH as a fixed job at ₹500 to 1,500 [D: C16].
- The 70 / 30 split is an assumption. The brief says "if rules handle 70%… measure the actual mix" (D:235). In the scripted demo both caller turns in the first 40 seconds need extraction, so the share there is 0% rules [I].
- The existing rules are better than HY's matcher but have their own gaps. My in-memory run [V]:

| Said | Rules result | Gap |
|---|---|---|
| The reference utterance (D:47) | problems: ENG-DIAG, TYRE-REPL, SUSP-DIAG | Three issues found without the model. "Evlo aagum?" not recognised as a price question |
| "Wash available-a? Also mechanic varala" | job WASH, addProblem true, complaint **false** | Romanised "mechanic varala" is not in the complaint list (only the Tamil-script form is, rules.js:217-227). The missed visit is dropped |
| "Tyre issue back left. WhatsApp-la anuppunga." | job TYRE-REPL | No concept of position or of channel |
| "Car wash irukka? Evlo?" | job WASH | Price question not seen |

- The rules map "Tyre konjam flat-a irukku" to `TYRE-REPL`. Reading a job name back would turn a symptom into a diagnosis, which the brief forbids (D:55).

Change:
1. The router returns a **set of tasks** per turn, ordered: danger, missed visit or complaint, corrections, questions, the pending booking step. This is what D:74 asks for.
2. "Fast path" means every task in the turn was resolved by rules with nothing left over. Otherwise the model fills only the remainder.
3. Port `rules.js` into the new core. Do not adopt HY's matcher.
4. Add small closed vocabularies as rules: price question (evlo, how much, kitna, eshtu, entha), channel (WhatsApp, SMS, email), wheel position (front / back × left / right in each language), romanised missed-visit phrases.
5. Read back the caller's symptom words, not job names.

### S1-6. HY lets the model write what the caller hears

Evidence:
- The schema requires `spokenReply`, free text, "Max 2 short sentences… No… invented repair prices" (HY:322-326 [V]).
- The current system prompt: "The caller only ever hears your follow_up_question", at most 12 words, never prices, times or garages (brain.js:67, 83 [V]).
- With `spokenReply` the model voices the fee, asks for consent and can say "link sent" before anything is committed. The brief: say "I've requested a link" only while a queued delivery exists (D:137).
- The fee itself is in dispute between brief and code: ₹200 (D:139) against ₹299 (catalogue.json:4, rules.js:447 [D: X1]). A model that speaks the fee can say either.

Change:
1. Delete `spokenReply`. The model may fill exactly two speech slots: one follow-up question, and one short label per symptom for the readback. Both pass the existing sanitiser (no digits, no currency words, length cap, script check) and sit inside a template frame.
2. **Say after commit**: a confirmation template is spoken only after the app API returns success for the matching command, and the response names the prompt to speak (this is what D:217 means by "return a prompt ID and allowed actions").
3. In rules-only mode, read back the caller's own clauses.

### S2-7. The latency figures are unmeasured budgets relabelled as verified

Evidence:
- HY's table (HY:76-85) copies the brief's example budget (D:109-114) and drops the brief's caveat. The title says "Verified December 2026 Stack" (HY:2). A latency figure sits in the cost table's total row (HY:347).
- The repo has no end-to-end voice latency measurement [D: C46]. Known waits today: 1,100 ms of silence (voice.js:160 [V]), then a REST upload, a non-streaming model call when used, and a REST synthesis per sentence. The code's own comment puts a model turn at "about 3 seconds" (call.js:545 [V]).
- "First playable chunk 160 ms" and "< 250 ms TTFA": Sarvam does not publish time to first audio [V: provider-facts].
- "Final STT delta 90 ms": [U].
- "LLM first token 280 ms": Haiku 5.5 thinks by default at effort `medium`, and visible output starts only after thinking ends [V: provider-facts; Claude API reference]. For JSON extraction the reply is usable at the last token, not the first.
- The headline demo turns are model turns, so the 650 ms figure never appears in the demo [I].

Change:
1. Instrument first: the client stamps the last voiced frame and the first played sample for each turn; the server logs per-stage times; the desk shows p50 and p95 per lane. About 30 lines, and it is the "real measurements" the Top 15 round asks for (D:328).
2. Publish targets as targets. My estimate for the sprint path is about 0.9 to 1.3 s on template turns and under 2 s on model turns when the server is near India [I]. Measure before saying any number on stage.
3. Run extraction on Haiku 5.5 with `thinking: {type: "disabled"}` (accepted at effort low to high [V]), a hard deadline of 1.5 to 2 s, no SDK retries, then rules. Today's settings allow 12 s × 2 attempts (config.js:42, brain.js:105 [V]).
4. Synthesize the fixed templates at boot so the fee, greeting and consent lines play from memory.

### S2-8. Provider and failover choices that fail on Tamil or are not what HY says

All "fact" cells are [V: provider-facts] unless marked.

| HY says | Fact | Change |
|---|---|---|
| Failover STT: Gemini Transcribe Live 1 (HY:27) | Locale table has hi, kn, te, en-IN but **not Tamil**; Vertex us / eu only; about ₹0.54/min at ₹85, dearer than Sarvam's ₹0.49 | Drop. Failover is the browser's speech recognition, then typing. Both exist |
| Bulbul v4 Flash for all five languages, voice "meera" (HY:30, 34, 101) | v4-flash has four Tamil personas, all male ads, suspense or narration. "meera" is not a valid speaker on v3 or v4-flash. Sarvam recommends v3 voices for Tamil. v3 is ₹3.00 per 1K characters | Keep the table in speech.js:23-29. The streaming model goes in the URL, so Tamil needs its own socket |
| "Sarvam Realtime STT" as a product, "20 concurrent streams" on PAYG (HY:27, 356) | Same model name as REST (`saaras:v4`) on a WebSocket. No published concurrency cap; the limit is 150 new connections per minute on PAYG. Sockets close after 60 s idle. Audio is base64 in JSON, about 100 ms chunks, 8 or 16 kHz only | Ping to keep warm. Do not reconnect per turn |
| Race Haiku against Gemini 4 Hydrogen at $0.75 / $3.75; fail over on "confidence < 0.70" (HY:29) | $0.75 / $3.75 is the Batch / Flex price; Standard is $1.50 / $7.50; not in asia-south1. The schema has no top-level confidence [D: H13] | Drop the second LLM. Rules are the fallback and are the demo's "disable the model" story |
| `confidence: {minimum: 0, maximum: 1}` (HY:313) | Structured outputs do not enforce numeric bounds [V: Claude API reference] | Keep the code's `high / medium / low` enum (brain.js [D: C24]) |
| Haiku 5.5 as a drop-in | Thinking on by default. `fallbacks: "default"` does nothing for Haiku 5.5 and a fallback list returns a 400 [V: Claude API reference]. Non-default temperature returns a 400 | When switching the model in brain.js:197-207, remove the fallback beta, disable thinking, lower `max_tokens`. A refusal already falls to rules (brain.js:209-212) |
| Phone via "Exotel / Twilio" (HY:3) | Twilio cannot do domestic Indian calls. Exotel AgentStream: 8 kHz default, chunks of 3,200 bytes or more, `clear` removes only unplayed audio. Plivo: about 20 ms chunks, ₹0.38/min, needs Indian KYC | No phone work in the sprint. Name Exotel or Plivo, not Twilio |
| Silero at 20 ms; Smart Turn; ai-coustics "VAD 2.1" | See S1-4. ai-coustics needs a paid licence key | Drop all three for the sprint |

### S2-9. Over-built for one day

Evidence: Redis appears in no document except HY [D: H19 note]; the brief says start with "one Node application" (D:28). `package.json` has one dependency [V]. HY adds Redis, a multi-tenant policy store, three VAD or turn models, two LLM vendors, two STT vendors, two TTS vendors, PSTN, and sizing for 3,000 calls (HY:19-30, 91, 354-361).

Change: an in-process `Map` for cached audio (one already exists, speech.js:112-118 [V]). One `policy.json`. Interfaces where a second provider could plug in, and nothing built behind them. Note that the existing cache also stores caller-specific sentences [D: C30]; cache only template audio (D:84).

### S2-10. No interface between the voice engine and the app

Evidence: HY's diagram ends in a box, "CarFix Application API" (HY:65-69). `caseVersion` is set to 1 and never changes (HY:161, 235 [V]). There is no sequence number or prompt ID [D: H28]. The brief's `POST /calls/{id}/turns` "returns a prompt ID and allowed actions" (D:217), which leaves open who owns the dialogue logic.

Change: see 1.5. This is the first hour of the sprint.

### S2-11. HY has nothing on outbound, silence, identity, privacy or the handoff packet

Evidence: [D: H26], confirmed by reading HY. The outbound reschedule is in the judged voice-flow criterion (D:299) and is demo step 3 (D:318).

Change:
1. Outbound is a second small script in the same core, cascade only, about six templates, every decision read back and committed with the visit version (D:164-173).
2. Silence timers on the server: about 5 s, 12 s, 25 s (D:100-101). Remove the hand-off after three silences (call.js:732 [V]), which the brief forbids.
3. Handoff packet fields as listed in D:269.
4. Add one sentence of automation disclosure to the greeting; it has none today [D: C14] (D:267).

### S3-12. The cost table is wrong in three places and silent on speech-to-speech

- Tamil TTS is `bulbul:v3` at ₹3.00 per 1K characters [V], so 1,100 characters cost ₹3.30, not ₹2.20. A Tamil call is about ₹4.80 on HY's own assumptions [I, arithmetic].
- LLM fallback: 4,000 × $1.50/1M + 450 × $7.50/1M = $0.0094, about ₹0.80 at the Standard price, not "~₹0.15" (HY:349). The digest's ₹0.40 uses HY's Batch price [D: H38].
- "4,000 cached input tokens" assumes every input token is a cache read. The per-turn message is never cached, and at pilot volume the 5-minute cache is often cold [I]. The amounts are paise either way.
- Speech-to-speech is not costed. From the verified per-minute figures ($0.005 in, $0.018 out): a whole 3-minute call with 1.5 minutes of model speech is about $0.042, about ₹3.60, close to the cascade [I, arithmetic]. Whether accumulated context is billed again each turn is [U].

### S3-13. "20 ms frames everywhere" matches no consumer

Silero wants 32 ms, Sarvam about 100 ms, Exotel at least 100 ms at 16 kHz [V: provider-facts]. Change: the contract fixes sample rate, encoding, sequence number and timestamp. Frame length belongs to each adapter.

### S3-14. Brief and code disagree on facts the agent will say

₹200 against ₹299 [D: X1]. Pay in advance against "you pay the garage after the work is done" (phrases.js:65 [D: X2]). `CAR_WASH` against `WASH` [D: X9]. Romanised replies in the brief against native script in code and tests [D: X8]. Never ask the address against a flow that asks area and city (call.js:308-330 [D: X3]). Change: settle these in one policy file before any template is written.

## 1.3 How speech-to-speech should sit beside the cascade

### What the verified constraints rule out

| Idea | Why it fails |
|---|---|
| The speech-to-speech model listens and calls tools; the cascade does all the talking | No tool-only mode, audio-only replies, proactive audio always on. The model would speak into a muted channel and believe the caller heard it, so its picture of the conversation drifts from what was said |
| The model fetches the fee from a tool and reads it out | Function calls do not block by default, so it can answer before the tool returns. There is no text to check before the audio plays. "Read exactly this" is a request, not a guarantee |
| The model speaks everything and an output filter catches prices | Output transcription exists, but its timing against the audio is [U]. Holding audio back to check it gives away the latency advantage |

### The design I would choose: cascade owns the call, speech-to-speech is a guest lane

One dialogue core, two voice lanes, one lane holding the floor at a time.

1. **One brain.** The dialogue core takes text plus context and returns tasks and prompt IDs. It knows nothing about audio. Both lanes feed it and neither bypasses it.
2. **The cascade lane is the default and the only lane allowed in restricted phases**: fee, readback, consent, link, identity, emergencies, and every outbound call.
3. **The speech-to-speech lane may speak in one phase only: open symptom intake.** There the reply is an acknowledgement and at most one follow-up question. That is the same speaking right the model already has today in text form (brain.js:67, 83 [V]; phrases.js:7-9 [V]). The lane gets no new permission, only a new medium.
4. **The lane has no facts and no commit tools.** No price, time or policy in its prompt. Its tools are proposals: `propose_facts` (vehicle, symptoms with raw phrase and operation), `caller_asked` (topic), `intake_complete`. The core validates them with the existing sanitiser.
5. **The screener and the commit gate sit outside both lanes.** The same screener reads the cascade's STT text and the speech-to-speech lane's input transcript. A hit for danger, a price or policy question, or a yes / no to a commitment takes the floor.
6. **Taking the floor means closing the tap.** Stop forwarding the model's audio, flush the client by generation ID, and stop sending it microphone audio or close the session. This is required, because proactive audio cannot be switched off [V].
7. **For the sprint, the handover is one way**: speech-to-speech to cascade, never back. No resumption logic, no re-priming.
8. **A watch on the output transcript**: digits, currency words, clock times and commitment verbs in five languages. A hit cuts the audio, the cascade says the approved line, and the event is counted. "Unauthorized statements per call" becomes a Voice Lab metric (PI:389).
9. **A budget**: a few model turns or about a minute, then the cascade reads back.
10. **Failure handling**: a socket error, a GoAway, or no first audio within a deadline hands the call to the cascade with the transcript so far, and the desk shows the lane change.
11. **Model**: prefer `gemini-3.8-live` (GA, Vertex, asia-south1) over `gemini-4-live` (preview since 2 Dec, Gemini API only) [V]. Do not use `gemini-live-2.5-flash-native-audio`: it retires on 13 Dec 2026, the sprint day [V]. Tamil quality is unpublished [V], so test it tonight.
12. **Turn-taking inside the lane**: let Gemini's own VAD run (it cancels generation on barge-in [V]). The client still stops local playback itself.

Weak points, stated plainly:
- Two voices in one call (Gemini, then Sarvam). Whether a Google TTS voice matches a Gemini Live voice closely enough to hide the join is [U]. For the demo, show the join: badge each transcript line with its lane.
- The reference utterance asks "Evlo aagum?" in the caller's first turn, so the cascade takes the floor at once. The speech-to-speech lane adds nothing to the scripted demo [I]. It earns its place on vague symptoms ("it jerks only after rain", D:82).
- A model that speaks can still say a wrong thing once before the watch cuts it. The design limits the harm (no facts, no commits, one phase). It does not remove it.

### The strongest alternative: speech-to-speech first, with tool-gated facts

The model speaks the whole call. Tools hold every fact and every commit. When a number is needed, the tool result is scheduled silent and the engine plays the template.

- For: the best conversational feel, the lowest latency (Google's figure is 0.39 s to first audio [V]), built-in barge-in, and much less code than a cascade.
- Against: it cannot enforce the brief's rule; it depends on prompt obedience at exactly the moments that carry money; the reliability score depends on a model whose Tamil quality nobody has measured; the cascade still has to exist as the fallback.

It is the right arm for a Voice Lab comparison and the wrong default for this product today.

### Sprint fallback if the guest lane slips

Run the same lane code as a labelled Voice Lab mode for query-only calls, with no handover and no booking path. Same guardrails, less integration.

One further note, without reopening the decision: the price rule favours models that take audio in and give **text** out, because text can be checked before it is spoken. Ultravox has that shape but lacks Telugu and Kannada [V: provider-facts]. Worth one row in Voice Lab later.

## 1.4 Timeline realism

Where the points are:
- **Build depth, 50%**: one persistent case across three authorised sessions, with payment event, visit version, quote and decision (D:297). Almost all of it is the web app and API. The voice engine's share is small but essential: deliver a confirmed intake into that case, reliably.
- **Live reliability, 20%**: model off, refresh, replayed webhook, stale quote, labelled fallback (D:298). The voice engine owns "model off" and "labelled fallback".
- **Voice flow, 15%**: mixed-language inbound, restricted outbound reschedule, interrupt the agent, correct one symptom (D:299).
- **User fit, 15%**: symptoms in the caller's own words (D:300).

The word "hybrid" scores nothing in Round 1. A working cascade that fills a persistent case scores in all four rows.

### Must build (voice engine)

| # | Item | Why |
|---|---|---|
| M1 | The contract and two stubs: a fake app API for the engine, a scripted fake engine for the web app | Lets both people build from the first hour |
| M2 | Dialogue core v2 at text level: intake per D:47-53, screening before caps, multi-task turns, add / replace / remove with wheel position, price question to the fee template, consent and channel, say-after-commit, handoff packet. Tamil-English and English templates first | The judged content. Testable with `node --test` and typed input before any audio works |
| M3 | Streaming audio in: microphone PCM over a WebSocket, Sarvam streaming STT, partials on screen, hold-and-merge end of turn. Speech out stays on the existing REST per-sentence path with fixed templates synthesized at boot | Removes the 1,100 ms wait. Keeps the proven TTS path |
| M4 | Barge-in at the edge with generation IDs; repeat a cut-off fee line before accepting a yes (D:70, D:92) | "Interrupt the agent" is judged |
| M5 | Outbound reconfirm and reschedule: cascade only, about six templates, version-checked commit | Judged, and demo step 3 |
| M6 | Degrade ladder with visible labels: model off, speech off, typing | Demo step 5 |
| M7 | Per-turn timing on the desk | The only honest way to talk about latency |

### Should build, in this order

1. Server-side silence timers (5 / 12 / 25 s) and removal of the three-silence handoff.
2. Haiku 5.5 extraction with a deadline, after the sweep shows it holds up.
3. The speech-to-speech guest lane, hard time-boxed, only if tonight's spike worked.
4. Hindi, then Kannada and Telugu templates for the new flow.

### Simulate, and label on screen (allowed by D:312)

The phone line (browser audio both ways). The outbound ring. WhatsApp delivery (a message preview). The clock. The web caller's phone number.

### Cut, and say so

Smart Turn, server Silero, ai-coustics. Redis and a multi-tenant store. A second STT, LLM or TTS vendor. Telephony adapters. Sarvam streaming TTS, unless everything else is done. The 3,000-call sizing. The 125-recording evaluation set (D:285): replace it with 10 to 15 recorded utterances replayed through the pipeline. Language preference across calls (needs identity). "Continue" resumption beyond repeating a cut-off fee or warning.

### Is one day enough?

For M1 to M7, roughly: contract 45 min, core 2.5 h, streaming in 2 h, barge-in 1 h, outbound 1.25 h, ladder and timing 45 min, freeze and rehearsal 1.5 h. About 10 hours for one person working with a coding agent, with no slack [I]. The speech-to-speech lane does not fit inside a 10-hour sprint unless the spike is done tonight. In a 24-hour sprint it fits.

Two cut lines, fixed by the clock:
- At 60% of the sprint, if the scripted inbound call does not pass on the cascade, speech-to-speech becomes a labelled lab stub.
- At 85%, freeze (D:310).

### Before the sprint, tonight

1. A 20-line Node script against Sarvam streaming STT with a recorded Tamil-English clip: authentication, the shape of partials and finals, a lower `silence_duration_ms`, the code-mixed final.
2. A Gemini Live spike: connect, one tool, both transcriptions on, say the reference utterance in Tamil-English, note the time to first audio, pick the model.
3. `CARFIX_CLAUDE_MODEL=claude-haiku-5-5 npm run sweep`: accuracy on the 112 scenarios and p50 / p90 time. The sweep's printed cost will be wrong because it uses Opus prices (scripts/sweep.js:28-29 [D: H40]).
4. Agree the contract, one case fixture, one visit fixture, one policy file.
5. A WebSocket echo test on the real host from the venue's kind of network; choose the region or a localhost fallback.
6. Record 10 utterances: the demo lines and the drills.

Keep V1 alive. The keep-awake job pings the live link all day on 13 Dec (keep-awake.yml [D: X19]) and 187 tests assume the old flow [D: C47]. Build V2 beside it and switch only after the drills pass.

## 1.5 The interface between the voice engine and the web app

There are three surfaces. Write all three down tonight.

### A. Client to voice engine: the session protocol

The engine ships a small client module, for example `voice-client.js`. The web app embeds it and never touches audio code. This matters most for parallel work: today the audio loop is woven through `public/app.js` (1,004 lines [V]), which the front-end rebuild will replace.

Client API: `connect({sessionToken})`, `hangup()`, `sendText(text)`, `mute()`, and events `state`, `partial`, `final`, `say`, `lane`, `ended`, `error`.

Session start: the app API mints a short-lived token (`POST /voice/sessions` returns `{sessionId, wsUrl, token, expiresAt}`) that binds direction, language, the case or visit for outbound, and the caller identity the app holds. The engine trusts the token, not the browser. Today's desk identity is a client-supplied header (index.js:153 [D: C5]); do not repeat that.

Messages, version 1:

| Direction | Message | Fields |
|---|---|---|
| client to server | `hello` | protocol version, client kind (web / ios / android / phone), input format, accepted output formats, whether echo cancellation is on |
| client to server | audio | PCM16 mono, sequence number, capture timestamp |
| client to server | `barge_in` | generation ID, clause ID, milliseconds played |
| client to server | `playback` | generation ID, clause ID, started or ended, milliseconds played |
| client to server | `text`, `dtmf`, `hangup`, `ping` | |
| server to client | `state` | listening, processing, speaking, transferred, ended (D:206) |
| server to client | `partial`, `final` | text, language, turn sequence |
| server to client | `say` | generation ID, prompt ID, clauses with text, language, lane (template / model / native-audio) |
| server to client | audio | generation ID, clause ID, chunk number, last flag |
| server to client | `clear` | generation ID |
| server to client | `lane` | cascade, native-audio, browser voice or typing, with a reason to show |
| server to client | `ended`, `error` | reason, case reference; code and whether to retry |

The `playback` acknowledgements are what make "last audio acknowledged by the player" (D:92) and "repeat a cut-off fee" possible.

### B. Voice engine to app API: commands and events

Ownership rule: **the dialogue core (router, rules, templates, extraction) lives in the voice engine. The app API owns durable case state.** The engine never writes to the database. Turn-by-turn chatter stays inside the engine. The engine calls the API only at commit points.

| Command | When | Returns |
|---|---|---|
| Get policy snapshot | Call start | version, fee in paise, cut-offs, enabled services |
| Create or update the intake draft | After any final turn that changes facts | case ID, case version. The desk sees symptoms arrive through the app's own event stream |
| Confirm intake and request delivery | After a spoken yes to the readback, with channel and consent (prompt ID, turn sequence, time) | delivery status, case reference, the prompt to speak |
| Open a handoff ticket | Danger, request for a person, two failed clarifications | ticket ID and state. Packet fields per D:269 |
| Get visit facts and windows | Outbound calls | window, fee paid, free-change deadline, allowed actions |
| Visit action: confirm, reschedule, cancel | After a read-back and a second yes | new visit version, the prompt to speak, or a stale-version error |
| Start an outbound call (app to engine) | The app's clock or worker | session for the customer's page; carries visit ID and visit version |

Rules on every command:
1. `opId`, `callId`, `turnSeq`, `expectedCaseVersion` or `expectedVisitVersion` (D:70, D:231). The same `opId` returns the stored result.
2. Typed failures: stale version (with the current record), not allowed (with the allowed actions), invalid, unavailable.
3. Say after commit: the response names the prompt and its parameters. On "unavailable" the engine says the approved "cannot confirm right now" line and confirms nothing (D:265).
4. Money in integer paise, times in UTC (D:213). The engine renders rupees and IST.
5. No desk data ever travels to the caller's socket. Today every reply carries `agent: deskView(call)` (call.js:201 [V]).

Events the engine emits for the app to fan out: `call.started`, `call.turn.final` (speaker, text, language, lane), `call.urgency.suspected`, `call.urgency.confirmed`, `call.handoff.requested`, `call.lane.changed`, `call.ended`. Each has an event ID.

Binding: write the contract as JSON schemas with two bindings, in-process function calls if both parts run in one Node process (D:28), and HTTP with a shared secret if the web app lives elsewhere. Which one applies is open question 1.

### C. Shared fixtures

One case, one visit, one policy file, and the event names, agreed in the first hour (D:306). The engine ships an in-memory fake of the app API. The app gets a scripted fake engine that replays the demo's events on a timer.

### What makes it reusable for mobile and phone

1. The core depends on an `AudioSession` port (audio in, audio out, clear, DTMF, close). The browser WebSocket is one adapter. Exotel or Plivo is another, written later.
2. Formats are negotiated, not assumed: 8 or 16 kHz in, since Sarvam takes both natively [V]; PCM or MP3 out.
3. Nothing in the core assumes a screen. Captions and lane badges are optional events.
4. Barge-in detection is an interface: edge for browser and mobile, server for phone.
5. Playback acknowledgements are optional. Without them the engine estimates the position from send time.
6. Silence and transfer timers run on the server (D:256).
7. Identity comes in through the session token: an OTP-bound web session today, the provider's caller ID later.
8. The protocol has a version number from day one.

---

# Part 2. Open questions, most blocking first

1. **Where is V2 built and run?** The brief says the team leader "signs into Emergent" with a shared 200-credit allowance (D:293) and nothing else in the repo explains it [D: E3]. Does the web app have to be built or hosted there? Can that environment run a long-lived Node process and hold WebSockets [U]? Is the voice engine a module in the same process, or a separate service on Render?
2. **Who owns the dialogue logic and who owns case state?** My answer is in 1.5 B. If each of you assumes the other owns the router, it will not exist at noon.
3. **How long is the sprint, and when does it start?** "Exact start and end times were not available" (D:293). Under about 12 hours, speech-to-speech is a lab stub unless the spike is done tonight.
4. **Does the hybrid have to be heard in the three-minute demo, or is it a Voice Lab arm?** The demo script (D:316-320) has no slot for it.
5. **Do the keys work tonight?** Sarvam streaming on the current key (how the WebSocket authenticates is [U]; credit balance). Gemini Live: which model, API key or Vertex project, and is Tamil-English usable. Haiku 5.5 on the Anthropic key, with the $10 spend limit (README:129).
6. **Where is the server, and does the venue network allow WebSockets?** `render.yaml` names no region and uses the free plan [V]. WebSocket support and sleep behaviour on that plan are [U]. Is a localhost run an acceptable fallback on stage?
7. **Which script do replies use, and which voice?** Romanised Tamil-English as in the brief (D:49) or native script as in the code and tests [D: X8]? It changes templates, captions, TTS pronunciation and test assertions. Who can check the Hindi, Kannada and Telugu templates?
8. **What is the policy source of truth?** ₹200 in advance, or ₹299 with "pay after the work" [D: X1, X2]? `WASH` or `CAR_WASH`? Is a car wash sold at its own price without the consultation (D:78 against HY:124)? Who owns the policy file?
9. **Who is the caller on a web call?** "Indha number-ku booking link anuppalaama?" (D:49) assumes a phone number. What number does the web session carry, and what is stored as consent?
10. **How does the outbound call work in the demo?** Who triggers it, on which page does it ring, which facts and allowed actions reach the engine, and who checks the visit version?
11. **What counts as a handoff in the demo?** Context on the desk only, or a real audio bridge? The current "Live" label on claim and the 45-second browser timer [D: C41] contradict D:211 and D:256.
12. **What happens to V1?** Does the old flow stay on `main` with its 187 tests as the fallback while V2 is built beside it?
13. **Headphones or speakers on stage, and which browser?** This decides how reliable voice barge-in will be [I].
14. **What does "disable the model" switch off?** Claude only, or Gemini Live too? How is the mode labelled on screen?
15. **Privacy lines.** One sentence of automation disclosure in the greeting (D:267). Caller audio goes to Google in the speech-to-speech lane; is that acceptable for the demo and stated? Recording stays off.

---

# Part 3. Critique of the draft plan in `src.html`

Read only after Parts 1 and 2 were written. Quotes are from the draft's markup and its JS arrays.

## 3.1 Overall

The draft reaches the same architecture I did, independently: one conductor, a cascade that owns every exact word, speech-to-speech limited to problem description, an urgency screen outside both lanes, a written contract with a mock on each side. Its review of the hybrid doc and its provider-facts table are accurate against the sources in all but a few cells. I would build from it.

Its weak half is the schedule and the edges of the design: the build order puts the hardest audio work first, barge-in is detected in the wrong place, the handover between lanes is not specified, the bake-off gate is not achievable on sprint day, and two reuse claims are contradicted by the code.

## 3.2 Where I agree

- "Exact words come from templates … cascade only" and "The S2S lane writes nothing. It calls tools. The conductor checks each call exactly like a cascade turn." Same as 1.3.
- "The outbound reconfirmation call uses the cascade only: every choice in it moves money or a booking." Agreed.
- Fix rows on the urgency `includes()`, the first-frame barge-in, the alias fast path, `spokenReply`, Smart Turn and Silero, "meera", the 20-stream cap, and Hydrogen / Redis / multi-tenant / TypeScript. Each matches the evidence in 1.2.
- "Not the 2.5 native-audio model: it retires on 13 Dec." Verified.
- "Ruthran ships a mock app API inside the voice engine; Annamalai gets a scripted voice session that replays the fixture." Agreed; this is the most valuable hour of the sprint.
- "Settle where the sprint code runs." Agreed; it is my open question 1.
- Option B: "Gemini Live can't do this: its native-audio models only answer in audio. Ultravox can." Correct on the facts.
- The `"simulated":["whatsapp","payment"]` field in `ready`. A good way to meet the brief's labelling rule (D:312).

**One point where the draft is better than my Part 1.** "Sarvam always listens … also while the speech-to-speech lane has the floor. It feeds the urgency screen, the transcript of record and the desk." In 1.3 I fed the screener from the lane's own input transcript. The draft's choice is sounder: the screener should not depend on the lane it polices, and the cascade's ears are warm at handover. I would adopt it. Its costs are in 3.3, item 3.

## 3.3 Where it is wrong or unsupported, most serious first

### 1. The build order front-loads the riskiest work and delays the judged work

Quote: "First 15% · Streaming spine": WebSocket session and voice-client with "a 24 kHz PCM player with genId and clear", Sarvam realtime STT, end of turn, "Sarvam TTS socket opened once per call … phrase cache warmed at boot for all five languages", and "Barge-in: energy gate on 20 ms frames, or Silero on 512-sample windows". Done when: "first audio within 1 s … interrupting the fee prompt stops it within 250 ms."

Why it is wrong:
- The percentages are the brief's whole-team split (D:306-310), where the first 15% is "schema, fixtures, role sessions and event names". They are not an estimate of the voice work. In a 10-hour sprint 15% is 90 minutes for what I estimate at 3 to 4 hours [I].
- The inbound conductor, which is the judged content and the thing the web app integrates against, does not start until the audio works.
- The step's exit test uses "the Swift sentence", which needs extraction and a readback, before the conductor exists.
- Streaming TTS and a raw PCM player are new code that the cascade does not need. The existing per-sentence MP3 path with the next sentence prefetched works today (app.js:514-531 [V]).

Change: (1) conductor at text level, driven by typed input and the existing REST voice loop, wired to the mock app API; (2) streaming STT in; (3) barge-in; (4) outbound; (5) speech-to-speech, which is when the PCM player is first needed; (6) freeze. Streaming TTS only if time is left. This gives an end-to-end case flowing into the app by about 40% of the sprint.

### 2. Barge-in is detected on the server, and the protocol cannot express a client-side stop

Quotes: the diagram puts "Audio edge: frames · voice activity · end of turn · barge-in (genId) · playback acks" inside the voice engine box; the layout has `services/voice/src/edge/ vad.js · turn.js · playback.js`; the fix row says "Duck at onset; stop after about 200 ms of sustained speech". The downward messages are `ready, heard, say, clear, state, case, handoff, fallback, ended`. There is no `duck`, and no upward `barge_in`.

Why it is wrong:
- Ducking "at onset" needs a detector next to the speaker. With detection on the server, every stop costs an upload, 200 ms of sustained speech, and a `clear` coming back.
- "Stops it within 250 ms" cannot hold with a 200 ms sustain plus a network round trip unless the server is next door. The server's region is [U] (`render.yaml` names none [V]).
- The brief's target is 150 ms from speech onset (D:91). The draft relaxes it to 250 ms without saying so.
- The draft's own risk card says per-call voice-activity models "may lag" on the free instance.

Change: the detector lives in `voice-client`. Duck and stop locally, then send `barge_in {genId, clauseId, playedMs}`. Keep `clear` for server-initiated stops (floor changes, urgency). A phone adapter gets a server-side detector later.

### 3. The handover between lanes is not specified

Quotes: "One floor … Handing the floor over is a barge-in: clear, new genId, then the other lane speaks." Option A: "forward its audio only while it holds the floor." The phase strip is a straight line from "Describe the problem" to "Link requested, goodbye".

What is missing:
- **Whether the floor ever returns to the speech-to-speech lane.** Real calls interleave. In the brief's own example the price question is in the first utterance, and the symptom correction ("Tyre issue back left") comes after the consent question (D:47-53).
- **What the model believes after it loses the floor.** Proactive audio cannot be turned off and there is no tool-only mode [V]. If the session stays open and keeps receiving the microphone, the model keeps answering into a muted channel and its picture of the call drifts from what the caller heard. The draft mutes its output but does not stop its input.
- **A race at the first money question.** Google's figure is 0.39 s to first audio [V]. Sarvam's final arrives after its silence wait [V]. The lane will start answering "Evlo aagum?" before the conductor has a final that says it is a money topic.
- **Which transcript is the record.** With Sarvam always listening, the desk shows Sarvam's text while the tool calls carry what Gemini heard.
- A `say` message that carries the text up front cannot describe speech-to-speech audio, whose transcript arrives with or after the sound.

Change:
1. One-way handover for the sprint. Close the session, or stop feeding it audio, at handover.
2. Screen partials for money, time and consent words as well as danger. Taking the floor is not a commit, so it is safe to do on a partial.
3. Hold the first 200 to 300 ms of lane audio until the current segment has been screened [I]. Measure what that costs.
4. Corrections after handover are cascade turns, with the corrected facts read back (D:61).
5. Sarvam's text is "the original words". Tool arguments are proposals marked with their source. The cascade's readback is where the caller reconciles them.
6. Add a caption event that can arrive after its audio.

### 4. Two reuse claims are contradicted by the code

Quotes: fix row, "Reuse rules.js matchers (word boundaries, Indic scripts, negation)"; reuse table, "Keep the five-language matchers, negation, also/instead and urgency lists."

Evidence, from in-memory runs of `server/rules.js` [V]:

| Said | Result |
|---|---|
| "there is no fire, just a noise" | emergency: true |
| "accident aagala, just scratch" | emergency: true |
| "Water wash vendaam" | job WASH |
| "car wash venda, brake check pannunga" | problems: WASH, BRK-SVC |
| "smoke is coming from the bonnet" | emergency: false |
| "கார்ல ஃபயர் ஆயிடுச்சு" | emergency: false |

A negation regex exists (rules.js:328 [V]) but is applied only to booking choices and car names (rules.js:100, 148, 348 [V]). Danger and job detection ignore it. The draft's own example of the HY failure, "Water wash vendaam plays the wash offer", also fails in `rules.js`. The urgency lists have no smoke [D: C19].

Change: wire the negation regex into job and danger detection, add smoke and the transliterated loanwords, and add these six lines to the tests. Do it before the conductor depends on them.

### 5. Urgency acts on "two stable partials"

Quote: "takes the floor back to the cascade and the desk once the words are final or stable across two partials."

Why it is wrong: the brief says partials flag and finals execute, and "revisions replace earlier partials" (D:68, D:89). Consecutive partials extend the same hypothesis, so two that agree add little. In Tamil, Hindi, Kannada and Telugu the negation follows the verb ("fire aagala", "aag nahi lagi"), so a trigger on partials fires before the negation has been spoken [I].

Change: on a partial hit, duck, flag the desk and force an early final. Transfer on the final.

### 6. The latency numbers are kept as if they were established

Quotes: in the Keep list, "The latency budget: 650 ms median and 800 ms p95 on rule turns, 1.5 s p95 on model turns"; a bar "Rule turn: 650 ms" with "End of turn 260 · Final words 90 · First audio 160"; reuse table, "Model claude-haiku-5-5, effort low, an 800 ms deadline"; and, in the final 15%, "Record measured latency per turn on the desk."

Why it is unsupported:
- The draft's own facts table marks Sarvam's first-audio time "Unknown … Measure it", then draws 160 ms.
- Whether Sarvam's `silence_duration_ms` can be lowered to about 260 ms and still give good finals is [U]. "Final words 90" is [U].
- The step-one exit test says "within 1 s", which does not match a 650 ms budget in the Keep list.
- The 800 ms deadline is HY's number (HY:29). Nothing measures it. If Haiku's p90 from the host is above it, most model turns in the judged call fall to rules-only readbacks.
- The reuse row does not disable thinking (on by default [V]) or set SDK retries to zero; today one retry doubles the wall-clock (brain.js:105 [V]).

Change: move instrumentation to the first step. Set the deadline from the measured p95 with a margin and a 2 s cap. Present 650 ms as a target next to the measured number.

### 7. A repository restructure on finale day, and a layout that assumes the answer to its own open question

Quote: `services/voice/ … packages/voice-client/ … packages/contracts/ … apps/web/`, with "today's tests + the 112 sweep scenarios, moved".

Why it is risky:
- The Dockerfile copies `server` and `public` and runs `node server/index.js` [V]. The keep-awake job checks the live link every 10 minutes on 13 Dec and emails on failure [D: E8]. 187 tests import the current paths [D: C47].
- The draft's first risk card says the app may be built in Emergent on "a different stack". In that case there is no shared `packages/` to import, and `voice-client` has to be a plain script served by the voice host.

Change: add `server/voice/` beside the existing files and require the old modules where they are. Keep the contract as plain JSON Schema files that can be copied. Restructure after the event.

### 8. The bake-off cannot carry the decision the draft gives it

Quotes: "ships on only if it beats the cascade on your own Tamil and Tanglish recordings"; "Pick with the bake-off: the same 20 recordings through the cascade, A and B … A or B ships on only with zero of those."

Why it is unsupported:
- Twenty recordings cannot show "zero spoken prices, times or promises". The brief: "A small demo sample cannot establish population-level accuracy" (D:285).
- Recordings cannot test interruption or how people react (PI:387).
- It is scheduled inside one 15% block together with the adapter, the tools and the kill switches.
- Option B is a second vendor, key and protocol on sprint day, and Ultravox lacks Telugu and Kannada [V].

Change: cut Option B from the sprint. The speech-to-speech lane is a labelled lab lane, off the scripted demo path, whatever a 20-line test shows. Its gate is the clock (the two cut lines in 1.4). Keep 10 recordings as a smoke test.

### 9. Gaps in the contract

1. **Who is the caller on a web call.** `POST /internal/calls {… phone?}` leaves the phone optional, and `POST /internal/cases/:caseId/link {channel, contactPermission:true}` has no destination. The brief's delivery command needs "a known destination" (D:218). The token is "bound to the case and the customer session", and a first inbound call has neither.
2. **Case data on the voice socket.** `{"type":"case","caseId":"…","version":3,"vehicle":…,"symptoms":[…]}` gives a browser a second route to case state, beside the app's role-scoped responses and its event stream (D:15, D:39). Keep the voice socket to captions and call state.
3. **Outbound facts lack consequences.** `GET /internal/visits/:visitId → {version, window, feePaidPaise, freeChangeUntil, recipient}` and `slots → [{slotId, window}]` carry no retained or forfeited amount and no allowed actions. The agent must "read back date, price impact and exact slot" and "state the retained amount" (D:167-168). If the engine works those out, the money rules live in two places. The app should return them.
4. **Delta or full state.** `PUT … /intake` with `op:"add|replace|remove"` per symptom reads as a delta sent with PUT. Say which.
5. **A case for every call.** `POST /internal/calls → {caseId, version}` creates one for a query-only call ("Car wash irukka?"). Create on the first fact.
6. **Missing messages.** No `dtmf`, though the diagram lists "keypad" as a fallback. No upward `barge_in` (item 2).
7. **No behaviour when the app is down.** Only `409` is defined. The brief: suspend commitments, keep emergency guidance (D:265).
8. **Two homes for caller-heard text.** `GET /internal/catalogue` returns `services:[{…, answer}]` from the app, while "Templates in 5 languages" live in the voice engine. Pick one owner.

### 10. The Sarvam limit risk is overstated and the remedy is weak

Quote: "Each call opens two sockets, so a room of judges calling at once can hit it. Move to Pro or Growth for the day."

Arithmetic from the verified limits: 150 new connections a minute on pay-as-you-go, two per call, is 75 call starts a minute. Pro is 200, a third more [V]. A demo room does not start 75 calls in a minute.

The real exposure is one the draft does not list: both sockets close after 60 s idle [V]. A TTS socket "opened once per call" sits idle while the caller talks or while the speech-to-speech lane holds the floor, and can be closed at the moment the cascade takes over. Send pings.

Also, strip 2 says "Sarvam streaming (concurrent streams on your plan)", which contradicts the draft's own facts table ("No concurrency cap is published").

### 11. Smaller points

- **Preview first.** "A. Gemini 4 Live speaks — try first", with the GA model as "the fallback", against the draft's own risk card ("the demo must not depend on it"). Test both tonight and default to the GA model unless the preview is clearly better on Tamil. Whether `gemini-3.8-live` works with an AI Studio key is [U]; the facts list it on Vertex.
- **"One intent" on the fast path.** "Short-circuit only when the rule covers the whole utterance: one intent, no negation, nothing left over." "Nothing left over" is the right test; "one intent" is too strict. `rules.js` already splits the reference utterance into three problems with no model (my run [V]). With the model off, the draft does not say what answers a two-question turn, which is one of its own drills.
- **What fills the readback.** The intake schema has `rawPhrase` and `summary` per symptom, and the phase strip says the readback uses "exact words". If `summary` is model-written and spoken, it is a second model-written speech slot and needs the same check as the clarifying question. Job names cannot be used: the rules map "tyre konjam flat" to `TYRE-REPL`.
- **"20 ms frames" in the Keep list.** No consumer takes them (1.2, S3-13). Exotel defaults to 8 kHz, which Sarvam accepts as is [V], so "turns an Exotel or Plivo media stream into the same 16 kHz frames" adds a resample nobody needs. A phone bridge also cannot send `played` acks or detect barge-in at the edge, so "Nothing in this protocol is browser-only" overstates it.
- **Fix row 2.** "Frames pile up while the agent thinks, so barge-in can't fire." HY does not show the caller of `onAudioFrame`. If calls are not awaited there is no pile-up; there is re-entrancy on shared state, which is what the digest records [D: H30]. The fix (run the turn as a cancellable task off the audio path) is right either way.
- **Cost.** "about 850 uncached characters" has no source; HY says 1,100. The 3-minute, 15-turn call is the old prototype's shape. The V2 intake in the demo is two agent turns of about 300 characters, most of them fixed text (D:49, D:53) [I].
- **Facts table.** "ai-coustics VAD 2.1 for roadside noise — Right": the model's existence is verified; its fitness for roadside noise is [U]. "Claude's structured outputs reject" numeric bounds: the reference says they are unsupported and that the SDK helpers strip them; a rejection on a raw request is [U]. The 0.39 s figure is tied to "Gemini 4 Live" and to "end of speech"; the facts give it without a model or a start point.
- **"The 20-turn cap."** On the live site the cap is 30, so the drill "fire on the 21st turn" passes with the bug in place. Drill at cap + 1.
- **Capacitor.** "The same voice-client runs in the web view" is [U]; audio capture and echo cancellation in mobile web views need testing.

## 3.4 What the draft misses

1. **The policy conflicts between brief and code**: ₹200 against ₹299, pay in advance against pay after, `WASH` against `CAR_WASH` [D: X1, X2, X9]. The contract hard-codes `feePaise:20000` while the code and its tests still say 299.
2. **The reply script.** The contract example is romanised ("Moonum note pannitten.") while "the same five-language templates as today" are native script and the tests require native script [D: X8]. How Sarvam's Tamil voice reads romanised Tamil is [U].
3. **A plan for V1 during the day**: where V2 is built, what stays on `main`, when the live link switches.
4. **Automation disclosure in the greeting** (D:267) and the fact that caller audio goes to Google in the speech-to-speech lane.
5. **Smoke** in the urgency lists, and transliterated loanwords in partials.
6. **Clock-based cut lines.** The draft has a quality gate for speech-to-speech and no time gate.
7. **Rules for position and channel.** "Tyre issue back left. WhatsApp-la anuppunga." is the demo's correction turn, and the rules have neither concept today (my run [V]). Both are small closed vocabularies and should not need the model.

## 3.5 Draft claims that the digest, provider facts or code contradict

| Draft says | Source says |
|---|---|
| "Reuse rules.js matchers (… negation)"; "Keep the … negation … and urgency lists" | Negation is applied only to cars and booking choices (rules.js:100, 148, 328, 348). No smoke [D: C19]. Runs in 3.3 item 4 |
| "Sarvam streaming (concurrent streams on your plan)" | No published concurrency cap; the limit is new connections per minute [V: provider-facts], as the draft's own table says |
| "Move to Pro or Growth for judging day" | Pro is 200 a minute against 150 [V] |
| "interrupting the fee prompt stops it within 250 ms" with "stop after about 200 ms of sustained speech" and server-side detection | The brief's target is 150 ms from onset (D:91). 200 ms plus a round trip exceeds 250 ms unless the server is local [I] |
| Keep "650 ms median and 800 ms p95"; "First audio 160" | Sarvam publishes no first-audio figure [V]. No measurement exists in the repo [D: C46] |
| "the 20-turn cap" | 30 on the live site under `EVENT_MODE` (config.js:62 [V]; render.yaml [V]) |
| "turns an Exotel or Plivo media stream into the same 16 kHz frames" | Exotel defaults to 8 kHz with chunks of 3,200 bytes or more; Sarvam accepts 8 kHz [V] |
| "ai-coustics VAD 2.1 for roadside noise — Right" | Existence verified; the noise claim is not [V: provider-facts] |

## 3.6 The five changes I would make to the draft

1. **Reorder the build.** Conductor first at text level on today's voice loop, then streaming in, barge-in, outbound, speech-to-speech, freeze. Timing on the desk from the first step. Streaming TTS and Silero out of the sprint.
2. **Move barge-in to the client** and add the missing messages (`barge_in` up, local duck). State the measured stop time, not 250 ms.
3. **Specify the handover.** One way. Close or stop feeding the model at handover. Screen money and consent words on partials. Hold the lane's first audio briefly. Sarvam's text is the record. Corrections after handover are cascade turns.
4. **Fix the screener before reusing it.** Negation wired into danger and job detection, smoke and transliterations added, transfer on finals only, drill at cap + 1 with the model off.
5. **Shrink sprint-day scope and close the contract gaps.** No repo restructure, no bake-off gate, no Option B, no 800 ms deadline until it is measured. In the contract: the web caller's identity and link destination, consequence amounts and allowed actions from the app, no case data on the voice socket, a defined behaviour when the app is down.
