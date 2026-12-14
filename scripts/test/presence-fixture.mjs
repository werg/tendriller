// A page's presence in memory, as Chronolog's `app.presence` behaves for page helpers: each device
// publishes one state (`set`), every other device lists its latest entry with the signal topics it
// joined, and an entry goes offline when its device leaves and disappears when its TTL lapses.
// `presence(key)` is what a page session serves as `session.presence` (core `pagePresence`).
// Each device runs one session (`sessionOf(key)`), which `members()` names as Chronolog's does.
import { createHash } from 'node:crypto';
import { pagePresence } from '../../session/presence.mjs';

/** The one session id (32 hex) device `key` publishes from in this fixture. */
export const sessionOf = key => createHash('sha256').update(String(key)).digest('hex').slice(0, 32);

export function presenceNetwork({ ttlMs = 30_000, now = () => Date.now() } = {}) {
  const entries = new Map(); // device -> entry
  const devices = new Map(); // device -> { listeners, raw }
  const notify = except => {
    for (const [key, device] of devices) {
      if (key === except) continue;
      const list = listFor(key);
      for (const listener of [...device.listeners]) listener(list);
    }
  };
  const listFor = key => [...entries.values()].filter(entry => entry.device !== key && entry.expiresAtMs > now())
    .sort((a, b) => a.device < b.device ? -1 : 1);
  const publish = (key, patch) => {
    const before = entries.get(key);
    const issuedAtMs = Math.max(now(), (before?.issuedAtMs ?? 0) + 1);
    entries.set(key, Object.freeze({ device: key, online: true, state: null, topics: [], links: [], ...before, ...patch,
      issuedAtMs, expiresAtMs: issuedAtMs + ttlMs }));
    notify(key);
  };
  /** The raw Chronolog presence of device `key` (`app.presence`). */
  const raw = key => {
    if (devices.has(key)) return devices.get(key).raw;
    const device = { listeners: new Set() };
    devices.set(key, device);
    return device.raw = {
      ttlMs,
      sets: [],
      async set(state) { this.sets.push(state); publish(key, { state: state ?? null, online: true }); },
      list: () => listFor(key),
      members: () => listFor(key).map(entry => Object.freeze({ ...entry, session: sessionOf(entry.device) })),
      online: () => listFor(key).filter(entry => entry.online),
      get: other => listFor(key).find(entry => entry.device === other),
      onChange(listener) { device.listeners.add(listener); return () => device.listeners.delete(listener); },
    };
  };
  return {
    raw,
    /** The page session's presence of device `key`. */
    presence: key => pagePresence({ publicKeyHex: key, presence: raw(key) }),
    /** Device `key` joined (or left) signal topic `topic`: its presence lists it. */
    join(key, topic) { publish(key, { topics: [...new Set([...(entries.get(key)?.topics ?? []), topic])] }); },
    leave(key, topic) { publish(key, { topics: (entries.get(key)?.topics ?? []).filter(item => item !== topic) }); },
    /** Device `key` closed its session: its entry says offline until it lapses. */
    offline(key) { if (entries.has(key)) publish(key, { online: false }); },
    /** Device `key`'s presence lapsed (no republish within its TTL). */
    lapse(key) { entries.delete(key); notify(key); },
    entry: key => entries.get(key),
  };
}
