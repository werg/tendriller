// Freedoom's sound in the page: the sounds each new tick started (the program tells them as its
// events) played with Web Audio from the WAD's own DMX lumps, at a
// volume and pan for where the sound is from the viewed marine, as Doom mixes it. Sound is only
// output: it never enters the game state, the inputs or a digest, and a muted or hidden window
// plays nothing. Browsers start audio only after a click or key press, so `unlock()` is called
// from one.

// Doom's mixing distances, in map units (s_sound.c S_CLIPPING_DIST, S_CLOSE_DIST, S_STEREO_SWING)
const CLIPPING = 1200, CLOSE = 160, SWING = 96 / 128;
const VOICES = 8;

export interface SoundLump {
  offset: number;
  size: number;
}

export interface DmxSound {
  rate: number;
  samples: Float32Array<ArrayBuffer>;
}

export interface SoundPoint {
  x?: number;
  y?: number;
  angle?: number;
}

export interface SoundCue {
  name?: unknown;
  x?: number;
  y?: number;
}

export interface SoundMix {
  gain: number;
  pan: number;
}

export interface SoundPlayerOptions {
  /** The game's sound lumps (`DS…`) by name, as `soundLumps` gives them. */
  lumps?: Readonly<Record<string, Uint8Array>>;
  volume?: number;
  AudioContextClass?: typeof AudioContext;
}

/** The WAD's sound lumps (`DS…`) by name: `{ offset, size }` into `wad`. */
export function wadSounds(wad: unknown): Map<string, SoundLump> {
  const out = new Map<string, SoundLump>();
  if (!(wad instanceof Uint8Array) || wad.length < 12) return out;
  const view = new DataView(wad.buffer, wad.byteOffset, wad.byteLength);
  const count = view.getUint32(4, true), directory = view.getUint32(8, true);
  if (directory + count * 16 > wad.length) return out;
  for (let i = 0; i < count; i++) {
    const at = directory + i * 16;
    let name = '';
    for (let j = 0; j < 8; j++) {
      const b = wad[at + 8 + j];
      if (!b) break;
      name += String.fromCharCode(b);
    }
    name = name.toUpperCase();
    const offset = view.getUint32(at, true), size = view.getUint32(at + 4, true);
    if (name.startsWith('DS') && offset + size <= wad.length) out.set(name, { offset, size });
  }
  return out;
}

/** The bytes of the WAD's sound lumps by name: all the page needs of it. */
export function soundLumps(wad: Uint8Array): Record<string, Uint8Array> {
  return Object.fromEntries([...wadSounds(wad)].map(([name, { offset, size }]) => [name, wad.slice(offset, offset + size)]));
}

/**
 * A DMX sound lump: format 3, its sample rate, then unsigned 8-bit samples between 16 padding
 * bytes on each side. Returns `{ rate, samples }` (samples as -1..1), or null when it is not one.
 */
export function decodeDmx(bytes: unknown): DmxSound | null {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8 + 32) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rate = view.getUint16(2, true), count = view.getUint32(4, true);
  if (view.getUint16(0, true) !== 3 || rate < 3000 || count <= 32 || 8 + count > bytes.length) return null;
  const pcm = bytes.subarray(8 + 16, 8 + count - 16);
  const samples = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) samples[i] = ((pcm[i] ?? 128) - 128) / 128;
  return { rate, samples };
}

/**
 * How loud and where a sound is for `listener` (`{ x, y, angle }`, angle in Doom's 32-bit binary
 * units) from `source` (`{ x, y }`, or none for a sound without a place, like a menu or the
 * marine's own). `{ gain: 0..1, pan: -1 (left) .. 1 (right) }`, or null when out of earshot.
 */
export function soundMix(listener: SoundPoint | null | undefined, source: SoundPoint | null | undefined): SoundMix | null {
  if (!source || !listener || !Number.isFinite(source.x) || !Number.isFinite(listener.x)) return { gain: 1, pan: 0 };
  // A place has both x and y
  const dx = (source.x as number) - (listener.x as number), dy = (source.y as number) - (listener.y as number);
  const adx = Math.abs(dx), ady = Math.abs(dy);
  const dist = adx + ady - Math.min(adx, ady) / 2;
  if (dist > CLIPPING) return null;
  if (dist === 0) return { gain: 1, pan: 0 };
  const gain = dist < CLOSE ? 1 : (CLIPPING - dist) / (CLIPPING - CLOSE);
  const facing = ((listener.angle ?? 0) >>> 0) / 2 ** 32 * 2 * Math.PI;
  // Doom: separation 128 - swing·sin(angle to the source, from the facing); a source to the left
  // (counter-clockwise) leans left
  const pan = -Math.sin(Math.atan2(dy, dx) - facing) * SWING;
  return { gain: Math.round(gain * 1000) / 1000, pan: Math.round(pan * 1000) / 1000 || 0 };
}

/** The page's player for one match. Nothing is decoded or started until a sound plays. */
export function createSoundPlayer({
  lumps = {},
  volume = 0.5,
  AudioContextClass = globalThis.AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext,
}: SoundPlayerOptions = {}) {
  let context: AudioContext | null = null;
  const buffers = new Map<string, AudioBuffer | null>();
  const voices: AudioBufferSourceNode[] = [];
  /** Only called while a context runs. */
  function buffer(name: string): AudioBuffer | null {
    if (buffers.has(name)) return buffers.get(name) ?? null;
    const sound = Object.hasOwn(lumps, name) ? decodeDmx(lumps[name]) : null;
    let made: AudioBuffer | null = null;
    if (sound) {
      made = (context as AudioContext).createBuffer(1, sound.samples.length, sound.rate);
      made.copyToChannel(sound.samples, 0);
    }
    buffers.set(name, made);
    return made;
  }
  return {
    /** Whether sound can play now: the browser allowed audio after a gesture. */
    get running(): boolean { return context?.state === 'running'; },
    /** Call from a click or key press; browsers block audio started any other way. */
    unlock(): boolean {
      if (!AudioContextClass) return false;
      try {
        context ??= new AudioContextClass();
        if (context.state === 'suspended') void context.resume().catch(() => {});
      } catch { return false; }
      return true;
    },
    /** Play `sounds` (`[{ name, x, y }]`) as heard by `listener`. */
    play(sounds: SoundCue[], listener: SoundPoint | null | undefined): number {
      if (!context || context.state !== 'running' || !Array.isArray(sounds)) return 0;
      let started = 0;
      for (const sound of sounds.slice(0, VOICES)) {
        const mix = soundMix(listener, sound.x === undefined ? null : sound);
        const data = mix && typeof sound.name === 'string' && buffer('DS' + sound.name.toUpperCase());
        if (!data) continue;
        const source = context.createBufferSource(), gain = context.createGain();
        source.buffer = data;
        gain.gain.value = mix.gain * volume;
        let node: AudioNode = source.connect(gain);
        if (context.createStereoPanner) {
          const pan = context.createStereoPanner();
          pan.pan.value = mix.pan;
          node = node.connect(pan);
        }
        node.connect(context.destination);
        source.start();
        voices.push(source);
        source.onended = () => { const i = voices.indexOf(source); if (i >= 0) voices.splice(i, 1); };
        while (voices.length > VOICES) { try { voices.shift()?.stop(); } catch { /* ended */ } }
        started++;
      }
      return started;
    },
    /** Stop every sound now (mute), keeping the context for later. */
    hush(): void { for (const voice of voices.splice(0)) { try { voice.stop(); } catch { /* ended */ } } },
    close(): void { this.hush(); void context?.close().catch(() => {}); context = null; buffers.clear(); },
  };
}
