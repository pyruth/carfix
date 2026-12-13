# CarFix on demand: the shared contract

Every workstream in `docs/ondemand/PLAN.md` builds against this file. Change it only on `main`, and tell the other worktrees to merge `main` afterwards. If a branch needs a new field, it may **add** one. It must not rename or remove a field.

Same rules as `contracts/app-commands.md`:
- **Money** is integer paise.
- **Times** are UTC ISO strings.
- Every command that changes something carries an `opId`, and sending the same `opId` twice changes nothing.
- The voice agent says something happened only after the command for it succeeds ("say after commit").

## Changes on `main` after W0

Both updates were made after W0 was committed and before the worktrees were made. Everything below already includes them.

**Update 1 (13 Dec): picking by voice, payment, battery brands**
1. **Options are read out on the call and picked by voice.** They are not shown on screen by default. The screen shows them only as a backup, when voice isn't working (§3). New: the job's `pick` field, the `showOptions` command and the `show-options` route.
2. **Payment stays on screen** (demo UPI). The payment sheet shows the option picked and the amount.
3. **Battery options name a brand and a warranty**, for trust: Livguard (2 years), Exide (3 years), Amaron (4 years). New: `brands` in `services.json`, and `brand` and `warrantyYears` on battery options. Stock is still by size only, so every partner with that size is assumed to have all three brands (a prototype simplification).

**Update 2 (13 Dec): voice first, a smaller prototype**
1. **Dispatch picks the nearest free partner.** The waves still run and show on screen, as distance rings of 3, 6 and 10 km, but there is no scoring and no pick window (§4).
2. **No partner app, OTP, extra work or rating in this prototype.** They come later (see "Later" below). Every partner is simulated, `p-ravi` too.
3. **After paying, the screen shows the mechanic's name and arrival time** (minutes and clock time), with no map or moving dot, and a **Call CarFix** button on every screen (§9).
4. **CarFix calls the customer back** when there is news they would worry about: mechanic found, running late, no one free, mechanic cancelled. The same news shows on screen (§9). New: `job.rings` and the ring routes.
5. **Cancel and refund happen by voice**, not on screen. The agent also handles a partner cancelling and no one being free (§3, "After booking").
6. **Every on-demand call leaves a call summary**, and the desk keeps an archive of the worst calls, the lessons from them and the words the agent missed (§10). New event types: `call.summary` and `call.lesson` (desk only).
7. **New fields:** `dispatch.rule`, `round`, `waves`, `excludedPartnerIds`; `partner.km`, `etaAt` and `promisedEtaAt`; `rings`, `cancel` and `callIds`; the offer answer `taken`. These stay but are unused for now: `otp` (always `{start: null}`), `extras` (always empty) and `dispatch.scoreBreakdown` (always null).

## Scope (prototype)

- Customers use the web app only. The call is the existing phone-style screen in the browser. There is no real phone number yet.
- **Three services:** `wash`, `breakdown`, `battery`. All other services are out of scope; the agent offers a person instead (§3).
- **Bengaluru only.** Screens are in English. The voice and live captions use the caller's language (en, hi, kn, ta, te).
- **The call does the talking.** The assistant reads the options out and the caller picks by voice. The screen shows the options only as a backup (§3).
- **Payment is a demo UPI screen** that can succeed or fail. It's the one step that always needs a tap. Refunds are simulated.
- **After booking, voice again:** updates come as a call from CarFix as well as on screen, and the customer changes or cancels by tapping Call CarFix.
- Mechanics are called **partners** in code. In this prototype every partner is simulated, so the demo runs by itself.

### Later (not in this prototype)

Each of these has a place in the contract, but nothing builds it now:
- the partner app (`public/partner.*`, the partner routes, offers sent to people), with `p-ravi` driven by a person
- the start OTP, extra work and its approval, and the rating screen (fixtures `extra_pending` and `rated` show what they'd look like)
- dispatch scoring by arrival time, rating and finish rate, and partners declining offers (§4, "Later")
- cancel buttons on the screen; the desk's actions (assign by hand, redispatch, refund, resolve)
- the desk's business numbers (funnel, speed, partners, money) and AI cost per call
- keeping on-demand jobs and the call archive in Supabase (§10, "Keeping the archive")

## 1. Data: `server/data/services.json`

The voice agent and the screens never invent a price. Every price comes from this file.

```json
{
  "version": 1,
  "visitFeePaise": 19900,
  "nightExtraPaise": 20000,
  "nightHours": [22, 6],
  "services": {
    "wash": {
      "pay": "full",
      "packages": [
        { "id": "wash-foam",  "name": "Outside foam wash", "minutes": 30,  "price": { "hatchback": 29900,  "sedan": 34900,  "suv": 39900 } },
        { "id": "wash-full",  "name": "Inside + outside",  "minutes": 60,  "price": { "hatchback": 49900,  "sedan": 59900,  "suv": 69900 } },
        { "id": "wash-deep",  "name": "Deep clean",        "minutes": 150, "price": { "hatchback": 129900, "sedan": 149900, "suv": 179900 } }
      ]
    },
    "breakdown": {
      "pay": "visit_fee",
      "jobs": [
        { "id": "bd-jump",   "name": "Jump start",              "price": 49900 },
        { "id": "bd-flat",   "name": "Flat tyre (fit the spare)", "price": 39900 },
        { "id": "bd-lock",   "name": "Locked out",              "price": 69900 },
        { "id": "bd-fuel",   "name": "Fuel delivery",           "price": 29900, "plusFuel": true },
        { "id": "bd-tow",    "name": "Towing",                  "price": 149900, "includedKm": 10, "perKmPaise": 5000 },
        { "id": "bd-check",  "name": "Not sure: mechanic checks on the spot", "price": null }
      ]
    },
    "battery": {
      "pay": "full",
      "oldBatteryCreditPaise": 100000,
      "tiers": ["budget", "standard", "premium"],
      "brands": {
        "budget":   { "brand": "Livguard", "warrantyYears": 2 },
        "standard": { "brand": "Exide",    "warrantyYears": 3 },
        "premium":  { "brand": "Amaron",   "warrantyYears": 4 }
      },
      "specs": {
        "35Ah": { "budget": 480000, "standard": 540000, "premium": 640000 },
        "45Ah": { "budget": 560000, "standard": 630000, "premium": 750000 },
        "65Ah": { "budget": 780000, "standard": 880000, "premium": 1020000 }
      },
      "fitment": { "maruti-swift|petrol": "35Ah", "maruti-dzire|diesel": "45Ah", "mahindra-xuv700|diesel": "65Ah" }
    }
  },
  "qr": {
    "CF-DEMO1": { "carId": "maruti-swift", "fuel": "petrol", "year": 2019, "customer": { "name": "Demo customer", "phone": "+91 90000 00001" } },
    "CF-DEMO2": { "carId": "hyundai-creta", "fuel": "diesel", "year": 2022, "customer": null }
  }
}
```

A QR sticker opens `/go/<code>`. With no code (someone using the saved number, or opening the page directly), the agent asks for the car.

The prices are illustrative (sample data, like `catalogue.json`). The battery brands are real names with our sample prices and warranties, so any screen that shows them also says "sample prices". `fitment` is keyed `carId|fuel`, with car ids from `catalogue.json`. When a car isn't listed, use its segment as a fallback: hatchback → 35Ah, sedan → 45Ah, suv → 65Ah.

Partners live in `server/data/partners.json`:
```json
{ "id": "p-ravi", "firstName": "Ravi", "real": true, "staffMechanicId": "m1", "area": "Koramangala",
  "skills": ["wash","breakdown","battery"], "home": { "lat": 12.9352, "lng": 77.6245 }, "rating": 4.7,
  "jobsDone": 312, "acceptRate": 0.82, "finishRate": 0.97, "batteryStock": ["35Ah","45Ah"], "online": true }
```
There are 25 partners, one per area around Bengaluru. Two of them (`p-ganesh`, `p-harish`) start offline. In this prototype all 25 are simulated. `real: true` on `p-ravi` is for later, when a person drives that partner from the partner app (signed in as staff mechanic `m1`). `acceptRate` and `finishRate` are for the later scoring and aren't used now.

## 2. The job and its states

The main path:
```
draft ─► quoted ─► paid ─► dispatching ─► assigned ─► en_route ─► arrived ─► started ─► completed
```

Every allowed move. W1 rejects any other with `not_allowed`:

| From | To | Who and when |
|---|---|---|
| `draft` | `quoted` | agent: `quote`, once the service details are known |
| `quoted` | `quoted` | agent: `quote` again after the caller changes a detail |
| `quoted` | `paid` | customer: demo payment succeeds, with an option chosen |
| `draft`, `quoted` | `cancelled` | customer, by voice: nothing was paid |
| `paid` | `dispatching` | system, at once |
| `dispatching` | `assigned` | system: the nearest free partner (§4) |
| `dispatching` | `no_partner` | system: nobody free after wave 3 |
| `no_partner` | `dispatching` | customer, by voice: "keep trying" (`round` + 1), at most twice |
| `assigned` | `en_route` | partner (simulated) |
| `en_route` | `arrived` | partner |
| `arrived` | `started` | partner: no OTP in this prototype |
| `started` | `completed` | partner |
| `assigned`, `en_route` | `partner_cancelled` | partner |
| `partner_cancelled` | `dispatching` | system, at once: `round` + 1, that partner in `excludedPartnerIds` |
| `paid`, `dispatching`, `no_partner`, `assigned`, `en_route`, `partner_cancelled` | `cancelled` | customer, by voice (§3, "After booking") |
| `cancelled`, when something was paid | `refunded` | system, at once |

`flagged` is not a state. A flag is added to `flags` and the state stays. Later, not in this prototype: `started ─► extra_pending ─► started` and `completed ─► rated`.

```
Job {
  id, ref, version, service: "wash"|"breakdown"|"battery", state,
  customer: { id?, phone?, name? }, car: { carId?, name?, segment?, fuel?, year? },
  location: { lat, lng, accuracyM?, address?, landmark?, via: "web"|"voice"|"desk" },
  safety: { asked: bool, safe: bool|null, notes? },            // breakdown only
  details: { ... per service, see 3 },
  options: [Option], chosenOptionId?,
  pick: { onScreen: bool, reason: null|"not_understood"|"silence"|"weak_connection"|"call_dropped"|"no_mic"|"asked",
          shownAt?, heardTries: number, via: null|"voice"|"screen" },   // how the option was picked, see 3
  payment: { mode: "full"|"visit_fee", amountPaise, status: "none"|"pending"|"paid"|"failed"|"refunded", ref? },
  dispatch: { rule: "nearest", round, wave, startedAt, waves: [Wave], offers: [Offer],
              assignedPartnerId?, excludedPartnerIds: [partnerId], scoreBreakdown: null },   // see 4
  partner?: { id, firstName, rating, km, etaMin, etaAt, promisedEtaAt, lat, lng },
  rings: [Ring],                                                // CarFix calling the customer, see 9
  cancel?: { by: "customer"|"partner"|"desk"|"system", via: "voice"|"desk"|"system", reason, at },
  otp: { start: null },                                         // later; always null in this prototype
  extras: [],                                                   // later; always empty in this prototype
  flags: [{ reason, at, resolvedAt? }],
  timeline: [{ state, at, by: "customer"|"agent"|"partner"|"desk"|"system" }],
  callId?,                                                      // the first (booking) call
  callIds: [callId],                                            // every call about this job: booking, status, rings
  createdAt, updatedAt
}

Option { id, title, lines:[{name, pricePaise}], totalPaise, payNowPaise, etaMin?, note?, brand?, warrantyYears? }   // brand and warrantyYears: battery only
Wave   { n: 1|2|3, radiusKm, asked, startedAt, endedAt? }      // asked: how many partners were asked in this wave
Offer  { id, partnerId, wave, channel: "push"|"voice", sentAt, answer: "accepted"|"declined"|"timeout"|"taken"|null, answeredAt? }
Ring   { id, reasons: ["assigned"|"late"|"no_partner"|"partner_cancelled"], state: "ringing"|"answered"|"declined"|"missed"|"spoken_in_call",
         at, endedAt?, callId? }
```

- **`partner`** is set at `assigned`. It stays set in `partner_cancelled`, so the screen can say who cancelled, and is cleared when the next dispatch starts.
- **`promisedEtaAt`** is the arrival time given at assignment. It never changes. `etaMin` and `etaAt` change as the partner moves.
- **Flag reasons:** `safety`, `handover`, `no_partner`, `partner_cancelled`, `late`, `payment_failed`, `cancelled_after_assign`, `out_of_area`. Later: `otp_locked`.
- **`cancel.reason`:** `changed_mind`, `no_partner`, `late`, `partner_cancelled`, `other`.

Each service offers 1 to 3 options, read out on the call (§3):
- **Wash:** 3 options, the packages priced for the car's segment.
- **Breakdown:** 1 option, the job. Towing adds the distance cost. `bd-check` has the visit fee only. `payNowPaise` is the visit fee.
- **Battery:** 3 options, one per brand (budget, standard and premium), for the car's battery spec, minus the old-battery credit. Title: `"Exide 35Ah, 3-year warranty"`, with `brand` and `warrantyYears` set.

**Out of area:** `quote` refuses with `not_allowed {reason: "out_of_area"}` when the location is more than 25 km from the centre of Bengaluru (12.9716, 77.5946). The job is flagged `out_of_area`.

## 3. What the voice agent collects

| Service | Ask, in order (skip what the QR or screen already gave) | Done when |
|---|---|---|
| all | location (from the web app, before the call), car (from the QR, or ask) | — |
| breakdown | **safety first** ("Are you somewhere safe?"), then what happened (jump / flat / lock / fuel / tow / not sure), then the tow destination if towing | job id known, safety answered |
| wash | which package (the 3 read out), now or a later time today | package + time |
| battery | fuel if not known, symptoms check ("won't start, clicking?"), then which battery (the 3 brands read out) | option picked |

**Unsafe or urgent** (highway, fire, smoke, injury, "not safe"): the job is flagged `safety`, the agent stops the menu and hands over to the desk. It never books automatically in that case.

### Reading the options and picking by voice

- After `quote`, the assistant reads every option in one turn: its name, its price in rupees, and one detail. For a wash the detail is the time. For a battery it's the brand and the warranty, and it says that fitting is included and the old battery is taken back.
  - Wash: *"Foam wash ₹299, about 30 minutes. Inside and outside ₹499, an hour. Or deep clean ₹1,299, two and a half hours. Which one?"*
  - Battery: *"Livguard ₹3,800 with a 2-year warranty, Exide ₹4,400 with 3 years, or Amaron ₹5,400 with 4 years. That's after ₹1,000 off for your old battery, and fitting is included. Which one?"*
  - Breakdown, one option: *"Fitting your spare is ₹399. You pay the ₹199 visit fee now. Shall I book it?"*
- Every price is spoken from the option's paise. The model never makes up a number, a brand or a warranty.
- The caller can pick by:
  - number: "the second one", "2"
  - name or brand: "deep clean", "Exide"
  - price: "the 499 one"
  - comparison: "the cheapest", "the best one"
  - "yes", when there is one option
- "Say that again" reads the options again. It doesn't count as a failed try.
- Once the pick is understood, the assistant calls `choose` with `via: "voice"`, then says it back: *"Exide, ₹4,400. Tap Pay on your screen when you're ready."* The caller can still change their mind before paying, and that is a new `choose`.
- Brand and package names stay as they are in every language. The phrases around them are in the caller's language (`agent-phrases.js`).

**"Is someone free now?" (added 13 Dec, after a test call where it went unanswered three times).** Before paying, the caller can ask whether someone is free, or how soon someone can come, at any step. The agent never skips it:
- It answers from dispatch's own rules (`agent-client.availability` uses `dispatch.candidates` within the last wave). Nobody is asked or held. *"Yes, a mechanic is free near you right now, about 4 minutes away."* The minutes use the same formula as dispatch (`geo.etaMin`).
- No one free within 10 km: sorry, they can still book, CarFix keeps looking and calls, and if no one is free they can cancel for a full refund.
- No pin (a typed address): it asks them to share the location on screen rather than guess.
- Asked while CarFix still needs a fact (the service, the kind of breakdown, ...): *"Sure, I'll check who's free near you."*, then the question again. The answer comes just before the options.
- Asked as the answer to "now or later?": it counts as now.
- After the answer: *"Which one?"* while picking, *"Tap Pay on your screen when you're ready."* at the Pay step.
- After paying, the same question is "where's my mechanic?".

### The screen as a backup

The options appear on the customer's screen as cards when voice isn't working. Any of these sets `pick.onScreen = true` with its `reason`:

| Reason | When | Who sets it |
|---|---|---|
| `not_understood` | two picks in a row that neither the rules nor Claude can match to an option | assistant, through `showOptions` |
| `silence` | no speech for 8 s after the options, twice | assistant |
| `weak_connection` | while picking, speech-to-text fails or the voice connection reconnects | assistant |
| `asked` | the caller says "show me", "send it to my screen" or similar | assistant |
| `call_dropped` | the call ends while the job is `quoted` and nothing is chosen | the screen, through `POST .../show-options` |
| `no_mic` | the microphone is blocked, so there is no call | the screen |

When the cards appear, the assistant says *"I've put the options on your screen. Tap one, or just tell me."* It **keeps listening**. A tap (`choose` with `via: "screen"`) and a spoken pick both work, and the first one wins. `heardTries` counts the spoken picks that weren't understood. The cards stay on screen until an option is chosen.

### After booking: updates, status and cancel by voice

**The end of the booking call** (changed 13 Dec: no waiting on the line). When the job is `paid`, the agent says *"Booked. I'm searching for mechanics near you now. As soon as one accepts, I'll call you back, and you'll see them on your screen."* and ends the call straight away. The assignment comes as a ring (§ rings) and on the screen.
- If the job is already `assigned` when the payment lands, the agent gives the name and the minutes instead: *"Ravi is on the way, about 12 minutes from you."*
- The old wait (up to 20 s on the line, then *"It's taking a little longer…"*) is still there behind `assignWaitMs`, off by default.

**Slow replies.** When a reply takes more than 3 s (Claude, a car look-up, a free-mechanic check), the agent says a short filler (*"Okay, one moment."*), then one *"Still checking, bear with me."* at 8 s. The reply carries on the same speech, so it never cuts the filler off. `CARFIX_FILLER_AFTER_MS`, `CARFIX_FILLER_AGAIN_MS`; 0 turns them off.

**"How much?"** Before choosing: every option with its price again. At Pay: *"Inside and outside is ₹499, all included. Tap Pay on your screen when you're ready."* "How much time" is a how-long question, not a price one.

**Languages.** Calls run in English, Hindi and Tamil. A Kannada or Telugu setting falls back to English.

**A status call.** The customer taps Call CarFix after paying. The agent opens with the job's news in one sentence (the "Voice" column in §9), then asks *"How can I help?"* It handles:
- "Where's my mechanic?" / "How long?": the minutes and the clock time from `partner.etaMin` and `etaAt`
- cancel (below)
- "When do I get my money back?": the refund status from `payment.status`
- "Call the mechanic": not possible in this prototype. *"I can't connect you to Ravi directly yet. Shall I connect you to someone from our team?"*
- anything else it can't handle, after two tries: it offers a person (`handover`)

**Cancel by voice.** The agent always confirms first, with the amount: *"Cancel the wash and refund ₹499?"* Then:

| The job is | The agent |
|---|---|
| `draft`, `quoted` | cancels. *"Done, I've cancelled it. Nothing was charged."* |
| `paid`, `dispatching`, `no_partner` | cancels; the refund follows. *"Done. ₹499 is on its way back to you."* |
| `assigned`, `en_route`, `partner_cancelled` | says the partner is already on the way, then asks again. On yes it cancels with a full refund (prototype), and the job is flagged `cancelled_after_assign` |
| `arrived`, `started` | doesn't cancel. *"Ravi is already with you, so let me connect you to someone from our team."* Then `handover` |
| `completed` | doesn't cancel. For a problem with the work, `handover` |
| `cancelled`, `refunded` | says it's already cancelled and gives the refund status |

**No one free** (a ring with the reason `no_partner`): *"I'm sorry, no mechanic near you is free right now. I can keep trying, or cancel and refund your ₹4,400. What would you like?"*
- "Keep trying": `keepTrying` runs the waves again, then *"I'll call you as soon as someone's free."* After two tries it no longer offers this; it offers the refund or a person.
- "Refund": cancel, as above.

### When something goes wrong

These are the fallbacks the agent must handle. W3 tests each one.

| Situation | What the agent does |
|---|---|
| Two picks not understood, silence twice, weak connection | puts the options on the screen and keeps listening (above) |
| Silence at any other point | asks once more in simpler words; after a second silence, *"I'm still here. Take your time."*; after a third, it ends politely and the screen keeps the job where it was |
| Speech-to-text fails | the session already falls back to the browser's speech recognition; while picking, the options also go on screen (`weak_connection`) |
| Claude is slow or down | rules and fixed phrases only. It never waits silently: past the time limit it asks a yes/no question or puts the options on screen |
| The call drops while booking | the job stays as it was. The screen shows where they were (the options or Pay) and a Call CarFix button |
| The customer hangs up after paying | nothing is lost. Updates come by ring and on screen |
| Payment fails | *"The payment didn't go through. Nothing was taken. Want to try again?"* After two failures: flag `payment_failed` and offer a person |
| Not safe or urgent | flag `safety`, `handover`, never book |
| Another service (AC, repairs, insurance) | *"Right now I can book a wash, breakdown help or a battery."* It offers a person (`handover` with the reason `out_of_scope`) |
| Outside Bengaluru (`quote` says `out_of_area`) | *"We're only in Bengaluru for now. I'm sorry I can't help with this one."* It ends politely |
| "That's not my car" (QR car is wrong) | asks for the car and updates the job before quoting |
| No sticker, or a car name it doesn't know | asks the car's name, never "sedan or SUV" (callers don't know). The size comes from the built-in list, else from Claude (`reader.carSize`, up to 4 s). If neither can tell: *"Which car is it? For example Swift, City or Creta."* After a second miss, a person (`handover`) |
| The location is wrong | before paying: *"Tap Share location again on your screen."* After paying: `handover` |
| "Too expensive" / asks for a discount | no discounts. It offers the cheaper option if there is one |
| A price the data doesn't have (fuel for `bd-fuel`, the repair for `bd-check`) | says what's known: fuel at the pump price, paid to the mechanic; the repair price is agreed on the spot before work starts |
| Asks for a person | `handover` at once |
| Not understood at the Pay step | never the Pay line again word for word: *"Sorry, I didn't catch that. When you're ready, tap Pay on your screen. You can also ask me who's free, or change the option."* The second time, it offers a person |
| No one on the desk to take a handover | the existing voice queue keeps a callback; the agent says when someone will call |
| Changes language mid-call | the existing session handles it; brand and package names stay as they are |

## 4. Dispatch

**Who counts:** online, the right skill, the battery spec in stock (battery only), not on another open job, and not in `excludedPartnerIds`.

**The waves are distance rings, run in order:**

| Wave | Within | Asks up to |
|---|---|---|
| 1 | 3 km | the 3 nearest |
| 2 | 6 km | the 5 nearest |
| 3 | 10 km | the 10 nearest |

- In the first wave with anyone in it, offers go to everyone in that wave. **The nearest one says yes after 6 s.** The job is `assigned` to them, and the other offers become `taken`. There's no scoring and no declining in this prototype.
- A wave with nobody in it ends after 9 s, and the next wave starts.
- If nobody is found after wave 3, the job becomes `no_partner` and is flagged `no_partner`. CarFix rings the customer (§9).
- `dispatch.waves` records every wave, including the empty ones, so the screen can show *"No one free within 3 km. Looking within 6 km…"*.
- **ETA:** straight-line km × 1.4 road factor ÷ 20 km/h, rounded up to minutes. `etaAt` = now + `etaMin`. `promisedEtaAt` is set once, at assignment.
- **Late:** when `etaAt` is 10 or more minutes past `promisedEtaAt`, the job is flagged `late` (once). CarFix rings the customer.
- **Simulated partners** (every partner, for now). After `assigned`:
  - `en_route` after 5 s
  - they move toward the job every 2 s, updating `km`, `etaMin` and `etaAt`
  - `arrived` when they reach it
  - `started` 10 s later
  - `completed` after the package minutes (wash) or 20 minutes (breakdown and battery); at most 2 minutes when `odDemoSpeed` is above 1, so a demo finishes
- **A partner cancels** (only through the dev trigger below): `partner_cancelled` with a flag. Then at once `dispatching` again, with `round` + 1 and that partner in `excludedPartnerIds`.
- **Keep trying** (from `no_partner`, by voice): the waves run again, with `round` + 1. At most twice.
- **Demo speed:** the setting `odDemoSpeed` (default 1; the demo uses 6) divides every wait. A wave is never shorter than 3 s, so the screen can show it.
- **Dev triggers**, only when `CARFIX_OD_DEV_TOOLS` is on:
  - `POST /api/od/dev/jobs/:id/late {minutes?: 15}` holds the partner back, so the job runs late
  - `POST /api/od/dev/jobs/:id/partner-cancel` makes the assigned partner cancel

**Later:** offers that people answer, partners declining by `acceptRate`, and the best score instead of the nearest: `score = 0.5 × etaScore + 0.25 × rating/5 + 0.25 × finishRate`, where `etaScore = 1 − min(etaMin, 40)/40`, with a 20 s pick window after the first yes.

## 5. Events (server-sent events)

One event type list for every screen:

`job.updated` (the full job, after any change, rings included), `dispatch.wave`, `dispatch.offer`, `dispatch.answer`, `job.assigned`, `partner.moved`, `job.flagged`, `job.resolved`, `offer.new` and `offer.taken` (partner stream only), `call.summary` and `call.lesson` (desk stream only, §10).

A ring has no event of its own. It arrives in `job.updated` as a new entry in `job.rings` with `state: "ringing"`.

Streams:
- `GET /api/od/jobs/:id/stream` (customer)
- `GET /api/od/partner/:partnerId/stream` (later, for the partner app)
- `GET /api/od/desk/stream`

Every event except `partner.moved` is saved in `od_events`. That's where the call archive lives (§10).

## 6. HTTP routes (`/api/od/*`, mounted from `server/ondemand/routes.js`)

| Who | Route | Does |
|---|---|---|
| customer | `GET  /api/od/q/:code` | QR lookup → `{ car, customer? }` (demo codes in `services.json` → `qr`) |
| customer | `POST /api/od/jobs` `{opId, service?, car?, location?, qr?}` | create a draft job |
| customer | `PATCH /api/od/jobs/:id` `{opId, expectedVersion, location?, car?, safety?, details?}` | update the facts |
| customer/agent | `POST /api/od/jobs/:id/quote` `{opId, expectedVersion}` | options from `services.json` → `quoted` |
| customer/agent | `POST /api/od/jobs/:id/choose` `{opId, optionId, via:"voice"\|"screen"}` | pick an option; sets `pick.via` |
| customer/agent | `POST /api/od/jobs/:id/show-options` `{opId, reason}` | the screen backup: sets `pick.onScreen`, `reason` and `shownAt` (see §3) |
| customer | `POST /api/od/jobs/:id/pay` `{opId, result:"success"\|"fail"}` | demo UPI → `paid` → starts dispatch. The sheet shows the chosen option's title and `payNowPaise` |
| customer | `POST /api/od/jobs/:id/rings/:ringId/answer` `{opId}` | the ring becomes `answered`; the screen then opens the call (§9) |
| customer | `POST /api/od/jobs/:id/rings/:ringId/decline` `{opId}` | the ring becomes `declined` |
| desk | `GET  /api/od/desk/jobs?state=` | every on-demand job, newest first |
| desk | `GET  /api/od/desk/voice?range=today\|week` | the voice numbers (§10) |
| desk | `GET  /api/od/desk/calls?sort=worst\|newest&range=&lang=&outcome=` | call summaries, each with its points and reasons (§10) |
| desk | `GET  /api/od/desk/calls/:callId` | one call: summary, transcript, lessons |
| desk | `POST /api/od/desk/calls/:callId/lessons` `{opId, text, tag}` | write a lesson |
| desk | `POST /api/od/desk/lessons/:lessonId/fixed` `{opId}` | mark a lesson fixed |
| desk | `GET  /api/od/desk/learning/missed?range=` | the words the agent missed, grouped (§10) |
| desk | `GET  /api/od/desk/learning/export?format=json\|md` | the archive as one file (§10) |
| dev | `POST /api/od/dev/jobs/:id/late` · `POST /api/od/dev/jobs/:id/partner-cancel` | demo triggers (§4) |

There is no customer cancel route in this prototype. The agent cancels in-process (§7).

**Later**, with the partner app and the desk actions:
- customer: `POST /api/od/jobs/:id/cancel` (a screen button), `/rate`, `/extras/:extraId` `{opId, approve}`
- partner: `POST /api/od/offers/:offerId/answer` `{opId, accept, reason?}`, `POST /api/od/jobs/:id/{enroute,arrive,complete}`, `POST /api/od/jobs/:id/start` `{opId, otp}`, `POST /api/od/jobs/:id/extras` `{opId, lines}`, `POST /api/od/partner/:partnerId/{online,location}`
- desk: `POST /api/od/desk/jobs/:id/{assign,redispatch,refund,resolve}`, `GET /api/od/desk/metrics?range=` (the business numbers)

Also available today, built in W0:
- `GET /api/od/services` returns `services.json`.
- `GET /api/od/partners` returns `partners.json`.
- `GET /api/od/fixtures` and `GET /api/od/fixtures/:name` return the sample jobs.
- `GET /api/od/jobs/fx-<name>` returns that fixture.
- `POST /api/od/dev/replay {jobId?, fixtures?:[names], everyMs?}` plays fixtures as live `job.updated` events on that job's stream. It's off in production unless `CARFIX_OD_DEV_TOOLS=on`.

Any route that isn't built yet answers `501 {ok:false, error:"not_built", workstream}`.

**Results.** A command returns `{ok:true, ...}` or `{ok:false, error, ...extra}`. The `error` values are the typed failures from `contracts/app-commands.md`, and the HTTP status depends on which one:
- `stale_version` 409, with `current`
- `not_allowed` 409, with `allowedActions`
- `invalid` 400, with `fields`
- `not_found` 404, with `what`
- `unavailable` 503

`ctx.reply(result)` in `server/ondemand/routes.js` does this mapping.

**Who owns which route module:**

| Module | Owner | Routes |
|---|---|---|
| `jobs.routes.js` | W1 | `/api/od/services`, `/q`, `/fixtures`, `/jobs/*` (including the ring answer and decline) |
| `dispatch.routes.js` | W2 | `/api/od/partners`, `/dev/jobs/:id/late\|partner-cancel`; later `/partner/*`, `/offers/*` |
| `metrics.routes.js` | W6 | `/api/od/desk/*`: jobs, stream, voice, calls, lessons, learning |

## 7. The voice agent's commands into the app

The agent calls these in-process through `server/ondemand/agent-client.js`. They are the same functions as the routes above, with no HTTP in between:

- `getServices()` · `getJob(id)`
- `updateJob({opId, jobId, expectedVersion, ...facts})`
- `quote({opId, jobId, expectedVersion})`
- `choose({opId, jobId, optionId, via: "voice"})` · `showOptions({opId, jobId, reason})`
- `flag({opId, jobId, reason})` · `handover({opId, jobId, reason})`
- `cancel({opId, jobId, reason})`: follows the table in §3. It refunds when something was paid, flags `cancelled_after_assign` when a partner was assigned, and refuses from `arrived` on with `not_allowed`
- `keepTrying({opId, jobId})`: `no_partner` → `dispatching` (W2 runs the waves). `not_allowed` after two tries
- `ring({opId, jobId, reason})`: starts a ring, or adds the reason to the one already ringing (§9)
- `endRing({opId, jobId, ringId, state, callId?})`: `missed` or `spoken_in_call`

W1 owns `cancel`, `ring` and `endRing`. W2 owns `keepTrying`. Until they merge, `agent-client.js` uses stand-ins that follow this contract.

The agent never calls `pay`. The customer pays on the screen, and the agent says "Tap Pay on your screen" and waits for `job.updated` with `payment.status = paid`. If the customer taps a card first, the agent sees `chosenOptionId` change in `job.updated` and moves on to payment.

At the end of every on-demand call, the agent publishes one `call.summary` (§10).

## 8. Fixtures

`contracts/fixtures/ondemand/` holds one job in each state, plus these extras:
- `quoted-onscreen`: the wash quote sent to the screen after two picks that weren't understood
- `cancelled`: a wash cancelled by voice before paying (nothing charged)
- `assigned-ringing`: mechanic found after the caller hung up, so CarFix is ringing (`assigned` is the same moment said on the booking call)
- `late`: on the way, 18 minutes past the promised time, ringing
- `partner_cancelled`: the partner cancelled on the way, ringing
- `breakdown-quoted`: 1 option
- `flagged`: a breakdown where the caller is not safe
- `battery-quoted`: 3 options, one per brand
- `no_partner`: a 65Ah battery in Electronic City, where nobody within 10 km has one, ringing
- `refunded`: the same job after the caller chose a refund on the ring
- later, for the partner app: `extra_pending` and `rated`

`call-summaries.json` holds sample call summaries and lessons for the voice learning page (§10). They cover:
- a clean English booking
- a Hindi pick nobody understood, sent to the screen
- a Tamil caller who isn't safe
- a Kannada call dropped on a weak connection
- a slow Telugu status call
- a no-partner ring that ended in a refund
- an out-of-scope request handed to a person
- a partner-cancelled ring

`index.json` lists the jobs. Rebuild everything with `node scripts/build-od-fixtures.js` after changing `services.json`, `partners.json` or a field in sections 2 or 10.

Services and partners aren't fixtures. The UI reads them from `GET /api/od/services` and `GET /api/od/partners`.

Fixture job ids are `fx-<name>`. The UI workstreams build against them before the backend is merged:
- `?fixture=<name>` on a page
- `GET /api/od/jobs/fx-<name>`
- `POST /api/od/dev/replay` for a live sequence (default: the main path, with the ring at `assigned`)

## 9. Keeping the customer updated: the screen and a call from CarFix

People worry most after paying. So every update shows on screen, and the bad ones also come as a call from CarFix. Every screen after paying has a **Call CarFix** button and the line *"Need to change or cancel? Call CarFix."*

| Moment | Screen (English) | Voice (in the caller's language, same meaning) | Rings? |
|---|---|---|---|
| `paid` / `dispatching` | "Booked. Finding your mechanic." Waves: "Asking 2 mechanics within 3 km…" | said at the end of the booking call | no |
| `assigned` | "Ravi is coming. About 12 min, by 4:35 pm." ★ 4.7 | "Good news: Ravi is on the way, about 12 minutes from you." | yes, unless the booking call is still open |
| `en_route` | the same, with the minutes counting down | — | no |
| late (flag) | "Ravi is running late. New time: about 27 min, by 4:50 pm. Sorry about this." | "I'm sorry, Ravi is running late, about 27 minutes now. If you'd rather not wait, I can cancel and refund you." | yes |
| `no_partner` | "No mechanic is free near you right now. We're still on it." | "I'm sorry, no mechanic near you is free right now. I can keep trying, or cancel and refund your ₹4,400. What would you like?" | yes |
| `partner_cancelled`, then `dispatching` | "Ravi had to cancel. We're finding someone else for you now." | "I'm sorry, Ravi had to cancel. I'm already finding someone else and I'll call you as soon as someone's on the way." | yes |
| `arrived` | "Ravi has arrived." | — | no |
| `started` | "Ravi is working on your car." | — | no |
| `completed` | "Done. You paid ₹499." Breakdown: "Pay Ravi the rest on the spot: ₹200." | — | no |
| `cancelled` / `refunded` | "Cancelled. ₹4,400 is on its way back to you." / "Cancelled. Nothing was charged." | said in the call that cancelled it | no |

**How the agent talks at these moments:**
- Say sorry first when the news is bad, then the fact (a name, a time), then a choice, then what happens next and when.
- Never blame the partner. No exclamation marks for bad news.
- The screen and the voice say the same thing.

**How a ring works:**
- W3's `ring.js` watches `job.updated`. When one of the four reasons happens:
  - if a call about this job is open, the agent says it in that call, at the next pause (`spoken_in_call`)
  - if not, it calls `ring` and the job gets a ring with `state: "ringing"`
- **One ring at a time.** News that comes while a ring is ringing is added to its `reasons`. The agent's first words cover every reason not yet heard, from the job as it is now. For example: *"I'm sorry, Ravi had to cancel. The good news: Murali is already on the way, about 4 minutes from you."*
- The screen shows a full-screen "CarFix is calling" with Answer and Decline. It plays a ringtone and vibrates where the browser allows; the visual ring always shows.
- **Answer:** the screen calls `POST .../rings/:ringId/answer`, then starts the call with `POST /api/voice/sessions {lang, mode: "ondemand", jobId}`. It must not send `ringId` there: that field is for the repair flow's reminder rings and would be refused. The agent finds the answered ring on the job and opens with its news.
- **Decline**, or no answer after 30 s (`missed`): the news stays on screen as a card with Call CarFix. There's no second ring for the same news.
- **Prototype limit:** a ring only reaches a customer whose `/go` page is open, because there's no real phone number yet. The screen remembers the job (see W4 in the plan), so opening `/go/<code>` again shows the latest news.

## 10. Voice learning: call summaries and the archive

Every on-demand call (booking, status or ring) ends with one `call.summary` event, published by the agent (W3). The desk (W6) ranks the calls, keeps lessons, and shows what to improve.

```
CallSummary {
  callId, jobId, service: "wash"|"breakdown"|"battery"|null, lang: "en"|"hi"|"kn"|"ta"|"te",
  kind: "booking"|"status"|"ring", ringReasons: [reason]|null,
  startedAt, endedAt, seconds,
  outcome: "paid"|"picked_not_paid"|"quoted_not_picked"|"cancelled"|"handover"|"status_given"|"keep_trying"|"dropped"|"hung_up",
  turns: { caller, rules, claude, unclear },     // how each caller turn was understood; rules + claude + unclear = caller
  fallbackReplies,                               // agent replies that used fixed text because Claude was slow or failed
  sayAgain, silences,
  screenBackup: null|<a pick.reason>,
  claudeTimeouts, sttFailures, browserSpeech: bool, reconnects,
  firstWordMs: { median, p95 },                  // from the caller stopping to the agent's first sound
  handover: null|{ reason },                     // safety, asked, out_of_scope, payment_failed, not_understood, cancel_after_arrival, other
  missed: [{ text, lang, stage, at }],           // caller words neither the rules nor Claude understood
  transcript: [{ who: "caller"|"agent"|"screen", text, en?, lane?, at? }]   // en: English under every non-English line; lane: rules|claude|null
}
```

`stage` is one of `service`, `safety`, `details`, `pick`, `yes_no`, `status`, `cancel`, `other`.

**Voice AI fields (13 Dec).** Every summary also carries:
```
  promptVersion,                                  // 8 hex chars: sha1 of the reader's prompts, schemas and model (agent-prompts.js PROMPT_VERSION)
  booked: bool,                                   // outcome === "paid"
  usage: { claude: { model, calls, input, cacheRead, cacheWrite, output },   // every Anthropic response.usage on the call
           listenSec,                             // seconds of audio sent to server speech to text (0 on browser speech)
           spoken: { [ttsModel]: chars } },       // letters sent to text to speech, not counting cache hits
  cost: { claude, claudeParts: { input, cacheRead, cacheWrite, output }, listening, speaking, total },  // rupees, 4 decimals; Claude priced with the reader's model (server/costs.js)
  delays: { turns: [{ turnSeq, lane, endpointMs, conductorMs, firstAudioMs, deliveryMs, totalMs }], medianMs, p90Ms }  // call.timing spans; lane of the caller turn before it
```
The voice session hands its paid speech use to the conductor once, just before `end`, through `onUsage({ listenSec, spoken })`. Older summaries without these fields read as: booked from the outcome, cost 0, delay from `firstWordMs`.
`GET /api/od/desk/calls` rows add `booked, costTotal, medianMs, p90Ms, promptVersion` (the per-turn delays stay on the one-call route).

**Overview** (`GET /api/od/desk/overview?range=today|week|all`, desk staff, default week):
```
{ ok, range, sample, calls, booked, bookingCalls, bookingRate,   // bookingRate = booked / booking calls (status and ring calls left out)
  costTotal, costPerCall, costPerBooking, costSplit: { claude, listening, speaking },
  delay: { medianMs, p90Ms },                     // over every turn of every call
  handoverRate, fallbackRate,                     // share of calls handed over / with at least one fallback reply
  byService: [{ key, calls, booked, bookingCalls, bookingRate, costPerCall }],          // most calls first; null service is "unknown"
  byLang:    [{ key, calls, booked, bookingCalls, bookingRate, costPerCall, medianMs }],
  byPrompt:  [{ version, firstAt, calls, booked, bookingCalls, bookingRate, costPerCall, medianMs }],  // newest version first
  fixNext:   [{ key, reason, calls, costTotal, exampleCallId }],   // top 3 points rows by calls hit; example = newest such call
  replay: null|{ runId, at, promptVersion, passed, total } }      // replay.js latestRun(), null when the module isn't there
```

**Points: which calls went worst.** W6 adds points per call. The reasons are the labels of every row that scored:

| What happened | Points |
|---|---|
| A booking call dropped or hung up before paying | 3 |
| Handed to a person, except for safety | 2 |
| Options sent to the screen | 2 |
| Each unclear turn | 1 |
| Each Claude timeout | 1 |
| Speech-to-text failed, or the browser's speech recognition was used | 1 |
| First-word delay p95 over 2.5 s | 1 |
| A booking call over 4 minutes | 1 |
| Each "say that again" or silence | 0.5 |

**Worst calls:** the top 10 by points in the range, newest first when tied.

**Lessons:** someone on the desk reads a worst call and writes what to change:
```
Lesson { id, callId, text, tag: "rules_words"|"prompt"|"speech_to_text"|"speed"|"flow"|"other", by, at, fixed: bool }
```
Lessons are saved as `call.lesson` events: one when written, one when marked fixed.

**Missed words:** every `missed` entry is grouped by stage and language, with a count and up to three examples. This is the list to add to the rules. For example, Hindi "बीच वाली" ("the middle one") at the `pick` stage.

**Voice numbers** (`GET /api/od/desk/voice`), today or this week, overall and per language:
- calls by kind; the share of paid jobs booked with no person involved
- picks by voice vs on screen; screen backups by reason
- unclear turns, "say that again" and silences per call
- caller turns understood by rules, by Claude, or not at all
- Claude timeouts, fallback replies, speech-to-text failures, the share of calls on browser speech recognition
- first-word delay: median and p95
- handovers by reason; dropped calls
- rings: answered, declined, missed, spoken in a call

**Keeping the archive:** summaries and lessons live in `od_events`. Without Supabase that's the SQLite file, so they last. On the live link (Supabase on) they last only until the server restarts. So after each test day, save `GET /api/od/desk/learning/export?format=md` to `docs/ondemand/learning/<date>.md` and commit it. Syncing to Supabase is later.

## 11. Module interfaces (in-process)

So the five branches fit together on the first merge. Every function returns `{ok: true, job}` or `{ok: false, error, ...}` (§6, "Results"), unless it says otherwise. Every command takes an `opId`, and a repeated `opId` returns the first result.

**`server/ondemand/jobs.js` (W1)**
- `create({opId, service?, car?, location?, qr?, customer?})`, `get(id)` → job or null, `list({state?})` → jobs, newest first
- `update({opId, jobId, expectedVersion?, location?, car?, safety?, details?, pick?, partner?, dispatch?})`: facts only, never the state. W2 sets `partner` and `dispatch` through it.
- `quote`, `choose`, `showOptions`: as in §6 and §7
- `move({opId, jobId, to, by, patch?})`: one state change from the table in §2, with `patch` merged in the same version. Any other move: `not_allowed`. W2 uses it for `dispatching`, `assigned`, `en_route`, `arrived`, `started`, `completed`, `no_partner`, `partner_cancelled`.
- `flag({opId, jobId, reason})`, `cancel({opId, jobId, reason, by?, via?})`, `addCall({jobId, callId})`
- `ring({opId, jobId, reason})`, `endRing({opId, jobId, ringId, state, callId?})`, `answerRing({opId, jobId, ringId})`, `declineRing({opId, jobId, ringId})`
- `reset()` for tests: empties `od_jobs`
- `server/ondemand/payment.js`: `pay({opId, jobId, result})`, `refund({opId, jobId})`

**`server/ondemand/dispatch.js` (W2)**
- It starts dispatch by itself: `attach()` listens (`events.on`) for `job.updated` with `state: "paid"` and calls `start(jobId)` once per round. W1 doesn't call it.
- `start(jobId)`, `keepTrying({opId, jobId})`, `partnerCancel(jobId)`, `delay(jobId, minutes)`, `detach()` and `stopAll()` for tests
- `server/ondemand/fleet-sim.js`: `startSim()` / `stopSim()`; `geo.js`: `km(a, b)`, `etaMin(km)`, `stepToward(from, to, km)`

**`server/ondemand/agent-client.js` (W3)**
- The §7 commands. Each loads `./jobs` or `./dispatch` with `require` inside the function, so the branch works before W1 and W2 are merged.
- `useBackend(fake)` swaps in a stand-in for tests.
- `server/ondemand/ring.js`: `attach()` / `detach()`, watching `job.updated` (§9)

**`server/ondemand/learning.js` (W6)**
- `summaries({range?})`, `points(summary)` → `{points, reasons}`, `worst({range?, limit?})`, `missed({range?})`, `numbers({range?})`, `exportArchive({format})`, `overview({range?})`
- It reads `call.summary` and `call.lesson` from `events.history`. With dev tools on and no real summaries yet, it adds the samples from `call-summaries.json`.

**Started with the server (W7):** `dispatch.attach()`, `fleet-sim.startSim()`, `ring.attach()`, so they run automatically.

## 12. The replay set: rerun real calls after every prompt change

`server/ondemand/replay.js` (routes in `replay.routes.js`, desk staff only). A set of recorded calls, rerun through the
**current** on-demand agent in text mode (no audio) to see whether a prompt or rules change broke anything.

Storage: tables `od_replay_set` (one row per saved call) and `od_replay_runs` (the newest 50 runs), on the `store.js`
connection, each with a JSON `data` column.

Saving (`POST /api/od/desk/replay/set { opId, callIds }`) copies from each call summary:

- `lines`: the caller's lines in order (`{ who: 'caller', text, lang, en? }`) and screen taps (`{ who: 'screen', text: 'Tapped: ...' }`)
- `start`: how the call started. Booking calls: a draft with the job's car and place, and only the facts nobody asked
  for in the call (a fact whose question the agent asked is left out, so the replay asks it again). Status and ring
  calls: the job as it was at the ring the call answered (its timeline cut there).
- `expect`: `{ booked, service, option: { index, id, title } | null, outcome }` (`booked` is the summary's own, else `outcome === 'paid'`)

With dev tools on, sample call ids (contracts/fixtures/ondemand/call-summaries.json) can be saved too;
`{ opId, samples: true }` saves all of them.

Running (`POST /api/od/desk/replay/run { opId }`), one call at a time:

- each call gets its own in-memory job (a sandbox backend with the real prices from `quote.js`): no real job, partner,
  ring or event is touched
- the caller's lines are fed one by one, waiting for each reply; a `Tapped:` line taps that option on the sandbox job
- the original caller paid on the screen, so when the agent gets the call to the Pay step with an option chosen, the
  replay pays for them (then the outcome is `paid`)
- the agent's call summary is caught, never published: replays never reach the learning archive
- Claude reads the turns the rules miss when `ANTHROPIC_API_KEY` is set (`claude: true`), else rules only
- `promptVersion`: `agent-prompts.PROMPT_VERSION`, else an 8-character sha1 of the system prompt and model

Pass = same booked, same service, same option (when one was picked), same outcome. `diffs` are short English lines:
"Booked before, not now", "Service was wash, now battery", "Picked option 2, expected 1",
"No option picked, expected 2", "Ended paid before, now handover".

```
GET    /api/od/desk/replay              -> { ok, set: [case], runs: [run] }   (runs: newest 10)
POST   /api/od/desk/replay/set          { opId, callIds } -> { ok, set }      (404 not_found { callIds } for unknown calls)
DELETE /api/od/desk/replay/set/:callId  -> { ok, set }
POST   /api/od/desk/replay/run          { opId } -> { ok, run }               (409 not_allowed reason 'empty' | 'running')

case = { callId, savedAt, by, lang, kind, service, jobId, sample, promptVersion, lines: [...], start, expect }
run  = { runId, at, by, promptVersion, claude, passed, total, ms,
         results: [{ callId, pass, expect, got: { booked, service, option, outcome }, diffs: [string],
                     transcript: [{ who, text, en?, lane }] }] }
```

`replay.latestRun()` -> `{ runId, at, promptVersion, passed, total }` or null (the desk overview reads it).
