# CarFix on demand: build plan

Written 13 Dec 2026. The shared contract is `contracts/ondemand.md`. Read it before starting any workstream.

**Updated twice on 13 Dec, after W0 and before the worktrees** (details in the contract, "Changes on `main` after W0"):
1. The assistant reads the options out and the caller picks by voice. The screen shows them only as a backup. Payment stays on screen. Battery options name a brand and a warranty.
2. **Voice first, a smaller prototype:**
   - nearest free partner (the waves still show on screen)
   - no partner app, OTP, extra work or rating yet
   - name and arrival time on screen, with no map
   - CarFix calls back with news
   - cancel and refund by voice
   - a voice learning archive on the desk

## What we are building (prototype, web app only)

```
Scan QR in the car ─► /go/<code>: share location (1 tap) ─► phone-style call screen
                                                               │
   AI: (breakdown) "Are you somewhere safe?" ── not safe ─► a person on the desk
     ─► which service: wash / breakdown / battery ─► 1–2 questions
     ─► reads 1 or 3 options out (battery: brand + warranty) ─► caller picks by voice
          voice not working? the options appear on screen as cards
                                                               ▼
Pay on screen (demo UPI; breakdown pays the ₹199 visit fee)
                                                               ▼
Waves on screen: within 3 km ─► 6 km ─► 10 km. The nearest free partner takes it.
                                                               ▼
Screen: mechanic's name, arrival time (minutes + clock time), Call CarFix
CarFix calls back: mechanic found · running late · no one free · mechanic cancelled
                                                               ▼
Simulated partner: on the way ─► arrived ─► working ─► done
Change or cancel: Call CarFix (by voice). Refunds are simulated.
Desk: on-demand jobs + voice learning (worst calls, lessons, missed words, voice numbers)
```

**Later, not in this prototype** (the contract keeps a place for each):
- the partner app, with `p-ravi` driven by a person
- the OTP, extra work, rating
- scoring partners instead of picking the nearest
- cancel buttons on screen; the desk's actions (assign, redispatch, refund, resolve)
- the desk's business numbers and AI cost per call
- keeping jobs and the call archive in Supabase

**Already built and reused:**
- the phone-style call screen (`public/index.html` `#screenCall`, `public/app.js`, `public/voice-client.js`)
- the voice pipeline: Sarvam ears → rules → Claude → Sarvam voice (`server/voice/*`)
- the handover to a person and the voice queue's callbacks (`server/voice/queue.js`, the desk's "Needs you")
- the desk with Live, Calls, Bookings, Needs, Analytics, AI and cost, Team (`public/desk/*`, `server/insights.js`, `server/costs.js`)
- the location pin (`public/app.js` geolocation)

**New:** everything sits under `server/ondemand/` and `/api/od/*`, next to the repair flow, not inside it. This keeps the 2,000-line files (`call.js`, `conductor.js`, `bookings.js`, `app.js`) out of every branch.

## W0 on `main`: done (13 Dec)

W0 is the shared base every worktree branches from. It's built and on `main`:

| What | Where |
|---|---|
| Prices, battery fitment and brands, QR demo codes (`CF-DEMO1` Swift, `CF-DEMO2` Creta, `CF-DEMO3` City) | `server/data/services.json` |
| 25 partners around Bengaluru, all simulated for now (`p-ravi` is `real: true` for the later partner app) | `server/data/partners.json` |
| 21 sample jobs: one per state plus extras for the screen backup, rings, late, partner cancelled, no partner and refund | `contracts/fixtures/ondemand/`, rebuilt by `scripts/build-od-fixtures.js` |
| 8 sample call summaries and 2 lessons, for the voice learning page | `contracts/fixtures/ondemand/call-summaries.json` |
| The router, with a `ctx` helper for every route module (docs at the top of the file) | `server/ondemand/routes.js` |
| Stub route modules serving the data and fixtures; everything else answers `501 not_built` | `jobs.routes.js` (W1), `dispatch.routes.js` (W2), `metrics.routes.js` (W6) |
| Events: publish, live streams for customer / partner / desk, saved to `od_events`, `history()`, `on()`. `call.summary` and `call.lesson` go to the desk only | `server/ondemand/events.js` |
| Database connection for `od_jobs` / `od_events` | `server/ondemand/store.js`, tables in `server/db.js` |
| Fixture loader | `server/ondemand/fixtures.js` |
| `POST /api/od/dev/replay`: fixtures played as live events (default: the main path, with the ring at `assigned`) | `server/ondemand/routes.js` |
| Settings `CARFIX_OD_DEMO_SPEED` (default 1) and `CARFIX_OD_DEV_TOOLS` (on except in production) | `server/config.js` |
| `/api/od/*` mounted, `/go`, `/go/<code>` and `/partner` pages | `server/index.js` |
| Voice sessions carry `mode: "ondemand"` and `jobId` | `server/index.js` (`POST /api/voice/sessions`) |
| Desk rail item "On demand" → `#ondemand` | `public/desk.js`, `public/desk/ondemand.js` (stub) |
| Customer and partner page stubs | `public/go.*`, `public/partner.*` (the partner page stays a stub for now) |
| Tests | `test/od-scaffold.test.js` |

**Files owned by `main`:** `routes.js`, `events.js`, `store.js`, `fixtures.js`, the data files, the fixtures and `scripts/build-od-fixtures.js`, and the shared edits above. A branch that needs one of them changed makes the change on `main` first, as with contract changes.

**Prototype limit:** `od_jobs` and `od_events` are not synced to Supabase. With Supabase on (the live link), on-demand jobs and the call archive last until the server restarts. That's fine for a demo. Export the archive after each test day (W6), and add the tables to `server/sync.js` later if they need to last.

**Paths:** `/go/<code>` pages must load their CSS and JS with absolute paths (`/go.js`, not `go.js`).

## The five parallel workstreams

| # | Worktree / branch | Owns (only this branch edits these) | Depends on |
|---|---|---|---|
| W1 | `od/jobs` | `server/ondemand/jobs.js`, `quote.js`, `payment.js`, `jobs.routes.js`, `test/od-jobs*.test.js` | W0 |
| W2 | `od/dispatch` | `server/ondemand/dispatch.js`, `fleet-sim.js`, `geo.js`, `dispatch.routes.js`, `test/od-dispatch*.test.js` | W0; uses W1 through the contract |
| W3 | `od/voice` | `server/ondemand/agent.js` (the on-demand conductor), `agent-prompts.js`, `agent-phrases.js`, `agent-client.js`, `ring.js`, `call-summary.js`, small hooks in `server/voice/session.js`, `test/od-agent*.test.js` | W0; stands in for W1 and W2 until they merge |
| W4 | `od/customer` | `public/go.html`, `public/go.js`, `public/go.css` (copies the call-screen styles; does not edit `app.js`) | W0 fixtures |
| W6 | `od/desk` | `public/desk/ondemand.js`, `public/desk/ondemand.css` (add its `<link>` in `desk.html`), `server/ondemand/learning.js`, `metrics.routes.js`, `test/od-desk*.test.js` | W0 fixtures and call summaries |
| ~~W5~~ | later | the partner app | — |

**Merge order:** W1 → W2 → W3 → W4 → W6. Then W7 (integration) on `main`.

**Tests per branch:** each branch runs `node --test test/od-*.test.js` (W3 also the voice test files it touches) before it finishes. The full `npm test` runs once, in W7. It takes about 10 minutes, and `test/voice-session.test.js` can time out in a full run.

**How the parts connect:** the function names in contract §11. Build against them, so the first merge works.

W3 carries the most work: the voice is the product. If one worktree can get extra time or a second person, give it to W3.

### The 1-hour build (13 Dec): demo first

The five workstreams run as parallel agents, then they're merged on `main`.

**In the first hour:**
- **W1 and W2:** complete.
- **W3:**
  - the booking call for all three services, with the safety question
  - picking by voice, with the screen as a backup
  - the end of the booking call; status calls
  - cancel and keep trying
  - the ring opening lines; the call summary
  - tests in English and Hindi
- **W4:** every screen, with a basic look.
- **W6:** the jobs list, worst calls, lessons, missed words, the voice numbers and the export.

**In the hour after:**
- tests in Kannada, Tamil and Telugu
- the rarer fallbacks (out of area, wrong car, price pushback, location changes)
- polish on the screens and the desk

---

## W1 · Jobs backend (`od/jobs`)

**Goal:** the job record and every move in the contract, stored, versioned and broadcast.

- `jobs.js`:
  - create, read and update jobs, with `version` and `opId` dedupe
  - the allowed moves (contract §2, the table); any other is refused with `not_allowed`
  - writes to `od_jobs`, appends to the timeline, emits `job.updated`
  - flags; `cancel` following the table in contract §3, "After booking" (refund when paid, flag `cancelled_after_assign`, refuse from `arrived` on)
  - rings (contract §9): `ring` starts one or adds a reason to the one ringing; `endRing`; the answer and decline routes
- `quote.js`: options from `services.json` only (contract §2, "Each service offers 1 to 3 options"):
  - segment price for wash
  - fitment, then the segment fallback, for battery, minus the old-battery credit. One option per brand, with `brand`, `warrantyYears` and a title like "Exide 35Ah, 3-year warranty"
  - tow distance and the night extra (22:00–06:00 IST) for breakdown
  - `not_allowed {reason: "out_of_area"}` more than 25 km from the centre of Bengaluru
- The pick (contract §3):
  - `choose` takes `via` ("voice" or "screen") and sets `pick.via`. Choosing again before payment replaces the choice.
  - `show-options` sets `pick.onScreen`, `reason` and `shownAt`. A second call changes nothing.
  - `pick.heardTries` is set by the assistant through `updateJob`.
- `payment.js`: the demo UPI flow.
  - `pay {result}` sets `paid` or `payment.status = failed`; two failures flag `payment_failed`
  - `refund()` sets `refunded`
  - a successful payment calls `dispatch.start(jobId)`; until W2 merges, this is a no-op hook
- Later, not now: `otp.js`, extra work, rating, the partner and desk routes.

**Done when:** tests cover:
- every allowed and refused move
- `opId` replay and `stale_version`
- all three quote types, including tow km, night hours, battery brands and `out_of_area`
- `choose` by voice and by screen (a spoken pick and a tap at the same moment leave one choice)
- `show-options`
- cancel from each state, as in the table
- rings: start, a second reason joining the ring, answer, decline, missed, only one ringing at a time
- two failed payments flag `payment_failed`

## W2 · Dispatch (`od/dispatch`)

**Goal:** the waves shown as distance rings, the nearest free partner, and simulated partners, so the demo runs by itself.

- `geo.js`: haversine km, ETA (km × 1.4 ÷ 20 km/h), and moving a point toward a target.
- `dispatch.js`:
  - `start(jobId)` runs the waves of contract §4. It records every wave in `dispatch.waves`, the empty ones too, and publishes `dispatch.wave`. It picks the nearest free partner and marks the other offers `taken`. When wave 3 finds nobody, it sets `no_partner` and flags it.
  - `keepTrying(jobId)`: from `no_partner`, at most twice
  - after a partner cancel, it dispatches again at once, without that partner
  - every wait is divided by `odDemoSpeed`, and a wave is never shorter than 3 s
- `fleet-sim.js`:
  - every partner is simulated for now
  - once assigned, the partner moves toward the job every 2 s, updating `km`, `etaMin` and `etaAt` through W1
  - then: arrived, started (no OTP), completed, with the times in contract §4
  - it flags `late` once when `etaAt` passes `promisedEtaAt` by 10+ minutes
- `dispatch.routes.js`:
  - `GET /api/od/partners`
  - the dev triggers `POST /api/od/dev/jobs/:id/late` and `/partner-cancel`, only when `CARFIX_OD_DEV_TOOLS` is on
- Later, not now: `score.js`, partners declining, offers people answer, the partner stream.

**Done when:** tests use a fake clock and cover:
- the waves widen with the right radius and size, and empty waves are recorded
- the nearest free partner gets it, and the others are `taken`
- offline, no-skill, no-stock, busy and excluded partners are skipped
- `no_partner` after wave 3
- keep trying twice, then refused
- a partner cancel leads to a new dispatch without them
- `late` is flagged once, at 10+ minutes
- demo speed shortens the waits, with waves of at least 3 s
- a simulated partner goes from `assigned` to `completed`

## W3 · Voice agent (`od/voice`)

**Goal:** every on-demand call, in five languages, using the existing session, ears and voice: booking, status, and CarFix calling back. Plus a summary of every call for the learning archive.

- `agent.js`: a new, small conductor (start from `server/voice/stub-conductor.js`, not the 1,500-line repair one). It picks the kind of call from the job:
  - **Booking** (the job is `draft` or `quoted`):
    1. greet and use what the QR gave (car, name)
    2. breakdown: the safety question first
    3. pick the service
    4. the per-service questions from contract §3
    5. `quote`, then read every option out in one turn: name, price and one detail (battery: brand and warranty, "fitting included"). Wording in contract §3, "Reading the options and picking by voice".
    6. the caller picks by voice, then `choose` with `via: "voice"`, and the assistant says the pick back
    7. "Tap Pay on your screen"
    8. on `paid`: "Booked. I'm finding your mechanic now." Stay on the line up to 20 s. If assigned in that time, give the name and the minutes; if not, promise a call. Then end politely (contract §3, "After booking").
  - **Status** (the job is past `paid`, and the customer tapped Call CarFix): open with the news in one sentence (contract §9), then "How can I help?". Handle how long, cancel, refund status, a person.
  - **Ring** (the job has an answered ring): open with every reason not yet heard, from the job as it is now (contract §9). Then the same as a status call. For `no_partner`, offer keep trying or a refund.
- **Cancel, refund, keep trying:** follow the table in contract §3, "After booking". Always confirm with the amount first.
- **Fallbacks:** every row of contract §3, "When something goes wrong".
- `ring.js` (contract §9): watches `job.updated`. For mechanic found, late, no one free and partner cancelled, it says the news in an open call, or rings. One ring at a time; 30 s, then `missed`.
- `call-summary.js` (contract §10): counts the turns, lanes, timeouts, silences, screen backups and missed words during the call. It publishes one `call.summary` when the call ends, a dropped call included, with English under every non-English line of the transcript.
- Understanding the pick: rules first, and Claude only for what the rules miss, with a time limit, as in `lane-cascade.js`. The rules cover:
  - numbers and ordinals ("2", "the second one")
  - package and brand names ("deep clean", "Exide")
  - prices ("the 499 one")
  - comparisons ("the cheapest", "the best one")
  - yes and no
  - "say that again"

  All of these in five languages, including numbers said in English inside another language. Status questions ("how long", "where's my mechanic") and cancel words get rules too, so they don't wait for Claude.
- **Screen backup** (contract §3, "The screen as a backup"). Call `showOptions` with the reason, then say "I've put the options on your screen. Tap one, or just tell me." Keep listening. The reasons:
  - two picks not understood
  - silence after the options, twice
  - speech-to-text failing or the voice connection reconnecting while picking
  - the caller asks to see them

  If the customer taps a card first, `job.updated` shows `chosenOptionId`, and the assistant goes straight to "Tap Pay on your screen".
- How it sounds at worry moments (contract §9): say sorry first, then the fact, then a choice, then what happens next. Never blame the partner. The same meaning as the screen.
- Brand and package names in `agent-phrases.js` stay as they are in every language. Only the sentence around them is translated.
- Urgent words (fire, smoke, accident, highway, hurt, unsafe) → `flag` + `handover`. Never book in that case. Reuse the safety lists in `server/rules.js`.
- `session.js` hook: when the session's claims say `mode: "ondemand"`, use the on-demand agent for `claims.jobId` instead of the repair conductor. Also pass the turn timings and speech-to-text failures `call-summary.js` needs. W0 already passes `mode` and `jobId` through `POST /api/voice/sessions` and the voice token. These hooks are the only edits to an existing voice file.
- Speak prices from the quote's paise. The model never produces a number.

**Done when:** text-call tests (as in `voice-call.test.js`) cover:
- each service in English plus one other language
- a "not safe" breakdown hands over and never books
- the options read out with the right prices; for battery, all three brands and warranties
- picking by "the second one", by name or brand, by price and by "the cheapest", in English and one other language
- "say that again"
- changing your mind about the package
- two unclear picks → `showOptions` (`not_understood`), then a tap on screen is accepted while still listening
- silence twice after the options → `showOptions` (`silence`)
- payment failing, then retried; failing twice → a person
- silence and hang-up mid-call leave the job as it was
- the end of the booking call, both ways (assigned within 20 s, or not)
- a status call in each state, and "how long" answered by the rules
- cancel from each state, as in the contract's table
- a `no_partner` ring → keep trying, and → refund
- a late ring; a partner-cancelled ring whose opening also gives the new partner
- news while a call is open is said in the call, not rung
- another service → a person; outside Bengaluru → a polite end
- a `call.summary` for a booking, a status and a ring call, and for a dropped call, with the missed words

## W4 · Customer web app (`od/customer`)

**Goal:** `/go/<code>`, one screen that stays open from scan to done, and keeps the customer calm after paying.

Screens:
1. **Welcome:** car from the QR ("Your Swift, 2019"), then "Share location" (one tap, with a manual address fallback).
2. **Call:** the same look as `#screenCall`: captions, mute, end, and type instead. Create the draft job first (`POST /api/od/jobs` with the QR code and location), then start the call with `POST /api/voice/sessions {lang, mode: "ondemand", jobId}` and `public/voice-client.js`.
3. **Options, as a backup only:** while the assistant reads the options, the call screen shows captions, not cards. The cards appear only when `pick.onScreen` is true. A tap calls `choose` with `via: "screen"`, and the call keeps going. The screen itself calls `POST /api/od/jobs/:id/show-options` in two cases:
   - the call drops while the job is `quoted` with nothing chosen (`call_dropped`); the customer can then pick and pay without calling back
   - the microphone is blocked (`no_mic`)

   Battery cards show the brand, the warranty and "sample prices".
4. **Pay:** demo UPI sheet with buttons for Success and Fail (demo). It shows the chosen option's title and the amount, for example "Exide 35Ah, 3-year warranty · ₹4,400". A failure says nothing was taken and offers to try again.
5. **Finding your mechanic:** the waves from `dispatch.waves`: "Asking 2 mechanics within 3 km…", then "No one free within 3 km. Looking within 6 km…".
6. **On the way:** the mechanic's name and rating, and the arrival time in minutes and as a clock time ("About 12 min, by 4:35 pm"). No map and no moving dot.
7. **CarFix is calling:** a full-screen incoming call when `job.rings` has one `ringing`: Answer and Decline, a ringtone and vibration where the browser allows. Answer calls `POST .../rings/:ringId/answer`, then starts the call with `{mode: "ondemand", jobId}` (never `ringId`). Decline calls `.../decline`.
8. **Worry moments:** running late, no one free, mechanic cancelled. A calm card with the words in contract §9 and a Call CarFix button. It stays after a ring is declined or missed.
9. **Arrived, working, done:** done shows what was paid; for breakdown, the rest to pay the mechanic on the spot.
10. **Cancelled / refunded** (after a cancel by voice): "Cancelled. ₹4,400 is on its way back to you."

- Every screen after paying has **Call CarFix** (a status call) and "Need to change or cancel? Call CarFix." There are no cancel buttons.
- The page remembers the job for its QR code in `localStorage` (inside try/catch), so opening `/go/<code>` again shows the latest news.
- `?at=<lat>,<lng>` sets the location without asking (only when dev tools are on), for the demo.
- Works from fixtures with `?fixture=<name>` until W1 and W2 merge. Uses the `/api/od/jobs/:id/stream` server-sent events, and refetches every 10 s as a fallback.
- English UI. Only the captions and the caller's words are in their language.
- Phone width first (360 px), no horizontal scroll.

**Done when:** every fixture renders except the later ones (`extra_pending`, `rated`):
- `quoted` shows the call with no cards, and `quoted-onscreen` shows the cards
- `assigned-ringing` shows the incoming call
- `late`, `no_partner` and `partner_cancelled` show the calm card with Call CarFix
- `cancelled` and `refunded` show the right words

The flow can be clicked end to end against fixtures and `POST /api/od/dev/replay`, and against the real API once it's merged.

## W5 · Partner app: later

Not in this prototype. When it comes back, it's the screen a mechanic uses:
- sign in with the staff sign-in (`p-ravi` ↔ staff mechanic `m1`)
- an online toggle
- offer cards with Accept and Decline
- On my way, Arrived, the OTP, extra work, Complete

Its routes and fixtures are already in the contract under "Later".

## W6 · Desk: jobs and voice learning (`od/desk`)

**Goal:** the team sees every on-demand job, and sees how the voice agent is doing and what to fix next.

The "On demand" page has two tabs.

**Jobs:** one live row per job:
- service, state, time in that state
- wave, partner, arrival time
- flags and rings

Click a row for:
- the timeline
- the waves and offers
- the rings
- the calls about this job, which open in Voice learning

This tab is read-only; the desk's actions come later. Safety handovers still arrive on "Needs you", as today.

**Voice learning** (contract §10):
- **Numbers:** today or this week, overall and per language.
- **Worst calls:** points and reasons. Open one for:
  - the transcript, with English under each line
  - how each caller turn was understood (rules, Claude, or not at all)
  - the missed words highlighted
  - a box to write a lesson
- **Lessons:** open and fixed, by tag.
- **Missed words:** grouped by stage and language, with counts and examples: the list to add to the rules.
- **Export:** the archive as Markdown or JSON, to save in `docs/ondemand/learning/<date>.md` after a test day.

- `learning.js`: the points, worst calls, missed words, numbers and export, read from `od_events` (`call.summary`, `call.lesson`). Until W3 merges, it reads `contracts/fixtures/ondemand/call-summaries.json`.
- Reuse the chart helpers in `public/desk/insights.js` (import them; don't edit that file).
- Every route needs desk staff.
- Later, not now: the business numbers (funnel, speed, partners, money) and AI cost per call.

**Done when:**
- the jobs list and the learning tab work against the fixtures, the sample call summaries and a live event stream
- tests cover:
  - the points and reasons for each sample call
  - the worst-call order
  - grouping the missed words
  - numbers counted from a seeded day
  - writing a lesson and marking it fixed
  - the export holding the worst calls and lessons
  - every route needing staff

---

## W7 · Integration and demo (on `main`, after the merges)

- Connect the real calls in place of the stubs:
  - `payment → dispatch.start`
  - the agent's `agent-client` → `jobs.js` and `dispatch.js`
  - `fleet-sim` and `ring.js` started with the server
  - W6 reading the real `od_events`
- **End-to-end tests:**
  1. QR → location → text call (wash) → options read → "the second one" → pay → wave 1 → the nearest partner, said in the booking call → simulated partner → done. A `call.summary` is saved.
  2. A breakdown "not safe" call → a person, never booked.
  3. A battery in Electronic City (`?at=12.8452,77.6602`) → pay → waves 1–3 empty → `no_partner` → ring → "refund" → refunded.
  4. Two unclear picks → cards on screen → tap → pay.
  5. Hang up after paying → assigned → ring → answer → name and minutes.
  6. Dev `late` → ring → "I'll wait". Dev `partner-cancel` → ring → the new partner's name.
- **Demo script** (`docs/ondemand/DEMO.md`), with `odDemoSpeed=6` for a 3-minute run:
  - a phone is the customer; the laptop shows the desk (Jobs, then Voice learning)
  - to show the waves: `CF-DEMO2` (Creta, battery) at Hebbal (`?at=13.0358,77.5970`). Nobody within 3 km has a 65Ah battery, so wave 2 finds Ramesh.
  - the worry moments with the dev triggers: late, then partner cancelled
- Deploy to the existing Render service.

## Running five worktrees in Orca

1. W0 and both updates are on `main` (done).
2. Create five worktrees from `main`, with the branch names above (W1, W2, W3, W4, W6).
3. In each Orca session, paste: *"Read `contracts/ondemand.md` and `docs/ondemand/PLAN.md`. You are workstream W<n>. Only edit the files your row owns. Build against the fixtures and the interfaces in contract §11. Run `node --test test/od-*.test.js` before you finish."*
4. Merge in the order W1 → W2 → W3 → W4 → W6, each after merging the latest `main` into it.
5. **If two branches need the same new field:** add it to the contract on `main` first, then both branches merge `main`.
