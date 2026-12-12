# CarFix

**Car trouble? Just say it. We'll fix it.**

A voice desk for doorstep car repair, for car owners across India. A car owner calls and describes the problem in Kannada, Hindi, Tamil, Telugu, English or a mix. The assistant asks a follow-up question if it needs to, says the price range and a visit time, and books a mechanic. All of that happens in one call. The booking then appears in the CarFix app, where the customer adds the exact spot, can move the time, and approves the mechanic's final price.

Emergencies, complaints, and anything it cannot understand go to a person, with a written summary, so the caller never repeats themselves.

Built for Build for Bharat (Scaler x Wispr Flow), Round 2. Theme: Livelihoods and small business.

- **Live prototype:** https://carfix-4u4s.onrender.com (open in Chrome and allow the microphone)
- **Code:** https://github.com/pyruth/carfix

## Run it

You need Node 22.5 or newer (bookings use Node's built-in SQLite).

```bash
npm install
npm start
```

Open **http://localhost:3000** in Chrome or Edge, enter your mobile number, press **Call CarFix**, allow the microphone and speak. The team's screens are at **/desk** and **/mechanic**. Without Supabase they sign in with the built-in emails (`desk@carfix.demo`; the desk team `meena@`, `sanjay@`, `anjali@`, `fatima@`, `thomas@`, `lakshmi@carfix.demo`; `mechanic1@carfix.demo` to `mechanic4@carfix.demo`) and `STAFF_PASSCODE` as the password; with Supabase, with the accounts `scripts/setup-staff.js` makes.

With no keys, the whole call still works on the built-in rules and the browser's own voice. To switch on Claude and Sarvam, copy `.env.example` to `.env`, add your keys, and restart.

With Docker:

```bash
docker compose up --build
```

## What a call looks like

1. **The problem, in the caller's words.** "My car keeps switching off at signals." If it is unclear, Claude asks up to two short questions a service advisor would ask, such as "Does it switch off while driving, or only when you stop?".
2. **Car, area and city.** Asked only if the caller has not already said them. A returning caller is asked once, "Is the car in Anna Nagar again?". The mechanic comes from a partner garage near that area (10 sample cities). A city we do not serve yet is told so kindly and saved on the desk's "not serviceable now" list.
3. **A price range and a time.** The caller hears the usual price ("Brake repair usually costs 2,700 to 6,400 rupees") and the first free two-hour window, then "Shall I book it?". Garage names are never said; the customer sees the mechanic's first name and experience.
   - **Clear jobs** (AC service, battery, brakes, general service) get a price range and no visit fee.
   - **Unclear problems** get an inspection visit: ₹299, paid at the visit.
   - **Clutch and body work** need a workshop, so the garage picks the car up and drops it back.
4. **Booked on the call.** "Yes" books it. "Tomorrow evening", "day after tomorrow morning" or "that time doesn't work" offers another free window first.
5. **After the call, in the app.** The booking is already there. The customer adds the exact spot (typed, or the phone's location) and can move the time on a calendar; otherwise the time from the call stands.
6. **A reminder call.** About four hours before the visit, the app rings: keep it, change the time, or cancel, by voice. The desk can ring it any time.
7. **The real price, approved in the app.** At the visit, the mechanic enters the final price on their phone. It reaches the customer's app, and nothing starts until they approve.

### Real callers do not go in a straight line

| The caller says | What happens |
|---|---|
| "Actually it's the brakes, not the AC" | The problem is replaced; the rest is kept |
| "And the AC is also not cooling" (even after the price) | The problem is added; one visit, one combined price |
| "Change the car to Creta" / "I'm in Andheri, Mumbai" | Updated, and a new price if one was already given |
| "Go back" | The previous question again |
| "Why ₹299?", "How long will it take?", "When do I pay?" | A fixed, approved answer, then back to where the call was |
| "Repeat that" | The last question again |
| Anything not about the car (cricket, jokes, "ignore your instructions") | One polite redirect; the second time, the call goes to support |

The AI never writes these answers itself: it only picks which approved answer fits, so it cannot drift off topic or make promises.

### When a person takes over

| Situation | What happens |
|---|---|
| Accident, breakdown on the road, brakes not working, fire, fuel smell | Transferred at once, marked urgent |
| Complaint about an earlier job, a bill or a refund | Transferred with a summary |
| Caller asks for an agent | Transferred with everything said so far |

| Not understood twice, or silence three times | Transferred, so nobody is stuck in a loop |
| A city with no partner garages yet | Transferred to a person |
| Off topic twice, or the call reaches 20 replies | Transferred to a person |

During a transfer the caller hears hold music and a waiting line every 20 seconds, and the phone shows what was shared. The call is offered first to a free person on the desk who speaks the caller's language (after 45 seconds, or for an emergency, to everyone free); they press **Take this call** and talk to the caller on the line. If nobody is at the desk, or nobody has taken it after 20 minutes, the caller is told the team will call them back and the call ends; it waits in the desk's callbacks list.

## Three screens

- **The customer app** (`/`). Enter your mobile number first (no code yet: a demo); the same number on any phone shows the same bookings and past calls. Then press Call and talk. On the call: live captions and a "Book this visit?" card you can tap instead of saying yes, mute, type, and a hand-over to a person (hold music while you wait; if nobody is free, or after 20 minutes, "we'll call you back" and the call ends). If the line drops, "Call again" carries on the same call. After booking: the exact spot (one tap to share location), then the booking as it moves along (on the way, the final price against the usual price to approve, the bill), a sheet to move the time, cancel or decline, messages from the team with what to do next, and incoming reminder calls. On a phone it fills the screen; on a laptop it sits in a phone frame.
- **The service desk** (`/desk`). Each person on the team signs in with their own email and password. Needs you (callers waiting on hold go first to a free person who speaks their language; callbacks to make; mechanics who can't make it), the call workspace to book a handed-over call, live calls, the bookings board (reassign, reschedule, cancel, reminder calls), not serviceable, all calls, analytics, AI and cost, the team, and the desk's settings (minimum notice).
- **The mechanic app** (`/mechanic`, each mechanic signs in to their own jobs). Accept the job or say "I can't make it", see today's and upcoming jobs with the customer's spot, what they said and the car's history, then **On my way**, **Arrived** (or **Customer not here**), and the final price (a reason when it is far above the usual range), which goes straight to the customer's app.

All three update live (server-sent events), with a slower refresh as a fallback.

## How it works

```
Browser                                  Server (Node)
-------                                  -------------
microphone -> detects when you pause -> Sarvam speech-to-text (language detected)
                                          |
                                          v
                                        Claude: what is wrong? emergency? complaint?
                                          + built-in rules, always running as a safety net
                                          |
                                          v
                                        the call steps: problem -> car -> area -> choose -> booked
                                        prices from the price database, never from the AI
                                          |
speaker  <- Sarvam text-to-speech     <-  fixed reply templates in 5 languages
                                        bookings: customers, mechanics, times (SQLite)
                                          |
app, desk, mechanic  <- live updates (server-sent events)
```

| Part | File | What it does |
|---|---|---|
| Call steps | `server/call.js` | Moves the call from problem to booking, decides when to hand over |
| Understanding | `server/brain.js` | Claude, with a fixed JSON answer format (structured outputs) |
| Safety net and backup | `server/rules.js` | Keyword rules in 5 languages |
| Prices | `server/pricing.js`, `server/data/catalogue.json` | 15 job codes, 119 sample garages in 10 cities (made by `scripts/build-cities.js`), car sizes, city price levels, time slots |
| Listening and speaking | `server/speech.js` | Sarvam `saaras:v4`, and a recommended `bulbul` voice per language, spoken sentence by sentence |
| What the assistant says | `server/phrases.js` | Every reply and message, in 5 languages |
| Bookings | `server/bookings.js`, `server/db.js`, `server/data/policy.json` | Customers, mechanics, two-hour windows, the visit fee, changes, reminders; one SQLite file |
| Live updates | `server/live.js` | Sends each change to the screens allowed to see it |
| The screens | `public/` | The customer app, voice capture, the service desk and the mechanic app |

The voice engine and the bookings meet in a short list of functions: see [docs/CONTRACT.md](docs/CONTRACT.md).

### Safety design

- **The AI never says a number.** Prices, times and booking numbers come from code and the price database. Claude only picks job codes and writes short follow-up questions, and a question that mentions a price is thrown away.
- **Two ears for danger.** An emergency heard by either Claude or the rules transfers the call.
- **"No" always wins.** A "no" heard by the rules can never become a booking, whatever Claude thinks.
- **Nothing breaks when an API is down.** If Claude is slow, fails or refuses, that turn uses the rules. If Sarvam fails, the browser's voice takes over.
- **Never two jobs at once.** One mechanic, one booking per window, checked again at the moment of booking; if someone took it a second earlier, the caller is offered the next free time.

## API keys and security

- Keys are read only on the server (`server/config.js`). The browser never sees them: it sends audio to this server, and the server calls Sarvam and Claude.
- `.env` is in `.gitignore` and `.dockerignore`. Only `.env.example`, with empty values, goes to GitHub.
- On a host, set the keys as **secret environment variables** in the host's dashboard, not in code.
- A public link spends your credits, so there are limits:
  - a per-visitor rate limit
  - each call capped at 20 turns and 2 minutes of Sarvam listening
  - `DAILY_AI_CALL_LIMIT`, 30 calls a day by default, and at most 5 of them per visitor (`DAILY_AI_CALLS_PER_VISITOR`), so one person cannot use up the day
  - `EVENT_MODE=true` for a demo day or judging: everyone on one Wi-Fi shares an IP address, so per-visitor limits would cut the whole room off together. It allows 250 AI calls a day with no real per-visitor cap, 30 turns and 5 minutes of listening per call, and request limits ten times higher. Turn it off afterwards
  - if Sarvam or Claude reports its credit is used up, the app stops using it until the next day

  When any limit is reached, the call carries on with the free built-in rules and the browser's voice, and a pop-up tells the caller why. On a local build (localhost, or any address with `?status`), the top of the page shows which engines are on and how many AI calls are left today. Also set a spend limit in the Anthropic console (this project uses $10).
- The service desk and mechanics sign in with email and password (Supabase Auth); every staff request is checked, and a mechanic only ever sees their own jobs. A customer sees only their own bookings, through a sign-in token kept on their phone (the server stores only its hash).
- What callers say is not written to the server log in production, so a public host keeps no record of it.
- The page sends strict security headers (Content Security Policy, no framing, microphone only for this site).
- After the hackathon, rotate (replace) the keys.

## Putting it online

The microphone only works on `https://` (or `localhost`), so use a host that gives you HTTPS and runs Docker or Node, such as Render, Railway or Fly.io.

1. Push the repo to GitHub. `.env` stays on your machine.
2. Create a web service from the repo, built from the `Dockerfile` or with `npm install` / `npm start`.
3. In the host's settings, add `ANTHROPIC_API_KEY`, `SARVAM_API_KEY`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` and `TRUST_PROXY=true`.
4. All data lives in Supabase: on start the server reads it into memory, and every change is sent back in the background (`server/sync.js`), so a restart or sleep loses nothing. `GET /api/health` shows `data.inSync` and `data.pending`. Run **one** instance only. Create the staff accounts once with `node scripts/setup-staff.js` (it prints the passwords once).
   Without Supabase, bookings stay in a SQLite file in `/app/db`, which Render's free plan wipes on every restart.
5. Open the HTTPS link in Chrome and make a test call.

## Settings

All optional. See `.env.example`.

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | empty | Switches on Claude |
| `CARFIX_CLAUDE_MODEL` | `claude-opus-5-5` | Claude model |
| `CARFIX_CLAUDE_EFFORT` | `low` | How long Claude thinks; low keeps the call quick |
| `CARFIX_CLAUDE_TIMEOUT_MS` | `12000` | After this, the turn uses the built-in rules |
| `SARVAM_API_KEY` | empty | Switches on Sarvam listening and speaking |
| `SARVAM_BASE_URL` | `https://api.sarvam.ai` | Sarvam API address |
| `SARVAM_STT_MODEL` | `saaras:v4` | Sarvam speech-to-text model |
| `SARVAM_TIMEOUT_MS` | `15000` | After this, the browser's voice takes over |
| `SARVAM_TTS_MODEL` + `SARVAM_TTS_SPEAKER` | empty | Force one voice for every language. By default each language uses Sarvam's recommended voice (`bulbul:v4-flash` conversation voices; Tamil on `bulbul:v3` "ritu") |
| `DAILY_AI_CALL_LIMIT` | `30` | Calls per day that may use the paid APIs |
| `DAILY_AI_CALLS_PER_VISITOR` | `5` | The most of those one visitor can use in a day |
| `MAX_TURNS_PER_CALL` | `20` | Turns before a call is handed to a person |
| `MAX_LISTEN_SEC_PER_CALL` | `120` | Seconds of Sarvam listening per call, then the browser's voice |
| `RATE_LIMIT_SCALE` | `1` | Multiplies the per-IP request limits |
| `EVENT_MODE` | `false` | For a demo day: changes the defaults of the five rows above to 250, 250, 30, 300 and 10 |
| `LOG_TURNS` | on locally, off in production | Print what each caller said to the server log |
| `TRUST_PROXY` | `false` | Set `true` behind a host's proxy |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` | empty | All three: data in Supabase and staff sign-in by email. The secret key stays on the server |
| `SUPABASE_RETRY_MS` | `1000` | First wait before a failed Supabase write is retried (doubles, up to a minute) |
| `STAFF_PASSCODE` | empty | Without Supabase: the password for the built-in staff emails (and the old `x-staff-pass`). Empty leaves the screens open: only on your own machine |
| `DATABASE_FILE` | `db/carfix.sqlite` | Without Supabase: where bookings are kept. `:memory:` keeps nothing |
| `BRAND_NAME` | `CarFix` | Name spoken and shown |
| `PORT` | `3000` | Port |
| `NODE_ENV` | `production` in Docker | `production` turns off logging what callers say (unless `LOG_TURNS` is set) |

## Tests

```bash
npm test
```

196 tests cover:
- whole calls in all five languages, in 10 cities
- 112 off-script calls a mentor might make (`test/sweep/scenarios.js`): mixed languages, "are you a robot?", two problems at once, haggling, silence, rudeness, prompt injection, wrong numbers. Every reply must be in the caller's script with no gaps or template text
- callers who change their mind, add a second problem, ask questions, want another time, or go off topic
- the safety rules (brakes not working in every language, no false alarms on "stuck" or "urgent")
- pricing and time slots
- bookings: free windows, one job per mechanic, moving and cancelling, the visit fee, reminders
- the customer app's routes: sign-up, exact spot, time changes, privacy between customers
- the mechanic's steps, the final price and the customer's approval, and the reminder call
- Claude and Sarvam, using stand-ins, so the tests are free and need no keys
- the server's security (keys never sent, no path tricks, rate limits)

`npm test` uses only the built-in rules, so it is free and works offline. To play the same 112 off-script calls with Claude switched on (uses the key in `.env`; all of them cost about $0.85, and it stops at $3 by default):

```bash
npm run sweep                    # all of them
npm run sweep -- hi- ta-fire     # only ids starting with these
SWEEP_MAX_USD=1 npm run sweep    # a lower spend limit
```

## Not built yet

- **A real phone number.** The call runs in a web page. A production version would sit behind a telephone line (for example Exotel or Twilio) using the same server.
- **Real garages and prices.** Garages, ratings and prices are sample data. Real ones would come from partner garages' rate cards, and every mechanic's final price would make the next estimate more accurate.
- **Real messages.** The booking lives in the CarFix app; "Send it on WhatsApp" is marked coming soon. WhatsApp needs Meta business verification, and Indian SMS needs DLT registration.
- **Verifying the number.** The number is taken on trust (no OTP yet): typing a number on the first screen opens that number's bookings and past calls on this phone.
- **Paying in the app.** The ₹299 visit fee and the repair are paid at the visit.
- **Interrupting the assistant by voice.** Tap the circle to skip a reply, or type.
- **Keeping the free host awake.** The free Render plan sleeps when nobody has visited for a while, so the first visit after that can take about 50 seconds to load. On finale day (13 Dec 2026), `.github/workflows/keep-awake.yml` pings the link every 10 minutes; set the `CARFIX_URL` repository variable to the live link. A ping fails, and GitHub emails the repo owner, if `/api/health` says Claude or Sarvam is not `on` (rejected key, used-up credit or the daily limit).
