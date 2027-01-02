# Voice, spoken replies and full-duplex chat

`await window.tendril.loadVoice()` (the lazy runtime voice module, equivalent to `@tendriller/runtime/voice`) keeps the headless kernel tiny and never acquires a microphone or downloads any speech or wake-word model on page load. All callers in a tab share a verified **Telegram TinyASR v10** WASM worker pool by default (pure Rust SIMD128 with built-in Silero VAD, neural end-of-turn detection, punctuation, context biasing, and 75 configurable languages), with **Cactus Whistle v4** (18.2 MB, 7 EU languages) selectable as a lightweight option, and **LiveKit WakeWord 2** (`v2.2.0` streaming ONNX) for low-CPU on-device wake-word detection. Microphone capture streams 16 kHz mono PCM directly via `AudioWorklet` (with `MediaRecorder` as automatic fallback so mobile Firefox/Safari codec quirks never break transcription):

1. **`bindDictation(runtime, target, options)`** — drop-in on-device dictation for any `<textarea>`, `<input>`, or callback. Wires tap-to-toggle + press-and-hold on an optional button (`data-state`, `aria-pressed`, `--level`) and dispatches standard `input` events.
2. **`transcribeAudio(runtime, audio, options)`** — one-shot on-device transcription of a `Blob`, `File`, `ArrayBuffer`, `AudioBuffer`, or `Float32Array` (auto-chunks recordings longer than 28 seconds, never requests microphone access). Also exports `decodeAudioToPcm16k` and `classifyCaptureError`.
3. **`window.tendril.chat`** — the page's one conversation (people and agents on
   the agent pipe), with **streaming replies enabled by default** (`agent/stream`
   and SSE-streaming `@cloud` / Cloud Agents), 1-tap or press-and-hold mic, live
   audio level, immediate voice send or draft review, **streaming neural/browser
   TTS output** (speaking progressively from the first clause via PhononTTS's
   80 ms PCM stream), **speech-interruptible barge-in** (two-stage soft-duck +
   echo-guarded interruption that also cancels active streams via
   `agent/interrupt`), a hands-free loop with talk-back and wake word, context
   chips (e.g. *"About: CPU card"*) and photo attachments. It opens from the
   page dock, or embeds in your layout with `tendril.chat.mount`.
4. **`mountVoiceControls(runtime, options)`** — standalone voice dock or inline
   panel with tap-to-talk, wake word, direct-send toggle, and spoken TTS controls.
   Also accessible on every hosted page via **Page options → Set up voice input**.
5. **`createVoice(runtime, options)`** — low-level voice input, output, wake-word
   and audio-level adapter for custom UIs.

## Quick start from normal page code

```js
const { bindDictation, transcribeAudio } = await window.tendril.loadVoice();

// 1. Bind a button + textarea for on-device dictation (shares the tab's WASM worker):
const mic = bindDictation(window.tendril, document.querySelector('#notes'), {
  button: document.querySelector('#dictate-btn'),
  mode: 'append', // 'append' | 'replace'
  onStatus: st => { statusEl.textContent = st.message ?? ''; },
});

// 2. Transcribe an uploaded audio clip or pre-recorded PCM buffer without a microphone:
const { text, durationMs } = await transcribeAudio(window.tendril, file, { language: 'en-US' });
```

## Consent modes (no per-utterance popups)

Choose the `consentMode` that fits the application:

| `consentMode` | Behavior | Best for |
| --- | --- | --- |
| **`"auto"`** | Grants immediately with no extra Tendriller modal—the browser's own native microphone permission prompt is the consent. `autoOutput` activates spoken replies right away on the first user gesture. | Voice-first apps and the page chat (its default) where voice access is expected immediately |
| **`"session"`** | Asks once per purpose/engine per visible session and reuses that approval across utterances until **Stop sensors**, `revokeConsent()`, or page unload. | Standalone `mountVoiceControls` (default) and optional dictation panels |
| **`"prompt"`** | Calls `consent(request)` before every start. | High-scrutiny flows that require explicit confirmation per recording |

## Use the page chat

Declare the conversation in your definition with `agentPipe()` from
`@tendriller/kit/helpers/agent-pipe`; the runtime chat reads and writes it. Then
configure only what your page adds:

```js
// Embed the chat in your own layout (or leave it in the page dock):
const chat = window.tendril.chat.mount(document.querySelector('#assistant'), { title: 'Page Assistants' });

// Hand a dashboard card's context to the next voice or text message:
window.tendril.chat.configure({ context: { label: 'Server CPU (92%)', data: latestCpu } });
window.tendril.chat.open();
```

The context shows as an *About: …* chip, travels once in that message's `data`
(`{ context: { label, data } }`, 16 KiB at most) and then clears; the person can
remove it first. Voice settings (send immediately or review, spoken replies,
neural voice, wake phrase) live in the chat's own settings and persist per page.

## Standalone controls and keyboard access

The active microphone indicator includes text, a live audio level indicator, and
a polite screen-reader status. **Stop microphone** and **Stop speaking** remain
reachable while collapsed. Escape cancels a consent review or stops active voice
input. Typed input is always preserved if voice fails.

## Add controls to an authored experience

Use the optional module when an application needs a voice dock or an inline
section. Supplying a container places the controls there; otherwise they appear
as a dock above Page options. Mounting and disposing are explicit.

```js
const { mountVoiceControls } = await runtime.loadVoice();
const controls = mountVoiceControls(runtime, {
  container: document.querySelector('#voice-input'),
  phrase: 'Listen computer',
  language: 'en-US',
  transcript(text) {
    // The person already reviewed this text and pressed Use text.
    // Keep the application's existing review/submission flow.
    document.querySelector('#message').value = text;
    document.querySelector('#message').focus();
  },
});

// When this authored view is removed:
// controls.dispose();
```

The equivalent package import is `@tendriller/runtime/voice`. Omit `transcript`
for the generic review-and-copy behavior. Do not mount a second copy merely to
replace the hosted Page options entry: that entry already offers the feature.
The standard control always selects the pinned on-device model. Alternative
browser recognition modes require an authored experience and their own accurate
consent presentation.

## Public adapter and consent

For a custom presentation, `createVoice(runtime, options)` supplies the lower-level
lifecycle. Construction starts no microphone, playback, or model download. Supply
`consent`, `transcript`, and `status` callbacks. The custom page owns its visible
microphone indicator, stop action, transcript review, and typed fallback.

The consent callback receives a frozen snapshot with `purpose`, `engine`, and
`description`, plus the relevant `phrase`, `language`, `downloadBytes`, and
`maxSessionMs`. It must return `true` only for the person's explicit decision to
perform that exact action. A stored preference or a remote request is not such a
decision. Input settings are captured before awaiting consent, so changing the
caller's settings object during a pending decision cannot switch engines or
phrases. Stopping, changing language, or disposing invalidates pending starts.

For example, after implementing the local review/consent callback, an authored
Start handler can request the pinned model:

```js
await voice.startWake({ phrase: 'Listen computer', mode: 'model' });
```

Safari/iOS audio activation may need to happen synchronously in the final Start
gesture. The shared controls arrange their review before that gesture and consume
one synchronous consent decision. Custom presentations should preserve that same
ordering; an asynchronous consent dialog that discards user activation may need a
fresh Start action. The adapter never substitutes a cloud recognizer to work
around missing local support.

| Operation or property | Behavior |
| --- | --- |
| `prepareCapture()` | Requests transcription consent and prepares verified local resources, with no microphone request. |
| `startCapture()` / `finishCapture()` | Requests fresh recording consent, records at most 120 seconds with the default on-device engine (30 seconds with Whistle), and delivers the local transcription to the page callback. |
| `cancelCapture()` | Cancels preparation, recording, decoding, or a pending transcription result. |
| `startWake({ phrase, mode })` | Requests fresh consent and starts the explicitly selected foreground phrase detector. |
| `stopWake()` | Stops wake input without changing an unrelated tap-to-talk recording. |
| `localAvailability()` / `installLocalLanguage()` | Checks browser language-pack support or explicitly requests its installation; neither starts a microphone. |
| `language(tag)` | Stops current activity and saves a validated language choice. |
| `microphoneActive` | Reports actual microphone use separately from preparation or permission waiting. |
| `wakeStatus` / `captureStatus` | Exposes current state and an actionable explanation. |
| `settings` | Returns a copy of saved language, phrase, and engine choices; these never imply permission to listen. |
| `enableOutput('browser' \| 'neural')` | Requests output consent and enables output for this adapter session; neural preparation is explicit. |
| `speak(text)` | Stops input before queuing the page's explicitly selected output, preventing delayed recognition of its own reply. |
| `mute()` | Disables this adapter's output and stops current speech. |
| `stop()` | Stops output, capture, wake recognition, and pending starts. |
| `dispose()` | Stops and releases workers, audio resources, subscriptions, and page listeners; repeated disposal is safe. |

`listening`, `speaking`, `muted`, and `outputStatus` are also observable.
`options.status` includes the activity kind, state, explanation, and microphone
state where applicable. A custom page should not derive microphone activity from
`listening`: a session can be preparing or waiting without holding an active
track. A browser recognizer being aborted can still report an active microphone
until its native `end` event confirms shutdown.

## Recognition engines and pinned assets

### ASR engines (default: Telegram TinyASR v10; lightweight option: Cactus Whistle v4)

- **`tinyasr` (default, `engine: "auto"` or `"tinyasr"`):** Telegram TinyASR v10 (`Apache-2.0` + MIT Silero VAD). Runs single-threaded pure Rust WASM (`tinyasr.wasm` 886 KB / `tinyasr-relaxed.wasm` 881 KB — no `SharedArrayBuffer`/COOP+COEP required) with built-in Silero VAD (`silero_vad.onnx.gz`, 1.9 MB), live streaming partials + full-context second-pass punctuation/capitalization, neural end-of-turn (`eou_head`), and context biasing (`tinyasr_session_set_context`). Supports **75 languages across 37 pinned language packs** (`~30–39 MB` each; `en-es-it-pt.tzf.gz` 32.2 MB is mirrored in host R2 by default). Pages can configure which packs/languages they expose via `voiceConfig` (`tendril.json` `"voice"`, `window.tendril.chat.configure({ voice })`, `createVoice`, `dictate`, `transcribeAudio`), and self-hosters can mirror extra packs into R2 with `node scripts/install-runtime-resources.ts <bucket> --tinyasr-packs fr-de,ja`.
- **`whistle` (lightweight option):** Pinned Cactus Whistle v4 (`18,224,260` bytes total across `cactus.js`, `cactus.wasm`, and `whistle.cact`), covering 7 EU languages (`en, de, fr, es, it, nl, pl`).
- **`browser-local`:** Browser on-device `SpeechRecognition` (`processLocally: true`, zero download where supported).

### Wake-word modes

| Wake mode | Processing and consent |
| --- | --- |
| **`wakeword`** | **LiveKit WakeWord 2** (`v2.2.0`, Apache-2.0) dedicated streaming ONNX keyword spotting (`80 ms` frames @ 16 kHz, ~1 ms CPU/frame on 1 thread) via SHA-256-verified ONNX Runtime Web WASM (`14.9 MB` runtime + `7.4 MB` per phrase model). Built-in menu includes **Hey Jarvis** and **Hey LiveKit**, plus custom-trained page models (see [Training custom wake words](WAKEWORD_TRAINING.md)). ASR runs only after the wake phrase triggers, using TinyASR's built-in Silero VAD & end-of-turn detector to capture the command. Ambient audio is never uploaded. |
| **`model`** | Custom typed-phrase spotting through local ASR (TinyASR by default, or Whistle), with AudioWorklet sound-activity gating and whole-phrase matching. Ambient audio is never uploaded. |
| **`local`** | The browser's on-device `SpeechRecognition`, requiring an installed language pack and verified `processLocally` activation. The browser owns its model/version. Unsupported or missing local recognition fails without a cloud fallback. |
| **`browser`** | Explicit selection of the browser recognition provider, including prefixed browser APIs where available. It may send **all microphone audio, including ambient speech**, to that provider. Its separate consent description says so. |

The pinned path implements phrase spotting through local speech recognition. It
is not a dedicated low-power acoustic wake-word model. Sound activity triggers one
bounded inference at a time; silence and brief clicks do not continuously invoke
the model. The worklet discards incoming audio while inference is busy instead of
accumulating an unbounded queue. After a phrase alone, wait for **Speak your
command** before continuing. A phrase followed by a command in the same utterance
also works. Only the command is delivered. An unrelated speech result remains
inside the worker and is discarded; it is not returned as a page transcript.

The immutable registry is [`runtime/resources.ts`](../runtime/resources.ts):

| Asset | Exact download bytes |
| --- | ---: |
| Cactus JavaScript engine | 63,150 |
| Cactus WebAssembly engine | 1,241,703 |
| Whistle model | 16,919,407 |
| **Complete speech download** | **18,224,260** |

The consent screen rounds those sizes to **16.9 MB** for the model and **18.2 MB**
for the complete download, and also shows the exact total. These are download
sizes, not peak runtime memory. Executable JavaScript, WebAssembly, and model
weights each have their own pinned SHA-256 digest and size. The worker verifies
all three before executing the engine or loading the model. Runtime resource
metadata must match the built-in pins; it cannot silently select different model
bytes after consent. Exact revisions and digests are listed in the
[qualification record](WAKE_WORD_QUALIFICATION.md#immutable-assets).

Tap-to-talk uses the same pinned model. It decodes the bounded recording with
`OfflineAudioContext`, without needing autoplay permission, and transcribes on
the device. Finishing stops tracks immediately; it does not wait for a delayed
`MediaRecorder` result. Cancelling active inference terminates the worker and
suppresses late callbacks. Download, permission, recording, and worker failures
remain visible and leave typed input usable.

The model supports English, German, French, Spanish, Italian, Dutch, and Polish.
The standard control starts with the device or saved language, retains regional
language tags, and makes the selection visible. Unsupported languages need a
deliberate change or typed input; they do not silently become English. The default English phrase is **Listen computer**. Choose a
distinctive phrase of at least two words in the selected language. Matching uses
whole words, preserves punctuation in the following command, and compares
normalized Unicode text. Actual recognition quality still needs device and
speaker evidence.

## Foreground, power, and work bounds

| Boundary | Implemented limit |
| --- | --- |
| Wake session | At most 5 minutes; another local start is required afterward |
| Captured wake utterance | At most 8 seconds of mono 16 kHz PCM |
| Command window after phrase alone | 8 seconds; already admitted inference can finish within its watchdog |
| Concurrent model work | One inference; no queued ambient windows |
| Single model inference | At most 10 seconds before the external watchdog stops the worker and microphone |
| Inference work per fixed minute | At most 15 inferences and a 20-second inference wall-time budget |
| Total audio admitted to model per session | At most 120 seconds |
| Tap-to-talk utterance | At most 30 seconds |
| Pending microphone permission | A bounded visible wait; any later grant is stopped after cancellation |

Inference wall time is a conservative device-work budget, not a measurement of
hardware CPU use. Fixed audio buffers, backpressure, total audio limits, worker
termination, and hard session deadlines bound work on slow or noisy devices.
The [local detector](../runtime/src/voice/local-wake.ts) and
[microphone policy](../runtime/src/voice/microphone.ts) are the executable policy.

A same-origin Web Lock coordinates the adapter's wake and tap-to-talk modes across
open tabs. A second tab receives an explanation instead of stealing ownership.
Listening for an interruption during playback holds the same lock.
Browsers without Web Locks fail closed for voice acquisition. This coordinates
participating Tendriller tabs on one origin; it does not claim to control another
origin or another application's microphone. After Stop, an unresolved native
permission request retains the lease until any late stream arrives and is
closed. An aborted browser recognizer retains ownership until native shutdown
is confirmed. The page never opens a replacement microphone in that interval.

Wake listening is refused or stopped when an exposed battery status is at or
below 20% while discharging, or when exposed Data Saver is enabled. Deliberate
tap-to-talk remains available. Browsers such as Safari may not expose those
signals; the page cannot claim to detect every operating-system power mode.
Foreground, time, and work bounds still apply when optional status APIs are
absent. Permission revocation, ended/muted tracks, interrupted audio processing,
page hiding/freezing, navigation, and **Stop sensors** all stop input. Returning
to the page never automatically rearms it.

The adapter stops recognition before playing its own speech, discards stale
results, and clears the command window. It cannot promise that unrelated sound
from another device will never contain the chosen phrase. Reviewed text prevents
an accidental acoustic match in the shared control from becoming an application
command.

**Wake word requires a visible, running page with microphone permission. It does
not work when all tabs are closed. A service worker cannot maintain an always-on
microphone.** The existing [opt-in hosted Web Push path](BROWSER_API.md#web-push-notifications)
uses no microphone and can display notifications when the page is closed;
browser permission, subscription rights and host VAPID configuration are separate
requirements. Server agent event delivery, including `A/wake` and wake
budgets, is also separate from spoken phrase detection.

## Output, streaming speech, and speech-interruptible barge-in

Browser synthesis is the zero-download output choice. Two optional on-device
English voices share the same 24 kHz streaming Web Audio playback and barge-in
pipeline:

- **Fast voice (`"fast"` — Atlas TTS, Apache-2.0):** compiled to freestanding
  WASM SIMD128 (`tts/atlas-tts.wasm`, ~286 KB gzipped) with SHA-256-pinned
  model and text-frontend assets (`atlas-weights.bin` + `atlas-front.bin`, ~9.5 MB
  total uncompressed / ~4.8 MB compressed). Runs on a single CPU thread with no
  WebGPU or SharedArrayBuffer requirement (~10 ms first audio, ideal for thin
  clients and mobile devices).
- **Neural voice (`"neural"` — Phonon 31m):** pinned `phonon-tts` code and the
  explicitly selected Phonon 31m model revision
  (`hf://gradium/phonon-31m-en@...`). Its first use is about 65 MB, disclosed
  separately.

Other languages or unavailable on-device output fall back to browser synthesis.
Partially played replies are not repeated in a fallback voice. Output remains
muted on each new visit; another tab cannot unmute this adapter or change its
active engine.

**Streaming replies → streaming speech:** Incoming chat streams (`agent/stream`
and SSE-streaming `@cloud` / Cloud Agents) feed directly into
`voice.beginSpeechStream()` through an incremental speech chunker
(`SpeechTextChunker`) that cleans Markdown, summarizes fenced code blocks, and
flushes the first clause early for low time-to-first-audio while scheduling
subsequent PhononTTS 80 ms PCM segments gaplessly on a single Web Audio timeline
(with bounded ~1.1 s lookahead for fast interruption). When the durable
`agentMessage` commits, already-streamed speech is deduplicated automatically.

**Sensible speech barge-in (`bargeIn: "auto"` in page chat):** During active
consented voice sessions (after the user has used voice input or wake mode),
speaking naturally over a reply interrupts it cleanly without false triggers:

1. **Two-stage soft duck → confirm:** Sustained voiceband speech (~100 ms above
   adaptive noise floor and live TTS echo margin on the AEC mic stream) softly
   ducks output gain (`1.0 → 0.22`) while buffering a 480 ms pre-roll ring.
   Brief coughs, keyboard clicks, or speaker bleed recover back to full volume
   without interrupting.
2. **Hard interrupt & pre-roll capture:** Confirmed user speech (~320 ms
   sustained voice) or a LiveKit WakeWord 2 detection fades output out cleanly
   (18 ms ramp), aborts any in-flight streaming relay SSE request, broadcasts an
   ephemeral `agent/interrupt` signal so the agents answering this person halt
   generation (a reply to somebody else in the room is only silenced here), and
   hands the 480 ms pre-roll directly into TinyASR capture so the first syllable
   is never clipped.
3. **Self-echo & stop-only guards:** Transcripts that match the assistant's
   recent spoken window are ignored, and pure stop phrases (*"stop"*, *"wait"*,
   *"hold on"*, *"never mind"*, *"be quiet"*) silence output without sending a
   spurious prompt to the agent. Users can toggle **Interrupt with speech** in
   chat voice settings.

Runtime and worker code retain their publication identity. The hosted runtime
saves only its required startup files eagerly. Voice code and optional speech
resources are requested on deliberate use; mounting controls does not prefetch the
model. Cached resources are still checked against their declared identity. The
optional neural output model cache is a separate dependency. Saving page code
for offline use alone does not establish that optional speech resources or a
browser language pack are present.

## Verification and evidence

`npm run test:runtime-unit` exercises cancellation interleavings, cross-tab
ownership, permission/power policy, phrase matching, sound-activity segmentation,
worker input bounds, individual asset verification, strict local recognition,
output exclusion, and late-result suppression. The adapter integration tests use
real runtime classes with controlled browser devices and workers; they do not
measure acoustic recognition quality.

`npm run test:e2e:voice-controls` runs the shared controls in Chromium, Firefox,
WebKit, and a mobile WebKit viewport. The presentation tests use deterministic
voice results while exercising actual trusted input, focus, labels, responsive
layout, consent, draft review, and stop controls. A separate pipeline test runs
the actual browser AudioWorklet with generated media and deterministic inference.
Neither a mobile viewport nor a generated MediaStream is a physical phone or
microphone test.

`npm run test:e2e:speech-real` separately exercises the actual pinned model in a
browser. After `npm run build`, `node scripts/qualify-speech-node.ts` can verify
and run the same worker/WASM/model against the pinned speech fixture in a Node
VM, including a matching phrase, a nonmatching phrase, silence, and sound-gated
audio. That alternative records hashes, runtime identity, timings, and transcript
results; it does not qualify browser permissions, AudioWorklet execution, Safari,
or physical-device recognition. A few recorded or synthetic fixtures are smoke
tests, not an accuracy corpus across speakers, accents, languages, or noise.

Use the [qualification matrix and physical-device procedure](WAKE_WORD_QUALIFICATION.md)
for release evidence. Record the exact source/runtime, browser, operating system,
hardware, and checks actually run. Keep untested Safari/iOS, Android, real
microphone, interruption, power, and screen-reader cases explicitly pending.
