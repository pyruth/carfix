# CarFix V2: the voice engine's commands to the app

These are the calls the voice engine (`server/voice/conductor.js`) makes into the app. Today they are function calls inside one Node process: `server/voice/app-client.js` checks every request and reply against the shapes below, and `server/voice/app-mock.js` is an in-memory implementation that runs the demo and the tests. The real store replaces the mock by providing the same functions. The shapes are the HTTP ones from the voice engine plan (`docs/artifacts/carfix-voice-engine-plan.html`, "The contract"), so the engine can move to its own service later without changes on either side.

If this file and `server/voice/app-client.js` disagree, the code is right and this file is out of date.

## Rules for every command

- **Money** is integer paise (`20000` is ₹200). **Times** are UTC ISO 8601 strings. The engine renders rupees and India time; the app never sends text for the caller to hear.
- **Idempotency.** Every command that changes something carries an `opId`. The same `opId` returns the stored result and changes nothing. Failures are not stored, so an `opId` may be retried after a fault.
- **Versions.** A case has `caseVersion`, a quote `quoteVersion`, a visit `visitVersion`. A command based on an old version gets `stale_version` with `current`, and the engine fetches or re-sends before trying again.
- **Typed failures** on every command, instead of a success:

  | `error` | extra fields | the engine then |
  | :--- | :--- | :--- |
  | `stale_version` | `current` (e.g. `{caseVersion}` or `{visitVersion}`) | re-sends intake and re-quotes, or fetches the visit again, restates it and asks again |
  | `not_allowed` | `allowedActions` | says the visit can't be changed on the call and offers a person |
  | `invalid` | `fields` | treats it as a bug: says it can't confirm, offers a person |
  | `not_found` | `what` (`car`, `year`, `job`, `case`, `visit`, `ticket`) | hands the call to a person (`not_found`) |
  | `unavailable` | none | says "Sorry, I can't confirm that right now", confirms nothing, offers a person |

- The client wrapper never throws. An exception, a timeout (4 s by default) or a reply that breaks these shapes reaches the engine as `unavailable`; a request that breaks them comes back as `invalid` without reaching the app.
- Objects may carry extra fields; the engine ignores what it does not know. Removing or renaming a field is a breaking change.
- **Say after commit.** The engine says something happened ("Sent", "Done. Your visit is now …", a price, "You're connected", "We'll call you back on this number") only after the command for it returned success.

## Commands

### `getPolicy()`
Read once at the start of each call.
```
→ {version, serviceArea:{city:"bengaluru"}, visitFeePaise, payment:"demo_upi", cutoffs:{freeChangeHours}}
```
Fixture: `fixtures/policy.json`. The mock reads `server/data/voice-policy.json` (Bengaluru, ₹200 visit fee, free changes until 3 hours before the visit).

### `getCatalog()`
Read once at the start of each call. The engine resolves the car the caller names to an `id` and checks the year against `years`.
```
→ {version, cars:[{id, name, make?, years:[from, to], aliases, segment?}], jobs:[{code, kind:"fixed"|"inspect", name:{en,hi,kn,ta,te}, keywords}]}
```

### `putIntake(request)`
The full current facts of the call, sent after any final turn that changes them. **The case is created on the first fact**, not when the call starts.
```
{opId, callId, turnSeq, expectedCaseVersion?, lang, customerId?, vehicle:{carId?, year?},
 symptoms:[{id, rawPhrase, jobCode?, position?, certainty:"high"|"medium"|"low", source}]}
→ {ok:true, caseId, caseVersion}
```
`expectedCaseVersion` is sent once a `caseId` exists. The version goes up only when something changed. `position` is a wheel or side (`front_left`, `rear`, …) when the caller said one. Fixture: `fixtures/case.json`.

### `quote(request)`
After the caller confirms the readback. Worked out only from the price table (`server/pricing.js` → `pricing.quote`).
```
{opId, callId, caseId, turnSeq, expectedCaseVersion}
→ {ok:true, quoteId, quoteVersion, lines:[{code, kind, partsPaise, labourPaise, pricePaise, lowPaise, highPaise}],
   visitFeePaise, totalPaise, hasInspect}
```
- A `fixed` line has `partsPaise + labourPaise = pricePaise`. An `inspect` line has only `lowPaise`/`highPaise` (the others are `null`): the caller hears the visit fee and the range.
- `totalPaise` covers the fixed lines only and is `null` when no line has a fixed price. The visit fee is not in it.
- `not_found {what:"car"|"year"|"job"}` when the table can't price it: the engine hands the call to a person.

Fixture: `fixtures/quote.json`.

### `confirm(request)`
Only after a yes (heard by the rules) to "Shall I send the booking link to your WhatsApp?", once the quotation was fully played.
```
{opId, caseId, turnSeq, expectedCaseVersion, quoteVersion, channel:"whatsapp", consent:{promptId:"ask_link", turnSeq, at}}
→ {ok:true, delivery:"queued", simulated:true, caseRef}
```
On success the customer's inbox (the demo's in-app WhatsApp thread) holds two messages: the quotation and the booking link (`/book/<caseRef>`). `stale_version` when the case or the quote moved on since the quote was spoken.

### `createHandoff(request)`
```
{opId, callId, caseId?, kind:"emergency"|"wants_human"|"complaint"|"not_found"|"off_topic"|"unsure", urgent,
 triggerPhrase, lang, vehicle, symptoms, corrections, lastQuestion?, quoteId?, transcript?, phone?}
→ {ok:true, ticketId, state:"queued"}
```
- `vehicle` is `{carId, carName, year, notInTable}`; for a car the table lacks, `carName` is what the caller said and `carId` is null. `corrections` lists `{what, from, to, turnSeq}`. `lastQuestion` is the agent's question the caller was answering. `transcript` (optional) is the last 20 lines.
- **One open ticket per call.** A second `createHandoff` for a call that already has a queued ticket updates that ticket and returns the same `ticketId`. An `emergency` (or `urgent: true`) makes it urgent, which moves it to the front of the queue. This is how an emergency said while waiting reaches the desk.
- **Nobody signed in at the desk.** When the session tells the engine that no desk is online at the moment of a handoff (`desksOnline()` is 0), the engine still creates the ticket, so the desk sees it when someone signs in, and at once sets it to `callback` (we hold the caller's number) or `missed` (we do not). The call then ends; there is no wait.

### `setHandoffState({ticketId, state})`
```
→ {ok:true}
```
| `state` | set by the engine when |
| :--- | :--- |
| `connected` | the desk picked up the call |
| `ended` | the desk ended the call, or the caller stopped waiting ("never mind, I'll call later") |
| `callback` | nobody at the desk was free (no desk signed in, or the wait reached its limit, 20 minutes in the queue) and we hold the caller's number: **call them back** |
| `missed` | the caller hung up while waiting, or nobody was free and we hold no number for them |

The wait, the music and the audio belong to the engine; the ticket belongs to the app.

**The callback is a statement, not a question.** When nobody at the desk is free, the caller is not asked whether they want a callback. With the caller's number, the engine first sets the ticket to `callback` and, only once that succeeded, says "Our team isn't available right now. We'll call you back on this number as soon as someone is free." (after a long wait: "Sorry for the long wait. Our team is still busy. We'll call you back…") and ends the call. Without a number, or if the app could not record the callback, the ticket becomes `missed` and the caller hears "I'm sorry nobody can take your call right now. Please call us again later." Nothing is promised that the app has not recorded.

### `postEvents(callId, events)`
Fire and forget. Never blocks the call and never throws. Each event is `{eventId, at, type, callId, ...data}` with `type` one of `call.started`, `call.turn.final`, `call.urgency.suspected`, `call.urgency.confirmed`, `call.quote.spoken`, `call.handoff.queued`, `call.handoff.connected`, `call.lane.changed`, `call.ended`.

### `upcomingVisits({customerId})`
```
→ [{visitId, visitVersion, car:{carId, name}, window:{start, end}}]
```
Booked visits that have not started, earliest first. The customer comes from the session token (phone sign-in), never from what the caller says.

### `getVisit(visitId)`
```
→ {visitId, visitVersion, car, window, feePaidPaise, freeChangeUntil, recipient:{name, phone},
   allowedActions:["confirm","reschedule","cancel"], consequences:{cancel:{retainedPaise}, lateReschedule:{forfeitPaise}}}
```
The app works out what may be done now and what it costs; the engine only says it. In the mock, changes are free until `freeChangeUntil` (3 hours before the visit); after that a cancel keeps the visit fee and a reschedule forfeits it. A visit that can no longer be changed (in the mock, `locked`) allows only `confirm`. Fixture: `fixtures/visit.json`.

### `visitSlots(visitId)`
```
→ [{slotId, window:{start, end}, priceImpactPaise}]
```
Two-hour windows from 9 am to 7 pm India time, at least 3 hours ahead, not the visit's current window. The engine offers the first two.

### `visitAction(request)`
Only after a second yes: the caller chose (a slot, or to cancel), heard it read back with any consequence amount, and said yes again.
```
{opId, visitId, turnSeq, expectedVisitVersion, action:"confirm"|"reschedule"|"cancel", slotId?, consent:{promptId, turnSeq, at}}
→ {ok:true, visitVersion, window?}
```
`slotId` is required for `reschedule`. Failures: `stale_version {current:{visitVersion}}`, `not_allowed {allowedActions}`, `invalid {fields:["slotId"]}`.

## The mock's extra functions (for the web UI and tests, not the engine)

`server/voice/app-mock.js` → `createAppMock({clock, policy, seed:'demo'})` also has:

| function | what it gives |
| :--- | :--- |
| `getCase(caseIdOrRef)`, `getCaseByCall(callId)` | the case with its versions, symptoms, last quote and state (`open`, `link_sent`, `booked`) |
| `listInbox(customerId)` | the customer's "WhatsApp" messages: `quote`, `booking_link`, `booking_confirmed`, `visit_moved`, `visit_cancelled` (all `simulated: true`) |
| `listTickets()` | desk tickets with `position` in the queue (urgent first) |
| `listVisits(customerId?)` | visits as `getVisit` shows them |
| `listEvents(callId)` | the events posted for a call |
| `bookingSlots()` | windows the booking page can offer |
| `bookFromLink({caseRef, slotId, address})` | the customer picks a slot and pays the visit fee by demo UPI: `{ok:true, visit}` |
| `addCustomer`, `findCustomerByPhone`, `getCustomer`, `addVisit` | setup |
| `setUnavailable(true \| false \| [commands])`, `failNext(command, failure)` | simulate faults |
| `calls` | every command in order, for tests |

`seed: 'demo'` adds Priya (+919800000001, one Swift visit tomorrow 11 am to 1 pm), Arjun (+919800000002, two visits), Meena (+919800000003, none) and Ravi (+919800000004, a visit that can no longer be changed).
