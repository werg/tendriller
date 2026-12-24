import { createPureR2LogStore, lastNotaryKeys } from './log-r2-store';
// Owner writes on the page log, read by envelope only.
//
// Who signed the page log's stored entries, and whether one of them was a device of the page's
// owner account. Content-free: each entry is decoded only for its envelope author (the public
// fact's signer or the sealed envelope's named author); nothing is decrypted, and no topic, channel
// or text is read. Used by the hosted MCP wait task (mcp-wait.ts).
//
// An entry counts as the owner's when its author key maps, through the log's authority registers
// (accounts and settled joins), to the page's `owner_account` and is not revoked. A
// hosted MCP connection (`mcp:<grant>`), a granted agent (`agent:<id>`) or a keyring never holds the
// owner's account id, so their writes never count.

import { decodeAnyEntry, deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { logServiceHost, logWire, pageLogRegisters } from './log-service';
import { cachedGenesis, accountOfDevice, keyringScopeOf, openAnonymousWrites } from './log-authority';
import type { Tendril } from './tendril';
import type { StoredEntry } from './mcp-events';

/**
 * The store key prefix of a domain's entries in the order the service stored them (Chronolog's log
 * store layout): an unsigned paging order, which is all a wake-up scan needs.
 */
const entryPrefix = (logId: string, domain: string) => `log/${logId}/d/${encodeURIComponent(domain)}/e/`;
const domainsOf = new WeakMap<Tendril, { logId: string; domains: string[] }>();
/** The page log's application domains (not `authority`), in genesis order. A genesis never changes: it is read once. */
export async function logDomains(t: Tendril, logId: string): Promise<string[]> {
  const held = domainsOf.get(t);
  if (held?.logId === logId) return held.domains;
  const genesis = await cachedGenesis(logServiceHost(t).service, logId);
  const domains = genesis.domains.map((d) => d.domain).filter((d) => d !== 'authority');
  domainsOf.set(t, { logId, domains });
  return domains;
}

/**
 * Each domain's last storage cursor: the entry's zero-padded storage sequence (empty before the
 * first entry). All of them come from one snapshot, so they agree and cost one manifest read.
 */
export async function lastEntryCursors(t: Tendril, logId: string, domains: readonly string[]): Promise<string[]> {
  const prefixes = domains.map(domain => entryPrefix(logId, domain));
  return (await lastNotaryKeys(t.env, t.tid, prefixes)).map((key, i) => key?.slice(prefixes[i]!.length) ?? '');
}

const bytesHex = (bytes: unknown): string | null => {
  if (!(bytes instanceof Uint8Array)) return null;
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
};

const decoder = new TextDecoder();

function decodeEntry(value: ArrayBuffer | Uint8Array): StoredEntry | null {
  try {
    return logWire.decode(decoder.decode(value instanceof Uint8Array ? value : new Uint8Array(value))) as StoredEntry;
  } catch {
    return null;
  }
}

/** The author key id of a stored entry, from its envelope. Null for a withdrawn entry or a hidden author. */
function entryAuthor(value: ArrayBuffer | Uint8Array): string | null {
  const stored = decodeEntry(value);
  if (!(stored?.entry instanceof Uint8Array)) return null;
  try {
    const outer = decodeAnyEntry(stored.entry);
    if (outer.head.at === null) return null;
    return bytesHex(outer.head.by);
  } catch {
    return null;
  }
}

/** At most `limit` stored entries of a domain after `cursor`, in storage order (`entry` null: unreadable). */
export async function* entriesAfter(t: Tendril, logId: string, domain: string, cursor: string, limit: number): AsyncGenerator<{ cursor: string; entry: StoredEntry | null }> {
  const prefix = entryPrefix(logId, domain);
  for await (const row of createPureR2LogStore(t.env, t.tid).iteratePrefix!(prefix, { after: prefix + cursor, limit }))
    yield { cursor: row.key.slice(prefix.length), entry: decodeEntry(row.value) };
}

export interface AuthorEntry {
  readonly key: string;
  readonly domain: string;
  readonly cursor: string;
}

export interface AuthorScan {
  /** The last storage cursor read per domain (the scan's new cursor). */
  readonly cursors: string[];
  /** Each entry read that names an author, in scan order. */
  readonly authors: readonly AuthorEntry[];
  /** First entry accepted by `match`, when provided and found; scan stops immediately upon match. */
  readonly matched: AuthorEntry | null;
  /** Where the scan stopped (at `max` entries) in each domain that holds more. */
  readonly behind: readonly string[];
}

const SCAN_PAGE = 256;

/**
 * Read the stored entries after `after` (one storage cursor per domain of `domains`, empty for none), at
 * most `max` of them, by envelope author only. Scans domains round-robin so a busy domain cannot
 * starve another, and stops immediately when `match` returns true.
 */
export async function scanAuthors(
  t: Tendril,
  logId: string,
  domains: readonly string[],
  after: readonly string[],
  max: number,
  match?: (key: string) => boolean,
): Promise<AuthorScan> {
  const cursors = domains.map((_, i) => after[i] ?? '');
  const store = createPureR2LogStore(t.env, t.tid);
  const authors: AuthorEntry[] = [];
  let active = domains.map((_, i) => i);
  let read = 0;
  while (active.length > 0 && read < max) {
    const nextActive: number[] = [];
    for (let idx = 0; idx < active.length; idx++) {
      const i = active[idx]!;
      const remaining = max - read;
      if (remaining <= 0) {
        nextActive.push(...active.slice(idx));
        break;
      }
      const domainsLeft = active.length - idx;
      const limit = Math.min(SCAN_PAGE, Math.max(1, Math.ceil(remaining / domainsLeft)));
      const domain = domains[i]!;
      const prefix = entryPrefix(logId, domain);
      let count = 0;
      for await (const row of store.iteratePrefix!(prefix, { after: prefix + cursors[i], limit })) {
        const cursor = row.key.slice(prefix.length);
        cursors[i] = cursor;
        count++;
        const key = entryAuthor(row.value);
        if (key) {
          const item = { key, domain, cursor };
          authors.push(item);
          if (match?.(key)) return { cursors, authors, matched: item, behind: [] };
        }
      }
      read += count;
      if (count === limit) nextActive.push(i);
    }
    active = nextActive;
  }
  const last = active.length ? await lastEntryCursors(t, logId, active.map(i => domains[i]!)) : [];
  return { cursors, authors, matched: null, behind: active.filter((i, at) => last[at]! > cursors[i]!).map(i => cursors[i]!) };
}

/**
 * A test for "this author key is a human participant writing on this page" — the owner or an
 * invited human collaborator, plus live guests on pages that explicitly allow open writes
 * (`write` / `write-anonymous`, such as public Desktop rooms). Always excludes hosted MCP grants
 * (`mcp:*`), granted agents (`agent:*`), keyrings, and revoked devices. Null when the page has no
 * log or is in paranoid mode (approval admission).
 */
export async function humanMemberKeyTest(t: Tendril): Promise<((key: string) => boolean) | null> {
  const regs = await pageLogRegisters(t);
  if (regs === null || regs.admissionMode === 'approval') return null;
  const allowGuests = openAnonymousWrites(regs);
  return (key) => {
    const id = principalOfSubject(deviceSubjectOf(key));
    if (regs.revoked.has(id)) return false;
    if (keyringScopeOf(regs, id) !== undefined) return false;
    const account = accountOfDevice(regs, id);
    if (typeof account === 'string' && account.length > 0) return !account.includes(':');
    return allowGuests;
  };
}

/**
 * A test for "this author key is a device of the page's owner account", from the log's authority
 * registers: attested as the owner's account and not revoked. Null when the page has no owner or no
 * log, or is in paranoid mode (approval admission).
 */
export async function ownerKeyTest(t: Tendril): Promise<((key: string) => boolean) | null> {
  const owner = t.db.get<string | null>('owner_account', null);
  const regs = await pageLogRegisters(t);
  if (!owner || regs === null || regs.admissionMode === 'approval') return null;
  return (key) => { const id = principalOfSubject(deviceSubjectOf(key)); return !regs.revoked.has(id) && accountOfDevice(regs, id) === owner; };
}
