# CarFix on demand: the shared contract

Every workstream in `docs/ondemand/PLAN.md` builds against this file. Change it only on `main`, and tell the other worktrees to merge `main` afterwards. If a branch needs a new field, it may **add** one. It must not rename or remove a field.

Same rules as `contracts/app-commands.md`:
- **Money** is integer paise.
- **Times** are UTC ISO strings.
- Every command that changes something carries an `opId`, and sending the same `opId` twice changes nothing.
- The voice agent says something happened only after the command for it succeeds ("say after commit").

## Changed after W0 (13 Dec, on `main`)

Decided after W0 was committed and before the worktrees were made. Everything below already includes these changes:
1. **Options are read out on the call and picked by voice.** They are not shown on screen by default. The screen shows them only as a backup, when voice isn't working (§3). New: the job's `pick` field, the `showOptions` command and the `show-options` route.
2. **Payment stays on screen** (demo UPI). The payment sheet shows the option picked and the amount.
3. **Battery options name a brand and a warranty**, for trust: Livguard (2 years), Exide (3 years), Amaron (4 years). New: `brands` in `services.json`, and `brand` and `warrantyYears` on battery options. Stock is still by size only, so every partner with that size is assumed to have all three brands (a prototype simplification).

## Scope (prototype)

- Customers use the web app only. The call is the existing phone-style screen in the browser. There is no real phone number yet.
- **Three services:** `wash`, `breakdown`, `battery`. All other services are out of scope.
- **Bengaluru only.** Screens are in English. The voice and live captions use the caller's language (en, hi, kn, ta, te).
- **The call does the talking.** The assistant reads the options out and the caller picks by voice. The screen shows the options only as a backup (§3).
- **Payment is a demo UPI screen** that can succeed or fail. It's the one step that always needs a tap. Refunds are simulated.
- Mechanics are called **partners** in code. One partner is a real person using the mechanic screen. The rest are simulated bots.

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
There are 25 partners, one per area around Bengaluru. Two of them (`p-ganesh`, `p-harish`) start offline. Only `p-ravi` has `real: true`: a person drives it from the partner screen, signed in as staff mechanic `m1` (Ravi). The other 24 are bots.

## 2. The job and its states

```
draft ─► quoted ─► paid ─► dispatching ─► assigned ─► en_route ─► arrived ─► started ─► completed ─► rated
                     │           │  ▲                     │                     │
                     │           │  └── partner_cancelled ┘                     ├─► extra_pending ─► started
                     │           └─► no_partner ─► (desk) ─► assigned | refunded
                     └─► cancelled ─► refunded         (any open state) ─► flagged (desk looks; the state stays)
```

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
  dispatch: { wave, startedAt, offers: [Offer], assignedPartnerId?, scoreBreakdown? },
  partner?: { id, firstName, rating, etaMin, lat, lng },
  otp: { start: "4 digits" },                                   // shown to the customer only
  extras: [{ id, lines:[{name, pricePaise}], status: "pending"|"approved"|"declined" }],
  flags: [{ reason, at, resolvedAt? }],
  timeline: [{ state, at, by: "customer"|"agent"|"partner"|"desk"|"system" }],
  callId?, createdAt, updatedAt
}

Option { id, title, lines:[{name, pricePaise}], totalPaise, payNowPaise, etaMin?, note?, brand?, warrantyYears? }   // brand and warrantyYears: battery only
Offer  { id, partnerId, wave, channel: "push"|"voice", sentAt, answer: "accepted"|"declined"|"timeout"|null, answeredAt? }
```

Each service offers 1 to 3 options, read out on the call (§3):
- **Wash:** 3 options, the packages priced for the car's segment.
- **Breakdown:** 1 option, the job. Towing adds the distance cost. `bd-check` has the visit fee only. `payNowPaise` is the visit fee.
- **Battery:** 3 options, one per brand (budget, standard and premium), for the car's battery spec, minus the old-battery credit. Title: `"Exide 35Ah, 3-year warranty"`, with `brand` and `warrantyYears` set.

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

## 4. Dispatch

- **Wave 1:** the best 3 partners within 3 km, by push notification. Wait 45 s.
- **Wave 2:** the next 5 within 6 km, by push plus a simulated voice offer. Wait 60 s.
- **Wave 3:** widen to 10 km and alert the desk. Wait 90 s.
- After the 3 waves, the job becomes `no_partner` and goes on the desk's list. A refund is offered after 10 minutes.
- Only partners with the right skill and online count. For battery, they must also have the spec in stock.
- **Picking one:** wait 20 s after the first acceptance (cut the wait short if every offer is answered). Then pick the best score:
  `score = 0.5 × etaScore + 0.25 × rating/5 + 0.25 × finishRate`, where `etaScore = 1 − min(etaMin, 40)/40`.
- **ETA:** straight-line km × 1.4 road factor ÷ 20 km/h, rounded up to minutes.
- The partners who lose get `offer.taken` right away.
- **Demo speed:** the setting `odDemoSpeed` (default 1; the demo uses 6) divides every wait.

## 5. Events (server-sent events)

One event type list for every screen:

`job.updated` (the full job, after any change), `dispatch.wave`, `dispatch.offer`, `dispatch.answer`, `job.assigned`, `partner.moved`, `job.flagged`, `job.resolved`, `offer.new` and `offer.taken` (partner stream only).

Streams:
- `GET /api/od/jobs/:id/stream` (customer)
- `GET /api/od/partner/:partnerId/stream`
- `GET /api/od/desk/stream`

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
| customer | `POST /api/od/jobs/:id/extras/:extraId` `{opId, approve}` | approve or decline extra work |
| customer | `POST /api/od/jobs/:id/cancel` / `rate` | — |
| partner | `POST /api/od/offers/:offerId/answer` `{opId, accept, reason?}` | accept or decline |
| partner | `POST /api/od/jobs/:id/{enroute,arrive,complete}` | move the job along |
| partner | `POST /api/od/jobs/:id/start` `{opId, otp}` | wrong OTP → `invalid {fields:["otp"]}`, at most 5 tries |
| partner | `POST /api/od/jobs/:id/extras` `{opId, lines}` | ask for extra work |
| desk | `GET  /api/od/desk/jobs?state=` · `POST /api/od/desk/jobs/:id/{assign,redispatch,refund,resolve}` | — |
| desk | `GET  /api/od/desk/metrics?range=today\|week` | see `docs/ondemand/PLAN.md` W6 |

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
| `jobs.routes.js` | W1 | `/api/od/services`, `/q`, `/fixtures`, `/jobs/*` (customer and partner job steps), `/desk/jobs/:id/refund\|resolve` |
| `dispatch.routes.js` | W2 | `/api/od/partners`, `/partner/*`, `/offers/*`, `/desk/jobs/:id/assign\|redispatch` |
| `metrics.routes.js` | W6 | `/api/od/desk/jobs`, `/desk/stream`, `/desk/metrics` |

## 7. The voice agent's commands into the app

The agent calls these in-process through `server/ondemand/agent-client.js`. They are the same functions as the routes above, with no HTTP in between:

`getServices()` · `getJob(id)` · `updateJob({opId, jobId, expectedVersion, ...facts})` · `quote({opId, jobId, expectedVersion})` · `choose({opId, jobId, optionId, via: "voice"})` · `showOptions({opId, jobId, reason})` · `flag({opId, jobId, reason})` · `handover({opId, jobId, reason})`

The agent never calls `pay`. The customer pays on the screen, and the agent says "Tap Pay on your screen" and waits for `job.updated` with `payment.status = paid`. If the customer taps a card first, the agent sees `chosenOptionId` change in `job.updated` and moves on to payment.

## 8. Fixtures

`contracts/fixtures/ondemand/` holds one job in each state, plus four extras:
- `battery-quoted` (3 options, one per brand)
- `breakdown-quoted` (1 option)
- `flagged` (a breakdown where the caller is not safe)
- `quoted-onscreen` (the wash quote sent to the screen after two picks that weren't understood)

`index.json` lists them. Rebuild them with `node scripts/build-od-fixtures.js` after changing `services.json`, `partners.json` or a field in section 2.

Services and partners aren't fixtures. The UI reads them from `GET /api/od/services` and `GET /api/od/partners`.

Fixture job ids are `fx-<name>`. The UI workstreams build against them before the backend is merged:
- `?fixture=<name>` on a page
- `GET /api/od/jobs/fx-<name>`
- `POST /api/od/dev/replay` for a live sequence
