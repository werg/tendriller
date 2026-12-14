import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

/** One device's latest presence, as Chronolog's `app.presence` lists it. */
export type LogPresenceEntry = ReturnType<LogApplicationSession['presence']['list']>[number];
/** One session's latest presence (a device's tabs and processes each publish their own). */
export type LogPresenceMember = ReturnType<LogApplicationSession['presence']['members']>[number];

export declare const PRESENCE_SECTIONS: readonly ['who', 'activity', 'call', 'agent'];
export type PresenceSection = typeof PRESENCE_SECTIONS[number];
export declare const MAX_PRESENCE_STATE_BYTES: 1024;

/** The page's one presence (`session.presence` of a page session): this device's state in sections. */
export interface PagePresence {
  readonly available: boolean;
  /** This device's key. */
  readonly self: string;
  readonly ttlMs: number | null;
  /** Replace this device's `section` (null removes it) and publish the merged state. */
  set(section: PresenceSection, value: unknown): Promise<void>;
  /** This device's own section, as last set here. */
  section(name: PresenceSection): unknown;
  /** Whether this device's state stays within 1 KiB with `section` set to `value`. */
  fits(section: PresenceSection, value: unknown): boolean;
  /** Every other device's latest unexpired presence (offline ones until they expire). */
  entries(): readonly LogPresenceEntry[];
  /** Online devices other than this one. */
  online(): readonly LogPresenceEntry[];
  get(device: string): LogPresenceEntry | undefined;
  /**
   * Each online session of the other devices: what a call or a transfer addresses (its `session`).
   * A view shows a device once (`entries`, whose state is the device's latest session's).
   */
  members(): readonly LogPresenceMember[];
  onChange(listener: (entries: readonly LogPresenceEntry[]) => void): () => void;
}
export declare function pagePresence(session: unknown): PagePresence;
