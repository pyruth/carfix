# Voice latency benchmark

How long a caller waits, from the moment they stop speaking to the first sound of the
reply, measured over the real voice socket (`/v1/session`, see `contracts/voice-socket.md`).
The target is 800 ms.

```sh
node scripts/bench-voice.js                          # starts the app here, English and Tamil, once
node scripts/bench-voice.js --label baseline --runs 3
CARFIX_FAST_RULES=1 node scripts/bench-voice.js --label fast-rules --runs 3
node scripts/bench-voice.js --url https://<deployed link> --pass <staff passcode> --label deployed
node scripts/bench-voice.js --compare bench/results/baseline-….json bench/results/fast-rules-….json
```

| Option | Default | |
| :--- | :--- | :--- |
| `--url` | start the app | Test this server instead. Network time is then included. |
| `--langs` | every language in `lines.json` | For example `en,ta`. |
| `--runs` | 1 | Times to play each scripted call. Use 3 or more before comparing. |
| `--label` | `run` | Name of the result file. |
| `--target` | 800 | The share of turns at or under this is printed. |
| `--pass` | | Staff passcode, to save `GET /api/voice/timing` with the results. Local runs set their own. |
| `--gap` | 600 | The caller's pause, in ms, after a reply has finished playing. |
| `--compare a b` | | Print two result files side by side, with the change per stage. |

Without `--url` the script starts `server/index.js` on a spare port with
`DATABASE_FILE=:memory:`, `EVENT_MODE=true` and `LOG_TURNS=false`, using the keys in
`.env`, and stops it at the end. Any speed switch set in your shell (`CARFIX_…`) reaches
that app and is saved with the results.

## What it measures

Each scripted call opens a session (`POST /api/voice/sessions`), says `hello`, and then
streams microphone frames the whole call, as a browser does: 16 kHz mono PCM16 in 60 ms
frames, silence when the caller is quiet, the clip when they speak. It waits for each reply
to finish "playing" (it sends `played started` and `ended`, with the play time read from the
MP3), pauses, then speaks the next line. On this machine's clock, per turn:

| Moment | |
| :--- | :--- |
| stopped | the last frame of the clip that carries speech was sent |
| final | the turn was handed to the agent (`state processing`; if that never comes, the last `final`) |
| say | the reply's `say` arrived |
| first audio | the first binary audio chunk of that reply arrived |

| Stage | = | What it is |
| :--- | :--- | :--- |
| endpoint | final − stopped | Sarvam noticing the end of speech, its transcript, and the turn merger's wait |
| think | say − final | the rules and Claude |
| voice | first audio − say | text to speech of the first clause |
| **total** | first audio − stopped | **what the 800 ms target is about** |

The JSON also keeps `stt` (stopped to the last `final`), `hold` (the last `final` to the
hand-over, the merger's wait) and `playable` (stopped to the first clause's `audio_end`: a
browser decodes a whole clause before playing it, so this is when sound can really start).

It also compares what the server heard with what the clip says (`words heard right`), so a
faster setting that mangles the transcript shows up.

## The script: `lines.json`

Per language, a few calls that follow call.js's booking flow (problem, car, area, then the
price and the time, then yes). Each line names the step it answers and its kind:

- `rules`: the built-in rules understand it alone ("Creta", "Koramangala", "yes", "my brakes are squeaking").
- `model`: it needs Claude ("the car pulls to one side when I let go of the steering wheel").

The script follows the replies: after each one it says the line for the step the agent asked
about (the step is in the reply's `promptId`, `v1.<step>`). When Claude asks a follow-up
question about the problem, the call's `followUps` answer it, in order. If the agent goes
anywhere the script has no line for (a handover, say), the call hangs up and the result says
where (`offScript`).

Note: with `CARFIX_FAST_RULES` off, call.js sends every description of the problem to Claude,
so a `rules` problem line ("my brakes are squeaking") still waits for Claude. That is the
point of tagging it: it shows what the switch changes.

To add a language, add a block under `languages` with its lines; its clips are made on the
next run. Only the scripted lines are ever spoken, so the results are safe to share.

## The clips: `clips/<lang>/<id>.wav`

One WAV file per line. A missing clip is made once with Sarvam text to speech (the language's
own voice from `server/speech.js`, asked for 16 kHz WAV) and kept, so later runs spend nothing on
clips. A block can set `"voice": {"model": "…", "speaker": "…"}` to use another Sarvam voice.

**To use your own recording** of a line, save it over the clip with the same name. Any WAV
works (any rate, mono or stereo; it is converted to 16 kHz mono). From a phone or QuickTime
recording on a Mac:

```sh
afconvert -f WAVE -d LEI16@16000 -c 1 "My recording.m4a" bench/clips/en/brakes-squeak.wav
```

Say exactly the line's text; keep a little silence before and after. Where the speech stops is
found from the loudness (frames above about −40 dBFS), so a noisy recording makes
"stopped" late and the numbers look better than they are.

## Results: `results/<label>-<time>.json`

Not committed (`.gitignore`). Each file has the summary tables, every turn with its moments
and stages, what was heard, the reply's `promptId` and lane, the server's `GET /api/config`,
`GET /api/voice/timing` when the passcode is known and the route exists, and the speed
switches in the environment.

## What it cannot see

- Sound leaving a real speaker, or reaching a real microphone: the client clock stops at the
  first audio chunk arriving. Browser decoding and output buffering add roughly another 50 to
  150 ms; `playable` shows how much waiting for the whole first clause adds.
- A phone network: run with `--url` against the deployed link to include the internet, but
  not a mobile radio.
- Which turns actually asked Claude: the client only sees the reply. The tag says what the
  line needs; `/api/voice/timing` (with `--pass`) has the server's own view.
- Real voices: text-to-speech clips are clean and evenly paced. Record your own for a truer
  endpoint stage.
