import { createSpeechOutput } from "../../src/voice/output";
import { createPreferences } from "../../src/voice/preferences";

interface TtsFixtureWindow extends Window {
  preferences?: ReturnType<typeof createPreferences>;
  events?: Array<{ type: string; value: unknown }>;
  tts?: ReturnType<typeof createSpeechOutput>;
}

const w = window as TtsFixtureWindow;
const preferences = createPreferences("fixture");
preferences.update({ audio: true });
const events: Array<{ type: string; value: unknown }> = [];
w.preferences = preferences;
w.events = events;
w.tts = createSpeechOutput("/page/runtime/", { on: () => () => {}, emit: (type, value) => events.push({ type, value }) }, preferences);
