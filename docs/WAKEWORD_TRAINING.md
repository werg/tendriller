# Training Custom Wake Words (LiveKit WakeWord 2)

Tendriller's in-page wake-word detector runs **LiveKit WakeWord 2** (`v2.2.0`, Apache-2.0) streaming ONNX models locally in the browser via SHA-256-verified ONNX Runtime Web WASM.

Out of the box, every page ships a wake-phrase menu with the official LiveKit WakeWord 2 models:
- **Hey Jarvis** (`hey_jarvis.onnx`, 7.4 MB)
- **Hey LiveKit** (`hey_livekit.onnx`, 7.4 MB)
- **Custom phrase (on-device ASR)** — matches any typed 2+ word phrase via Telegram TinyASR (default) or Cactus Whistle v4.

You can also train custom streaming `.onnx` models for your own phrases (such as **"Hey Tendril"**, **"Hey Computer"**, or an app-specific brand/character name) with zero manual audio recording.

## 1. Train a custom phrase model

### Option A: Local GPU or Apple Silicon Mac

Install [`uv`](https://docs.astral.sh/uv/) and export LiveKit Cloud credentials (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`) for synthetic training speech generation, then run:

```sh
node scripts/train-wakeword.ts \
  --phrase "Hey Tendril" \
  --pronounce "tendril=T EH1 N D R AH0 L" \
  --hard-negative "hey central" \
  --hard-negative "hey candle" \
  --hard-negative "hey tender"
```

Preview the exact commands without executing them:

```sh
node scripts/train-wakeword.ts --phrase "Hey Tendril" --dry-run
```

Training takes roughly 11 minutes on an RTX GPU (~6 min TTS generation, ~5 min encoder adaptation & calibration to ~0.5 false alarms/hour at threshold `0.5`).

### Option B: Google Colab (no local GPU needed)

Open LiveKit's official training notebook, train your phrase (`standard` `.onnx` tier), and download the resulting `<phrase>.onnx` file:

- https://colab.research.google.com/github/livekit/livekit-wakeword/blob/main/notebooks/train_wake_word.ipynb

> **Important:** Export the **Standard ONNX (`*.onnx`)** model (LiveKit WakeWord v2 streaming format with `chunk: [1, 1280]` and `score` outputs). Micro `.tflite` models are for ESP32 microcontrollers, and legacy v1 openWakeWord models are rejected by the browser worker.

## 2. Verify & hash the trained model

Run `--inspect` on your `.onnx` file to compute its pinned SHA-256 digest, byte size, and ready-to-paste Tendriller configuration:

```sh
node scripts/train-wakeword.ts --inspect ./hey_tendril.onnx --phrase "Hey Tendril"
```

## 3. Add your model to a page (or globally to Tendriller)

### Per-page custom wake word (agent-configurable)

Copy `hey_tendril.onnx` into your page's `assets/` folder (so it is published same-origin alongside your page) and configure `window.tendril.chat.configure({ voice })` (or `createVoice` / `mountVoiceControls`):

```js
window.tendril.chat.configure({
  voice: {
    asr: 'tinyasr', // default; or 'whistle' for lightweight 18.2 MB
    tinyasrPacks: ['en-es-it-pt', 'fr-de'], // choose packs for your page's audience
    context: { title: 'Workshop Console', terms: ['@build-pilot', 'Chronolog'] },
    wake: {
      defaultModel: 'hey_tendril',
      customModels: [
        {
          id: 'hey_tendril',
          label: 'Hey Tendril',
          phrase: 'Hey Tendril',
          url: './assets/hey_tendril.onnx',
          sha256: '<64-hex-sha256-from-inspect>',
          size: 7406178,
          threshold: 0.5,
          debounceSec: 2.0,
        },
      ],
    },
  },
});
```

### Built-in platform wake word (available on all pages)

To ship a custom trained phrase as a built-in menu choice across all pages:
1. Upload the `.onnx` file to an immutable HTTPS release URL.
2. Add it to `WAKEWORD_MODEL_CATALOG` and `RUNTIME_RESOURCES` in [`runtime/resources.ts`](../runtime/resources.ts) using the output from `--inspect`.
3. Add it to `BUILTIN_WAKE_MODELS` in [`runtime/src/utility/chat-modal.ts`](../runtime/src/utility/chat-modal.ts).
4. Run `npm run build` and `node scripts/install-runtime-resources.ts <r2-bucket> --remote`.
