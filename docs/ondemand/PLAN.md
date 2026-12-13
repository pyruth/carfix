# CarFix on demand: build plan

Written 13 Dec 2026. The shared contract is `contracts/ondemand.md`. Read it before starting any workstream.

**Updated 13 Dec, after W0 and before the worktrees** (details in the contract, "Changed after W0"):
1. The assistant reads the options out and the caller picks by voice. The screen shows them only as a backup, when voice isn't working.
2. Payment stays on screen.
3. Battery options name a brand and a warranty: Livguard, Exide, Amaron.

## What we are building (prototype, web app only)

```
Scan QR in the car  ─►  /go/<code>: share location (1 tap)  ─►  phone-style call screen
   │                                                                │
   │   car known from the QR                         AI: (breakdown) "Are you safe?"
   │                                                     ─► which service: wash / breakdown / battery
   │                                                     ─► 1–2 questions
   │                                                     ─► reads 1 or 3 options out (battery: brand + warranty)
   │                                                     ─► caller picks by voice ("the second one", "Exide")
   ▼                                        voice not working? the options appear on screen as cards
Pay on screen (demo UPI: full, or ₹199 visit fee for breakdown; the sheet shows what was picked)
   ▼
"Booked. You'll see your mechanic's name and arrival time here in a couple of minutes."
   ▼
Dispatch in waves: push to 3 ─► push + voice to 5 ─► widen + desk alert
   ▼   accepters ─► score (arrival time 50%, rating 25%, finish rate 25%) ─► one is picked, the rest get "taken"
Customer screen: name, rating, ETA, partner moving, 4-digit OTP
   ▼
Partner arrives ─► enters the OTP ─► work starts ─► (extra work? customer approves on screen) ─► done ─► rating
Desk: live board, problem list, handover, funnel, AI cost, fallbacks, AI metrics
```

**Already built and reused:**
- the phone-style call screen (`public/index.html` `#screenCall`, `public/app.js`, `public/voice-client.js`)
- the voice pipeline: Sarvam ears → rules → Claude → Sarvam voice (`server/voice/*`)
- the mechanic app and sign-in (`public/mechanic.*`, `staff-session.js`)
- the desk with Live, Calls, Bookings, Needs, Analytics, AI and cost, Team (`public/desk/*`, `server/insights.js`, `server/costs.js`)
- the location pin (`public/app.js` geolocation)

**New:** everything sits under `server/ondemand/` and `/api/od/*`, next to the repair flow, not inside it. This keeps the 2,000-line files (`call.js`, `conductor.js`, `bookings.js`, `app.js`) out of every branch.

## W0 on `main`: done (13 Dec)

W0 is the shared base every worktree branches from. It's built and on `main`:

| What | Where |
|---|---|
| Prices, battery fitment and brands, QR demo codes (`CF-DEMO1` Swift, `CF-DEMO2` Creta, `CF-DEMO3` City) | `server/data/services.json` |
| 25 partners around Bengaluru; `p-ravi` is the real one (staff mechanic `m1`) | `server/data/partners.json` |
| 19 sample jobs: one per state plus 4 extras, including `quoted-onscreen` (the screen backup) | `contracts/fixtures/ondemand/`, rebuilt by `scripts/build-od-fixtures.js` |
| The router, with a `ctx` helper for every route module (docs at the top of the file) | `server/ondemand/routes.js` |
| Stub route modules serving the data and fixtures; everything else answers `501 not_built` | `jobs.routes.js` (W1), `dispatch.routes.js` (W2), `metrics.routes.js` (W6) |
| Events: publish, live streams for customer / partner / desk, saved to `od_events`, `history()`, `on()` | `server/ondemand/events.js` |
| Database connection for `od_jobs` / `od_events` | `server/ondemand/store.js`, tables in `server/db.js` |
| Fixture loader | `server/ondemand/fixtures.js` |
| `POST /api/od/dev/replay`: fixtures played as live events | `server/ondemand/routes.js` |
| Settings `CARFIX_OD_DEMO_SPEED` (default 1) and `CARFIX_OD_DEV_TOOLS` (on except in production) | `server/config.js` |
| `/api/od/*` mounted, `/go`, `/go/<code>` and `/partner` pages | `server/index.js` |
| Desk rail item "On demand" → `#ondemand` | `public/desk.js`, `public/desk/ondemand.js` (stub) |
| Customer and partner page stubs | `public/go.*`, `public/partner.*` |
| Tests | `test/od-scaffold.test.js` |

**Files owned by `main`:** `routes.js`, `events.js`, `store.js`, `fixtures.js`, the data files and the shared edits above. A branch that needs one of them changed makes the change on `main` first, as with contract changes.

**Prototype limit:** `od_jobs` and `od_events` are not synced to Supabase. With Supabase on (the live link), on-demand jobs last until the server restarts. That's fine for a demo. Add them to `server/sync.js` later if they need to last.

**Paths:** `/go/<code>` pages must load their CSS and JS with absolute paths (`/go.js`, not `go.js`).

## The six parallel workstreams

| # | Worktree / branch | Owns (only this branch edits these) | Depends on |
|---|---|---|---|
| W1 | `od/jobs` | `server/ondemand/jobs.js`, `quote.js`, `payment.js`, `otp.js`, `jobs.routes.js`, `test/od-jobs*.test.js` | W0 |
| W2 | `od/dispatch` | `server/ondemand/dispatch.js`, `score.js`, `fleet-sim.js`, `geo.js`, `dispatch.routes.js`, `test/od-dispatch*.test.js` | W0; uses W1 through the contract |
| W3 | `od/voice` | `server/ondemand/agent.js` (the on-demand conductor), `agent-prompts.js`, `agent-phrases.js`, `agent-client.js`, small hooks in `server/voice/session.js`, `test/od-agent*.test.js` | W0; mocks W1 |
| W4 | `od/customer` | `public/go.html`, `public/go.js`, `public/go.css` (copies the call-screen styles; does not edit `app.js`) | W0 fixtures |
| W5 | `od/partner` | `public/partner.html`, `public/partner.js`, `public/partner.css` (new screen; sign-in reuses `staff-session.js`) | W0 fixtures |
| W6 | `od/desk` | `public/desk/ondemand.js`, `public/desk/ondemand.css` (add its `<link>` in `desk.html`), `server/ondemand/metrics.js`, `metrics.routes.js`, adds to `server/costs.js` only by new exported functions | W0 fixtures |

**Merge order:** W1 → W2 → W3 → W4 → W5 → W6. Then W7 (integration) on `main`. Every branch runs `npm test` and merges `main` in before its own merge.

---

## W1 · Jobs backend (`od/jobs`)

**Goal:** the job record and every state change in the contract, stored, versioned and broadcast.

- `jobs.js`: create, read and update jobs, with `version` and `opId` dedupe. It holds the allowed state changes (contract §2) and rejects any other with `not_allowed`. It writes to `od_jobs`, appends to the timeline, and emits `job.updated`.
- `quote.js`: options from `services.json` only (contract §2, "Each service offers 1 to 3 options"):
  - segment price for wash
  - fitment, then the segment fallback, for battery, minus the old-battery credit. One option per brand, with `brand`, `warrantyYears` and a title like "Exide 35Ah, 3-year warranty"
  - tow distance and the night extra (22:00–06:00 IST) for breakdown
- The pick (contract §3):
  - `choose` takes `via` ("voice" or "screen") and sets `pick.via`. Choosing again before payment replaces the choice.
  - `show-options` sets `pick.onScreen`, `reason` and `shownAt`. A second call changes nothing.
  - `pick.heardTries` is set by the assistant through `updateJob`.
- `payment.js`: the demo UPI flow. `pay {result}` sets `paid` or `failed`. `refund()` sets `refunded`. A successful payment calls `dispatch.start(jobId)`. Until W2 merges, this is a no-op hook.
- `otp.js`: a 4-digit code made at `paid`. At most 5 wrong tries, then the job is flagged `otp_locked`.
- Extra work: the partner adds lines, the job goes to `extra_pending`, the customer approves or declines, and it goes back to `started`.
- Cancel: before `assigned` it's free and refunded. After `assigned` it's flagged for the desk.

**Done when:** tests cover every allowed and refused state change, `opId` replay, `stale_version`, all three quote types including tow km, night hours and battery brands, `choose` by voice and by screen (a spoken pick and a tap at the same moment leave one choice), `show-options`, OTP lockout, and refund on cancel.

## W2 · Dispatch (`od/dispatch`)

**Goal:** waves, scoring and picking one partner, plus simulated partners so the demo runs on its own.

- `geo.js`: haversine km, ETA (km × 1.4 ÷ 20 km/h), and moving a point toward a target.
- `score.js`: the formula in contract §4, returning the breakdown so the desk can show why that partner won.
- `dispatch.js`: `start(jobId)` runs waves 3 / 5 / widen. Each partner is filtered by skill, online status and battery stock. It sends offers, collects answers for 20 s after the first acceptance, picks one, sends `offer.taken` to the rest, and sets `assigned` through W1. When the waves run out it sets `no_partner` and flags it. Partner cancels lead to a redispatch that skips the partners already tried. Every wait is divided by `odDemoSpeed`.
- `fleet-sim.js`: bot partners. Each answers after a random 3–20 s and accepts with its `acceptRate`. Once assigned, it moves toward the job every 2 s (`partner.moved`), then arrives, waits for the OTP (it uses the right one in demo mode), works for the package minutes ÷ demo speed, and completes. The `real: true` partner is never simulated.
- "Voice offer" in wave 2 is simulated for now: an `Offer` with `channel: "voice"` and a transcript line the desk can show.

**Done when:** tests use a fake clock and cover:
- waves widen on time
- no-skill and no-stock partners are skipped
- a high rating can't beat a much closer partner
- losers get `taken`
- `no_partner` after wave 3
- a partner cancel leads to a redispatch
- demo speed shortens the waits

## W3 · Voice agent for the three services (`od/voice`)

**Goal:** the call from "Hello" to "Tap Pay on your screen", in five languages, using the existing session, ears and voice.

- `agent.js`: a new, small conductor (start from `server/voice/stub-conductor.js`, not the 1,500-line repair one). Order:
  1. greet and use what the QR gave (car, name)
  2. breakdown: the safety question first
  3. pick the service
  4. the per-service questions from contract §3
  5. `quote`, then read every option out in one turn: name, price and one detail (battery: brand and warranty, "fitting included"). Wording in contract §3, "Reading the options and picking by voice".
  6. the caller picks by voice, then `choose` with `via: "voice"`, and the assistant says the pick back
  7. "Tap Pay on your screen"
  8. on `paid`: "Booked. You'll see your mechanic here in a couple of minutes." Then end the call politely.
- Understanding the pick: rules first, and Claude only for what the rules miss, with a time limit, as in `lane-cascade.js`. The rules cover:
  - numbers and ordinals ("2", "the second one")
  - package and brand names ("deep clean", "Exide")
  - prices ("the 499 one")
  - comparisons ("the cheapest", "the best one")
  - yes and no
  - "say that again"

  All of these in five languages, including numbers said in English inside another language.
- **Screen backup** (contract §3, "The screen as a backup"). Call `showOptions` with the reason, then say "I've put the options on your screen. Tap one, or just tell me." Keep listening. The reasons:
  - two picks not understood
  - silence after the options, twice
  - speech-to-text failing or the voice connection reconnecting while picking
  - the caller asks to see them

  If the customer taps a card first, `job.updated` shows `chosenOptionId`, and the assistant goes straight to "Tap Pay on your screen".
- Brand and package names in `agent-phrases.js` stay as they are in every language. Only the sentence around them is translated.
- Urgent words (fire, smoke, accident, highway, hurt, unsafe) → `flag` + `handover`. Never book in that case. Reuse the safety lists in `server/rules.js`.
- `session.js` hook: when the session's claims say `mode: "ondemand"`, use the on-demand agent for `claims.jobId` instead of the repair conductor. W0 already passes `mode` and `jobId` through `POST /api/voice/sessions` and the voice token. This hook is the only edit to an existing voice file.
- Speak prices from the quote's paise. The model never produces a number.

**Done when:** text-call tests (as in `voice-call.test.js`) cover:
- each service in English plus one other language
- a "not safe" breakdown hands over
- the options read out with the right prices; for battery, all three brands and warranties
- picking by "the second one", by name or brand, by price and by "the cheapest", in English and one other language
- "say that again"
- changing your mind about the package
- two unclear picks → `showOptions` (`not_understood`), then a tap on screen is accepted while still listening
- silence twice after the options → `showOptions` (`silence`)
- payment failing, then retried
- silence and hang-up mid-call leave the draft job in place

## W4 · Customer web app (`od/customer`)

**Goal:** `/go/<code>`, one screen that stays open from scan to rating.

Screens:
1. **Welcome:** car from the QR ("Your Swift, 2019"), then "Share location" (one tap, with a manual address fallback).
2. **Call:** the same look as `#screenCall`: captions, mute, end, and type instead. Create the draft job first (`POST /api/od/jobs` with the QR code and location), then start the call with `POST /api/voice/sessions {lang, mode: "ondemand", jobId}` and `public/voice-client.js`.
3. **Options, as a backup only:** while the assistant reads the options, the call screen shows captions, not cards. The cards appear only when `pick.onScreen` is true. A tap calls `choose` with `via: "screen"`, and the call keeps going. The screen itself calls `POST /api/od/jobs/:id/show-options` in two cases:
   - the call drops while the job is `quoted` with nothing chosen (`call_dropped`); the customer can then pick and pay without calling back
   - the microphone is blocked (`no_mic`)

   Battery cards show the brand, the warranty and "sample prices".
4. **Pay:** demo UPI sheet with buttons for Success and Fail (demo). It shows the chosen option's title and the amount, for example "Exide 35Ah, 3-year warranty · ₹4,400".
5. **Finding your mechanic:** wave progress ("Asking 3 nearby mechanics…").
6. **Assigned:** name, rating, ETA counting down, a simple moving dot (no map provider needed: a relative position on a plain grid is fine), the OTP in large digits with "Share this only when they arrive".
7. **Extra work:** an approval card. **Done:** total paid, rating.
8. **Problem states:** `no_partner` ("We're finding someone further away. You can wait or get a full refund."), refunded, cancelled.

- Works from fixtures with `?fixture=<state>` until W1 and W2 merge. Uses the `/api/od/jobs/:id/stream` server-sent events, and refetches every 10 s as a fallback.
- English UI. Only the captions and the caller's words are in their language.
- Phone width first (360 px), no horizontal scroll.

**Done when:** every job state in the fixtures renders. `quoted` shows the call with no cards, and `quoted-onscreen` shows the cards. The flow can be clicked end to end against fixtures, and against the real API once it's merged.

## W5 · Partner screen (`od/partner`)

**Goal:** what a mechanic sees for on-demand jobs.

- Signs in with the existing staff sign-in (role `mechanic`; mapped to `partners.json` by id).
- **Online/offline toggle.**
- **Offer card:** service, distance, what they earn, a 45-second countdown, Accept and Decline. "Taken by someone else" when it's lost.
- **Job:** customer first name, car, the option picked (for battery: brand and size to bring, e.g. "Exide 35Ah"), location (an "open in Maps" link from lat/lng), then On my way, Arrived, Enter OTP (4 boxes, wrong-OTP message), Started.
  - Add extra work: up to 4 lines, and wait for the customer.
  - Complete: a "photo" button that only records that a photo was taken in the prototype.
- Shares location every 10 s while on a job (browser geolocation; a simulated move when that's denied).

**Done when:** the full partner flow works against fixtures, and against the API once W1 and W2 merge. Wrong OTP and lost offers are handled.

## W6 · Desk: on-demand board and metrics (`od/desk`)

**Goal:** the team sees every on-demand job, steps in on problems, and sees how the business and the AI are doing.

**Live board** (the new "On demand" page): one row per open job with service, state, time in that state, wave, partner and ETA. Click a row for:
- the timeline
- the offers in each wave and their answers
- why this partner won (the score breakdown)
- the call transcript link (existing call page)
- actions: assign by hand, redispatch, refund, resolve, take the call over (existing handover)

**Problem list** (top of the page, with a count badge):
- `no_partner`
- ETA slipped by 10+ minutes
- `safety` flag
- partner cancelled
- OTP locked
- extra work waiting 5+ minutes
- payment failed twice
- customer cancelled after assignment

**Metrics** (`GET /api/od/desk/metrics`), all counted from `od_jobs` / `od_events` and saved calls:

| Group | Numbers |
|---|---|
| Funnel | QR opens → location shared → call started → options read → option picked → paid → assigned → started → done, with drop-off at each step, split by service |
| Voice or screen | share of picks made by voice vs on screen; screen backups by reason (`pick.reason`); "say that again" per call; average `heardTries` |
| Speed | time to assign (median and 90th percentile), arrival time promised vs actual, time from call start to paid |
| Partners | acceptance rate per wave, no-partner rate, partner cancels, rating |
| Money | bookings value, our cut, refunds, visit fees, by service (sample prices) |
| AI and cost | cost per call and per paid booking (Claude and Sarvam, from `costs.js`), call minutes |
| AI quality | turns answered by rules vs Claude vs fallback text; Claude timeouts; Sarvam failures and fallback to browser speech recognition; first-word delay (median and 95th percentile); handovers to a person by reason; calls dropped; calls finished with no human (the share of paid jobs with no desk action) |

Reuse the chart helpers in `public/desk/insights.js` (import them; don't edit that file) and the call cost functions in `server/costs.js` (add new functions only).

**Done when:** the board and problem list update live against fixtures plus a fake event stream, and the metrics endpoint has tests that count a seeded day correctly.

---

## W7 · Integration and demo (on `main`, after the merges)

- Connect the real calls in place of the stubs: `payment → dispatch.start`, the agent's `agent-client` → `jobs.js`, `fleet-sim` started with the server.
- **An end-to-end test:**
  - QR → location → text call (wash) → options read → "the second one" → pay → waves → bot accepts → OTP → done
  - a breakdown "not safe" call → handover
  - a battery call where the caller says "Exide" → pay → no stock nearby → wave 3 → `no_partner` → desk assigns
  - a call with two unclear picks → cards on screen → tap → pay
- **Demo script** (`docs/ondemand/DEMO.md`), with `odDemoSpeed=6` for a 3-minute run:
  - phone 1 is the customer
  - phone 2 is the real partner
  - the laptop shows the desk
- Deploy to the existing Render service.

## Running six worktrees in Orca

1. W0 is on `main` (done).
2. Create the six worktrees from `main`, with the branch names above.
3. In each Orca session, paste: *"Read `contracts/ondemand.md` and `docs/ondemand/PLAN.md`. You are workstream W<n>. Only edit the files your row owns. Build against the fixtures. Run `npm test` before you finish."*
4. Merge in the order W1 → W6, each after merging the latest `main` into it.
5. **If two branches need the same new field:** add it to the contract on `main` first, then both branches merge `main`.
