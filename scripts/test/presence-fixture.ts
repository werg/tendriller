// A page's presence in memory, as Chronolog's `app.presence` behaves for page helpers: each device
// publishes one state (`set`), every other device lists its latest entry with the signal topics it
// joined, and an entry goes offline when its device leaves and disappears when its TTL lapses.
// `presence(key)` is what a page session serves as `session.presence` (core `pagePresence`).
// Each device runs one session (`sessionOf(key)`), which `members()` names as Chronolog's does.
import { createHash } from 'node:crypto';
import type { PrincipalId } from '@chronolog/peer-session';
import { pagePresence } from '../../session/presence.ts';
import type { LogPresenceEntry, LogPresenceMember, PresenceSession } from '../../session/presence.ts';

type PresenceListener = (list: LogPresenceEntry[]) => void;

export interface FakeRawPresence {
  readonly ttlMs: number;
  readonly sets: unknown[];
  set(state: unknown): Promise<void>;
  list(): LogPresenceEntry[];
  members(): LogPresenceMember[];
  online(): LogPresenceEntry[];
  get(other: string): LogPresenceEntry | undefined;
  onChange(listener: PresenceListener): () => boolean;
}

/** The one session id (32 hex) device `key` publishes from in this fixture. */
export const sessionOf = (key: string): string => createHash('sha256').update(String(key)).digest('hex').slice(0, 32);

export function presenceNetwork({ ttlMs = 30_000, now = () => Date.now() }: { ttlMs?: number; now?: () => number } = {}) {
  const entries = new Map<string, LogPresenceEntry>();
  const devices = new Map<string, { listeners: Set<PresenceListener>; raw: FakeRawPresence }>();
  const listFor = (key: string): LogPresenceEntry[] => [...entries.values()]
    .filter(entry => entry.device !== key && entry.expiresAtMs > now())
    .sort((a, b) => a.device < b.device ? -1 : 1);
  const notify = (except: string) => {
    for (const [key, device] of devices) {
      if (key === except) continue;
      const list = listFor(key);
      for (const listener of [...device.listeners]) listener(list);
    }
  };
  const publish = (key: string, patch: Partial<LogPresenceEntry>) => {
    const before = entries.get(key);
    const issuedAtMs = Math.max(now(), (before?.issuedAtMs ?? 0) + 1);
    entries.set(key, Object.freeze({
      device: key as PrincipalId,
      online: true,
      state: null,
      topics: [],
      links: [],
      ...before,
      ...patch,
      issuedAtMs,
      expiresAtMs: issuedAtMs + ttlMs,
    }));
    notify(key);
  };
  /** The raw Chronolog presence of device `key` (`app.presence`). */
  const raw = (key: string): FakeRawPresence => {
    const existing = devices.get(key);
    if (existing) return existing.raw;
    const listeners = new Set<PresenceListener>();
    const rawPresence: FakeRawPresence = {
      ttlMs,
      sets: [],
      async set(state: unknown) { this.sets.push(state); publish(key, { state: state ?? null, online: true }); },
      list: () => listFor(key),
      members: () => listFor(key).map(entry => Object.freeze({ ...entry, session: sessionOf(entry.device) })),
      online: () => listFor(key).filter(entry => entry.online),
      get: (other: string) => listFor(key).find(entry => entry.device === other),
      onChange(listener: PresenceListener) { listeners.add(listener); return () => listeners.delete(listener); },
    };
    devices.set(key, { listeners, raw: rawPresence });
    return rawPresence;
  };
  return {
    raw,
    /** The page session's presence of device `key`. */
    presence: (key: string) => pagePresence({ publicKeyHex: key, presence: raw(key) as unknown as PresenceSession['presence'] }),
    /** Device `key` joined (or left) signal topic `topic`: its presence lists it. */
    join(key: string, topic: string) { publish(key, { topics: [...new Set([...(entries.get(key)?.topics ?? []), topic])] }); },
    leave(key: string, topic: string) { publish(key, { topics: (entries.get(key)?.topics ?? []).filter(item => item !== topic) }); },
    /** Device `key` closed its session: its entry says offline until it lapses. */
    offline(key: string) { if (entries.has(key)) publish(key, { online: false }); },
    /** Device `key`'s presence lapsed (no republish within its TTL). */
    lapse(key: string) { entries.delete(key); notify(key); },
    entry: (key: string) => entries.get(key),
  };
}
