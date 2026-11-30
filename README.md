# Voice Gym 🎙️

[![Made with pollinations.ai](https://raw.githubusercontent.com/pollinations/pollinations/main/packages/ui/src/brand/badge-made-with.svg)](https://pollinations.ai/?ref=badge)

**Practise speaking or singing out loud and get feedback on exactly what to fix.**
Live app: **https://danieljbinns.github.io/voice-gym/**

Built for Pollinations quest [#20022](https://github.com/pollinations/pollinations/issues/20022): practise speaking or singing with feedback, frontend-only, with users paying from their own Pollen through [Pollinations Pay](https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_POLLEN.md).

![Voice Gym: sing mode scoring each note in cents](screenshot.png)

## Three ways to practise

| Mode | What you do | What you get back |
|---|---|---|
| 🗣️ **Speak** | Read a drill (tongue twisters, presentation openers, interview answers, café phrases in 7 languages) or answer a prompt freely. Ask the coach for a fresh drill on any topic. | Every word marked *said / swapped / missed / extra / filler*, words per minute, pauses, filler count, intonation range, plus a coach who says what to fix and reads it aloud. Tap any word to hear **your** take of it, then the coach's. |
| 🎵 **Sing** | Sing along with a melody (scale, arpeggio, Twinkle, Ode to Joy, Happy Birthday, Amazing Grace, or a warm-up the coach composes). "Find my range" transposes everything to your voice. | A live piano roll with your pitch trace, every note scored in cents (in tune / close / off-key / not sung), drift (flat or sharp), wobble and entry timing, and coaching on the exact notes that slipped. **Free sing** detects your notes and key and flags anything outside it. |
| 🎧 **Talk live** | Role-play with a realtime **voice agent** (café, job interview, party small talk, doctor, investor pitch, or your own scenario) in any of 7 languages and 3 levels. | The agent answers in real time and recasts your mistakes naturally. When you end, your side is transcribed and reviewed: corrections ("you said → better"), phrases to steal and what to try next. |

## Pollinations models used

| Purpose | Model | Endpoint |
|---|---|---|
| Transcription with **word timestamps** | `openai/whisper-large-v3` | `POST /v1/audio/transcriptions` (`verbose_json`) |
| Coach voice | `openai/tts-1` | `POST /v1/audio/speech` |
| Coach feedback, new drills, new warm-ups | `openai/gpt-5.4-nano` (falls back to `gpt-5-nano`, `deepseek-v4.1-flash`) | `POST /v1/chat/completions` |
| Live role-play voice agent | `openai/gpt-realtime-2.1-mini` / `openai/gpt-realtime-2.1` | `wss://gen.pollinations.ai/v1/realtime` |

Pitch tracking runs **on your device** (a YIN pitch detector, 40 frames a second), so sing-along scoring is free; only the coach's written and spoken advice uses Pollen.

## Pay with your own Pollen

Press **Connect** in the top right. Pollinations asks you to approve a budget (5 Pollen pre-filled, 7-day key) for text, audio and realtime models. The key lives only in this browser tab (`sessionStorage`) and goes straight to `gen.pollinations.ai`. There is no backend. A typical spoken take costs a fraction of a cent.

## Run locally

It is three static files: `index.html`, `style.css`, `script.js`.

```bash
python3 -m http.server 8000   # then open http://localhost:8000 (the mic needs http://localhost or https)
```

The pure scoring code (pitch detection, cents scoring, key estimation, word alignment, speech metrics) is exported from `script.js` for Node, so you can unit-test it with `node -e "require('./script.js')"`.

## Privacy

Audio is sent only to Pollinations for transcription when you ask for feedback. Voice Gym stores nothing and has no analytics. Preferences (language, voice, range) stay in `localStorage`.

---

Built with [pollinations.ai](https://pollinations.ai/?ref=badge). MIT licence.
