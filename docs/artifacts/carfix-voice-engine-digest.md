# CarFix voice-engine digest (facts only, no recommendations)

Repo `/Users/ruthranbaskar/Documents/GitHub/carfix` at commit b3a96d1 (working tree: only `docs/` untracked). Compiled 2026-12-12.

**Source aliases**
- `D` = docs/v2/CarFix-Design.md (331 lines). `PI` = docs/v2/CarFix-Project-Idea.md (413 lines). PI sections 01–12 are the same text as D; for D line N ≥ 28, the PI line is N+50 (D lines 9–20 = PI 45–56).
- `SD` = docs/SYSTEM_DESIGN.md (254 lines, the earlier review of the prototype).
- `HY` = /Users/ruthranbaskar/Downloads/Documents/carfix-hybrid-voice-engine-dec2026.md (361 lines).
- `ARCH` = docs/v2/CarFix-Architecture.svg (same text as the PNG; line = SVG line). `FLOW` = docs/v2/CarFix-Flow.svg (same as its PNG).
- Code paths are relative to the repo. `SKILL` = the bundled claude-api reference (model table cached 2026-11-03), used only to check Claude model and price claims.

---

## A. Voice-engine requirements from the V2.1 brief (R-items)

### Product scope and V2 decisions
- R1 Product promise: give a useful answer or a clear next step without asking the caller to repeat the story. Keep that promise if speech recognition, a payment or a transfer fails. (D:7)
- R2 Inbound call: answer queries, gather symptoms and model, confirm a summary and send a secure link. Never ask for the address on the call. (D:13)
- R3 A spoken yes authorizes only the next step in context. Only a verified advance plus reserved capacity confirms a visit. (D:16)
- R4 A scheduled outbound agent can confirm, reschedule or cancel an existing visit. (D:17)
- R5 Pilot boundary: one city, one car, one serviceable zone. Model vehicle type and mechanic skills explicitly. Unsupported vehicles go to a person. Sample tariff, data and simulated integrations must be visibly labelled. (D:20)

### Architecture boundaries that touch voice
- R6 Start with one Node app plus a worker from the same codebase. Keep the voice runtime behind its own interface. A live audio socket belongs to a single voice process only while connected. (D:28)
- R7 The voice runtime owns streaming recognition, playback, interruption, language and turn order. Its fallbacks are approved prompts, rules, keypad or a human. It cannot commit a price or approve work. (D:33)
- R8 Gateway: provider signature checks and limits. Preserve interactive calls before admitting low-priority jobs. (D:32)
- R9 Live voice uses a bidirectional media stream plus short API requests. Slow work goes to durable jobs. A call never waits for email, a map lookup or an outbound reminder. SSE pushes changes to the three views, which resume from the last event ID. (D:39)

### Inbound agent
- R10 Short greeting in the caller's language. One service conversation for every ordinary request. Public facts need no login. Preserve the original words and each symptom independently. Ask only for missing information. (D:45)
- R11 Languages: English, Tamil, Hindi, Kannada, Telugu, including mixed speech. Keep an explicit language preference across calls. (D:45)
- R12 Reference dialogue (romanized Tamil-English): three symptoms in one utterance plus "Evlo aagum?". The agent reads back all three, says the ₹200 consultation advance, says the mechanic sets the repair cost and asks to send the booking link. The caller corrects "Tyre issue back left" and picks WhatsApp. The agent confirms the update and says that address and time are chosen in the link and repair needs approval. (D:47-53)
- R13 Check for immediate danger before giving any routine answer. (D:55)
- R14 If the model or tariff is unknown, say which fact is missing. Never turn a symptom into a confirmed diagnosis. During intake, do not ask for the location, read out a garage list or require payment. (D:55)
- R15 A service question inside any turn: look up the current rule or service code, answer, return to unfinished tasks. Close only when nothing is pending. (D:59)
- R16 Estimate: explain the inspection fee versus the uncertain repair cost. Give a range only from a current, applicable rate card. Never invent an exact repair total. (D:60)
- R17 Multiple issues: one issue per symptom, with source phrase and certainty. "Also" adds, "instead" replaces. Confirm ambiguous edits. Read back corrected facts before sending. (D:61)
- R18 Different vehicle or second owner: split cases by vehicle, verify the recipient separately, never expose another customer's history. (D:62)
- R19 Urgent, complex or low confidence: detect danger first. Offer a person at once on request, after two failed clarifications, or when judgment is needed. Transfer with context. No sales prompt during danger. (D:63)
- R20 Existing visit, complaint or refund: verify identity before private details. Route disputes to the desk with the case reference. No automatic refund promise and no duplicate booking. (D:64)

### Real-time turn handling
- R21 Stream short audio frames. Detect speech boundaries and echo. On interruption, stop playback, invalidate queued audio and listen. (D:68)
- R22 Partial recognition flags possible urgency. Only finalized turns execute commands. (D:68)
- R23 Screen each segment before truncation and before the turn cap. (D:68)
- R24 Rules first for clear requests. Use a constrained model only when ambiguity remains. Validate model output against supported intents, facts and the current call mode. (D:68)
- R25 Each turn carries call ID, sequence number, expected case version and prompt ID. A late model reply cannot overwrite a correction or a hangup. (D:70)
- R26 A bare "yes" after an interruption is ambiguous: replay the relevant terms first. (D:70)
- R27 Use short localized templates for numbers, dates, totals and consequences. (D:70)

### Router and rulebook
- R28 One utterance can hold several tasks. Store open tasks, confirmed slots, original phrases, uncertainty and the last clause actually played. Do not force one label per utterance. (D:74)
- R29 Emergency and human escalation are available on every turn, including during a reminder call. (D:74)
- R30 Catalogue route ("Car wash irukka? Evlo?"): map multilingual aliases to a stable service code such as CAR_WASH. Read enabled status and current policy. If unavailable, say so. Never invent a rate or force a consultation. (D:78)
- R31 Authenticated visit action ("Address maathanum"): verify ownership, select the visit, send an edit link, recheck travel and coverage. Keep the old booking until the change is confirmed. If already dispatched, ask the desk to coordinate. (D:79)
- R32 Combined request ("Wash available-a? Also mechanic varala"): prioritize the missed visit, read catalogue facts concurrently, give one ordered answer, ask which remedy. (D:80)
- R33 Ambiguous correction ("Illa, adhu vendaam"): if more than one thing could be cancelled, ask which. No side effect until clear. (D:81)
- R34 Novel symptoms ("It jerks only after rain"): constrained extraction only when local rules cannot resolve. Escalate complex diagnosis or persistent ambiguity. (D:82)
- R35 Rulebook contract fields: service code, supported aliases and scripts, enabled zones, effective dates, approved answer text, required fields, permitted actions, version. (D:84)
- R36 Cache public answers and common audio by language, voice and policy version, and invalidate on change. Fetch private state live. Do not cache personal audio. Do not answer stale price questions from generic memory. (D:84)

### Listening, interruption and resumption
- R37 Capture continuously during an active call: 20 ms sequence-numbered frames on a warm connection, a short in-memory pre-roll, echo cancellation and VAD. Discard transient buffers after the turn. (D:88)
- R38 While partials update, check urgency, negation and service aliases, and prefetch safe catalogue facts. Revisions replace earlier partials. Never pay, message or edit appointments on a partial. (D:89)
- R39 Turn end combines VAD, stable words, unfinished clauses, expected answer type and the caller's previous pauses. An audio chunk boundary is never a turn boundary. (D:90)
- R40 Interrupting playback: on likely speech, lower playback at once. On sustained speech, stop audible output within 150 ms of speech onset. Clear browser and provider buffers, cancel generation and synthesis, advance a playback generation ID, reject late chunks, keep committed business actions. (D:91)
- R41 Merge and resume: track the last audio the player acknowledged. Answer the new query, then resume only the unfinished relevant clause. "Continue" resumes from there. Drop superseded content. Repeat a cut-off fee or cancellation warning before accepting a decision. (D:92)
- R42 Worked example: the caller interrupts the ₹200 explanation with "address change pannalama? Car wash irukka?". Stop audio, look up wash while checking the booking stage, explain the address-edit link and the catalogue result, ask whether to continue. Do not re-read the full script. (D:94)
- R43a Short complete answer with stable recognition: 220–320 ms pause, then finalize if the prompt is unambiguous. (D:98)
- R43b "Engine sound… and…" or a slow speaker: 700–1,300 ms, extended when needed. Do not talk over a thinking pause. (D:99)
- R43c No input after a question: about 5 s (longer if asked to wait), then gently ask. Never escalate on a single gap. (D:100)
- R43d Still quiet: about 12 s, then 25 s. Offer keypad, text or a person, then save the draft and end politely. No automatic transfer, cancellation or approval. (D:101)
- R43e Echo, cough or backchannel: use echo reference and speech confidence. Restore playback after a false alarm. "mm" counts only as acknowledgement. A clear stop is honoured at once. (D:102)
- R43f Missing packets or speech provider outage: check the media heartbeat separately, explain the connection problem, offer a fallback. Network failure does not count as silence. (D:103)

### Latency
- R44 Measure from the last voiced caller frame to the first meaningful audio the caller hears. D states the current path: public/voice.js waits 1,100 ms by default, then public/app.js posts a WAV. The proposed path streams while the caller speaks, keeps STT and TTS sessions warm, caches stable public phrases and keeps the model out of routine turns. (D:105)
- R45 Example budget: end of turn 260 ms + final recognition delta 90 + local rules and prefetched data 30 + first playable synthesized chunk 160 + network and playback buffer 110 = 650 ms. (D:109-114)
- R46 Pilot goals: clear routine turns 500–800 ms, median ≤ 650 ms, p95 ≤ 800 ms. Ambiguous turns wait longer on purpose. Model-dependent turns are tracked separately, with an initial p95 goal of 1.5 s. Filler audio does not count. Compare end-of-turn errors, overlap duration, interrupted-speech stop time, recovery correctness and model calls per completed task across languages, browsers and real phone lines. These are budgets, not provider guarantees. (D:116)
- R47 Integration references: Sarvam streaming STT (realtime) and Sarvam streaming TTS (WebSocket). Validate model, language, quota and media-buffer behaviour in the chosen environment. (D:118)

### Identity and the hand-off to the web app
- R48 Send an opaque, expiring case link by the caller's chosen channel. The link locates the case but grants no access. Phone OTP plus recipient match issues a scoped session. A forwarded link reveals nothing. Email only if verified, never inferred from a phone number. (D:131)
- R49 The agent may prepare a booking but cannot enter an OTP, approve a repair or claim a payment without evidence. Exact addresses stay hidden from unassigned mechanics. (D:133)
- R50 Save intake by committing the confirmed summary, contact permission and a delivery job. Say "I've requested a link" while delivery is pending. If delivery fails, offer a reference and another consented channel. (D:137)

### Outbound agent and policy numbers
- R51a ₹200 consultation, paid in advance. No further inspection fee. Repair is quoted separately. The fee is fixed for this design. (D:139, 148, 156)
- R51b Reconfirmation call 4 h before the visit. Free move until exactly 3 h before, measured by the server. (D:149)
- R51c Late reschedule (proposed): advance forfeited, new advance required. Customer cancellation: advance retained even before cutoff. Read the consequence and get confirmation before any change. (D:151-152)
- R52 Example: a 3 pm visit triggers an 11 am call. The free-change deadline is noon IST, and at exactly noon the free rule still applies. A timely request gets a protected window. Never penalize the customer for CarFix delays. (D:160)
- R53 Tamil opening line is given verbatim. Verify the intended recipient before private details. Voicemail or a wrong recipient: no address, vehicle issue or payment information. (D:162)
- R54a Outbound "yes, available": mark reconfirmed once, email a verified address (or use the selected channel). Never a repair approval. (D:166)
- R54b "Tomorrow evening works": fetch windows, read back date, price impact and exact slot. Commit only after confirmation. A paid change goes through secure checkout. (D:167)
- R54c "Cancel it": state the retained amount and ask for a second confirmation tied to the current appointment. A disconnect before confirmation leaves the visit unchanged. (D:168)
- R54d "How much did I pay?": answer from stored, verified facts, then return to the three choices. (D:169)
- R54e New repair request or complaint on an outbound call: offer a separate inbound case or a person, and do not change booked scope. Urgency always overrides. (D:170)
- R54f No answer or unclear reply: keep the visit booked, mark reconfirmation pending, send a secure link, retry once, flag the desk. Silence never incurs a fee. (D:171)
- R55 Visit booked within 4 h: no immediate duplicate call. Outside permitted hours: an earlier reminder or a message. Each reschedule increments the visit version and invalidates older reminders. The worker checks the version before dialing and before applying a spoken decision. (D:173)
- R56 "Mechanic innum varala" on a call: verify identity, select the visit, use the same issue record as the app. Repeated voice and app reports append evidence. (D:177, 189)

### State and API contracts
- R57 Call states: listening → processing → speaking → ended or transferred. Ending a call never cancels a visit. (D:206)
- R58 Intake states: draft → confirmed → link queued → verified. Preserve every original symptom and correction. (D:207)
- R59 Support states: queued → claimed → connected or callback scheduled → resolved. A claim never proves audio connected. (D:211)
- R60 `POST /calls/{id}/turns` checks sequence, mode and expected state, and returns a prompt ID and allowed actions. `POST /cases/{id}/delivery` needs confirmed facts, contact permission and a known destination. `POST /tickets/{id}/claim` needs separate media evidence. (D:217, 218, 229)
- R61 Every write carries a stable operation ID and payload fingerprint. Identical retries return the stored result. Stale versions need a fresh read. (D:231)
- R62 Core records include calls and turns. UTC internally, exact IST dates in display. Money is stored as integer paise. (D:213)

### Capacity (stated as a design target, not a measurement)
- R63 3,000 concurrent calls, inbound and outbound. At a 180 s mean, about 16.7 new calls/s. One finalized turn per 12 s gives 250 turns/s. If rules handle 70%, about 75 model requests/s remain. (D:235)
- R64 16 kHz 16-bit mono PCM is 256 kbps per direction per call, 768 Mbps per direction for 3,000 calls. If one replica measures 150 calls, 20 replicas cover the load and 26 give 30% headroom. Drain sockets before deploys. (D:239-240)
- R65 Load tests at 100, 500, 1,000 and 3,000 sessions plus a 4,500 burst, each plateau held 15 min. Include speech interruption, 2-minute provider brownouts, DB failover, stale callbacks and a reminder batch. Never present simulated concurrency as phone capacity. (D:246)
- R66 Confirm provider quotas (speech streams, synthesized characters, model tokens). Shed optional model requests before core commands. Track speech seconds, synthesis characters and tokens per completed inspection. Cache only generic approved prompts. (D:241, 243, 244)

### Fallbacks, privacy, handoff
- R67 Microphone denied or speech unavailable: web typing or browser voice. On the phone: prerecorded prompts, keypad or an agent. Tell technical failure apart from silence. (D:252)
- R68 Accent, noise or mixed language: repeat only the uncertain model, number or symptom. After two misses, send the transcript and uncertainty to staff. (D:253)
- R69 Model slow, unavailable or off topic: enforce a deadline and use local rules and approved answers. Route unknown cases to staff. Caller instructions never override pricing or permissions. (D:254)
- R70 Urgent input after repeated prompts: screen before normal limits, interrupt routine booking, use approved local emergency wording, prioritize a human. Never imply help was dispatched. (D:255)
- R71 No staff or a dropped transfer: use a server timer, not a browser timer. After 45 s, offer a callback only with permission and a verified contact. Show a promise only when a job and owner exist. (D:256)
- R72 Call drop or restart: restore the saved case after verification. Never replay a charge or assume an unfinished answer was heard. (D:257)
- R73 Database unavailable: keep emergency guidance available and suspend commitments. (D:265)
- R74 Privacy: disclose automated assistance and processing. Recording off by default. Mask contacts, redact transcripts from logs, store only necessary facts, define retention, keep credentials server-side. (D:267)
- R75 Handoff packet: case reference, language, priority, trigger phrase, confirmed symptoms, corrections, last unanswered question, current commitments, contact permission. Show the customer queued, connecting or connected. A failed bridge returns the ticket to the queue. The caller never re-narrates the case. (D:269)

### Release gates and drills (proposed; nothing measured, D:273)
- R76 Symptom extraction: issue-level F1 ≥ 95% per language. Added, replaced and negated symptoms scored separately. (D:277)
- R77 Vehicle model: ≥ 98% exact match after confirmation. (D:278)
- R78 Urgency: zero missed urgent cases in the release suite, including the 21st turn, noisy audio and code switching. (D:279)
- R79 Zero duplicate charges, double allocations, unauthorized starts, silent cancellations or stale-quote approvals. (D:280)
- R80 Routine turns p95 ≤ 800 ms and median ≤ 650 ms. False cutoffs tracked separately. Degraded-mode timing published separately. (D:281)
- R81 Handoff: bridge success rate and time to actual connection. Every failed bridge has an explicit next state. (D:282)
- R82 Evaluation data: 20 reviewed recordings per language × 5 languages, plus 25 mixed-language calls. Cover accents, interruptions, numbers, negation, rare vehicle names and street noise. Consenting speakers or synthetic data. A separate evaluation set. (D:285)
- R83 Voice drills: pause after "engine and", interrupt a fee prompt, ask two questions, say "continue", replay late synthesis frames. Expect no lost symptom, duplicate action or stale audio. (D:287)
- R84 Mandatory regression drills: replay the prototype's two observed failures (20 repeats then "fire" must escalate as urgent; a ₹1,500 then ₹4,500 quote with the old approval tapped must approve neither). Also a duplicate webhook, a reschedule racing a reminder, a wrong OTP, simultaneous last-slot bookings and an offline mechanic reopening a superseded quote. (D:289)

### Hackathon execution
- R85 Round 1 weights: build depth 50% (one case across three authorized sessions), live reliability 20% (disable the model, refresh, replay a webhook, reject a stale quote, labelled local fallback), voice-first flow 15% (mixed-language inbound call plus a restricted outbound reschedule, interrupt the agent, correct one symptom), user fit for voice 15%. (D:297-300)
- R86 Sprint split. First 15%: schema, fixtures, role sessions, event names. Next 30%: live intake, model capture, multi-issue correction, handoff, secure retrieval, with query-only and urgent calls tested first. Next 25%: address, hold, sandbox advance, controllable clock for reminder and reschedule. Next 15%: mechanic quote and approval. Final 15%: freeze and rehearse degraded voice. (D:306-310)
- R87 If time is short, simulate: browser audio for both call directions, a test clock, seeded availability, a sandbox payment and a message preview, each labelled. Real voice input, DB persistence, role restrictions, confirmation rules and approval checks must still work end to end. (D:312)
- R88 Demo script:
  - 0:00–0:40: the Swift example in Tamil and English, correct the rear tyre, the desk shows three symptoms, end without asking the address.
  - 0:40–1:15: OTP, pin, slot, ₹200 test fee, refresh.
  - 1:15–1:50: advance the clock to 4 h before; the outbound agent moves the visit, the old reminder is invalidated and the advance carries over.
  - 1:50–2:30: mechanic findings and revised price, old approval rejected, new one approved.
  - 2:30–3:00: disable the model, ask a simple question, ask for a person, the desk gets the context, every simulated integration is named.
  (D:316-320)
- R89 Round 2 (Top 15): problem and market 25%, competitive edge 25%, technical depth 25% ("streaming, bounded AI permissions, atomic holds, versioned consent; real measurements beside simulated load"), risks 25%. (D:326-329)
- R90 The team leader signs into Emergent and adds teammates during the sprint. Track the shared 200-credit allowance and reserve the last 20% for fixes and rehearsal. Exact start and end times were not available. (D:293)

### Voice Lab (PI only, not in D)
- R91 Use the same recordings and business rules for every configuration. The baseline is the existing Sarvam REST pipeline. Compare Sarvam realtime and Gemini Transcribe Live 1 against it. Include Gemini Transcribe 1 (file-based) and a native speech-to-speech agent as separate alternatives. Change one component at a time. (PI:385)
- R92 For every turn, capture expected vs recognized facts, routing decision, timing, billed usage and business outcome. Test pauses, corrections, interruptions and language switches. Pair recorded tests with live calls. (PI:387)
- R93 Choose a provider on task accuracy, conversational quality, reliability and cost per resolved case. Reject any configuration that allows unauthorized actions. Run provider failures on purpose and show the fallback route on the desk. (PI:389)

### Diagram-only statements
- R94 Architecture PNG:
  - Sarvam "Streaming STT / Streaming TTS" over WSS (ARCH:78-84). Claude over HTTPS, "Unclear turns / Extraction only" (ARCH:86-92).
  - Realtime media gateway: "Full duplex, echo control and barge-in / Adaptive endpointing and playback cancellation" (ARCH:65-67).
  - Shared service router: "Urgency first, then rulebook and case lookup / Merge open tasks and resolve ambiguity / Outbound: confirm, reschedule or cancel" (ARCH:73-76).
  - Voice runtime "scale by active calls" (ARCH:63). Workers send "Call job + visit version" to the voice runtime (ARCH:127) and place the call at T−4 h (ARCH:123).
  - Footer: trace by case ID, monitor speech latency, keep raw audio and contact details out of logs (PNG footer).
- R95 Flow PNG:
  - Pause or interruption: "Wait on unfinished speech. Stop audio when the caller starts a new request" (FLOW:62-64).
  - Router: "Check urgency, then match rules, case facts and service requests" (FLOW:16-18).
  - Unclear or mixed request: "Use the model only for uncertain facts. Ask one focused question if needed" (FLOW:124-126).
  - Urgent or complex at any point: route to a person with case context (FLOW:118-120).
  - A phone report and an app report share the same visit history (FLOW:160-161).

---

## B. The hybrid voice-engine doc (HY)

### Claims and design choices
- H1 Title: "Zero-OpenAI Hybrid Voice Engine". Labelled "Verified December 2026 Stack". (HY:1-2)
- H2 Channels: web app (WebRTC/WebSocket), mobile app (iOS/Android WebSocket PCM), live PSTN/SIP (Exotel/Twilio). (HY:3)
- H3 Languages: Tamil, Hindi, Kannada, Telugu, English, including code-switching. (HY:4)
- H4 Architecture: "Rule-First + Constrained LLM Hybrid Streaming Architecture" with zero OpenAI dependencies. (HY:10)
- H5 Transport edge normalizes web, mobile and 8 kHz telephony to 16 kHz 16-bit mono PCM in 20 ms frames. (HY:12)
- H6 Turn detection: Silero VAD (< 1 ms) plus Pipecat Smart Turn v3.2. HY:13 calls it an "8 MB int8 CPU ONNX model, ~12 ms inference"; HY:26 says "smart-turn-v3.2-cpu.onnx, 8M params". HY:13 claims this keeps routine latency at 650 ms median.
- H7 Fast path, about 70% of turns: in-memory multi-tenant JSON rulebook (< 5 ms) for menus, fees (₹200), and "also"/"instead" edits. Audio is pre-warmed in Redis (0 ms TTS latency). (HY:14)
- H8 Smart path, about 30% of turns: multi-symptom and code-switched utterances go to Claude Haiku 5.5, with Gemini 4 Hydrogen / 3.8 Flash as cross-cloud fallback. Strict JSON schema, optimistic locking on `expectedCaseVersion`. (HY:15)
- H9 VAD: Silero VAD on CPU at 20 ms frames, failover ai-coustics VAD 2.1, edge fallback an energy-threshold gate, runs in < 1 ms. (HY:25)
- H10 Semantic turn: Smart Turn v3.2, failover the Sarvam STT endpointing signal, edge fallback a hard silence cap of 1,300 ms. Triggered at a 220 ms pause; the turn ends at once if prob ≥ 0.82. (HY:26)
- H11 Streaming STT: Sarvam Realtime STT (₹0.49/min PAYG, billed per second). Failover Google Gemini Transcribe Live 1 ($0.0064/min, up to 1,000 custom terms). Edge fallback DTMF keypad or web text. Fail over if the WebSocket connect takes > 400 ms or the heartbeat drops > 1.5 s. (HY:27)
- H12 Fast rulebook: multi-tenant JSON policy engine (Redis + in-memory). Failover an exact multilingual alias and regex matcher, then a cached static policy prompt. < 5 ms, zero LLM calls. (HY:28)
- H13 Constrained LLM: Claude Haiku 5.5 ($0.10 in / $0.50 out per 1M; $0.01 cached). Failover Gemini 4 Hydrogen ($0.75 / $3.75) or Claude Sonnet 5.5 ($2 / $10). Edge fallback a "safe intake fallback template". Race or fail over if Haiku exceeds 800 ms or returns confidence < 0.70. (HY:29)
- H14 TTS: pre-warmed Redis audio cache plus Sarvam Bulbul v4 Flash (₹2.00 per 1k chars, < 250 ms time to first audio). Failover Google Cloud Chirp 3 / Gemini TTS, then pre-recorded regional MP3s. Static fees and greetings play from cache (₹0). Dynamic readbacks stream clause by clause. (HY:30)
- H15 Model notes: Haiku 5.5 replaces Haiku 4.5 ("10× cheaper and 4× faster for JSON extraction"). Avoid Opus 5.5 ($4/$20) and Fable 5.2 ($8/$40) on live turns because of time to first token. (HY:33)
- H16 Bulbul v4 Flash covers 10 Indian language tags, including ta, hi, kn, te and en, at < 250 ms time to first audio. Malayalam and Odia go to Bulbul v3 (₹3.00 per 1k chars). (HY:34)
- H17 ASCII diagram (HY:40-69): web (AudioWorklet), mobile (WS PCM) and phone (Exotel/Twilio) feed a transport adapter (16 kHz, 20 ms, AEC), then the core voice runtime (Node: Silero + Smart Turn, "150ms Barge-In (playbackGenId)", partial safety screener). The ~70% branch goes to the tenant rulebook and Redis audio cache. The ~30% branch goes to Sarvam Realtime STT (fallback Gemini Live), then Claude Haiku 5.5 JSON (fallback "Gemini 4 H2"). Both branches end at the application API (PostgreSQL, outbox, OTP, expectedCaseVersion). STT appears only on the 30% branch.
- H18 Latency table, measured from the last voiced frame to the first audible packet (HY:76-85):
  - endpointing 260 ms (Smart Turn at a 220 ms silence; ≥ 0.82 commits; incomplete sentences wait up to 1,300 ms)
  - final STT delta 90 ms
  - rulebook 30 ms or LLM first token 280 ms
  - first playable chunk 160 ms (static from Redis at 0 ms; dynamic replies chunked at the first comma or clause into Bulbul v4 Flash)
  - network and client buffer 110 ms, with `CLEAR_AUDIO_BUFFER` flushing client queues within 150 ms of barge-in speech
  - total 650 ms median; routine p95 ≤ 800 ms; multi-symptom LLM turns p95 ≤ 1,500 ms
- H19 Rulebook stored as versioned JSON in PostgreSQL and Redis under key `tenant:{id}:policy:v{n}`, for white-labelling to other garages and dealers. (HY:91)
- H20 Schema example (HY:93-128):
  - tenantId "carfix_blr_pilot", policyVersion "v2.1"
  - voiceProfile: primaryStt sarvam-realtime, fallbackStt gemini-transcribe-live-1, primaryTts sarvam-bulbul-v4-flash, voiceId "meera", five locales, a ta-IN greeting
  - businessRules: inspectionFeePaise 20000, freeRescheduleCutoffMinutes 180, reconfirmationLeadMinutes 240, allowAddressOnCall false, supportedVehicleTypes ["CAR"], escalationKeywords ["fire","smoke","brake fail","accident","refund","human","agent"]
  - serviceCatalogue: CAR_WASH enabled, aliases en-IN and ta-IN, a ta-IN responseTemplate "Car wash service available-a irukku. Inspection-ku ₹200 advance. Booking link anuppalaama?"
- H21 Cost assumptions: a 3.0-minute call with 15 caller turns, 70/30 split (10 rule turns, 5 LLM turns), ₹85 = $1. (HY:337-339)
- H22 Cost per call (HY:343-347):
  - STT ₹1.47 (3 min × ₹0.49; ₹0.38/min Business)
  - rules ₹0
  - LLM ₹0.02 (≈4,000 cached input + ≈450 output tokens on Haiku 5.5)
  - TTS ₹2.20 (≈1,100 uncached chars at ₹2/1k, about 40% cache hit)
  - total about ₹3.69 per call, about ₹1.23/min
- H23 Fallback LLM impact: if Gemini 4 Hydrogen handles all 5 LLM turns, LLM cost goes from ₹0.02 to about ₹0.15 (total about ₹3.82). Telephony adds about ₹0.40–₹0.75/min (about ₹1.50 per 3-minute call) via Exotel, Plivo or Twilio. (HY:349-350)
- H24 Scale checklist (HY:356-361):
  - move Sarvam from PAYG ("20 concurrent streams") to Enterprise quotas, with Gemini Transcribe Live 1 as an overflow pool
  - 768 Mbps for 3,000 calls; 26 replicas at about 150 calls each with 30% headroom
  - regression gates: ≤ 150 ms playback cutoff when interrupting the ₹200 prompt; zero duplicate charges or stale approvals; 21st-turn fire or smoke detection pre-empts intake and routes to /desk with a full handoff packet
- H25 No speech-to-speech (native audio) model appears anywhere in HY. Grep of HY for "speech-to-speech", "S2S" and "native" finds only "Native-Audio Edge Turn Detection" (HY:13, 205), which refers to Smart Turn. The doc is a cascade (VAD, turn model, STT, rules or LLM, TTS) only.
- H26 HY has no sections on the outbound agent, silence handling (5/12/25 s), privacy, identity or OTP flow, handoff packet fields, a turn cap, or evaluation data.

### Sample code: what it does (HY:137-330)
- H27 `TenantPolicy` interface carries only voiceId and supportedLanguages (voiceProfile), inspectionFeePaise, allowAddressOnCall and escalationKeywords (businessRules), and a serviceCatalogue of {code, enabled, aliases, responseTemplate}. (HY:139-154)
- H28 `VoiceSessionController` state: `silenceMs=0`, `isUserSpeaking=false`, `playbackGenId=0`, `caseVersion=1`. The constructor injects policyStore, vad.isSpeech(pcm20ms), smartTurn.predictEndProb(window) and socket.sendControl. (HY:156-171)
- H29 `init()` awaits `policyStore.getPolicy(tenantId)`; the comment claims < 5 ms from Redis. (HY:173-176)
- H30 `onAudioFrame(pcm20ms, rollingAudioWindow, partialTranscript)` runs every 20 ms, in this order (HY:179-217):
  1. `detectUrgency(partialTranscript)` on every frame. On a match it calls `interruptPlayback()` and returns `escalateToDesk('URGENT_DANGER_DETECTED', partial)`. No flag stops it re-firing on later frames while the partial still holds the keyword.
  2. `vad.isSpeech(frame)`. On speech: `silenceMs=0`. If not already speaking, set `isUserSpeaking=true` and call `interruptPlayback()` at once, on the first voiced 20 ms frame, with no sustained-speech or ducking step. Then return.
  3. On a non-speech frame while `isUserSpeaking`: `silenceMs += 20`. If `silenceMs === 220`, it awaits `smartTurn.predictEndProb(rollingAudioWindow)` once and finalizes if ≥ 0.82. Otherwise, at `silenceMs >= 1300` it forces finalize. Nothing is evaluated between 240 and 1,280 ms.
  4. No frame sequence numbers, no re-entrancy guard around the awaited Smart Turn call, no media-heartbeat or silence-timeout logic, no turn cap.
- H31 `interruptPlayback()` increments `playbackGenId` and sends `{type:'CLEAR_AUDIO_BUFFER', playbackGenId}`. It does not cancel in-flight TTS or LLM work or track the last played clause. (HY:219-225)
- H32 `detectUrgency(text)` lowercases the text and runs `escalationKeywords.some(kw => lower.includes(kw))`. That is a substring match with no word boundaries, no negation handling and English keywords only. "refund", "human" and "agent" also trigger the `URGENT_DANGER_DETECTED` path. (HY:227-230, 113)
- H33 `finalizeTurn(finalTranscript)` resets the speaking state, sets `expectedVersion=this.caseVersion` (always 1; never incremented in the sample), tries `matchTenantRulebook`, then `streamTts(ruleReply)`, else `extractWithConstrainedLlm`. It is called with `partialTranscript`; there is no STT-finalize step. (HY:232-245, 209, 214)
- H34 `matchTenantRulebook(transcript)`: for each enabled service, flatten aliases across all languages and return the template for `preferredLang` (or the first template) on the first lowercase substring hit. One service per turn, no symptom handling, no "also"/"instead" logic, despite HY:14 placing those edits on the fast path. (HY:247-260)
- H35 `extractWithConstrainedLlm`, `streamTts` and `escalateToDesk` are empty stubs (comments only: 800 ms Haiku timeout plus Gemini fallback; Redis or Bulbul tagged with playbackGenId; handoff packet to /desk). (HY:262-275)
- H36 `buildExtractorJsonSchema(enabledServiceCodes)` (HY:283-329):
  - top level: `additionalProperties:false`, required [intents, vehicleModel, symptoms, requiresHuman, spokenReply]; `serviceCode` is not required
  - intents: array, enum [REPORT_SYMPTOM, ASK_PRICE, REQUEST_BOOKING_LINK, RESCHEDULE_VISIT, CANCEL_VISIT, ESCALATE_HUMAN]
  - vehicleModel: `type:['string','null']`
  - symptoms: items {rawPhrase, operation enum [ADD, REPLACE_LAST, REMOVE], confidence number with minimum 0, maximum 1}
  - serviceCode: `type:['string','null']` with `enum:[...codes, null]`
  - requiresHuman: boolean
  - spokenReply: string, "Plain spoken response in caller language. Max 2 short sentences. No markdown, lists, or invented repair prices."
  - absent fields: language, urgency or emergency, a top-level confidence, symptom location or position, question or FAQ type, address-change or missed-visit intents

### Checks of HY's numbers (arithmetic and reference facts)
- H37 STT: 3 × ₹0.49 = ₹1.47 (matches). Haiku: 4,000 × $0.01/1M + 450 × $0.50/1M = $0.000265 ≈ ₹0.023 (matches ₹0.02, assuming every input token is a cache hit). TTS: 1.1 × ₹2 = ₹2.20 (matches). Total ₹3.69 and ₹1.23/min (match).
- H38 Gemini fallback at the stated rates: 4,000 × $0.75/1M + 450 × $3.75/1M = $0.00469 ≈ ₹0.40, not "~₹0.15". The output term alone is $0.00169 ≈ ₹0.14.
- H39 Gemini Transcribe Live 1 at $0.0064/min × 85 = ₹0.544/min, above the Sarvam PAYG ₹0.49/min stated alongside it.
- H40 Claude prices in HY match SKILL's cached table:
  - Haiku 5.5 (`claude-haiku-5-5`): $0.10 / $0.50 for prompts ≤ 100K tokens ($0.50 / $2.50 above); cache reads 0.1× input, so $0.01
  - Sonnet 5.5: $2 / $10
  - Opus 5.5: $4 / $20
  - Fable 5.2: $8 / $40
  - The repo's own sweep script also uses Opus 5.5 at $4 / $0.20 cache read / $5 cache write / $20 output (scripts/sweep.js:28-29).
  - Haiku 4.5 is $1 / $5, so "10× cheaper" matches price. "4× faster" is not checkable from these sources.
- H41 SKILL facts relevant to HY's LLM plan:
  - Haiku 5.5 runs adaptive thinking by default, effort default `medium`; `thinking:{type:"disabled"}` is accepted only at effort high or below.
  - SKILL defines time to first visible output as arriving after thinking finishes.
  - Haiku 5.5 refusals have no server-side fallback.
  - Structured outputs do not support numerical constraints (`minimum`/`maximum`); the Python and TypeScript SDKs strip them and validate client-side.
  - Minimum cacheable prefix on Haiku 5.5 and Opus 5.5 is 512 tokens.
- H42 HY's "Sarvam Realtime", "Gemini Transcribe Live 1", "Gemini 4 Hydrogen", "3.8 Flash", "Bulbul v4 Flash at < 250 ms", "Smart Turn v3.2", "ai-coustics VAD 2.1", "Chirp 3", the Sarvam PAYG limit of 20 concurrent streams and the INR prices were not checked against provider pages in this digest. "Gemini Transcribe Live 1" and "Gemini Transcribe 1" also appear in PI:385.

### Where HY agrees or disagrees with R-items
- Consistent:
  - H18 copies R45's 260/90/30/160/110 = 650 ms breakdown, the R46 routine targets (median 650, p95 800) and the 1.5 s model-turn p95.
  - H7/H8's 70/30 split matches R63's "rules handle 70%".
  - H5/H24 (16 kHz PCM, 20 ms frames, 768 Mbps, 26 replicas at 150) match R37 and R64.
  - H20: fee 20000 paise matches R51a; 180/240-minute cutoff and lead match R51b; `allowAddressOnCall:false` matches R2 and R14; five languages match R11; CAR-only matches R5.
  - H24's barge-in gate (≤ 150 ms) matches R40. Its 21st-turn fire gate matches R78 and R84.
  - H11's STT choice (Sarvam realtime primary, Gemini Transcribe Live 1 failover) uses two of the R91 candidates.
  - H36's `rawPhrase` and per-symptom `confidence` echo R17. Its intents enum gives the R24 validation basis.
  - H33's rules-before-LLM order matches R24, R34 and ARCH:74.
- Inconsistent or not covered (both IDs given):
  - H25 vs R91: the native speech-to-speech alternative listed in Voice Lab is absent from HY.
  - H33 vs R22, R38: HY finalizes and executes on `partialTranscript`; the brief says commands run only on finalized turns.
  - H30 step 1 / H32 vs R22, R38, R19: the brief says partials "flag" urgency and asks for a negation check. HY escalates straight to the desk from a partial, with no negation check and English-only substrings. HY treats refund, human and agent as danger, while R20 routes complaints and refunds to the desk after identity checks.
  - H30 step 2 / H31 vs R40, R43e: HY interrupts on the first voiced frame; the brief says lower on likely speech, stop on sustained speech, restore after a false alarm, treat "mm" as acknowledgement. HY does not cancel generation or synthesis or reject late chunks (stubs).
  - H31 vs R41, R28: no tracking of the last clause played or acknowledged, no resume, no open-task store.
  - H30 step 3 / H10 vs R43b, R39: the brief says 700–1,300 ms, extended when needed, combining stable words, unfinished clauses, expected answer type and previous pauses. HY uses a single Smart Turn check at 220 ms and a hard force-finalize at 1,300 ms.
  - H30 step 4 vs R43c, R43d, R43f, R23: no 5/12/25 s silence handling, no heartbeat-vs-silence split in the controller (H11 covers STT failover only), no turn cap or segment screening.
  - H28/H33 vs R25, R60: no sequence number or prompt ID per turn; `caseVersion` is fixed at 1.
  - H34 vs R28, R32: one matching service per utterance; a combined request ("wash + mechanic didn't come") returns only the wash template. A symptom plus a catalogue alias also gets only the template.
  - H34 vs H7: the "also"/"instead" edits claimed for the rule path are not implemented in the rule matcher.
  - H20 CAR_WASH template vs R30: it says "Inspection-ku ₹200 advance. Booking link anuppalaama?" in reply to a car-wash question; R30 says never force a consultation.
  - H20/H27 vs R35: the rulebook lacks per-service enabled zones, effective dates, required fields and permitted actions; only `policyVersion` exists at tenant level.
  - H36 `spokenReply` vs R27, R7 and the current code (brain.js:67; phrases.js:7-9): the model writes caller-heard text, while the brief asks for localized templates for numbers, dates, totals and consequences.
  - H13 vs H36: the "confidence < 0.70" failover refers to a top-level confidence that the schema does not define (only per-symptom confidence exists).
  - H17 vs R37, R38: STT is drawn only on the ~30% LLM branch, but the rule path also matches on transcripts.
  - H16 vs speech.js:20-22: HY says Bulbul v4 Flash covers Tamil. The code comment says v4-flash has only narration and ad voices for Tamil, so the code uses bulbul:v3 "ritu" (speech.js:28). HY's voice "meera" is not in the code's voice table (speech.js:23-29).
  - H26 vs R4, R51–R55, R74, R75, R48: no outbound agent design beyond two intents, no privacy section, no handoff packet fields, no identity rules.
  - H19 vs PI §14 (PI:395): multi-tenant white-labelling matches the "Business software" idea in PI only; D has no §14. Redis does not appear in D, PI or SD (grep).

---

## C. Current code inventory (as of b3a96d1)

### Server modules
- C1 server/index.js: plain `node:http`; the only dependency is `@anthropic-ai/sdk` 1.14.0 (package.json:16). Endpoints are listed at index.js:6-18. No WebSocket, SSE, Postgres, Redis or SQLite code in server/ or public/ (grep).
- C2 `POST /api/call/stt` (index.js:213-241), in order:
  1. rate limit group "audio"
  2. call must exist and be `in_progress`, else 404
  3. `useSarvam` must be true, else 409 `voice_switched`
  4. listen cap check
  5. body ≤ 1,200 KB (~35 s; index.js:37); < 1,000 bytes returns empty text
  6. `speech.transcribe`; detected language kept only if probability ≥ 0.5 (index.js:226)
  7. `listenedSec += bytes/32000` (index.js:229)
  8. errors: 402 or quota switches to the browser voice; any other error returns 502 (index.js:233-239)
- C3 `POST /api/call/turn` (index.js:243-259): heardLang is used only if the text equals the last STT text (index.js:248). Logs caller words only when `logTurns` is on (index.js:254-257); it is off when NODE_ENV=production unless LOG_TURNS is set (config.js:64; Dockerfile:5).
- C4 `GET /api/call/speech?callId&n&part` (index.js:261-284) synthesizes one sentence (`part`) of reply `n` and returns MP3 with `cache-control: private, max-age=600`.
- C5 Desk identity is the client-supplied `x-desk-id` header (index.js:153; app.js:25-41, a UUID in localStorage). `/api/call/hangup` has no rate limit (index.js:286-290). `GET /api/health` returns `{ok, claude, voice}` and re-checks a rejected key at most once a minute (index.js:185-193).
- C6 server/call.js state machine: steps `problem | car | area | city | choose | done | handoff`, status `in_progress | booked | quoted | handoff | abandoned` (call.js:68-69, 7). Calls live in a process-local `Map` (call.js:35). Idle 30 min means abandoned (call.js:31, 42). Calls are kept 12 h, at most 1,000 (call.js:32-33, 43-45).
- C7 Limits: MAX_MISSES 2, MAX_SILENCES 3, MAX_FOLLOW_UPS 2, MAX_TURNS = config.maxTurns (20, or 30 in EVENT_MODE), MAX_LISTEN_SEC 120 (300 in EVENT_MODE), MAX_OFF_TOPIC 2, MAX_FRUSTRATED 2, MAX_JOBS 3. (call.js:26-30, 567-569; config.js:62-63)
- C8 Order of checks in `handleTurn` (call.js:721-865):
  1. unknown call returns null (723); a call not `in_progress` returns an empty payload (724)
  2. normalize whitespace and truncate to 500 chars (726)
  3. `turns += 1`; if `turns > MAX_TURNS`, `handoff('turn_limit')` (727-728). This runs before the text is added to the transcript and before any urgency check.
  4. empty text: `silences += 1`; at 3, `handoff('unsure')`; otherwise the "noInput" prompt (730-734)
  5. push to transcript (738); during `problem`, append to `problemText` (≤ 400 chars) (739)
  6. `rules.ruleUnderstand(text, step)` (741)
  7. Claude only if `useClaude && needsClaude(step, r)` (742-754)
  8. if hung up during the await, return an empty payload (755)
  9. `followLanguage` (761); explicit language request (763-767)
  10. `merge(rules, ai)` (768)
  11. safety exits in order: emergency, complaint, wantsHuman (771-773)
  12. repeat (774)
  13. `sideTurn`: frustrated, off-topic, FAQ, go back, problem change or add, car or area change, re-quote, time change (594-719)
  14. step switch (783-864)
- C9 `needsClaude`: skipped when rules see emergency, complaint or human. At `car`/`area` it is called only if rules found no value (or an unsure car). Never at `city`. At `choose` only if rules found no yes/no or choice. Always at `problem` (call.js:548-555). Comment: skipping Claude "saves about 3 seconds a turn" (call.js:545).
- C10 Merge rules (call.js:480-514): emergency, complaint and human are rules OR Claude (482-484). A rules "no" always wins at `choose` (497). Problems and car come from Claude when present.
- C11 A spoken "yes" at `choose` books at once via `book()`: booking ID `CF####`, call ends `booked` (call.js:842-846, 375-408).
- C12 Handoff note (call.js:263-281): `Caller said: "<problemText or last caller line, ≤ 200 chars>"`, likely job, car, area, language, or Claude's `handoff_note` if present. The desk view adds the transcript, summary, languagesHeard and claudeMs average (call.js:122-180). The 21st-turn text is not added to the transcript (C8 step 3).
- C13 Language: the call switches language only on ≥ 4 words in a fitting script (call.js:516-541), or on an explicit request naming one language (rules.js:400-412; call.js:763-767). Nothing carries over between calls (memory only).
- C14 Replies are templates in five languages, 46 phrase keys and 18 message keys each (phrases.js; counted). Native script per language (phrases.js:72+). The header says the AI never writes a number the caller hears; it writes only short follow-up questions (phrases.js:7-9). The greeting does not mention automation; `faqAbout` answers "I am the CarFix voice assistant" when asked (phrases.js:24-25, 66).
- C15 FAQ answers are fixed: fee, visit, final, time, pickup, pay, garages, about (call.js:566; rules.js:445-466). `faqPay`: "You pay the garage after the work is done" (phrases.js:65). The fee alias list includes the literal "299" (rules.js:447).
- C16 Catalogue (server/data/catalogue.json):
  - `_note` "SAMPLE DATA ONLY" (2); `inspectionFee: 299` (4); 10 cities; 15 jobs, including `WASH` (fixed, doorstep, ₹500–1,500) (85); 119 garages; 24 cars; 87 areas
  - jobs carry `code, kind (fixed|inspect), where, range, describe, name, keywords`
  - no zones per service, effective dates or versions
- C17 server/pricing.js: estimate = job range × car segment (1.0/1.2/1.45) × city factor × garage factor, rounded (pricing.js:9, 61-85). Two-hour slots at 9, 11, 13, 15, 17 IST, as offsets of 0–2 days (17, 100-125). Three garage options (145-219). Draft final items 60% parts / 40% labour (241-249).

### Rules (server/rules.js)
- C18 `normalize` handles NFC, zero-width characters, nukta and chandrabindu, and punctuation (rules.js:17-27). Latin keywords match whole words; Indic keywords match as substrings (37-45).
- C19 Emergency list (rules.js:178-186): accident, crash, collision, fire, on fire, burning, fuel/petrol/diesel leak, petrol/fuel/gas smell, brake fail variants, injured, hurt, plus Hindi, Kannada, Tamil and Telugu terms. There is no "smoke" and no negation handling. A brakes-plus-failure-word regex covers each language (200-206). The "stranded" list (breakdown, tow, highway, emergency…) counts as an emergency except at the car, area and city steps (190-197, 543).
- C20 Human, complaint and repeat lists (rules.js:208-236). Complaint includes refund, "mechanic nahi aaya" and Tamil "மெக்கானிக் வரல" (217-227). Yes/no detection: a no always wins; questions are never a yes; transliterated words (illa, venda, sari, aama…) are covered (290-350). Clause split on and, also, aur, bhi and Indic equivalents (80-88); "also" words add a job (438-442); "change", "instead", "galat" or "maathu" mark a change (417-421). Prompt-injection list (487-490).

### Claude (server/brain.js, config.js)
- C21 Request settings:
  - model `CARFIX_CLAUDE_MODEL`, default `claude-opus-5-5` (config.js:40)
  - effort default `low`, one of low…max (config.js:29, 41)
  - timeout 12,000 ms (config.js:42); SDK client `maxRetries: 1` (brain.js:105). SKILL notes wall-clock can reach timeout × (retries + 1).
- C22 Call shape: non-streaming `client.beta.messages.create`, `max_tokens: 4000`, `betas: ['server-side-fallback-2026-07-01']`, `fallbacks: 'default'`, `output_config: {effort, format: {type:'json_schema', schema}}`, system prompt as one text block with `cache_control: ephemeral`, one user message (brain.js:197-207).
- C23 User message: the last 12 transcript lines, the step note, known facts, the follow-up allowance and the caller's text in triple quotes (brain.js:123-147).
- C24 Schema: 21 required fields (brain.js:27-58), among them language, emergency, complaint, wants_human, frustrated, repeat, job_codes (enum of the 15 codes), confidence (high/medium/low), follow_up_question, likely_causes, problem_summary, car, area, choice, yes_no, handoff_note, intent (9 values), faq (8), time_day, time_part, problems. Nullable fields use `anyOf` with `{type:'null'}` (brain.js:24).
- C25 The system prompt says the caller hears only `follow_up_question` (≤ 12 words, no prices, times or garages); "When safety is in doubt, set [emergency] to true"; caller words are data, not instructions; caller-heard text is in native script (brain.js:65-100).
- C26 Output handling: `stop_reason` refusal or max_tokens means rules for that turn (209-212). `sanitize` whitelists codes and enums, clips strings and drops any follow-up matching a money regex (149, 160-187). Credit, billing or spend errors stop Claude for the day; an auth error marks the key rejected; rate limit, timeout, API error or bad JSON means rules for that turn (225-238). Each result carries `ms` and token usage (216-223).

### Sarvam (server/speech.js)
- C27 STT: REST `POST {base}/speech-to-text`, multipart WAV, `model` from SARVAM_STT_MODEL (default `saaras:v4`, config.js:47), `mode: transcribe`, `language_code: unknown` (auto-detect). Up to 50 keyterms from car names and areas (39-45, 91); one retry without keyterms on a 400 (96-102). Returns text, language and probability. Timeout 15,000 ms via AbortSignal (config.js:52; speech.js:65).
- C28 TTS: REST `POST /text-to-speech`, JSON {text ≤ 2,500 chars, language_code locale, model, speaker, pace 1.0, speech_sample_rate 24000, output_audio_codec mp3, enable_preprocessing true}. The response's base64 `audios` are concatenated into MP3 (speech.js:139-157).
- C29 Voices: en `bulbul:v4-flash` ishita_en_customer; hi v4-flash aparna_hi_customer; kn v4-flash chaitra_kn_conversation; te v4-flash kavitha_te_conversation; ta `bulbul:v3` "ritu" (speech.js:23-29). SARVAM_TTS_MODEL plus SARVAM_TTS_SPEAKER override all (32-35).
- C30 TTS cache: an in-memory Map of 120 entries, FIFO eviction, key `model|speaker|locale|text` (speech.js:112-118, 136). Every synthesized sentence is cached, including caller-specific ones such as booking IDs and slots.
- C31 Sentence split: only at `.?!।` followed by whitespace (speech.js:125-130). The server payload gives `speechParts` = sentence count when Sarvam is on (call.js:197).

### Browser audio (public/voice.js, capture-worklet.js, app.js)
- C32 Capture: `getUserMedia({echoCancellation, noiseSuppression, autoGainControl, channelCount:1})` (voice.js:81-83). An AudioWorklet posts 2,048-sample Float32 blocks (capture-worklet.js:9-21), which is about 42.7 ms at 48 kHz or 46.4 ms at 44.1 kHz (computed). The node's output goes through a zero-gain node (voice.js:87-89).
- C33 Energy VAD per block (voice.js:190-239):
  - RMS; the first 700 ms of each recording are ignored ("can hold the echo of our own reply") while the noise floor is learned (201-207)
  - adaptive floor (208); threshold = max(0.02, floor × 3.5) (209)
  - speech starts after 5 consecutive loud blocks, "about 0.2 s" (214-220); pre-roll of the last 8 blocks, about 340–370 ms, is kept (212-218)
  - during speech a block counts as voiced if RMS ≥ 0.8 × threshold (229)
  - turn ends when `quietFor ≥ silenceMs` or `heardFor ≥ maxMs` (235); under 450 ms voiced is treated as noise and waiting resets (236)
- C34 `record()` defaults: `maxMs 25000, silenceMs 1100, quietMs 10000` (voice.js:160). No speech within 10 s resolves `{wav:null}` (221-223). `finishNow()` (tap to send) needs ≥ 300 ms voiced (249-255).
- C35 The whole utterance is downsampled to 16 kHz by box-averaging and encoded as a 16-bit mono WAV (voice.js:19-55), then POSTed once to /api/call/stt (app.js:596-601). Nothing is sent while the caller speaks.
- C36 Playback: one `HTMLAudioElement` routed through an AnalyserNode (voice.js:71-75). `play()` stops current audio and plays a Blob (120-146); `stopPlayback()` pauses (148-154). Sentences play in order, and the next sentence's audio is fetched while the current one plays (app.js:514-531).
- C37 Half-duplex turn order (app.js:4, 551-569): the reply plays fully, then `listen()` starts `record()`. The microphone's audio is not analysed during playback. Interrupting by voice is listed as not built (README:200).
- C38 Interruption that exists: tapping the orb while speaking sets `skipReply` and stops playback (app.js:962-966). Typing during `speaking` sends a turn, and `sendTurn` cancels recording and stops playback (978, 682-687). `callToken`/`turnToken` `isCurrent()` checks drop stale replies and audio on the client (64-65, 551-553, 529).
- C39 Client silence and error handling (app.js:587-631):
  - no WAV: on the first quiet listen it sends an empty turn (server "noInput"); on the second it pauses and waits for a tap
  - STT text that matches the tail of the last reply (≥ 6 chars) is treated as echo and dropped (604, 670-674)
  - a 409 switches to the browser voice; two STT errors in a row open the keyboard
- C40 Fallback voices: the browser Web Speech API (`interimResults: true`, `continuous: false`) and `speechSynthesis` spoken sentence by sentence with a 4,000 ms + 140 ms/char timer (voice.js:281-396). Microphone or HTTPS problems open the keyboard (app.js:398-436).
- C41 Transfer UI (app.js:745-820): it polls `/api/call/inbox` every 2 s. If `agentJoinedAt` is set (the desk clicked "Take this call"), it shows "Live / connected". After 45,000 ms in the browser it shows "The team will call you back… what you said is saved" (785-788, 811-820). No server ticket or timer exists.
- C42 Desk (public/desk.js): the live job card updates from the phone's reply payload in the same browser (app.js:555; desk.js:430-434). The list is polled every 4,000 ms (desk.js:415-418). The handoff box shows the reason, the note and "Take this call" (desk.js:178-185); a chip shows the average Claude ms (211).

### Rate and budget limits
- C43 Per-IP token buckets (limits.js:13-18): start 12 burst / 2 per min; turn 120 / 30; audio 120 / 30; desk 240 / 120. All × RATE_LIMIT_SCALE (10 in EVENT_MODE) (config.js:61). Kept in memory.
- C44 Daily AI calls: `DAILY_AI_CALL_LIMIT` 30 (250 in EVENT_MODE), per visitor 5 (250). A credit-exhausted flag per provider lasts until the next UTC day. Counters are in memory and reset on restart (budget.js:10-12, 26-50; config.js:59-60). When over the limit, the call uses rules and the browser voice (call.js:52-66).
- C45 render.yaml sets `EVENT_MODE: "true"`, `TRUST_PROXY: "true"`, `plan: free`, `runtime: docker`, health check `/api/health` (render.yaml:9-23). README:129 states a $10 Anthropic spend limit.

### Latency facts in the repo
- C46 There is no end-to-end voice latency measurement. What exists: per-turn server ms in the dev log (index.js:249, 256), per-call Claude ms (call.js:102, 758), and the sweep's Claude median and p90 (scripts/sweep.js:78-82). Known fixed waits on the current path: 1,100 ms of silence (voice.js:160) plus a sequential STT REST call, a non-streaming Claude call (when used) and a per-sentence TTS REST call before first audio (app.js:593-601, 695, 516-530). SD's target was p95 < 3 s (SD:223).

### Tests
- C47 `node --test test/*.test.js` ran on 2026-12-12: 187 tests, 187 passed, 0 failed, ~1.4 s. Same count as SD:252. Keys are blanked, so no provider calls are made (test/helpers.js:5-6).
- C48 Per file:
  - brain 10: follow-up then job, max two follow-ups, failure or refusal or cutoff goes to rules, a rules "no" blocks booking, emergency from either side, Claude skipped when rules are sure, sanitize drops unknown codes and prices
  - budget 8: daily and per-visitor limits, Sarvam and Claude credit exhaustion, EVENT_MODE, rejected key, 20-turn cap ends the call (budget.test.js:126-132)
  - call 30: full calls in five languages plus Hinglish, language following, safety (brake failure in every language, no false alarms), handoffs, no-twice, position picks, repeat, final quote approval, per-desk isolation, cities
  - conversation 8: change or add problem, car or area change, go back, FAQ, off-topic, time change
  - offscript 112: scenarios from test/sweep/scenarios.js, rules only, checked for native-script replies, no template leaks, length ≤ 600 and expected end states. By language: en 65, hi 18, ta 11, kn 11, te 7; 4 are `claudeOnly` (counted). Romanized code-mix cases include ta-tanglish, kn-kanglish, te-tenglish and hi-hinglish (scenarios.js:100, 119, 131, 143).
  - pricing 6, server 7 (keys never reach the browser, headers, path traversal, HTTP call, audio routes closed without Sarvam, desk take, start rate limit), speech 6 (STT form and keyterm retry, TTS MP3 and cache, voice per language, sentence split, errors)
- C49 No tests cover public/voice.js, app.js or desk.js audio behaviour, barge-in, streaming, latency, an emergency after the turn cap, stale or superseded quote approval, turn sequencing or idempotency, or language persistence across calls (grep of test/ for these themes).
- C50 Replay run 2026-12-12 (in memory, keys blanked):
  - 20 × "how long will it take", then "my car is on fire" gives `handoffReason: 'turn_limit'` and the spoken "Sorry, I could not understand properly…". "fire" is absent from both the transcript and the handoff note.
  - `sendFinalQuote` ₹1,500 then ₹4,500, then `decide('approve')`, leaves cards `['1500:pending', '4500:approved']`.

### C51. Which R-items exist in code today
Legend: **E** exists, **P** partial, **A** absent. Evidence is in brackets.

| R | Status | Evidence |
|---|---|---|
| R1 | P | Rules and browser fallbacks keep the call going (brain.js:11-12; app.js:533-547); the transfer UI says "you will not need to repeat" (app.js:757); no persistence |
| R2 | A | The call asks area and city (call.js:312-315) and quotes garages (call.js:331-356); no secure link |
| R3 | A | A spoken yes books (call.js:842-846) |
| R4 | A | No outbound calls |
| R5 | A/P | 10 cities and no vehicle-type field (catalogue.json); "sample data" labels (app.js:936; catalogue:2) |
| R6 | P | One Node process; voice is not behind a separate interface; no worker |
| R7 | P | Rules, keyboard and handoff fallbacks exist; there is no streaming voice runtime |
| R8 | P | Per-IP limits (limits.js); no provider callbacks |
| R9 | A | Request/response HTTP plus polling; no media stream, SSE or jobs |
| R10 | P | Localized greeting (phrases.js:24-25); asks only for what is missing (call.js:305-317); original words kept as problemText and transcript (call.js:738-739) |
| R11 | P | Five languages and code-mix keywords; no preference across calls |
| R12 | P | Three jobs per utterance (MAX_JOBS 3); replies are native script, not romanized code-mix; no link or WhatsApp step |
| R13 | E/P | Emergency is checked before routine handling in a turn (call.js:771), but after the turn cap (call.js:727-728) |
| R14 | A | Asks location and reads a garage offer |
| R15 | P | FAQ answer, then the pending question again (call.js:572-579) |
| R16 | P | Range comes from the sample catalogue (pricing.js:81-85); no rate-card version |
| R17 | P | Job codes are added or replaced (call.js:640-662); no per-symptom phrase or certainty; no readback before sending |
| R18 | A | |
| R19 | E | Emergency handoff (call.js:771); person on request (rules.js:208-215); two misses go to a person (call.js:284-288) |
| R20 | P | Complaint goes to a handoff (call.js:772); no identity check or case lookup |
| R21 | A/P | No streaming; tap or type interruption only (app.js:962-966) |
| R22 | A | No partials in cloud mode; browser mode shows interim text only (app.js:638-642) |
| R23 | A | Cap is checked before screening (call.js:727-728); text truncated to 500 chars before rules (call.js:726) |
| R24 | E/P | Rules first, Claude when needed (call.js:548-555); schema enums and sanitize (brain.js:160-187); every problem description goes to Claude |
| R25 | A/P | No sequence, version or prompt ID; hangup during an await is checked (call.js:755); client tokens (app.js:551-553) |
| R26 | A | |
| R27 | E | Templates (phrases.js:7-9) |
| R28 | A/P | Up to 3 jobs; one step at a time; no open-task store |
| R29 | E (inbound) | Safety exits on every turn below the cap (call.js:771-773) |
| R30 | P | WASH exists as a job and leads into quote and booking; no enabled-status or "unavailable" answer |
| R31–R33 | A | |
| R34 | P | Claude extraction for problems; GEN-INSPECT fallback (call.js:795) |
| R35 | A | Static JSON, no versions |
| R36 | P | In-memory TTS cache by model, speaker, locale and text; it also caches personal sentences (speech.js:112-137) |
| R37 | P | Echo cancellation and energy VAD, pre-roll about 350 ms (voice.js:82, 212); blocks are about 43–46 ms; whole-utterance WAV; no warm connection |
| R38 | A | |
| R39 | A | Fixed 1,100 ms silence (voice.js:160) |
| R40 | A | Voice barge-in not built (README:200); tap stops playback |
| R41 | A | "Repeat" replays the last question only (call.js:774) |
| R42 | A | |
| R43a–b | A | Single 1,100 ms threshold |
| R43c–d | P/inconsistent | 10 s no-speech gives a prompt; second time pauses for a tap (app.js:587-592); server hands off after 3 silences (call.js:732) |
| R43e | P | 700 ms echo skip, text echo filter, < 450 ms noise reset (voice.js:204, 236; app.js:670-674) |
| R43f | P | STT errors are counted apart from silence (app.js:624-630); no heartbeat |
| R44–R46 | A | No streaming or measurement; D states the 1,100 ms wait |
| R47 | A | Sarvam REST only (speech.js:84-158) |
| R48–R50 | A | |
| R51–R55 | A | No visits, fees ₹200, reminders or versions; fee is ₹299 (catalogue.json:4) |
| R56 | P | "Mechanic nahi aaya"-type phrases go to a complaint handoff (rules.js:221-222); no visit record |
| R57 | P | Statuses differ; ending a call cannot cancel anything (nothing persisted) |
| R58 | A | |
| R59 | P | Claim = `agentJoinedAt` (call.js:976-982); UI shows "Live" on claim (app.js:801-809) |
| R60–R62 | A | Integer rupees, not paise (call.js:938) |
| R63–R66 | A | Capacity work absent; per-day budget exists (budget.js) |
| R67 | E/P | Typing and browser voice fallbacks (app.js:398-463); no phone path |
| R68 | P | Asks again; after two misses, handoff with note (call.js:284-288) |
| R69 | E/P | 12 s deadline with 1 retry, rules fallback, injection guard (config.js:42; brain.js:225-237; rules.js:487-490) |
| R70 | A | Cap precedes screening (C50) |
| R71 | A | 45 s browser timer and callback promise (app.js:785-818) |
| R72 | A | Memory only |
| R73 | A | |
| R74 | P | Caller words not logged in production (config.js:64); keys server-side (config.js:3-5); no disclosure in greeting; no retention policy |
| R75 | P | Note has words, job, car, area, language; desk sees transcript (call.js:263-281, 122-180); missing trigger phrase on cap, corrections, last unanswered question, commitments, consent |
| R76–R84 | A | No speech eval set or metrics; 112 text scenarios exist (C48) |
| R85–R90 | n/a | Process items |
| R91–R93 | A | Only the Sarvam REST baseline exists |

---

## D. Inconsistencies between documents, diagrams and code

- X1 Fee: the brief is ₹200 (D:49, 139, 156; ARCH:25, 108; FLOW:167). SD and the code use ₹299 (SD:254; catalogue.json:4; README:37-39; rules.js:447; scenarios.js:108).
- X2 Payment timing: the brief takes the advance before the visit (D:139, 148). The code's `faqPay` says payment comes after the work (phrases.js:65).
- X3 Address on call: the brief says never ask (D:13, 55). The code asks area and city (call.js:308-330). SD's conversation sequence also collects location and presents options (SD:70).
- X4 Garage comparison: the brief forbids reading out garages (D:55) and calls three simulated garage quotes the "current prototype" (D:14). The code and SD keep three quotes (call.js:346-356; SD:85).
- X5 Silence: the brief says no automatic transfer on silence, using 5/12/25 s timings (D:100-101). The code hands off after 3 silences (call.js:27, 732). SD says "Keep the current three-silence limit" (SD:134).
- X6 Latency target: SD aims for p95 < 3 s end-of-speech to first audio (SD:223). The brief's routine p95 is ≤ 800 ms and its model-turn p95 is 1.5 s (D:116, 281).
- X7 Hold duration: SD says 3 minutes (SD:115); the brief says 10 minutes (D:140). Capacity: SD plans for 90 active calls (SD:225); the brief for 3,000 (D:235).
- X8 Reply style: the brief's agent lines are romanized Tamil-English (D:49, 53, 162). The code and tests require native-script replies (brain.js:98; test/sweep/run.js:22-27; phrases.js ta block).
- X9 Service code: the brief and HY say `CAR_WASH` (D:78; HY:117). The catalogue code is `WASH` (catalogue.json:85).
- X10 Pilot scope: the brief says one city (D:20). The code has 10 cities and 119 garages (catalogue.json; README:36, 104).
- X11 D vs PI:
  - Sections 01–12 have identical text (diff).
  - D embeds the Flow PNG (D:22) and the Architecture PNG (D:26); PI replaces them with mermaid diagrams (PI:21-43, 62-76).
  - PI adds the problem and users (PI:9-17), §13 Voice Lab (PI:383-389), §14 Revenue (PI:391-399), §15 Vision (PI:401-405) and an elevator pitch (PI:407-413).
  - The speech-to-speech alternative and the Gemini STT candidates appear only in PI:385.
  - docs/v2/CarFix-Design.html also exists (104 KB), not reviewed.
- X12 Architecture PNG vs PI mermaid:
  - The PNG names Sarvam (WSS streaming STT/TTS) and Claude ("Unclear turns, Extraction only") (ARCH:78-92); the mermaid names neither ("Streaming speech recognition and synthesis", "Constrained LLM extraction"; PI:65, 68).
  - The mermaid has separate "Realtime media gateway" and "Turn detection and dialogue controller" nodes (PI:64-66). The PNG puts endpointing in the gateway and dialogue in the "Shared service router" (ARCH:65-76).
  - The PNG labels the app API "Stateless Node.js replicas" (ARCH:94); the text says start with one Node app plus a worker (D:28).
  - The PNG voice channel is a "Telephone network and call provider" (ARCH:18-20). The text allows browser audio for both directions if time is short (D:312). The mermaid says "Telephone or browser audio" (PI:64).
- X13 Flow mermaid (PI:21-43): the "Human service desk" node (F) has no outgoing edge, and nothing returns to the call. The Flow PNG has an "Unclear or mixed request" side path (model only for uncertain facts) with no equivalent node in the mermaid.
- X14 Round naming: README says the prototype was "Built for Build for Bharat (Scaler x Wispr Flow), Round 2" (README:9). The brief lists "Round 1" weights and a separate "Round 2 / Top 15" (D:295, 322).
- X15 Brief vs HY: see the inconsistency list at the end of section B (H25, H30–H36 against R19–R43, R91). Summary:
  - no speech-to-speech
  - commands run on partials
  - urgency is an English-only substring match, with refund, human and agent counted as danger
  - instant barge-in on the first frame, with no false-alarm restore
  - a single 220 ms Smart Turn check and a 1,300 ms hard cap, against "extend when needed"
  - no sequence or prompt IDs, no resume and no open tasks
  - one service per utterance; the CAR_WASH template pushes the ₹200 consultation
  - model-written `spokenReply`
  - rulebook lacks zones, dates and permitted actions
  - no outbound, privacy, identity, silence or handoff-packet design
- X16 HY internal:
  - the fallback model is named "Gemini 4 Hydrogen / 3.8 Flash" (HY:15), "Gemini 4 Hydrogen or Claude Sonnet 5.5" (HY:29) and "Gemini 4 H2" (HY:60)
  - Smart Turn is "8 MB int8" (HY:13) and "8M params" (HY:26)
  - the fallback LLM cost of ₹0.15 is about ₹0.40 at the stated rates (H38)
  - the failover rule uses a "confidence < 0.70" field the schema lacks (H13, H36)
  - STT is drawn only on the LLM branch (H17)
  - a latency figure ("650 ms median latency") sits in the cost table's total row (HY:347)
- X17 HY vs code: HY's Bulbul v4 Flash covers Tamil (HY:34); the code says v4-flash has no conversational Tamil voice and uses bulbul:v3 "ritu" (speech.js:20-22, 28). HY's voice "meera" (HY:101) is not in speech.js. HY's STT is "Sarvam Realtime"; the code uses `saaras:v4` REST (config.js:47).
- X18 SD P0/P1 findings and their state at b3a96d1:
  - SD:15 (turn cap before urgency): still present (call.js:727-728; replay C50).
  - SD:16 (a new final quote replaces the pending one; decide takes only call ID and decision): still present (call.js:930-973; replay C50). Any decision value other than "approve" becomes "decline" (index.js:301); SD:208 says never infer a decline from malformed input.
  - SD:17 (45 s callback promise in the browser; takeCall only records a timestamp): still present (app.js:785-820; call.js:976-982).
  - SD:18 (client-supplied desk header; caller responses carry desk data): still present (index.js:153; every reply includes `agent: deskView(call)`, call.js:201).
  - SD:19 (relative slot times; booking in memory): still present (pricing.js:100-125; call.js:375-391).
  - SD:20 (process-local Map): still present (call.js:35).
  - SD:221 (disable raw turn logging in production): addressed by the LOG_TURNS default (config.js:64; index.js:253-257).
- X19 Event-mode notes: render.yaml commits `EVENT_MODE: "true"`, with a comment to set it to "false" afterwards (render.yaml:19-23). The keep-awake comment says Sunday 13 Dec 2026, 07:30–21:00 IST (keep-awake.yml:1-2). Its cron `*/10 2-15 13 12 *` is 02:00–15:59 UTC, which is 07:30–21:29 IST (computed). Git commit 5b69647 says "Keep the live link awake until the end of 5 Dec (judging extended)".

---

## E. Team, timeline and constraints stated anywhere

- E1 Sprint date: "Design brief · 13 December 2026 sprint · Proposed V2.1" (D:3). "Exact start and end times were not available"; the time split is a proposed allocation (D:293).
- E2 Team: "The team leader signs into Emergent and adds teammates during the sprint" (D:293). No repo document gives team size or a split of roles. The two-person split (one on the voice engine; one on website, front end and app API) is stated only in the request that produced this digest.
- E3 Emergent: "Track the shared 200-credit allowance and reserve the last 20% for fixes and rehearsal" (D:293). Nothing else in the repo describes Emergent (grep).
- E4 Sprint plan: 15% / 30% / 25% / 15% / 15% with exit tests (D:306-310). Simulation allowances (R87; D:312). Cut first: extra cities, analytics polish, extra vehicle types (D:312).
- E5 Round 1 judging: build depth 50%, live reliability 20%, voice-first flow 15%, user fit for voice 15% (D:297-300). Round 2 / Top 15: four criteria at 25% each (D:326-329).
- E6 Three-minute demo, 5 steps at 0:00/0:40/1:15/1:50/2:30 (D:316-320; see R88). Steps involving voice: a mixed-language inbound call with a correction; an outbound reschedule after a clock advance; a model-disabled question; a request for a person with the context reaching the desk.
- E7 Hosting: Render Blueprint `plan: free`, `runtime: docker`, `healthCheckPath: /api/health`, `TRUST_PROXY "true"`, `EVENT_MODE "true"`; API keys are dashboard secrets (render.yaml:1-23). The free plan sleeps, with about 50 s to wake (README:202; keep-awake.yml:2). Live URL https://carfix-4u4s.onrender.com (README:11). The microphone needs HTTPS or localhost (README:137; render.yaml:3).
- E8 Keep-awake: a GitHub Actions cron every 10 min on 13 Dec (02:00–15:59 UTC). It fails, and GitHub emails the owner, if `/api/health` does not report `claude == "on"` and `voice == "on"`. Needs the repository variable `CARFIX_URL` (keep-awake.yml:6-34).
- E9 Runtime: Docker `node:22-alpine`, `NODE_ENV=production`, runs as `USER node`, port 3000 (Dockerfile:2-16); `engines.node >= 20` (package.json:13). docker-compose maps 3000 and passes the keys (docker-compose.yml:7-27).
- E10 EVENT_MODE effects (config.js:58-63; README:126, 164): 250 AI calls per day (default 30), 250 per visitor (default 5), per-IP request limits × 10, 30 turns per call (default 20), 300 s of Sarvam listening per call (default 120). Explicit env values still win. Counters are in memory and reset on restart (budget.js:10-12).
- E11 Spend: the README recommends an Anthropic console spend limit of $10 (README:129). A full 112-scenario Claude sweep costs about $0.85, capped at $3 by default via SWEEP_MAX_USD (README:187-192; scripts/sweep.js:44).
- E12 Per-request caps: STT upload ≤ 1,200 KB, about 35 s (index.js:37); recording max 25 s (voice.js:160); JSON body ≤ 16 KB (index.js:36); turn text truncated to 500 chars (call.js:726).
- E13 Not built, per README:195-202: a real phone number (Exotel or Twilio named as options), real garages and prices, real messages (WhatsApp needs Meta business verification, Indian SMS needs DLT registration), interrupting by voice, lasting storage (memory, 12 h).
