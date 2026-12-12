# The contract: voice engine ↔ bookings

CarFix has two halves that meet in one place.

| Half | Owner | Files |
|---|---|---|
| **Voice engine**: what the caller says, what we say back, rules, Claude, Sarvam | Ruthran | `server/call.js`, `server/rules.js`, `server/brain.js`, `server/phrases.js`, `server/speech.js`, `public/voice.js` |
| **Bookings and screens**: customers, times, mechanics, prices, the database, live updates, the three screens | Annamalai | `server/bookings.js`, `server/db.js`, `server/live.js`, `server/data/policy.json`, `public/*` except `voice.js` |

`server/index.js` (the routes) is shared: each owner edits only their own routes.

The voice engine never touches the database. It calls the functions below and
nothing else in `server/bookings.js`. Change one of them only by agreement.

## What the voice engine calls

```js
const bookings = require('./bookings');
```

| Call | Returns | Used when |
|---|---|---|
| `estimate({ codes, segment, city })` | `{ low, high, kind: 'fixed'│'inspect', where: 'doorstep'│'workshop', visitFee }` or `null` | Saying the price. `visitFee` is 299 for `inspect` jobs (paid at the visit), 0 for fixed repairs. |
| `findSlot({ city, area, day, part, date, after, exceptBookingId })` | `{ date: 'YYYY-MM-DD', startHour, garageId, mechanicId }` or `null` | Offering a time. `day`: days from today (0, 1, 2…). `part`: `'morning'│'afternoon'│'evening'`. `after`: a slot, for "later than that". |
| `slotLabel(lang, slot)` | `"tomorrow, 9 to 11 am"` in that language | Saying a time. |
| `createBooking({ source: 'call', callId, lang, customer: { id }│null, problem, summary, transcript, codes, car: { name, segment }, city, area: { name, zone }, slot, holdId?, carYear?, contact? })` | `{ booking }`, or `{ error: 'slot_taken', next }`, `{ error: 'not_served' }`, `{ error: 'bad_slot' }`, `{ error: 'no_job' }` | The caller said yes. It picks any free mechanic near the area if the offered one was just taken. `carYear` (a model year, 1951 to next year) and `contact` (`{ name, phone }`, whom the mechanic should call when it is not the caller) are kept on the booking: `booking.carYear`, `booking.contact`; the desk and the mechanic see both, the customer sees `carYear`. The desk books handed-over calls with `source: 'desk', by, note, spot` and `slot.mechanicId`. |
| `aliasArea(text)` | `{ name, zone, city, known: true, taught }` or `null` | An area the desk taught ("Halasuru is in Indiranagar") and a desk lead approved, named in what the caller said. `call.js` uses it when the rules found no area. |
| `getBooking(id)` | the booking, or `null` | Reminder calls. |
| `getMechanic(id)` | `{ id, firstName, years, garageId }` | Saying who is coming (first name only; garage names are never said). |
| `addNotServiceable({ source: 'call', callId, customerId, phone, name, city, problem, lang })` | the saved entry | A city we do not serve yet. The desk sees the list. |
| `dayOffset(date)` | days from today | "Make it evening" on a reminder call keeps the booking's own day. |
| `confirm(id, 'customer')` | `{ booking }` | Reminder call: the customer keeps the visit. |
| `reschedule(id, { date, startHour }, 'customer', customerId)` | `{ booking }` or `{ error, status }` | Reminder call: move it. The customer is the one acting, so their id is checked. |
| `cancel(id, 'customer', customerId)` | `{ booking }` or `{ error, status }` | Reminder call: cancel it. |
| `reminderOutcome(id, 'kept'│'moved'│'cancelled'│'none')` | nothing | Reminder call ended. |

### Holding a window while it is offered (first come, first served)

| Call | Returns | Used when |
|---|---|---|
| `holdSlot({ slot: { date, startHour, mechanicId? }, city, area, holder, ttlMs = 120000 })` | `{ hold: { id, date, startHour, mechanicId, expiresAt } }` or `{ error: 'slot_taken', next }` (also `not_served`, `bad_slot`, `no_holder`) | Offering a time. `holder` is the callId. Holding the same window again renews it. |
| `releaseHold(holdId)` | `{ released: 0 or 1 }` | The caller declined that time. Safe to call twice. |
| `releaseHoldsFor(holder)` | `{ released: n }` | The call ended or the caller hung up. |
| `createBooking({ ...as above, holdId })` | as above | A valid hold for that window books its mechanic; the call's own hold on the window counts even without `holdId`. An expired or missing hold falls back to the re-check. |
| `nextFreeSlots({ city, area, count = 3, from, day, part })` | `[{ date, startHour, garageId, mechanicId, label }]` | "The next 3 free times": today first, none held. `from`: a date, or a slot to start after. |

A window someone else holds counts as busy in `findSlot`, `freeWindows`,
`nextFreeSlots`, `reschedule` and `createBooking` until it is booked, released
or expires (holds are in memory; one server instance). `findSlot` takes an
optional `holder` so a call does not see its own holds as busy. Every hold
change emits `slots`.

Every way of picking a time also keeps the desk's **minimum notice**
(`getSettings().minNoticeMinutes`, default 90, changed on the desk).

Times are two-hour windows starting at 9, 11, 13, 15 and 17, India time, up to
14 days ahead (`server/data/policy.json`). One mechanic, one job per window.

Bengaluru has a team of four mechanics (`m1` to `m4`, `CITY_TEAMS` in
`server/bookings.js`; the same ids as `staff.mechanic_id` in Supabase), each
covering the whole city: 20 visits a day. A new booking goes to the free one
with the fewest open jobs that day, then the fewest overall, then by id. Other
cities keep two sample mechanics per garage, nearest garage first.

A mechanic accepts each job in their app (`acceptJob(id, mechanicId, true)`);
"I can't make it" is `acceptJob(id, mechanicId, false, reason)`: the job stays
on the board with `booking.cantMake = { at, mechanicId, name, reason, urgent }`
and `needsMechanic: 'cant_make'` until the desk gives it to someone else
(`reassign(id, mechanicId, by)`). Within 3 hours of the visit it is `urgent`
(the desk's flag `urgent_reassign`) and the customer is told at once that their
mechanic changed (`notice.key = 'mechanicChanged'`), then who is coming
(`mechanicConfirmed`) when the desk reassigns it. A job not accepted in 15
minutes is `needsMechanic: 'not_accepted'`. This is the only path: the older
`releaseJob` / `assignMechanic` / `needsDesk` are gone.

Storage: the functions stay synchronous. With Supabase configured, SQLite is an
in-memory copy loaded from Supabase on start, and every write is queued to
Supabase in the background (`server/sync.js`). One server instance only.

## What the voice engine gives back

`server/index.js` sends these to the customer app and the desk. Keep the field
names; add fields freely.

**A reply** (`/api/call/start`, `/api/call/turn`): `{ callId, say, lang, locale, agent, … }`
(the speech fields are the voice engine's own business).

**`agent`** (the call as the desk sees it):

```js
{
  callId, kind: 'booking' | 'reminder',
  status: 'in_progress' | 'booked' | 'quoted' | 'handoff' | 'not_served' | 'done' | 'abandoned',
  step,                     // the question we are on
  languageId, customer: { id, name, phone } | null,
  job: { code, codes, name }, car: { name, segment, given }, area: { name, city, zone, given },
  offer: { low, high, visitFee, kind, where, slot } | null,   // slot is an English label
  booking: { id, mechanic, years, slot } | null,               // after "yes" (the latest, if two)
  bookings: [{ id, car, jobs, slot }],                         // every booking made on this call (one per car, at most two)
  otherCar: string | null,     // a second car the caller named and has not booked (yet)
  notes: [string],             // for the team to follow up: a problem or change asked for after booking
  handoffReason, agentJoinedAt,                                // why a person is needed (below)
  reminderFor, outcome,                                        // reminder calls only
  transcript: [{ who: 'caller' | 'assistant', text, at }],
  // The edge cases (docs/edge-cases-plan.md), for the person who takes the call:
  urgent: boolean,             // danger with a person, child or animal, or an emergency handoff
  peopleAtRisk: boolean,       // a person, child or animal is with the car
  driving: boolean,            // the caller said they were driving
  contact: { name, phone } | null,   // whom the mechanic should call (someone else's car)
  carYear: number | null,      // the model year said
  carHistory: [{ text, … }],   // the same car's jobs in the last 12 months; [] for a car we know nothing of
  carIsNew: boolean,           // a signed-in caller's car with no history here
  languageEnded: string | null,      // the language the call ended in, in English ("Tamil")
  offeredTimes: [string],      // the free times read out, while the caller picks one (step pickTime)
  managing: string | null,     // a booking id the caller called to move or cancel
  // The desk team (server/team.js, set by the desk's routes):
  handedAt, takenBy: { id, name, at } | null, passedTo: { id, name, by, at } | null,
  desk: { outcome, note, by, at } | null,   // closed by the desk: booked | no_booking | no_answer | not_car | duplicate | call_later
  areaSaid: string | null,     // the caller's own words for an area we did not know
  // …and more for the desk: summary, durationSec, understoodBy, turns, usage, turnLog
}
```

Language names on the desk are in English (`language`, `languagesHeard`,
`languageEnded`): "Kannada", not "ಕನ್ನಡ".

`handoffReason`: `emergency` (danger: everyone free is offered it first),
`caller_asked` (asked for a person), `complaint`, `frustrated` (twice), `unsure`
(not understood), `off_topic`, `turn_limit` (past the turn limit),
`no_coverage` (no free time and no other), `times` (no offered time suited
them, twice), `declined_check` (said no to the inspection visit), `driving`
(still driving after "please pull over").

The customer app reads `status`, `kind`, `booking.id`, `booking.mechanic`,
`booking.slot`, `handoffReason`, `reminderFor` and `outcome`. The desk reads
the rest. Over the voice socket the caller's screen gets only a cut-down copy
after every reply, `{ type: 'call', view }` (`customerView` in
`server/voice/call-conductor.js`: `callId, kind, status, step, handoffReason,
lang, job { name, kind, where }, car { name, given }, area { name, given,
city }, offer, booking, bookings, offeredTimes, urgent, outcome,
reminderFor`), never numbers, notes or the transcript.

Since December 2026 every booking call ends with "Is there anything else I can
help you with?" (`step: 'anythingElse'`), so `status` stays `in_progress` with
`booking` already set until the caller says no (or stays silent twice); only
then is it `booked`, `quoted` or `not_served`. `car.given` / `area.given` are
`false` when the caller did not know them (`name` is then "Not given" / "Area
not given"). New steps: `carPick` (which of two cars), `carSize` (small, sedan
or SUV), `landmark`, `secondCar`, `anythingElse`, and for the edge cases
`pullOver` ("please pull over somewhere safe first"), `pickTime` (three free
times read out, each held), `offerPerson` ("would you like a person?"),
`contact` (whom the mechanic should call), `manageWhich` (which visit to move
or cancel), with `remindMove`, `remindTime`, `remindCancel` reused when an
inbound caller moves or cancels a visit by voice.

## Waiting for a person

A handoff on the voice socket becomes a ticket in the desk queue
(`server/voice/queue.js`): the caller hears hold music and a waiting line every
20 seconds. The ticket is offered first to one free desk person who speaks the
caller's language, the one free longest (`server/team.js`, `preferDesks`); not
taken in 45 seconds, or an emergency, it is offered to everyone free. Nobody on
the desk, or 20 minutes waiting (`CARFIX_HOLD_MAX_MIN`): "we'll call you back
on this number", the call ends, and the ticket is in the desk's callbacks list
(`GET /api/desk/callbacks`). On the desk each handed-over call carries `ticket`
(`{ ticketId, state, waitedMs, deskUser, position }`) and `route` (`stage:
ringing` while on hold, `ring_back` once told we'll call back, `taken`,
`closed`; `ringing`: the person ids it goes to; `why`).

## The desk team

Each desk person signs in with their own staff account (`POST /api/staff/login`);
their languages, lead flag and shift are the `profile` of their `staff` row
(`supabase/migrations/20261213140000_staff_profile.sql`). Without Supabase the
built-in emails (`meena@`, `sanjay@`, `anjali@`, `fatima@`, `thomas@`,
`lakshmi@carfix.demo`) take `STAFF_PASSCODE` as the password. Place names the
desk teaches are kept in `area_aliases` (synced to Supabase,
`supabase/migrations/20261213130000_area_aliases.sql`).

## Booking fields the screens read

| Field | Who | Meaning |
|---|---|---|
| `flags` | desk | `urgent_reassign`, `reassign`, `price_above_range`, `customer_wants_desk`, `customer_not_here` |
| `cantMake`, `needsMechanic` | desk, mechanic | see above |
| `carHistory`, `carYear` | desk, mechanic (`carYear` also the customer) | the same car's jobs in the last 12 months; the model year |
| `contact` | desk, mechanic | whom to call when it is not the caller |
| `priceReasonAbove` | mechanic | a final price above this total needs a reason (`reason_needed`) |
| `canMarkNotHere` | mechanic | "Customer not here" (status `missed`) |
| `notice` | customer | `{ key, text, at, action: { kind: 'rebook' \| 'talk', label } \| null }`: the team's latest message, in the booking's language |
| `overRange`, `canTalkToDesk`, `deskRequest`, `missed` | customer, desk | a final price far above the range, its reason, and "talk to the desk" |

Cities: visits are booked only in `CARFIX_SERVICE_CITIES` (default
`bengaluru`). `findSlot` returns `null` and `createBooking` returns
`{ error: 'not_served' }` for any other city; `signUp` treats another catalogue
city as "another city" (saved to the not-serviceable list); `/api/config`
`cities` lists only the served ones.

## The reminder call

1. About 4 hours before a visit still marked `booked`, the server rings the
   customer's app once (`bookings.ring`), only while the app is open. The desk's
   "Call now" button rings it at any time.
2. The app shows an incoming call. **Answer** calls `/api/call/start { ringId }`,
   which calls `call.startReminderCall({ booking, customer })`.
3. The voice engine asks: keep it, change the time, or cancel? Then it calls
   `confirm`, `reschedule` or `cancel`, and always `reminderOutcome` at the end.
4. Declined or unanswered after 45 seconds: nothing changes.

Over the voice socket the same call is `POST /api/voice/sessions { ringId }`.

## Events

`bookings.events` emits `change` with `{ type, id, customerId, mechanicIds }`
for `booking`, `customer`, `ring`, `ring_end`, `call`, `not_serviceable`, `slots` (a window held, freed or booked: sent to every customer screen, no personal data), `settings`, `alias` (a place name taught or approved) and `people` (a desk person signed in, out, or changed status); `server/index.js` adds `queue` (a caller started or stopped waiting) and `callbacks`. Open calendars (the customer's "Change the time", the desk's times) look again on `slots`.
`server/live.js` sends each one to the screens that may see it. The voice
engine does not need to emit anything: calls are saved after every turn by the
route.

## Tests

`npm test` runs everything with no keys and an in-memory database
(`test/helpers.js`). Supabase is never called: `test/fake-supabase.js` stands in
for it in `test/supabase-*.test.js` and `test/setup-staff.test.js`. `test/call.test.js` and `test/conversation.test.js` are
the voice engine's; `test/bookings.test.js`, `test/server.test.js`,
`test/mechanics.test.js` and `test/desk.test.js` cover this contract from the
other side.
