import test from "node:test";
import assert from "node:assert/strict";
import { build } from "../../scripts/lib/esbuild.mjs";
import { fake } from '../../scripts/test/helpers/fake.mjs';

/** The handlers the code under test sets on these fakes. @typedef {{ onstart?: () => void, onend?: () => void, onresult?: (event: object) => void, onerror?: (event: object) => void }} Handlers */

const compiled = await build({ entryPoints: [new URL("../src/voice/wakeword.ts", import.meta.url).pathname],
  bundle: true, format: "esm", platform: "node", write: false });
const { WakeWordCapture, matchWakePhrase } = await import(
  "data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"));

/** A recognizer fake with only the members its test reaches. @returns {NonNullable<Window['SpeechRecognition']>} */
const recognition = (/** @type {object} */ constructor) => /** @type {NonNullable<Window['SpeechRecognition']>} */ (constructor);

function env({ local = true } = {}) {
  const instances = [];
  let visibility = "visible";
  let outputSpeaking = false;
  Object.assign(globalThis, { window: new EventTarget() });
  window.setTimeout = setTimeout;
  window.clearTimeout = clearTimeout;
  globalThis.document = fake(new EventTarget());
  Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });
  class FakeRecognition {
    processLocally = false;
    continuous = false;
    interimResults = true;
    results = [];
    constructor() { instances.push(this); }
    start() { this.started = true; /** @type {Handlers} */ (this).onstart?.(); }
    abort() { this.aborted = true; /** @type {Handlers} */ (this).onend?.(); }
    heard(transcript) {
      const resultIndex = this.results.length;
      this.results.push({ isFinal: true, 0: { transcript } });
      /** @type {Handlers} */ (this).onresult?.({ resultIndex, results: this.results });
    }
    error(error) { /** @type {Handlers} */ (this).onerror?.({ error }); /** @type {Handlers} */ (this).onend?.(); }
  }
  // Simulate a browser without support for on-device recognition.
  class BrowserOnly extends FakeRecognition {
    constructor() { super(); delete this.processLocally; }
  }
  const factory = Object.assign(local ? FakeRecognition : BrowserOnly, { available: async () => "downloadable", install: async () => true });
  window.SpeechRecognition = recognition(factory);
  const states = [], wakes = [], commands = [];
  const capture = new WakeWordCapture({
    onState: (state, detail) => states.push({ state, detail }),
    onWake: () => wakes.push("wake"),
    onCommand: text => commands.push(text),
    isOutputSpeaking: () => outputSpeaking,
  });
  return { capture, instances, states, wakes, commands, setOutputSpeaking: value => { outputSpeaking = value; }, setVisibility: state => { visibility = state; document.dispatchEvent(new Event("visibilitychange")); } };
}

test("whole-word phrase detection preserves the following command", () => {
  assert.deepEqual(matchWakePhrase("Hey Kitchen, set a timer for 10 minutes.", "hey kitchen"), { command: "set a timer for 10 minutes." });
  assert.equal(matchWakePhrase("hey kitchens set a timer", "hey kitchen"), null);
  assert.equal(matchWakePhrase("hey", "hey kitchen"), null);
  assert.deepEqual(matchWakePhrase("bonjour café ! allume les lumières", "Bonjour Café"), { command: "allume les lumières" });
  assert.deepEqual(matchWakePhrase("Bonjour cafe\u0301, allume les lumières", "bonjour café"), { command: "allume les lumières" });
});

test("local recognition is strict, opt-in, and commands follow normal callbacks", () => {
  const { capture, instances, states, wakes, commands } = env();
  assert.equal(capture.running, false);
  assert.equal(capture.start({ phrase: "Hey Kitchen", lang: "en-US", mode: "local" }), true);
  const rec = instances.at(-1);
  assert.equal(rec.processLocally, true);
  assert.equal(rec.interimResults, false);
  rec.heard("I was talking about the kitchen");
  assert.equal(wakes.length, 0);
  rec.heard("Hey kitchen");
  assert.equal(wakes.length, 1);
  assert.equal(states.at(-1).state, "command");
  rec.heard("Turn on the lights.");
  assert.deepEqual(commands, ["Turn on the lights."]);
  capture.stop();
  assert.equal(rec.aborted, true);
  assert.equal(capture.running, false);
  rec.heard("hey kitchen reopen");
  assert.equal(commands.length, 1);
});

test("a phrase and its command in one final result send only once", () => {
  const { capture, instances, wakes, commands } = env();
  capture.start({ phrase: "Hey Tendril", lang: "de-DE", mode: "browser" });
  const rec = instances.at(-1);
  assert.equal(rec.processLocally, false);
  rec.heard("Hey Tendril, remember the milk");
  assert.deepEqual(commands, ["remember the milk"]);
  rec.onresult?.({ resultIndex: 0, results: rec.results }); // duplicate final index
  assert.deepEqual(commands, ["remember the milk"]);
  assert.equal(wakes.length, 1);
  capture.stop();
});

test("spoken agent replies cannot trigger wake commands", () => {
  const { capture, instances, wakes, commands, setOutputSpeaking } = env();
  capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" });
  const rec = instances.at(-1);
  setOutputSpeaking(true);
  rec.heard("Hey Tendril, change the dashboard");
  assert.deepEqual(wakes, []);
  assert.deepEqual(commands, []);
  setOutputSpeaking(false);
  rec.heard("Hey Tendril, change the dashboard");
  assert.deepEqual(commands, []); // Late output cannot become a command after playback.
  assert.equal(capture.running, false);
  capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" });
  instances.at(-1).heard("Hey Tendril, change the dashboard");
  assert.deepEqual(commands, ["change the dashboard"]);
  capture.stop();
});

test("no silent cloud fallback and denied permission are terminal", () => {
  const { capture, states, instances } = env({ local: false });
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "local" }), false);
  assert.match(states.at(-1).detail, /not supported/i);
  assert.equal(capture.running, false);
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" }), true);
  instances.at(-1).error("not-allowed");
  assert.equal(capture.running, false);
  assert.match(states.at(-1).detail, /permission was denied/i);
});

test("backgrounding always stops recognition and never auto-rearms", () => {
  const { capture, instances, states, setVisibility } = env();
  capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" });
  setVisibility("hidden");
  assert.equal(capture.running, false);
  assert.equal(instances.at(-1).aborted, true);
  assert.equal(states.at(-1).state, "paused");
  setVisibility("visible");
  assert.equal(capture.running, false);
});

test("browser language pack availability can be checked and explicitly installed", async () => {
  env();
  assert.equal(await WakeWordCapture.localAvailability("en-US"), "downloadable");
  assert.equal(await WakeWordCapture.installLocal("en-US"), true);
});

test("recognizer construction failure leaves the microphone off", () => {
  const { capture, states } = env();
  window.SpeechRecognition = recognition(class { constructor() { throw new Error("browser unavailable"); } });
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" }), false);
  assert.equal(capture.running, false);
  assert.equal(states.at(-1).state, "error");
});

test("prefixed browser recognition is explicit and never used for local mode", () => {
  const { capture, instances, states } = env();
  window.webkitSpeechRecognition = window.SpeechRecognition;
  delete window.SpeechRecognition;
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "local" }), false);
  assert.equal(instances.length, 0);
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" }), true);
  assert.equal(capture.microphoneActive, true); capture.stop();
  assert.equal(capture.microphoneActive, false);
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "model" }), false);
  assert.match(states.at(-1).detail, /model adapter/);
});

test("a browser that ignores processLocally cannot silently send audio to its provider", () => {
  const { capture, states } = env(); let starts = 0;
  window.SpeechRecognition = recognition(class {
    get processLocally() { return false; }
    set processLocally(_value) {}
    start() { starts++; }
    abort() {}
  });
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "local" }), false);
  assert.equal(starts, 0); assert.match(states.at(-1).detail, /could not enable on-device/);
});

test("invalid phrases and language tags do not start a recognizer", () => {
  const { capture, instances } = env();
  for (const phrase of ["", "!", "a".repeat(121), "one two three four five six seven eight nine", "hey\nTendril"]) {
    assert.equal(capture.start({ phrase, lang: "en-US", mode: "browser" }), false);
  }
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "not_a_language", mode: "browser" }), false);
  assert.equal(instances.length, 0);
});

test("startup and overall session deadlines stop without a recognition result", () => {
  const { capture, states, instances } = env();
  const timers = new Map(); let serial = 0;
  Object.assign(window, { setTimeout: (callback, ms) => { const id = ++serial; timers.set(id, { callback, ms }); return id; },
    clearTimeout: id => timers.delete(id) });
  const Factory = window.SpeechRecognition;
  window.SpeechRecognition = class extends Factory { start() { this.started = true; } };
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" }), true);
  assert.equal(capture.microphoneActive, false);
  [...timers.values()].find(timer => timer.ms === 15000).callback();
  assert.equal(capture.running, false); assert.equal(instances.at(-1).aborted, true); assert.match(states.at(-1).detail, /startup timed out/);
  window.SpeechRecognition = Factory;
  capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" });
  [...timers.values()].find(timer => timer.ms === 300000).callback();
  assert.equal(capture.running, false); assert.match(states.at(-1).detail, /five-minute/); assert.equal(timers.size, 0);
});

test("a delayed recognizer end retains settlement and prevents overlapping starts", async () => {
  const { capture, instances } = env();
  const Factory = window.SpeechRecognition;
  window.SpeechRecognition = class extends Factory { abort() { this.aborted = true; } };
  capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" });
  const rec = instances.at(-1); let settled = false;
  capture.microphoneSettled.then(() => { settled = true; });
  capture.stop(); await Promise.resolve(); assert.equal(settled, false);
  assert.equal(capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" }), false);
  rec.onend(); await capture.microphoneSettled; assert.equal(settled, true);
  window.SpeechRecognition = Factory;
  capture.start({ phrase: "Hey Tendril", lang: "en-US", mode: "browser" });
  rec.onend(); // A duplicated old end cannot disturb the new recognizer.
  assert.equal(capture.microphoneActive, true); capture.stop();
});
