import type { AsrEngineId, VoicePreferencesApi, VoicePreferences } from "./types";

const defaults: VoicePreferences = {
  audio: false, language: null, voice: "browser",
  wakePhrase: "Listen computer", wakeMode: "model",
  wakeModel: "hey_jarvis", asrEngine: "auto", bargeIn: true,
};

const VALID_ASR: ReadonlySet<string> = new Set<AsrEngineId>(["auto", "tinyasr", "whistle", "browser-local"]);

function validate(patch: unknown): Partial<VoicePreferences> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new TypeError("Preferences require an object");
  const result: Partial<VoicePreferences> = {};
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case "audio":
        if (typeof value !== "boolean") throw new TypeError("audio must be a boolean");
        result.audio = value; break;
      case "language":
        if (value === null) { result.language = null; break; }
        if (typeof value !== "string" || !value || value.length > 100) throw new TypeError("language must be a language tag or null");
        result.language = Intl.getCanonicalLocales(value)[0]; break;
      case "voice":
        if (value !== "browser" && value !== "fast" && value !== "neural") throw new TypeError("voice must be browser, fast or neural");
        result.voice = value; break;
      case "wakePhrase": {
        if (typeof value !== "string") throw new TypeError("wakePhrase must be text");
        const phrase = value.trim().replace(/\s+/g, " ");
        if (phrase.length < 3 || phrase.length > 64 || !/^[\p{L}\p{N}]+(?:[ '-][\p{L}\p{N}]+)*$/u.test(phrase) || phrase.split(" ").length < 2)
          throw new TypeError("Use a wake phrase of 2 or more words (3–64 letters, numbers, spaces, apostrophes or hyphens)");
        result.wakePhrase = phrase; break;
      }
      case "wakeMode":
        if (value !== "wakeword" && value !== "model" && value !== "local" && value !== "browser") throw new TypeError("wakeMode must be wakeword, model, local or browser");
        result.wakeMode = value; break;
      case "wakeModel":
        if (value === null) { result.wakeModel = null; break; }
        if (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value.trim())) {
          throw new TypeError("wakeModel must be a valid model id or null");
        }
        result.wakeModel = value.trim(); break;
      case "asrEngine":
        if (typeof value !== "string" || !VALID_ASR.has(value)) {
          throw new TypeError("asrEngine must be auto, tinyasr, whistle or browser-local");
        }
        result.asrEngine = value as AsrEngineId; break;
      case "bargeIn":
        if (typeof value !== "boolean") throw new TypeError("bargeIn must be a boolean");
        result.bargeIn = value; break;
      default: throw new TypeError(`Unknown preference: ${key}`);
    }
  }
  return result;
}

/**
 * Choices persist for this page; output permission is always local to this adapter session.
 * With `ownLanguage` the adapter speaks that language, and neither it nor a later change of it is stored.
 */
export function createPreferences(page: string, ownLanguage?: string): VoicePreferencesApi {
  const key = `tendril:voice:${page}:preferences`;
  const read = (value: string | null): VoicePreferences => {
    try { return value === null ? { ...defaults } : { ...defaults, ...validate(JSON.parse(value)), audio: false }; }
    catch { return { ...defaults }; }
  };
  let current = { ...defaults };
  try { current = read(localStorage.getItem(key)); } catch { /* This visit still has local preferences when storage is unavailable. */ }
  let own = ownLanguage === undefined ? undefined : validate({ language: ownLanguage }).language;
  const effective = (): VoicePreferences => own === undefined ? { ...current } : { ...current, language: own };
  const listeners = new Set<(preferences: VoicePreferences) => void>();
  const install = (next: VoicePreferences, nextOwn: typeof own) => {
    const before = JSON.stringify(effective());
    current = next;
    own = nextOwn;
    if (JSON.stringify(effective()) === before) return;
    for (const listener of [...listeners]) {
      try { listener(effective()); } catch (error) { setTimeout(() => { throw error; }); }
    }
  };
  return {
    get: effective,
    dispose() { listeners.clear(); },
    update(patch) {
      const { language, ...rest } = validate(patch);
      const next = { ...current, ...rest };
      if (language !== undefined && own === undefined) next.language = language;
      const { audio: _permission, ...choices } = next;
      try { localStorage.setItem(key, JSON.stringify(choices)); } catch { /* Preferences remain effective for this visit. */ }
      install(next, own === undefined ? undefined : language ?? own);
    },
    on(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
