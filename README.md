# CarFix

**Car trouble? Just say it. We'll fix it.**

A voice desk for doorstep car repair, for car owners across India. A car owner calls and describes the problem in Kannada, Hindi, Tamil, Telugu, English or a mix. The assistant asks a follow-up question if it needs to, gives an estimate, sends three garage quotes to the caller's phone, and books a mechanic. All of that happens in one call.

Emergencies, complaints, and anything it cannot understand go to a person, with a written summary, so the caller never repeats themselves.

Built for Build for Bharat (Scaler x Wispr Flow), Round 2. Theme: Livelihoods and small business.

- **Live prototype:** https://carfix-4u4s.onrender.com (open in Chrome and allow the microphone)
- **Code:** https://github.com/pyruth/carfix

## Run it

You need Node 20 or newer.

```bash
npm install
npm start
```

Open **http://localhost:3000** in Chrome or Edge, press **Call CarFix**, allow the microphone and speak.

With no keys, the whole call still works on the built-in rules and the browser's own voice. To switch on Claude and Sarvam, copy `.env.example` to `.env`, add your keys, and restart.

With Docker:

```bash
docker compose up --build
```

## What a call looks like

1. **The problem, in the caller's words.** "My car keeps switching off at signals." If it is unclear, Claude asks up to two short questions a service advisor would ask, such as "Does it switch off while driving, or only when you stop?".
2. **Car, area and city.** Asked only if the caller has not already said them. Quotes come from garages in the caller's city (10 sample cities). If the area is not recognised, the assistant asks "Which city is that in?" once; a city with no partner garages yet is transferred to a person.
3. **An estimate, then three quotes by message.** The caller hears a short answer: the price (or the ₹299 visit fee when a mechanic must look first), and one suggested garage with a time. All three quotes (lowest price, best rated, earliest visit) arrive on their phone with the details.
   - **Clear jobs** (AC service, battery, tyres, general service) get a price.
   - **Unclear problems** get an inspection visit (₹299) with a repair range.
   - **Clutch and body work** need a workshop, so the garage picks the car up and drops it back.
4. **Booking by voice.** "Yes" books the suggested garage. "Cheapest", "earliest", "the second one" or the garage's name switches first. "Tomorrow evening", "day after tomorrow morning" or "that time doesn't work" moves the visit to another free slot.
5. **The real price, approved by the caller.** At the visit, the mechanic enters the final quote on the service desk. It reaches the caller's phone, and nothing starts until they approve.

### Real callers do not go in a straight line

| The caller says | What happens |
|---|---|
| "Actually it's the brakes, not the AC" | The problem is replaced; the rest is kept |
| "And the AC is also not cooling" (even after the quotes) | The problem is added; one visit, one combined quote |
| "Change the car to Creta" / "I'm in Andheri, Mumbai" | Updated, and new quotes if they were already given |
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

During a transfer the call stays open and the phone shows what was shared. Someone on the service desk presses **Take this call**, and the phone shows they are on the line. If nobody takes it within 45 seconds, the caller is told the team will call back.

## The screen

- **Left, the caller's phone.** A home screen with a call button. During a call it shows a voice circle that moves with whoever is speaking, live captions, and a Messages app where the quotes, the booking and the final price arrive.
- **Right, the service desk.** What the team sees.
  - **Live call:** the job card fills in while the caller speaks: their words, Claude's summary, the likely job, car, area, the three quotes and the booking. After a booking it shows the mechanic's final-quote form.
  - **All calls:** every call from this browser, with how many were booked by the AI and how many went to the team.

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
phone    <- messages (quotes, booking, final price)
desk     <- live job card
```

| Part | File | What it does |
|---|---|---|
| Call steps | `server/call.js` | Moves the call from problem to booking, decides when to hand over |
| Understanding | `server/brain.js` | Claude, with a fixed JSON answer format (structured outputs) |
| Safety net and backup | `server/rules.js` | Keyword rules in 5 languages |
| Prices | `server/pricing.js`, `server/data/catalogue.json` | 15 job codes, 119 sample garages in 10 cities (made by `scripts/build-cities.js`), car sizes, city price levels, time slots |
| Listening and speaking | `server/speech.js` | Sarvam `saaras:v4`, and a recommended `bulbul` voice per language, spoken sentence by sentence |
| What the assistant says | `server/phrases.js` | Every reply and message, in 5 languages |
| The page | `public/` | Phone, voice capture, messages and service desk |

### Safety design

- **The AI never says a number.** Prices, times and booking numbers come from code and the price database. Claude only picks job codes and writes short follow-up questions, and a question that mentions a price is thrown away.
- **Two ears for danger.** An emergency heard by either Claude or the rules transfers the call.
- **"No" always wins.** A "no" heard by the rules can never become a booking, whatever Claude thinks.
- **Nothing breaks when an API is down.** If Claude is slow, fails or refuses, that turn uses the rules. If Sarvam fails, the browser's voice takes over.
- **Every price label is true.** "Lowest price", "best rated" and "earliest" are worked out after the three garages are picked, so they are always accurate.

## API keys and security

- Keys are read only on the server (`server/config.js`). The browser never sees them: it sends audio to this server, and the server calls Sarvam and Claude.
- `.env` is in `.gitignore` and `.dockerignore`. Only `.env.example`, with empty values, goes to GitHub.
- On a host, set the keys as **secret environment variables** in the host's dashboard, not in code.
- A public link spends your credits, so there are limits:
  - a per-visitor rate limit
  - each call capped at 20 turns and 2 minutes of Sarvam listening
  - `DAILY_AI_CALL_LIMIT`, 30 calls a day by default, and at most 5 of them per visitor (`DAILY_AI_CALLS_PER_VISITOR`), so one person cannot use up the day
  - if Sarvam or Claude reports its credit is used up, the app stops using it until the next day

  When any limit is reached, the call carries on with the free built-in rules and the browser's voice, and a pop-up tells the caller why. On a local build (localhost, or any address with `?status`), the top of the page shows which engines are on and how many AI calls are left today. Also set a spend limit in the Anthropic console (this project uses $10).
- Each browser's service desk only sees its own calls, so visitors cannot read each other's demo calls.
- What callers say is not written to the server log in production, so a public host keeps no record of it.
- The page sends strict security headers (Content Security Policy, no framing, microphone only for this site).
- After the hackathon, rotate (replace) the keys.

## Putting it online

The microphone only works on `https://` (or `localhost`), so use a host that gives you HTTPS and runs Docker or Node, such as Render, Railway or Fly.io.

1. Push the repo to GitHub. `.env` stays on your machine.
2. Create a web service from the repo, built from the `Dockerfile` or with `npm install` / `npm start`.
3. In the host's settings, add `ANTHROPIC_API_KEY`, `SARVAM_API_KEY` and `TRUST_PROXY=true`.
4. Open the HTTPS link in Chrome and make a test call.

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
| `LOG_TURNS` | on locally, off in production | Print what each caller said to the server log |
| `TRUST_PROXY` | `false` | Set `true` behind a host's proxy |
| `BRAND_NAME` | `CarFix` | Name spoken and shown |
| `PORT` | `3000` | Port |
| `NODE_ENV` | `production` in Docker | `production` turns off logging what callers say (unless `LOG_TURNS` is set) |

## Tests

```bash
npm test
```

71 tests cover:
- whole calls in all five languages, in 10 cities
- callers who change their mind, add a second problem, ask questions, want another time, or go off topic
- the safety rules (brakes not working in every language, no false alarms on "stuck" or "urgent")
- pricing and time slots
- the mechanic's final quote and approval
- Claude and Sarvam, using stand-ins, so the tests are free and need no keys
- the server's security (keys never sent, no path tricks, rate limits)

## Not built yet

- **A real phone number.** The call runs in a web page. A production version would sit behind a telephone line (for example Exotel or Twilio) using the same server.
- **Real garages and prices.** Garages, ratings and prices are sample data. Real ones would come from partner garages' rate cards, and every mechanic's final price would make the next estimate more accurate.
- **Real messages.** Quotes and bookings appear in a simulated Messages app. WhatsApp needs Meta business verification, and Indian SMS needs DLT registration.
- **Interrupting the assistant by voice.** Tap the circle to skip a reply, or type.
- **Lasting storage.** Calls are kept in memory for 12 hours.
- **Keeping the free host awake.** A free uptime monitor checks the live link every 5 minutes so the free Render plan does not sleep during judging; `.github/workflows/keep-awake.yml` pings it too, as a backup, and stops by itself at the end of 5 Dec 2026.
