# CarFix system design

**Baseline** pyruth/carfix at b3a96d1 · 12 December 2026 · Proposed design, no runtime changes

A caller should be able to describe several symptoms in their own language, understand the likely cost and secure a visit without knowing the name of a repair. A garage should receive a serviceable job with a real time slot and a clear record of what the customer agreed to. Every interrupted interaction should leave both sides able to answer “What happened, what did I agree to, and who acts next?”

![CarFix production system architecture](carfix-architecture.png)

[Scalable architecture diagram](carfix-architecture.svg) · [Customer journey and fallbacks](customer-journey.png) · [Scalable journey diagram](customer-journey.svg)

## 1. What to fix first

| Priority | Evidence in the prototype | Required outcome |
| :--- | :--- | :--- |
| P0 | In server/call.js, handleTurn checks the turn cap before understanding the latest input. After 20 repeats, “my car is on fire” returned turn_limit in a local replay. | Check urgent input before ordinary limits, dialogue and confirmation. Preserve the triggering words for the agent. |
| P0 | sendFinalQuote replaces a pending offer. decide takes only a call ID and decision. In a local replay, sending ₹1,500 then ₹4,500 and approving left the first card pending and approved ₹4,500. | Authorize the exact immutable revision the customer saw. Disable every superseded card. |
| P0 | public/app.js displays a callback promise after 45 seconds. takeCall only records a timestamp. | Distinguish a desk claim, a working audio connection and an accepted callback. Show simulation labels until those integrations exist. |
| P0 | server/index.js uses call identifiers and a client-supplied desk header. The shared demo returns desk information alongside caller data. | Separate caller, garage and support access before using real customer data. |
| P1 | server/pricing.js computes relative times from lead hours. book records a choice in memory. | Reserve real capacity and confirm only after acceptance. Persist the booking independently of the call. |
| P1 | server/call.js keeps calls in a process-local Map. The demo inbox and desk share a browser. | Recover after restarts, dropped calls, duplicate requests and failed delivery. |

**Keep** the five-language templates, rule-based fallback, structured model extraction, explicit correction and addition of jobs, deterministic prices, bounded clarification and separate final repair approval. The existing web call, sample garages, simulated messages and desk are useful test adapters. Keep demo records and credentials isolated from live operations.

## 2. Architecture

Start with one Node application, one background worker from the same codebase and a managed PostgreSQL database. Keep speech streaming outside database transactions. Add a separate media process only when concurrent audio sessions compete with ordinary API traffic.

```mermaid
flowchart TD
  W["Browser voice or text"] --> G["Session and media gateway"]
  T["Phone provider"] --> G
  G --> S["Speech recognition and playback"]
  S --> D["Turn coordinator"]
  G --> D
  D --> R["Urgency rules and language understanding"]
  R --> P["Policy and dialogue state"]
  P --> Q["Service area, rates and capacity"]
  P --> H["Support and callbacks"]
  Q --> B["Booking and work orders"]
  A["Garage and support consoles"] --> X["Authenticated commands"]
  C["Customer approval page"] --> X
  X --> B
  X --> H
  B --> DB[("PostgreSQL")]
  H --> DB
  P --> DB
  DB --> J["Outbox worker and scheduled checks"]
  J --> N["Messages and delivery receipts"]
  J --> F["Partner booking adapter"]
  J --> T
```

| Boundary | Responsibility | Existing starting point |
| :--- | :--- | :--- |
| Session and media | Verify session, order audio segments, detect interruptions, play only current replies | public/app.js, public/voice.js, public/capture-worklet.js, server/speech.js |
| Understanding | Extract language, intent, symptoms, corrections and uncertainty. Treat every model field as untrusted. | server/brain.js, server/rules.js |
| Policy | Decide the next permitted action, render approved wording, enforce consent and escalation | server/call.js, server/phrases.js |
| Supply | Match capability, location, service mode, duration, price and current availability | server/pricing.js, server/data |
| Operations | Authenticate staff, claim cases, track commitments and authorization history | public/desk.js, public/inbox.js, server/index.js |
| Reliability | Bound usage, persist events, schedule retries, alert operators | server/budget.js, server/limits.js plus new persistence and worker |

The model may suggest a job or question. It cannot set a price, mark a payment, confirm a slot, waive a fee, initiate work or override an urgent rule. Validate job codes against the active catalogue. Render amounts, dates and commitments from saved data in the caller's selected language.

## 3. Keep the call, booking and repair independent

A hangup ends audio. It must never implicitly cancel a confirmed visit, approve work or erase a support ticket.

| Record | Normal progression | Other outcomes |
| :--- | :--- | :--- |
| Conversation | Collect symptoms → car → location → present options → confirm intent → end | Paused, reconnected, escalated, abandoned |
| Estimate | Draft → presented → selected | Superseded, expired, withdrawn |
| Visit | Hold → awaiting partner → confirmed → en route → arrived → inspected | Hold expired, partner status unknown, reschedule requested, cancelled, no-show |
| Repair | Awaiting itemized price → awaiting approval → approved → in progress → completed → closed | Declined, expired, paused for extra work, disputed |
| Support | Queued → claimed → connected → resolved | Bridge failed, callback requested → scheduled → attempted → reached or unresolved |
| Delivery | Queued → submitted → delivered | Unknown, failed, expired, replaced |

**Every turn** deduplicates the input, checks for urgency, then handles requests for a person, complaints or cancellation before ordinary questions and choices. An urgent signal always prevents automatic booking. A simultaneous complaint remains attached to the case. Process corrections before interpreting “yes”. A repeat, language switch or FAQ never counts as acceptance.

Use a monotonically increasing session version. Read the version before speech or model work. On completion, commit only if the turn still owns that version and the session is active. Inspect late safety signals separately and raise an alert without reopening a closed transaction. A new session can resume a verified case using a fresh credential.

### A concrete call

“My Swift won't start. Also the AC isn't cooling.” Keep two symptoms on one case. Ask whether both concern the same vehicle if unclear. Check whether one garage can handle both. If inspection is required, state the visit charge, what it covers, whether it is credited and which costs remain unknown. Never infer a second fee from a second symptom.

“Cheapest, but tomorrow evening.” Filter by time first, then rank feasible garages. Read back the garage, absolute date and window in IST, service location, mode, charge and estimate. “Yes, but change it to my Creta” invalidates the old offer. Ask for a fresh confirmation. After inspection, approval of the visit still grants no permission to repair.

## 4. Booking and consent protocol

```mermaid
sequenceDiagram
  participant C as Caller
  participant A as CarFix
  participant D as Database
  participant G as Garage
  C->>A: Choose an offer
  A->>D: Hold capacity against offer revision
  A->>C: Read back terms and expiration
  C->>A: Explicit confirmation
  A->>D: Save pending visit and dispatch event
  A->>G: Request visit with stable booking ID
  alt Accepted
    G->>A: Partner reference and window
    A->>D: Confirm visit and queue receipt
    A->>C: Confirm booking reference
  else Response lost
    A->>D: Record unknown outcome
    A->>C: Still checking, no need to rebook
    A->>G: Retrieve status by booking ID
  else Rejected
    A->>D: Release capacity and refresh options
    A->>C: Ask before switching garages
  end
```

1. **Snapshot the offer.** Store vehicle, jobs, service mode, area, garage, rate version, currency, fee policy, estimated range, absolute start and end, expiry and revision. Use integer paise. Store UTC timestamps and render Asia/Kolkata. An illustrative hold lasts three minutes. The server clock governs expiry.
2. **Reserve atomically.** Lock the relevant resource windows in stable order, expire old holds and check staff, travel and equipment capacity for the whole duration. Reserve each unit once. For externally controlled inventory, distinguish a local request from a partner-backed hold. A local hold alone cannot guarantee availability.
3. **Commit intent once.** Require the active offer revision and the exact presented prompt ID. Save the visit and outgoing event together. If the caller hangs up before consent, release the hold. After consent, reconcile the request even if the connection drops. Never blindly retry an unknown partner result with a new ID.
4. **Manage changes explicitly.** Do not release a confirmed slot just because the caller browses alternatives. Prefer an atomic partner swap. If unsupported, disclose the risk and route to staff for coordinated change. A late acceptance after cancellation creates a reconciliation case and a cancellation request, never a new customer confirmation.
5. **Authorize work separately.** Save every final quote as immutable line items with parts, labour, tax, discounts, visit-fee treatment, total, currency and expiry. Reject the entire submission on invalid items, overflow, missing amounts or mismatched totals. Explain a price outside the estimate before requesting approval. No response means no work.
6. **Bind the decision.** Authenticate the customer, lock the work order and compare quote ID, revision, total and expiry to the current pending record. Atomically record actor, time, channel and decision. An identical retry returns the receipt. A stale or conflicting decision displays the current quote and requests review. A decline retains only fees previously disclosed and incurred. Extra work requires a separate approved change order. Preserve the original approval.

## 5. Failure handling by stage

All retry limits below are proposed defaults unless identified as current behavior. Every fallback needs a terminal outcome. Never reset the total attempt count just because the provider or language changed.

### Voice, language and understanding

| Situation | Response and safe stopping point |
| :--- | :--- |
| Microphone denied, unavailable or unsupported | Offer typing immediately. On a telephone call offer keypad choices or a person. Never keep prompting for browser permission. |
| Noisy street, echo, clipped audio, multiple speakers | Suppress playback echo, ask for one speaker, repeat only the uncertain detail. Never treat background “yes” as consent. |
| Caller interrupts playback | Stop and discard queued audio for the old reply. If material terms were cut off, replay the missing terms before accepting consent. |
| Partial transcript, duplicate segment, late recognition | Use partials for early urgency detection only. Process one finalized utterance per segment ID. Never book from a partial. |
| Silence vs provider failure | Keep the current three-silence limit for genuine silence. A failed upload or recognition timeout consumes a technical retry, never a silence strike. |
| Sarvam recognition unavailable | Try once within deadline, then supported browser recognition with disclosure or typed input. Telephone users get keypad or staff. Surface the degradation. |
| Speech synthesis fails or pronounces money badly | Use localized browser speech or approved recorded prompts, visible text and a written breakdown. If terms cannot be communicated, stop before commitment. |
| Tamil-English code switching, transliteration, unsupported language | Keep the caller's explicit language preference. Confirm ambiguous names and numbers. Offer another supported language or a matching agent. Never discard collected facts. |
| Model unavailable, malformed output, quota exhausted | Use the deterministic rules and approved phrases. If still uncertain after two focused clarifications, offer a suitable inspection or staff. Never guess a repair. |
| Prompt injection, unrelated requests, repeated loops | Ignore vendor or price instructions embedded in text. Redirect once, then escalate. Apply urgency screening before the existing 20-turn cutoff. |
| Long speech, interrupted upload, danger mentioned at the end | Segment before truncating. Screen every available segment. If audio was lost, ask for a repeat and suspend any pending confirmation. |

### Triage, pricing and scheduling

| Situation | Response and safe stopping point |
| :--- | :--- |
| Fire, collision, failed brakes or unsafe roadside situation at any stage | Interrupt sales and stop ordinary prompts. Give an approved localized emergency message immediately, direct the caller to local emergency services for immediate danger and prioritize human assistance. Never imply responders were dispatched. |
| Negation or uncertain hazard | Distinguish current danger from a past incident. Ask a short safety question if ambiguous. Hold booking until resolved. If doubt remains, escalate. |
| Mechanic request, complaint, refund, previous job | Route to the right queue with verified case history. Never convert a complaint into a new paid visit. Do not promise a refund. |
| Unknown model, EV, unusual variant, warranty restrictions | Confirm variant and partner capability. If unsupported, route to a specialist. Do not silently substitute a generic rate. |
| Same area in multiple cities, location refused, unsupported address | Ask for city or PIN code, check coverage and confirm exact dispatch address privately. Allow estimates with coarse location. No dispatch without a usable address. |
| Several cars, several issues, incompatible service modes | Separate vehicles into cases. Deduplicate repeated symptoms. If one partner cannot cover all work, show separate fees and seek consent before splitting visits or arranging pickup. |
| Missing rate, stale price, outlier, tax unknown | Block fixed pricing. Offer a disclosed inspection only when available or request manual pricing. Never substitute zero. |
| Zero, one or two partners, ties, stale ratings | Return the actual number of available partners. Label missing ratings. Break ties deterministically. Offer alternate times or support when empty. |
| “Tomorrow evening” near midnight, holidays, full capacity | Resolve in IST against the utterance time. Read back the calendar date. Recheck availability at confirmation. Never silently shift to another day. |
| “Yes, but…”, “not the second”, ambiguous garage, revised address | Apply constraints first. Ask one disambiguating question. Invalidate outdated offers and holds. Require a fresh decision. |
| Double tap, concurrent callers, expired hold | Replay the same user's receipt. Only one caller can take the last unit. Provide fresh options to the other caller without auto-selecting. |
| Wrong contact, shared phone, booking for a relative | Verify the recipient and authorized decision maker separately. Keep address and history out of unverified messages. |

### After a visit is requested

| Situation | Response and safe stopping point |
| :--- | :--- |
| Partner times out, duplicate webhook, events out of order | Verify event origin and deduplicate. Query partner status before retry. Reject state regressions. Assign unresolved cases to operations. |
| Garage cancels, mechanic late, customer absent | Notify both parties, record attempts, offer reschedule or cancellation. Obtain consent for any price, time or partner change. Review contested fees. |
| Customer cancels during dispatch or work | Record the request immediately. Stop further dispatch where possible. Confirm actual partner outcome and disclosed charges before marking cancelled. |
| Pickup, workshop delay or return dispute | Record vehicle condition, custody acceptance, pickup and return references. Require authorized recipient confirmation. Escalate overdue returns. |
| Parts unavailable, partial repair, additional damage | Pause new work. Present revised scope, cost and time. Track completed authorized items independently. Do not charge for an unapproved substitute. |
| Approval link expired, forwarded, offline or already used | Verify identity, fetch current state and issue a fresh restricted link if appropriate. Offer assisted review with auditable consent. Never approve because a link was opened. |
| Message undelivered or delayed | Keep receipt in the authenticated inbox. Try another consented channel. Recheck freshness before sending. A failed message never reverses a confirmed booking. |
| Invoice mismatch, repeat fault, warranty or payment dispute | Link to the original work order. Compare approved items with invoice. Hold disputed changes for staff. If payments are added, reconcile provider references before retrying a charge or refund. |
| No agent, dropped bridge, caller disconnects | Keep a durable ticket. Offer callback only with verified contact and permission. Provide reference and realistic window after acceptance. For urgent calls, repeat emergency guidance without waiting for a callback. |

## 6. Human handoff that survives a closed browser

Create the ticket on the server before announcing it. Attach reason, urgency, original triggering phrase, preferred language, confirmed facts, uncertain fields, last question, commitments and current booking status. Include only information the receiving role needs. A summary must not replace the caller's original words.

- **Queue.** Route by urgency, language and skill. Emergency wording must work even if ticket creation fails. If no queue is reachable, disclose the failure and show a verified alternate contact when configured.
- **Claim.** One agent acquires a time-limited lease. A disconnected agent loses the lease. A claim alone displays “Connecting”. Show “Connected” only after the media bridge confirms both parties.
- **Timeout.** Move the existing 45-second wait to a server deadline. A transaction resolves the race between agent connection and timeout. Suppress a callback if the live connection won.
- **Callback.** Verify the number, permission and preferred time. Save a ticket and due time before promising a call. Retry at most twice within permitted hours, then send the case to a supervisor as unresolved. Stop immediately on withdrawal. No number means no callback promise.

## 7. Storage and API contracts

| Records | Important fields and constraints |
| :--- | :--- |
| customers, contacts, sessions | Verified contact, purpose-specific consent, language, session expiry, customer binding |
| cases, calls, turns | Case ID, call ID, version, state, urgency, original facts, normalized facts, unique call and turn sequence |
| garages, capabilities, rate_cards, resources | Partner ID, coverage, vehicle class, mode, effective dates, duration, fee policy, capacity |
| offers, holds, visits | Immutable offer revision, resource intervals, expiry, booking ID, unique partner reference, status version |
| work_orders, quote_revisions, decisions | Current revision pointer, immutable lines and totals, one terminal decision per revision, actor and time |
| tickets, contact_attempts | Reason, owner, lease, due time, callback consent, attempt count, resolution |
| outbox, provider_events, receipts, audit_events | Unique event IDs, operation key, payload hash, next attempt, provider ID, minimal change history |

**Proposed commands** supplement the current demo endpoints. Authenticate every request and check ownership and role on the server. Sensitive reads return separate caller, assigned garage and support projections.

| Operation | Required context | Result |
| :--- | :--- | :--- |
| POST /calls/{id}/turns | turnId, sequence, expectedVersion, text or finalized media reference | Current prompt ID, version and allowed actions |
| GET /cases/{id} | Verified session | Authoritative state, next action, receipts |
| POST /offers/{id}/hold | Revision, slot, vehicle and service snapshot | Hold ID and expiry or refreshed options |
| POST /visits | Hold ID, prompt ID, confirmation, verified contact | Pending or accepted visit with stable reference |
| POST /visits/{id}/changes | Expected version, cancellation or replacement terms | Change request and resulting status |
| POST /work-orders/{id}/quotes | Assigned partner, expected version, full item list | New immutable revision |
| POST /quotes/{id}/decisions | Revision, displayed total, explicit approve or decline, verified actor | Receipt or conflict requiring review |
| POST /tickets/{id}/claim | Staff identity and expected version | Lease or already claimed |
| POST /providers/{provider}/events | Verified signature, timestamp and event ID | Durable acknowledgement before asynchronous processing |

For each mutation use a client-generated idempotency key scoped to actor and operation. Store the payload hash and result in the same transaction. Reject reuse with different data. Return 409 for stale state, 410 for expired offers, 422 for invalid decisions, 429 with retry guidance for limits, and 503 for unavailable writes. On an ambiguous timeout, read status or repeat the same key. Never infer a decline from malformed input.

## 8. Outages, privacy and operations

| Failure | Operating mode | Recovery |
| :--- | :--- | :--- |
| Mobile network drops or browser refreshes | Show last confirmed state as cached. Disable offline commitments. | Verify session, fetch latest version and reconcile pending keys before resuming. |
| Server restart or multiple replicas | PostgreSQL owns all commitments and deadlines. Local caches are disposable. | Reclaim expired worker leases and replay pending events idempotently. |
| Database outage | Keep static emergency guidance and contact options available. Make no booking, approval or callback promises. | Restore writes, reconcile uncertain commands and check partner state before reopening dispatch. |
| Speech or model outage | Switch to text, rules or staff. Preserve urgent routing independently of paid APIs. | Open a circuit after repeated failures and probe recovery with bounded traffic. |
| Worker backlog or messaging outage | Show pending delivery separately from business status. Prioritize urgent work. | Retry transient failures with jitter, then quarantine for review. Suppress expired quotes and obsolete reminders. |
| Hosting cold start or traffic spike | Serve a static status page and contact route. Shed optional AI work before essential commands. | Use an always-ready instance for live service, shared rate limits and independent provider health checks. |

**Privacy and access.** Replace caller-supplied desk identity with authenticated staff roles. Scope mechanics to assigned work and support staff to authorized cases. Use short-lived sessions and revocable, purpose-bound links. Avoid credentials in URLs. Verify provider callbacks and reject replay. Encrypt sensitive fields and backups. Disable raw turn logging in production, including the transcript excerpt in server/index.js. Do not retain raw audio by default. Disclose speech processing and offer text. Set retention by record type before launch, including deletion from caches and eventual backup expiry. Preserve only the minimum required dispute and consent records.

**Operational targets to validate in a pilot.** Aim for p95 under three seconds from end of speech to first response audio. Give a progress prompt on slow turns. Track by language, channel and provider without raw transcripts. Alert immediately on any duplicate confirmed visit, repair without matching approval, overdue urgent ticket or overlapping resource allocation. Track recognition retries, fallback completion, missed urgency in reviewed calls, transfer connection rate, callback lateness, stale offers, partner uncertainty, message failures and estimate-to-final variance. Distinguish bookings requested, accepted, attended and completed.

**Sizing and recovery.** Estimate concurrent calls as peak starts per second × average call seconds. At an illustrative 0.5 starts per second and 180 seconds per call, plan for 90 active calls before headroom. Measure speech minutes, model requests and provider quotas separately. Load test at twice the expected peak with a slow partner. Use point-in-time recovery and tested restores. After a restore, pause outgoing work until partner bookings and approvals reconcile. Missing proof of approval blocks work.

## 9. Delivery and verification

| Stage | Deliverable | Release gate |
| :--- | :--- | :--- |
| Demo hardening | Urgency before limits, exact quote revision, explicit decision validation, honest transfer status, stale reply suppression | Replays A–D pass in the web demo |
| Controlled pilot | Durable records, verified access, partner capacity, real handoff and messaging receipts, operator queue | Replays E–J pass with sandbox providers and a staffed escalation drill |
| Live operations | Dispatch, cancellations, custody, disputes, monitoring, restore drills, language review | Replays K–N pass and unresolved cases have named owners |

| Replay | Expected assertion |
| :--- | :--- |
| A. Repeat 20 times then report fire. Repeat with a long utterance and the model offline. | Urgent path wins. Triggering words reach the agent. No sale. |
| B. Send ₹1,500 then ₹4,500. Tap the old card. Submit an invalid decision. | Neither request authorizes or declines ₹4,500. Only a fresh explicit decision succeeds. |
| C. Say “yes, but change the car” while old speech plays. Deliver the old reply late. | No booking. One fresh offer for the corrected vehicle. |
| D. Disconnect at the 45-second agent boundary without a verified number. | No false live status, saved callback promise or duplicate contact. |
| E. Submit the last slot from two devices and replay the winning request. | One reservation, one partner request identity, one stable receipt. |
| F. Kill the process after partner acceptance but before local confirmation. | Reconciliation finds the existing visit and confirms once. |
| G. Let two agents claim a case while the caller refreshes. | One agent and one case. Failed media connection returns to queue. |
| H. Deny microphone, exhaust model credit, fail speech playback and block messaging. | Typed path or staff remains available. Delivery failure is visible. |
| I. Retry an expired approval and attempt access from another customer or garage. | No data disclosure or state change. |
| J. Cross midnight in IST, change city, request a holiday and remove two partners. | Correct absolute date and coverage. No invented alternatives. |
| K. Cancel during partner timeout and deliver late acceptance twice. | One reconciliation case, no unintended dispatch. |
| L. Add a second symptom requiring workshop pickup and later add a paid part. | Explicit mode, fee, custody and additional work approvals. |
| M. Restore a backup with delayed notifications and a missing approval. | No stale messages, duplicate dispatch or unverified work. |
| N. Replay natural speech in English, Hindi, Kannada, Tamil and Telugu, including mixed language, negation and noisy audio. | Native reviewers confirm urgency, money, dates and consent retain their intended meaning. |

**Evidence boundary.** The baseline passed 187 automated tests with provider calls disabled. A and B were reproduced against the current call engine for the short emergency and replacement-price cases. The table specifies target results. Live speech quality, partner capacity, actual telephone transfers, delivery and recovery remain unverified.

**Decisions before launch.** Confirm when the ₹299 fee is earned or credited, who owns partner availability, supported locations and vehicle categories, escalation staffing and hours, callback commitments, cancellation terms and retention periods. Until configured, avoid promising a fee waiver, dispatch time or callback window.
