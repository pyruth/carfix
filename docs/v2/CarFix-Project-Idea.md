# CarFix / Voice-first service marketplace

**Design brief · 13 December 2026 sprint · Proposed V2.1** 

CarFix connects vehicle owners with mechanics for doorstep inspections. A caller can describe three symptoms in one sentence, ask about cost and leave with a case they can act on. The customer chooses where and when, the mechanic determines the repair price, and the customer authorizes the work. The service desk owns exceptions across all three stages.

**Product promise** Give the caller a useful answer or a clear next step without asking them to repeat the story. Preserve that promise even if speech recognition, a payment or a transfer fails.

## The problem and the people we serve

A driver might hear an engine rattle, notice a soft tyre and feel a rough ride without knowing which repair to request. Asking the driver to choose a repair category before describing the problem creates friction and can send the wrong mechanic. Customers also need to know how much they are committing to and what happens if the mechanic never arrives.

A mechanic working on a vehicle cannot always answer a new call. A busy service desk spends time repeating prices, collecting addresses, arranging visits and resolving missed appointments. Small garages lose potential bookings while larger operators have to staff multiple languages and manage peak demand.

**Primary users** Vehicle owners who prefer speaking to filling in forms, including customers unfamiliar with automotive terminology. The first pilot focuses on cars. Add bikes as qualified mechanics and vehicle-specific catalogues become available.

**Business buyers** Start with multi-branch garages and doorstep service operators that can measure missed calls, completed visits and customer support costs. Independent mechanics, dealerships, wash providers and fleet operators are additional potential customers.

## How one case moves through CarFix

```mermaid
flowchart TD
    A["Customer calls"] --> B["Shared voice router"]
    B --> C["Answer service questions"]
    C --> D{"Anything pending?"}
    D -->|Yes| B
    D -->|No| E["End call"]
    B -->|Complex or urgent| F["Human service desk"]
    B -->|New visit| G["Confirm symptoms and vehicle"]
    G --> H["Send link and verify OTP"]
    H --> I["Review issues, map and slot"]
    I --> J["Verify ₹200 and confirm visit"]
    J --> K["Reconfirmation call"]
    K -->|Move| L["Swap slot and update reminder"]
    L --> K
    K -->|Cancel| M["Confirm fee consequences"]
    K -->|Attend| N["Mechanic checks in"]
    N -->|Missed visit| O["Dispute and recovery"]
    B -->|Existing complaint| O
    N -->|Inspection| P["Itemized repair quote"]
    P -->|Approved| Q["Repair and invoice"]
    P -->|Declined| R["Close without repair"]
```

## 01 / What changes from the prototype

| Area | Current prototype at b3a96d1 | V2 decision |
| :--- | :--- | :--- |
| Inbound conversation | Collect area, compare sample garages and book by voice | Answer queries, gather symptoms and model, confirm a summary and send a secure link. Never ask for the address on this call. |
| Marketplace | Three simulated garage quotes | Sell an inspection slot backed by real capacity. Match a qualified mechanic. The repair quote follows inspection. |
| Interfaces | Caller and desk share a screen | One responsive web application with customer, service desk and mechanic routes. Each role gets a different server response. |
| Commitment | A spoken yes creates a booking | A yes authorizes the next step in context. Only a verified advance and reserved capacity confirm the visit. |
| Follow-up | Browser-driven demo states | A scheduled outbound agent can confirm, reschedule or cancel an existing visit. |
| Approval | Desk enters a final price, caller decides by call ID | Assigned mechanic submits an immutable revision. Approval binds to that exact revision and amount. |

**Pilot boundary** Demonstrate one city, one car and one serviceable zone. Model vehicle type and mechanic skills explicitly so bikes can be enabled after validating coverage. Unsupported vehicles go to a person. The sample tariff, data and simulated integrations must be visible as such.



## 02 / Architecture and ownership

```mermaid
flowchart TD
    A["Telephone or browser audio"] <--> B["Realtime media gateway"]
    B <--> C["Streaming speech recognition and synthesis"]
    B <--> D["Turn detection and dialogue controller"]
    D <--> E["Rulebook and cached audio"]
    D <-->|Unclear requests| F["Constrained LLM extraction"]
    D <--> G["CarFix application API"]
    H["Customer, desk and mechanic views"] <--> G
    G <--> I[("PostgreSQL and transactional outbox")]
    I <--> J["Background workers"]
    J --> K["Reminders and notifications"]
    J --> B
    G <--> L["OTP, maps and payment providers"]
```

The diagram shows deployment boundaries. Start the sprint with one Node application and a worker using the same codebase. Keep the voice runtime behind its own interface so production can scale audio sessions separately from web traffic. PostgreSQL owns durable business state. A live audio socket belongs to a single voice process only while connected.

| Component | Owns | Failure boundary |
| :--- | :--- | :--- |
| Public gateway | Audio routing, web traffic, provider signature checks and limits | Reject invalid callbacks. Preserve interactive calls before admitting low-priority jobs. |
| Voice runtime | Streaming recognition, speech playback, interruption, language and turn order | Fall back to approved prompts, rules, keypad or a human. It cannot commit a price or approve work. |
| Application API | Identity, roles, intake, coverage, slot holds, payments, work orders and support | Enforce every state change in a database transaction. A web page or model can only request a change. |
| PostgreSQL | Cases, appointment capacity, quote versions, consent, ledger, scheduled jobs and events | Save the change and outgoing event together. If writes fail, give no new confirmation. |
| Worker pool | Timed calls, receipts, retry, partner status checks and reconciliation | Lease jobs by priority. Recheck the current visit version before every side effect. |
| Staff and operations | Human bridge, manual review, disputes and overdue work | A named owner takes responsibility for every unresolved exception. |

**Two communication paths** Live voice uses a bidirectional media stream and short API requests. Slow work uses durable jobs. An existing call should never wait for an email provider, a map lookup or an outbound reminder. Push authorized case changes to the three views over server-sent events. After reconnect, fetch the current record and resume from the last event ID.

## 03 / Voice is the front door

### Inbound agent

Start with a short greeting in the caller's language. Use one service conversation for every ordinary request. Public facts require no login. Preserve the original words and each symptom independently. Ask only for missing information. Support English, Tamil, Hindi, Kannada and Telugu, including mixed speech. Keep explicit language preference across calls.

**Caller** “En Swift engine-la different sound varudhu. Tyre konjam flat-a irukku. Suspension-um romba rigid-a irukku. Evlo aagum?”

**Agent** “Swift-la engine sound, tyre pressure kammi, suspension hard-a irukku. Moonum note pannitten. Consultation-ku ₹200 advance. Repair cost mechanic paathuttu solluvaanga. Indha number-ku booking link anuppalaama?”

**Caller** “Tyre issue back left. WhatsApp-la anuppunga.”

**Agent** “Back left tyre-nu update pannitten. Link-la address, time select pannalaam. Repair start panna unga approval venum.”

Before giving any routine answer, check whether the caller reports immediate danger. If the model or tariff is unknown, say which fact is missing. Never convert a symptom into a confirmed diagnosis. Do not ask for the location, read out a list of garages or require a payment during intake.

| Caller intent | Action | Stop condition |
| :--- | :--- | :--- |
| Service question inside any turn | Look up the current rule or service code, answer and return to unfinished tasks. | Close only when the caller has no pending request. |
| Wants an estimate | Explain inspection fee versus uncertain repair cost. Only provide a range from a current, applicable rate card. | Never invent an exact repair total. |
| Multiple issues or corrections | Keep one issue per symptom with source phrase and certainty. “Also” adds, “instead” replaces. Confirm ambiguous edits. | Read back the corrected facts before sending. |
| Different vehicle or second owner | Split cases by vehicle. Verify the recipient separately from the caller when needed. | Never expose another customer's history. |
| Urgent, complex or low confidence | Detect danger first. Offer a person immediately on request, after two failed clarifications or when judgment is required. | Transfer with context. No ordinary sales prompt during danger. |
| Existing visit, complaint or refund | Verify identity before retrieving private details. Route disputes to the desk with the case reference. | No automatic refund promise or duplicate booking. |

### Realtime turn handling

Stream short audio frames. Detect speech boundaries and echo. On interruption, stop playback, invalidate queued audio and listen. Use partial recognition to flag possible urgency, and finalized turns to execute commands. Screen each segment before truncation and before the turn cap. Check rules first for clear requests. Use a constrained model only when ambiguity remains. Validate its output against supported intents, facts and the current call mode.

Each turn carries call ID, sequence number, expected case version and prompt ID. A late model reply cannot overwrite a correction or a hangup. A bare “yes” after an interruption is ambiguous. Replay the relevant terms first. Use short localized templates for numbers, dates, totals and consequences.

### One router, multiple tasks per utterance

A turn can contain a price question, an address edit and an interrupted booking. Store open tasks, confirmed slots, original phrases, uncertainty and the last clause actually played. Do not force one label per utterance. Keep emergency and human escalation available on every turn, including during a reminder.

| Route | Example | Handler |
| :--- | :--- | :--- |
| Public service catalogue | “Car wash irukka? Evlo?” | Match multilingual aliases to a stable service code such as CAR_WASH. Read enabled status and current policy. If unavailable, say so. Never invent a rate or force a consultation. |
| Authenticated visit action | “Address maathanum” | Verify ownership, select the right visit, send an edit link, recheck travel and coverage. Keep the old booking until the change is confirmed. If already dispatched, ask the desk to coordinate. |
| Combined request | “Wash available-a? Also mechanic varala” | Prioritize the missed visit. Read independent catalogue facts concurrently. Give one ordered answer and ask which remedy the caller prefers. |
| Ambiguous correction | “Illa, adhu vendaam” | If more than one thing could be cancelled, ask which one. No side effect until clear. |
| Novel symptoms | “It jerks only after rain” | Use constrained extraction only when local rules cannot resolve the request. Escalate complex diagnosis or persistent ambiguity. |

**Rulebook contract** Store service code, supported aliases and scripts, enabled zones, effective dates, approved answer text, required fields, permitted actions and version. Cache public answers and common audio by language, voice and policy version. Invalidate on change. Fetch private state live. Do not cache personal audio or answer stale price questions from generic memory.

### Listening, interruption and resumption

1. **Capture continuously during an active call.** Send 20 ms sequence-numbered frames on a warm connection. Keep a short in-memory pre-roll to preserve first syllables. Use echo cancellation and voice activity detection (VAD). Discard transient buffers after the turn.
2. **Process in parallel.** As recognition updates partial text, check urgency, negation and service aliases, and prefetch safe catalogue facts. Revisions replace earlier partials. Never submit payments, send messages or edit appointments on a partial transcript.
3. **Decide when the turn ends.** Combine voice activity, stable words, unfinished clauses, expected answer type and the caller’s previous pauses. An audio chunk boundary is never a turn boundary.
4. **Interrupt playback.** On likely caller speech, lower playback immediately. On sustained speech, aim to stop audible output within 150 ms of speech onset. Clear browser and provider buffers, cancel generation and speech synthesis, and advance a playback generation ID. Reject late chunks. Preserve already committed business actions.
5. **Merge and resume.** Track last audio acknowledged by the player. Answer the new query, then resume only the unfinished relevant clause. “Continue” resumes from there. If the interruption changed the request, drop superseded content. If a fee or cancellation warning was cut off, repeat it before accepting a decision.

**Example** The agent is explaining the ₹200 consultation when the caller interrupts, “Oru second, address change pannalama? Car wash irukka?” Stop audio. Look up wash availability while checking the current booking stage. Explain the address edit link and actual catalogue result, then ask whether to continue the original booking. Avoid re-reading the full script.

| Observation | Initial tuning value | Behavior |
| :--- | :--- | :--- |
| Short, complete answer with stable recognition | 220 to 320 ms pause | Finalize if the active prompt is unambiguous. |
| “Engine sound… and…” or slow speaker | 700 to 1,300 ms, extend when needed | Wait for the next phrase. Do not talk over a thinking pause. |
| No input after a question | Around 5 seconds, longer if asked to wait | Gently ask whether the caller needs time. Never escalate on a single gap. |
| Still quiet | Around 12 seconds, then 25 seconds | Offer keypad, text or a person, then save the draft and end politely if still silent. No automatic transfer, cancellation or approval. |
| Echo, a cough or brief backchannel | Use echo reference and speech confidence | Restore playback if false alarm. Treat “mm” as acknowledgement only. A clear stop is honored immediately. |
| Missing packets or speech provider outage | Check media heartbeat separately | Explain a connection problem and offer fallback. Do not count network failure as silence. |

**Latency budget** Measure from the last voiced caller frame to the first meaningful audio heard by the caller. The current cloud path in public/voice.js waits 1,100 ms by default before public/app.js posts a WAV file. The proposed path streams while the caller is speaking. Keep recognition and synthesis sessions warm. Cache stable public phrases. Keep the model out of routine turns.

| Remaining critical path after speech | Example budget |
| :--- | :--- |
| Adaptive end of turn | 260 ms |
| Final recognition delta | 90 ms |
| Local rules and prefetched data | 30 ms |
| First playable synthesized chunk | 160 ms |
| Network and playback buffer | 110 ms |
| Example total | 650 ms |

**Pilot goals** On clear routine turns, target 500 to 800 ms, with median at or below 650 ms and p95 at or below 800 ms. Ambiguous turns intentionally wait longer. Track model-dependent turns separately with an initial p95 goal of 1.5 seconds. These are budgets, not measured provider guarantees. Do not count filler audio. Compare end-of-turn errors, overlap duration, interrupted speech stop time, recovery correctness and model calls per completed task across languages, browsers and real phone lines.

**Integration references** [Sarvam streaming transcription](https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/realtime-streaming) and [Sarvam streaming synthesis](https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/streaming-api/web-socket). Validate model, language, quota and media-buffer behavior in the selected environment.

## 04 / One web app, three interfaces

| Customer /customer | Service desk /desk | Mechanic /mechanic |
| :--- | :--- | :--- |
| Verify phone OTP and open the intended case | See active calls, language, urgency and waiting time | Sign in and see only assigned visits |
| Review and correct model and every symptom | Read original words alongside extracted facts | Accept or decline assignment with a reason |
| Drop a map pin, add entrance details or type an address | Resolve unsupported zones and dispatch exceptions | Update en route, arrived and inspection status |
| Choose an available date and time | See payment state, missed calls and expiring holds | Record findings against each reported symptom |
| Pay advance, see receipt and manage visit | Claim a transfer, bridge audio and schedule a callback | Add newly discovered work, parts, labour and optional evidence |
| Approve a quote or open a dispute | Review price disputes and reconciliation tasks | Wait for authorization before starting the approved scope |

**Identity boundary** Send an opaque, expiring case link by the caller's chosen channel. A link locates a case but cannot authorize access. Verify the phone number with OTP, match it to the intended recipient and issue a scoped session. A forwarded link alone reveals nothing. For email, use a verified address or ask for one only if the caller chooses email. Do not infer it from a phone number.

**Access and inclusion** Support an address search, PIN code and landmark when map access is denied. Offer staff-assisted scheduling and an accessible payment link when a caller cannot navigate the form. An agent may prepare a booking but cannot enter an OTP for the customer, approve a repair or claim payment without evidence. Keep exact addresses hidden from unassigned mechanics.

## 05 / From case to confirmed inspection

1. **Save intake.** Commit the confirmed summary, contact permission and a delivery job. Say “I’ve requested a link” while delivery is pending. Offer a reference and another consented channel if delivery fails.
2. **Verify and locate.** The customer edits the summary and confirms a service address. Recalculate coverage on every location or vehicle change. Unsupported locations get an honest unavailable message and optional desk review.
3. **Offer real availability.** After map confirmation, show one calendar. Filter by skill, zone, travel, equipment, working hours and current holds. Every consultation costs ₹200, paid in advance. No additional inspection balance.
4. **Hold a window.** Temporarily lock one eligible resource window. An illustrative ten-minute hold has a visible expiry. A database constraint prevents overlapping assignments to the same resource. Recheck capacity and rate version at checkout.
5. **Collect the advance.** Create one hosted payment order per checkout attempt. Verify the provider result server-side, matching order, currency and amount. In one transaction convert the hold into a visit, post the ledger entry, schedule reconfirmation and queue a receipt. A payment screenshot or browser redirect is insufficient.
6. **Confirm and dispatch.** Send the date, IST window, ₹200 paid, zero consultation balance, change deadline and management link. If capacity requires external acceptance, show pending until accepted. Reassign declined jobs only to equivalent qualified capacity. Obtain consent for any time, fee or scope change.

### Proposed demo policy

| Scenario | Behavior |
| :--- | :--- |
| Single consultation | ₹200 paid in advance. No further inspection fee. Repair work is quoted separately. |
| Reconfirmation | Call four hours before the visit. Allow a free move until exactly three hours before the visit, measured by the server. |
| On-time reschedule | Transfer the advance once to the replacement booking. Secure the new slot before releasing the old one. |
| Late reschedule | Proposed demo rule: original advance is forfeited, new advance required. Read the consequence and obtain confirmation before initiating any change. |
| Customer cancellation | Requested policy: advance retained even before cutoff. Explain the exact amount at checkout and before cancellation. Require a separate affirmative response. |
| Platform or mechanic failure | Offer an equivalent replacement or return the advance. Never apply the customer cancellation penalty automatically. |
| Duplicate debit, unresolved charge or disputed service | Reconcile the provider ledger and route unresolved cases to staff. Keep these separate from voluntary cancellation. |

The ₹200 consultation fee is fixed for this design. The four-hour reminder, three-hour cutoff and late-change treatment are proposed settings. Snapshot the displayed terms at checkout. Provider failures and contested no-shows follow the dispute path, never the voluntary cancellation rule.

## 06 / Outbound agent with restricted permissions

**Example** A 3 pm appointment triggers an 11 am call. The free-change deadline is noon IST. The customer has an hour to act. At exactly noon the free rule still applies. A timely request gets a short protected window to finish choosing a replacement. Do not penalize a customer for CarFix processing delays.

**Opening** “Vanakkam, CarFix-lendhu pesuren. Innaikku 3 manikku inspection irukku. Neenga available-a, illa time maathanuma?” Verify the intended recipient before sharing private details. For voicemail and wrong recipients, disclose no address, vehicle issue or payment information.

| Input | Permitted action |
| :--- | :--- |
| “Yes, I’m available” | Mark reconfirmed once and email the updated confirmation to a verified address. Use the selected channel when email is unavailable. Never treat that yes as approval of a repair. |
| “Tomorrow evening works” | Fetch available windows. Read back date, price impact and exact slot. Commit the swap only after confirmation. A paid change uses secure checkout. |
| “Cancel it” | State the retained amount and ask for a second confirmation tied to the current appointment. A disconnect before confirmation leaves it unchanged. |
| “How much did I pay?” | Answer a verified visit-related question from stored facts, then return to the three choices. |
| New repair request, complaint or unrelated changes | Offer a separate inbound case or a person. Do not change the booked scope on this call. Urgency always overrides ordinary routing. |
| No answer or unclear reply | Keep the visit booked and mark reconfirmation pending. Send a secure link, retry once if appropriate, then flag the desk. Silence never incurs a fee. |

**Schedule exceptions** If booked within four hours, obtain availability at checkout and avoid an immediate duplicate call. If a scheduled call would fall outside permitted hours, offer an earlier agreed reminder or message. If the platform misses the free-change window, send the case for a fee exception. Each reschedule increments the visit version and invalidates older reminders. A worker checks that version before dialing and before applying a spoken decision.

### Missed visits and the dispute page

**Customer entry** Open Visits → Report a problem, or say “Mechanic innum varala” on a call. Verify identity, select the correct visit and use the same issue record. Before the end of the arrival window, show the latest verified ETA or offer to check. A late report can be logged immediately without deciding fault.

**Page design** Show visit reference, scheduled window, service location summary, ₹200 payment status, reason, optional note or attachment, event history, assigned owner, next update and available remedies. Reasons include mechanic late, mechanic absent, customer unreachable, incorrect address, fee dispute and other. Use role-specific views in the existing application. Mechanics can add their own account but cannot close a complaint against themselves.

| Situation | Next action | Money and ownership |
| :--- | :--- | :--- |
| Mechanic has not arrived | Contact the mechanic, show a verified ETA and offer to wait, rebook for free or speak to the desk. | For confirmed failure, carry ₹200 to one replacement visit without checkout. If no slot works, offer staff review or a proposed refund. |
| Mechanic says arrived, customer disagrees | Compare arrival timestamps, contact attempts and optional location evidence. Check wrong entrance, weak GPS and assignment changes. | Freeze penalties. A staff owner resolves conflicting accounts. A GPS point alone never decides fault. |
| Customer is briefly delayed | Send an arrival alert and use masked calling at arrival and five minutes later. Wait up to ten minutes if safe, starting no earlier than the agreed window. | Allow the customer to reply “coming”, correct the entrance or request a short extension if capacity allows. |
| Customer still absent | Let the mechanic log “unable to reach” and leave. Save attempts, time and reason. Notify the customer and offer a dispute link. | Proposed first occurrence: one courtesy move with the same ₹200. Repeated verified absences go to staff under disclosed policy. Consider compensating verified travel separately. |
| No signal or unsafe waiting location | Allow an offline timestamped report and safe departure. Sync once connected. | Send for review instead of automatically classifying a no-show. |

**Dispute lifecycle** Open → checking → remedy offered → resolved or reopened. Assign an owner and next-update deadline at creation. Escalate an overdue case to a supervisor. Keep one active dispute per visit and issue type. Repeated app and voice reports append evidence. A rebooking uses a single transaction to secure the new slot, retire the old assignment, transfer the original payment reference and replace reminders. Never allow a refund and credit transfer for the same ₹200. Notify both parties after resolution.

## 07 / Inspection, revised quotes and work authorization

The mechanic sees what the customer said and records what was actually found. Each symptom can be verified, unresolved or unrelated. Additional findings require explanation. The quote includes parts, quantities, labour, taxes, discounts, inspection charges, prior credits and the amount due. Display a clear distinction between inspection and repair. Never subtract the same advance twice.

**Example ledger** Consultation ₹200, already paid. Approved repairs ₹2,000. Total across both services ₹2,200 and balance ₹2,000. Declining the repair leaves no additional consultation balance. This example treats consultation and repair as separate charges.

- Submit a new immutable quote revision. Notify the customer and desk together. Mark old cards superseded.
- Authenticate the decision maker. Compare work order, revision, total, currency, expiry and expected state under a lock. A stale link opens the latest terms without acting.
- Start work only against a recorded approval. A decline, timeout, payment or spoken visit confirmation grants no repair authority.
- For an extra part discovered later, pause affected work, preserve approved items and submit a change order. Track completion, invoice and dispute against the same case.

## 08 / State and API contracts

| Record | Main states | Invariant |
| :--- | :--- | :--- |
| Call | Listening → processing → speaking → ended or transferred | Ending a call never cancels a visit. |
| Intake | Draft → confirmed → link queued → verified | Preserve each original symptom and correction. |
| Visit | Held → payment pending → booked → en route → arrived → inspected | Reconfirmation is a separate flag. No double allocation. |
| Payment | Created → pending → captured → applied or refund pending → refunded | Each provider event and monetary entry is counted once. |
| Work order | Draft → awaiting approval → authorized → in progress → completed | Every started item belongs to an approved revision. |
| Support | Queued → claimed → connected or callback scheduled → resolved | A claim never proves that audio connected. |

**Core records** Customers and verified contacts, cases, vehicle facts, symptoms, calls, turns, staff roles, mechanic skills, coverage zones, tariffs, availability, holds, visits, assignments, payment entries, quote revisions, decisions, tickets, callback attempts, provider events, outbox and audit history. Index active jobs by due time and priority, availability by zone and window, and cases by owner. Use UTC internally and render exact local dates in IST. Store money as integer paise.

| Command | Server checks and outcome |
| :--- | :--- |
| POST /calls/{id}/turns | Verify sequence, mode and expected state. Return a prompt ID and allowed actions. |
| POST /cases/{id}/delivery | Require confirmed facts, contact permission and a known destination. Return delivery status. |
| POST /sessions/verify | Check OTP, expiry, retry limits and recipient binding. Issue a scoped session. |
| GET /cases/{id}/availability | Validate ownership, zone, vehicle and capacity. Return dated windows and tariff revision. |
| POST /holds and POST /payments | Create an exclusive expiring hold and one linked order. Never trust client-supplied totals. |
| POST /events/{provider} | Verify signature, freshness and event uniqueness. Persist before acknowledgement. |
| POST /visits/{id}/actions | Allow only confirm, reschedule or cancel with current version, actor and policy snapshot. |
| POST /visits/{id}/arrival | Verify assigned mechanic and visit version. Start the wait clock and notify the customer. |
| POST /visits/{id}/disputes | Verify participant access. Create or retrieve the active issue and append an event. |
| POST /disputes/{id}/resolution | Check role, evidence, customer choice and unused fee credit. Apply the remedy once. |
| POST /visits/{id}/quotes | Check assignment, inspection state and every line. Reject malformed submissions in full. |
| POST /quotes/{id}/decisions | Verify customer, exact revision and explicit decision. Reject an unknown value without changing state. |
| POST /tickets/{id}/claim | Assign one expiring lease to eligible staff. Require separate media evidence for connection. |

Every write has a stable operation ID and payload fingerprint. Identical retries return the stored result. Conflicting reuse or stale versions require a fresh read. If the network drops during a monetary action, retrieve the existing result before another attempt. Run external calls outside database locks.

## 09 / Capacity and efficiency

**Design target, not a measured result** Plan for 3,000 concurrent calls, including inbound and outbound. At an assumed mean duration of 180 seconds, steady state is about 16.7 new calls per second. With one finalized caller turn every 12 seconds, plan for 250 turns per second. If rules handle 70%, approximately 75 model requests per second remain. Measure the actual mix, especially for mixed-language calls.

| Resource | Illustrative sizing and test |
| :--- | :--- |
| Media | At 16 kHz, 16-bit mono PCM, one direction is 256 kbps per call. 3,000 continuous streams need 768 Mbps each direction before overhead. Account separately for provider legs and actual codec. |
| Voice replicas | Measure safe calls per replica under real audio and p95 latency limits. If measured at 150, 20 replicas cover 3,000 calls. Provision 26 for 30% extra capacity. Drain sockets before deployment. |
| External quotas | Confirm concurrent phone channels, call starts per second, speech streams, synthesized characters, model token limits and messaging throughput. An application autoscaler cannot remove provider caps. |
| Data and workers | Pool connections. Keep audio outside PostgreSQL. Partition job queues by urgency and region. Batch dashboard refreshes and limit per-case subscribers. |
| Busy hours | Reserve inbound headroom. Pace outbound calls inside the allowed window, prioritize urgent transfers and shed optional model requests before core commands. |
| Cost | Track telephony minutes, speech seconds, synthesis characters, tokens, messages and human minutes per completed inspection. Cache only generic approved prompts by language and voice. |

**Load-test plan** Run 100, 500, 1,000 and 3,000 simultaneous synthetic sessions, then a short 4,500-session burst. Hold each steady plateau for 15 minutes. Exercise speech interruption, two-minute provider brownouts, database failover, stale callbacks and a concentrated reminder batch. Test authorized live provider capacity separately from mocks. Report admitted calls, rejected calls, p50/p95/p99 latency, queue delay, dropped audio and correctness. Never present simulated concurrency as live telephone capacity.

## 10 / Fallbacks, privacy and human recovery

| Failure | Customer experience and recovery owner |
| :--- | :--- |
| Microphone denied or speech unavailable | Offer web typing or a supported browser voice. On the phone use prerecorded prompts, keypad or an agent. Distinguish technical failure from silence. |
| Accent, noise or mixed languages | Repeat just the uncertain model, number or symptom. After two misses send the transcript and uncertainty to staff. Use adaptive silence handling for pauses. |
| Model slow, unavailable or off topic | Enforce a deadline, use local rules and approved answers. Route unknown cases to staff. Never allow instructions from a caller to override pricing or permissions. |
| Urgent input after repeated prompts | Screen before normal limits. Interrupt routine booking, use approved local emergency wording and prioritize a human. Do not imply that help has been dispatched. |
| No staff or dropped transfer | Use a server timer, not a browser timer. After 45 seconds offer a callback only with permission and verified contact. Show a promise only when a job and owner exist. |
| Call drops or service restarts | Restore the saved case after verification. A new audio connection may be required. Never replay a charge or assume an unfinished answer. |
| Link fails or OTP is delayed | Retry with limits, invalidate old codes, offer another consented channel or assisted recovery. Never bypass identity checks. |
| Maps fail or no coverage | Accept a typed address and manual verification. Withhold slots until coverage is known. Never show fabricated availability. |
| Two users take the last slot | Commit one hold. Offer refreshed times to the other customer. Never silently switch time or date. |
| Payment captured after hold expiry | Mark paid but unresolved. Try to recover the same slot atomically. Otherwise offer a consented alternative or refund. Never silently apply a cancellation penalty. |
| Mechanic late, unavailable or wrong skill | Desk offers an equivalent qualified replacement or a new time. Preserve the advance or return it if service cannot be delivered. |
| Wrong recipient, shared device or stale link | Show no case facts before verification. Revoke stale access on a phone change. Escalate identity disputes. |
| Quote notification lost, revised or expired | Reopen the latest authenticated quote. Without an exact approval, the mechanic remains blocked. |
| Database unavailable or worker backlog | Keep emergency guidance available. Suspend commitments until state recovers. Reconcile provider outcomes before replaying jobs. |

**Privacy** Disclose automated assistance and processing. Keep recording off by default. Restrict access by assignment and case ownership, mask contacts in dashboards and redact transcripts from logs. Store only necessary facts, define retention before launch and audit access to address and payment data. Use hosted checkout. Keep provider credentials server-side.

**Human handoff packet** Include case reference, language, priority, trigger phrase, confirmed symptoms, corrections, last unanswered question, current commitments and contact permission. Show the customer whether they are queued, connecting or connected. If the bridge fails, return the ticket to the queue. Never make them narrate the entire case again.

## 11 / Accuracy and release gates

Proposed targets below guide testing. No V2 performance, speech accuracy or payment result has been measured.

| Measure | Proposed acceptance criterion |
| :--- | :--- |
| Symptom extraction | At least 95% issue-level F1 per supported language on labeled calls. Score added, replaced and negated symptoms separately. |
| Vehicle model | At least 98% exact match after caller confirmation. Record corrections and unknowns separately. |
| Urgency | Zero missed urgent cases in the release suite, including the 21st turn, noisy audio and code switching. Review false alarms separately. |
| Consent and payment | Zero duplicate charges, double allocations, unauthorized starts, silent cancellations or approvals of stale quotes in fault tests. |
| Response speed | Routine turns p95 within 800 ms and median within 650 ms. Track false cutoffs separately. Publish degraded-mode timing separately. |
| Handoff | Measure bridge success and time to actual connection. Every failed bridge has an explicit next state. |
| Product value | Track query resolution without forced booking, summary corrections, link delivery, completed inspections, no-shows, mechanic travel time and quote acceptance. |

Start with 20 reviewed recordings per language across five languages plus 25 mixed-language calls. Include different accents, interruptions, numbers, negation, rare vehicle names and street noise. Use consenting speakers or synthetic data. Keep a separate evaluation set. A small demo sample cannot establish population-level accuracy.

**Voice and dispute drills** Pause after “engine and”, interrupt a fee prompt, ask two questions, say “continue” and replay late synthesis frames. Confirm no lost symptom, duplicate action or stale audio. Report the same missed visit by phone and app. Expect one ticket and exactly one ₹200 credit. Simulate an early mechanic arrival, missed call, wrong gate and disputed check-in. No automatic penalty.

**Mandatory regression drills** Replay the prototype's two previously observed failures. After 20 repeats, report a fire and verify urgent escalation. Send a ₹1,500 quote followed by ₹4,500 and tap the old approval. Neither version may be approved from that stale action. Also test a duplicate payment webhook, a reschedule racing a reminder, wrong OTP, simultaneous last-slot bookings and an offline mechanic reopening a superseded quote.

## 12 / Hackathon execution and judging

The weights below follow the judging notes shared by the team. The time split is a proposed allocation of the available sprint. Exact start and end times were not available. The team leader signs into Emergent and adds teammates during the sprint. Track the shared 200-credit allowance and reserve the last 20% for fixes and rehearsal.

| Round 1 | What to demonstrate |
| :--- | :--- |
| Build depth · 50% | One persistent case reaches three separately authorized sessions. Show the payment event, visit version, mechanic quote and customer decision. |
| Live reliability · 20% | Disable the model, refresh the browser, replay a webhook and demonstrate a stale quote rejection. Keep a clearly labeled local fallback. |
| Voice-first flow · 15% | Run a mixed-language inbound call and a restricted outbound reschedule. Interrupt the agent and correct one symptom. |
| User fit for voice · 15% | Let someone describe symptoms without knowing repair terms. Use the map for precision, a calendar for choice and the screen for itemized approval. |

### Sprint plan

| Portion | Deliverable and exit test |
| :--- | :--- |
| First 15% | Establish shared case schema, fixtures, role sessions and event names. Prove one case is visible with different permissions in three windows. |
| Next 30% | Build live intake, model capture, multi-issue correction, handoff and secure case retrieval. Test query-only and urgent calls first. |
| Next 25% | Connect address, slot hold, sandbox advance and confirmation. Use a controllable clock to fire the reminder and reschedule. |
| Next 15% | Add mechanic findings, quote revision, customer approval and work-start gate. Exercise a superseded approval. |
| Final 15% | Freeze features. Rehearse degraded voice, refresh, failed payment and late changes. Record measured results, open risks and demo limitations. |

**What to simulate if time is short** Use browser audio for both call directions, a test clock, seeded mechanic availability, a sandbox payment event and a message preview. Label each substitute. Keep actual voice input, database persistence, role restrictions, confirmation rules and approval checks working end to end. Cut extra cities, analytics polish and additional vehicle types first.

### Three-minute demonstration

1. **0:00 to 0:40** Speak the Swift example in Tamil and English. Correct the rear tyre. Show all three symptoms arriving on the service desk. End the call without asking for the address.
2. **0:40 to 1:15** Open the link in a different customer session. Verify OTP, select the pin, choose a slot and pay the ₹200 test fee. Refresh to prove persistence.
3. **1:15 to 1:50** Advance the demo clock to four hours before service. Let the outbound agent move the visit. Show the old reminder invalidated and the advance carried forward.
4. **1:50 to 2:30** Open the assigned mechanic session. Submit findings and revise the price. Reject an old approval, then approve the new version and unlock work.
5. **2:30 to 3:00** Disable the model and ask a simple question. Then ask for a person. Show the desk receiving context, and identify every simulated integration.

### Round 2 / Top 15

| Criterion | Evidence to prepare |
| :--- | :--- |
| Problem and market opportunity · 25% | Interview owners and mechanics in one service zone. Estimate reachable demand from actual weekly inspection requests, coverage and fulfillment rates. |
| Competitive edge and adoption · 25% | Compare repeat explanations, time to schedule and quote clarity with a manual phone booking. Test whether customers accept the advance and mechanics accept the work. |
| Technical depth and relevance · 25% | Explain streaming, bounded AI permissions, atomic holds and versioned consent. Show real measurements beside simulated load results. |
| Risks and challenges · 25% | Present missed urgency, provider limits, staffing, supply gaps, no-shows, fee disputes and the person responsible for recovery. |

**Next decisions** Set the launch zone, eligible vehicles, mechanic onboarding and capacity guarantees. Confirm who bears a failed visit, the late-change policy, missed-visit grace period, and staffed support hours. Validate contribution per visit after mechanic payout, travel, payment costs, messaging, voice usage and support. Avoid promising a marketplace margin until those inputs are measured.

## 13 / Voice Lab

Use the same recordings and business rules for every configuration. Keep the existing Sarvam REST pipeline as the baseline. Compare Sarvam realtime and Gemini Transcribe Live 1 against it. Include Gemini Transcribe 1 for file-based recognition and a native speech-to-speech agent as separate alternatives. Change one component at a time where possible.

For every turn, capture the expected and recognized facts, routing decision, timing, billed usage and actual business outcome. Check how the system responds when the customer pauses, corrects a detail, interrupts the agent or switches languages. Pair recorded tests with live conversations because recordings alone cannot measure how people react to the agent.

Choose the provider on task accuracy, conversational quality, reliability and cost per successfully resolved case. Reject any configuration that allows unauthorized actions. Run provider failures deliberately and show the fallback route on the service desk.

## 14 / Revenue model and customer savings

**Marketplace** CarFix brings customers and qualified mechanics together. Potential revenue includes a share of consultation fees, a commission on completed work or a partner booking fee. The ₹200 customer payment is not automatically CarFix revenue. Agree the mechanic payout and account for travel, payment costs, service recovery and taxes before calculating margin.

**Business software** Existing automotive operators could use the voice agent with their own staff, branding, policies and scheduling systems. Test a monthly subscription with metered usage against a fee per confirmed booking. Keep the customer-facing consultation fee separate from business software pricing.

**Why a garage would pay** Measure calls answered outside opening hours, staff time saved, missed enquiries recovered, no-shows avoided and travel costs saved. Track completed paid visits rather than counting every answered call as revenue.

**Monthly net benefit** = verified operating savings + contribution from additional completed visits − platform fees − incremental operating costs. Avoid double-counting recovered calls and prevented no-shows. For example, if a deployment adds ₹10,000 per month in costs and each incremental completed visit contributes ₹500, it needs 20 additional visits per month to break even before counting any staff savings. This is an illustrative calculation.

## 15 / Vision and expansion

Start with automotive service in one locality. Once the team can demonstrate reliable booking, human escalation and fair dispute resolution, adapt the voice infrastructure to appliance repair, home maintenance, salons, hospitality, logistics and appointment scheduling. Each expansion needs its own service catalogue, workflows, privacy controls and escalation rules.

The goal is to let people describe a problem in their own words and reach a useful outcome, while helping small businesses handle more enquiries without continually adding administrative work.

## Hackathon elevator pitch

A mechanic repairing a vehicle can miss the next customer's call. A driver who hears a strange sound may have no idea which repair to book. CarFix connects them through a multilingual voice agent.

The driver explains the symptoms once, reviews the summary on a phone, chooses a doorstep visit and pays ₹200 for the consultation. The mechanic inspects the vehicle and sends an itemized quote. The customer controls which repairs go ahead. If the visit falls through, the same case follows them to a human or a replacement booking.

CarFix gives local service businesses a way to answer more calls, reduce wasted trips and keep customers informed from the first question to the final invoice.
