# On-demand demo script

Wash, breakdown and battery, booked by voice. Every story below was run on a
real server on 13 Dec (see `test/od-e2e.test.js`). The partners are simulated.
There's no partner app yet.

## Start

```
CARFIX_OD_DEMO_SPEED=6 npm start
```

- Speed 6 makes every wait six times shorter (a search wave lasts at least 3 s).
- The keys in `.env` turn on Claude and Sarvam voices, and Gemini ears when
  `GEMINI_API_KEY` is set. Without them it uses built-in rules and the
  browser's own speech.
- With the Supabase keys in `.env`, the desk signs in with Supabase email
  accounts and on-demand jobs last until the server restarts. Without them
  the desk uses a name and a passcode (`STAFF_PASSCODE`, or open locally).
- Dev triggers are on by default, except when `NODE_ENV=production`.

| Who | Open |
|---|---|
| Customer (phone size) | `http://localhost:3000/go/CF-DEMO1` |
| Desk: live jobs | `http://localhost:3000/desk#ondemand` |
| Desk: voice learning | `http://localhost:3000/desk#ondemand/voice` |

The page remembers one booking for each QR code. For a fresh start, use another
code (CF-DEMO1, CF-DEMO2, CF-DEMO3) or a private window.

## Stories

**1. Wash at home (the main story).**
`/go/CF-DEMO1?at=12.9345,77.6268` (Koramangala, Swift).
- Call, ask for a wash, and the agent reads out the three packages.
- Say "yes, book it", then pay on the demo screen.
- The first wave (3 km) finds Ravi about 0.3 km away within 3 s.
- CarFix calls with the news, and the screen shows the ETA with a Call button.
- The mechanic then drives over, arrives, starts and finishes by himself.

**2. Battery, a bit further out.**
`/go/CF-DEMO2?at=13.0358,77.5970` (Hebbal, Creta).
- 3 km has no one, so the 6 km wave finds a mechanic 5 km away after about 6 s.
- Good for showing the waves on screen.

**3. No one free.**
`/go/CF-DEMO2?at=12.8452,77.6602` (Electronic City, battery).
- All three waves (3, 6, 10 km) come back empty after about 9 s.
- The screen says "No mechanic is free near you right now. We're still on it."
- CarFix calls to say sorry, and offers to keep trying or to cancel and refund.

**4. Breakdown.**
`/go/CF-DEMO3?at=12.9345,77.6268`.
- Say "flat tyre". There's one fixed price and the nearest mechanic is found in 3 s.

**5. Things going wrong.** On a job from story 1, while the mechanic is on the
way. Get the job id from the desk's Jobs list; it's in the address bar when you
open the job.

```
curl -X POST localhost:3000/api/od/dev/jobs/<jobId>/late -H 'content-type: application/json' -d '{"opId":"demo-late-1","minutes":15}'
curl -X POST localhost:3000/api/od/dev/jobs/<jobId>/partner-cancel -H 'content-type: application/json' -d '{"opId":"demo-cancel-1"}'
```

- **Late:** the job is flagged on the desk. CarFix calls to say sorry with the
  new time and offers to cancel and refund.
- **Partner cancels:** dispatch runs again without that mechanic and finds the
  next one. CarFix calls, and the timeline shows the cancel.
- Use a new `opId` each time. The same one counts as a repeat and does nothing.

**6. Ask by voice.** During any call:
- Before paying, "is someone free now?" The agent checks who's free near you
  and says how many minutes away. Try it at Electronic City for "everyone is busy".
- "How much?" Before choosing it reads the prices again. At Pay it gives the
  chosen one's price.
- After Tap Pay the agent says it's searching for mechanics near you, and
  the call ends. The mechanic's name comes as a ring and on the screen.
- A slow reply gets "Okay, one moment." after 3 s.
- If the line drops before paying, the page calls back in by itself (twice
  a minute at most) and the agent carries on from the same step.
- "Where's my mechanic?" The agent answers with the ETA.
- "Cancel it." The agent confirms the amount first. Before a mechanic is
  assigned it cancels and refunds. Once he's on the way it checks again. Once
  he's there it hands over to a person. (The rules are in
  `contracts/ondemand.md` section 3.)

**7. Voice learning (desk).** `desk#ondemand/voice`.
- Calls sorted worst first, the words the agent missed, and numbers by language.
- Until a real call ends, sample calls fill the page, marked as samples.
- Export Markdown saves the archive (`docs/ondemand/learning/<date>.md`).

## Known limits

- The partners are simulated. They move every 2 s whatever the speed.
- A typed address with no pin can be booked, but nobody is found without a pin
  (story 3's screen).
- Calls run in English, Hindi and Tamil only. Kannada and Telugu fall back
  to English.
