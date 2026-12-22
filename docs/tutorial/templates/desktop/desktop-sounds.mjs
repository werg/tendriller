// A small, quiet sound scheme, off by default: a soft rising pair of notes when a window opens,
// a bell-like note for a notification, a low falling pair for an error. Synthesised with Web
// Audio (nothing to download). Sounds never surprise: they play only after the visitor turns
// them on in Settings (itself a click, so the browser allows audio), and they are skipped,
// never queued, while the browser keeps audio suspended.
import { setSoundPlayer } from './desktop-design.mjs';

const KEY = 'chronolog.desktop.sounds';

// Each sound: notes as [frequency Hz, start s, length s], a waveform and a peak gain.
export const SCHEME = Object.freeze({
  open: { wave: 'sine', gain: .05, notes: [[523.25, 0, .09], [783.99, .06, .14]] },
  notify: { wave: 'triangle', gain: .05, notes: [[880, 0, .2], [1318.5, .07, .3]] },
  error: { wave: 'triangle', gain: .06, notes: [[311.13, 0, .14], [233.08, .1, .22]] },
});

/**
 * The player. `storage` remembers the choice; `audio()` makes the AudioContext (only when a
 * sound is first played with sounds on). Returns `{ enabled, setEnabled(on), play(name) }`.
 * @param {{ storage?: Pick<Storage, 'getItem' | 'setItem'> | null, audio?: () => AudioContext }} [options]
 */
export function createSounds({ storage = globalThis.localStorage, audio = () => new globalThis.AudioContext() } = {}) {
  let enabled = false;
  try { enabled = storage?.getItem(KEY) === 'on'; } catch {}
  /** @type {AudioContext | null} */
  let context = null;
  let lastAt = -Infinity;
  function play(/** @type {string} */ name, { force = false } = {}) {
    const sound = /** @type {Partial<Record<string, { wave: string, gain: number, notes: readonly number[][] }>>} */ (SCHEME)[name];
    if (!sound || (!enabled && !force)) return false;
    try {
      context ??= audio();
      // Suspended means the browser has not seen a gesture since load: skip, don't queue.
      if (context.state === 'suspended') { void context.resume?.().catch(() => {}); if (!force) return false; }
      const now = context.currentTime;
      // Several events at once make one sound.
      if (now - lastAt < .12) return false;
      lastAt = now;
      for (const [frequency, start, length] of sound.notes) {
        const osc = context.createOscillator();
        const gain = context.createGain();
        osc.type = /** @type {OscillatorType} */ (sound.wave);
        osc.frequency.value = frequency;
        gain.gain.setValueAtTime(0, now + start);
        gain.gain.linearRampToValueAtTime(sound.gain, now + start + .012);
        gain.gain.exponentialRampToValueAtTime(.0001, now + start + length);
        osc.connect(gain).connect(context.destination);
        osc.start(now + start);
        osc.stop(now + start + length + .02);
      }
      return true;
    } catch { return false; }
  }
  return {
    get enabled() { return enabled; },
    setEnabled(/** @type {unknown} */ on) {
      enabled = Boolean(on);
      try { storage?.setItem(KEY, enabled ? 'on' : 'off'); } catch {}
      // Turning sounds on is a click: play a sample so the visitor hears the level.
      if (enabled) play('notify', { force: true });
    },
    play,
  };
}

/** @type {ReturnType<typeof createSounds> | null} */
let shared = null;
/** The page's player, registered as the design system's `sound()`. */
export function desktopSounds() {
  if (shared) return shared;
  const sounds = shared = createSounds();
  setSoundPlayer(name => sounds.play(name));
  return shared;
}
