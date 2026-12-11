// Owner writes on the page log, read by envelope only.
//
// Who signed the page log's settled entries, and whether one of them was a device of the page's
// owner account. Content-free: each entry is decoded only for its envelope author (the public
// fact's signer or the sealed envelope's named author); nothing is decrypted, and no topic, channel
// or text is read. Used by the hosted MCP wait task (mcp-wait.ts).
//
// An entry counts as the owner's when its author key maps, through the log's authority registers
// (accounts, settled joins, delegated joins), to the page's `owner_account` and is not revoked. A
// hosted MCP connection (`mcp:<grant>`), a granted agent (`agent:<id>`) or a keyring never holds the
// owner's account id, so their writes never count.

import { logServiceHost, logWire, pageLogRegisters } from './log-service';
import type { Tendril } from './tendril';

/** The store key prefix of a domain's settled entries (Chronolog's log store layout). */
const entryPrefix = (logId: string, domain: string) => `log/${logId}/d/${encodeURIComponent(domain)}/e/`;
const entryKey = (logId: string, domain: string, position: number) => entryPrefix(logId, domain) + String(position).padStart(15, '0');
const prefixEnd = (prefix: string) => `${prefix}￿`;

/** The page log's application domains (not `authority`), in genesis order. A genesis never changes. */
export async function logDomains(t: Tendril, logId: string): Promise<string[]> {
  const genesis = await logServiceHost(t).service.genesisOf(logId);
  return genesis.domains.map(d => d.domain).filter(d => d !== 'authority');
}

/** A domain's last settled position, or -1 when it has none. */
export function lastLogPosition(t: Tendril, logId: string, domain: string): number {
  const prefix = entryPrefix(logId, domain);
  const row = t.db.one<{ k: string }>('SELECT k FROM log_store WHERE k >= ? AND k < ? ORDER BY k DESC LIMIT 1', prefix, prefixEnd(prefix));
  return row ? Number(row.k.slice(prefix.length)) : -1;
}

const bytesHex = (bytes: unknown): string | null => {
  if (!(bytes instanceof Uint8Array)) return null;
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
};

const decoder = new TextDecoder();

/** The author key of a stored entry, from its envelope. Null for a withdrawn entry or a hidden author. */
function entryAuthor(value: ArrayBuffer | Uint8Array): string | null {
  try {
    const entry = logWire.decode(decoder.decode(value instanceof Uint8Array ? value : new Uint8Array(value))) as {
      publicFact?: { author?: unknown }; encryptedEnvelope?: { author?: unknown };
    };
    return bytesHex(entry.publicFact?.author) ?? bytesHex(entry.encryptedEnvelope?.author);
  } catch { return null; }
}

export interface AuthorEntry {
  readonly key: string;
  readonly domain: string;
  readonly position: number;
}

export interface AuthorScan {
  /** The last position read per domain (the scan's new cursor). */
  readonly positions: number[];
  /** Each entry read that names an author, in scan order. */
  readonly authors: readonly AuthorEntry[];
  /** First entry accepted by `match`, when provided and found; scan stops immediately upon match. */
  readonly matched: AuthorEntry | null;
  /** True when the scan stopped at `max` entries before the log's tip. */
  readonly truncated: boolean;
}

const SCAN_PAGE = 256;

/**
 * Read the settled entries after `after` (one position per domain of `domains`, -1 for none), at
 * most `max` of them, by envelope author only. Scans domains round-robin so a busy domain cannot
 * starve another, and stops immediately when `match` returns true.
 */
export function scanAuthors(
  t: Tendril,
  logId: string,
  domains: readonly string[],
  after: readonly number[],
  max: number,
  match?: (key: string) => boolean,
): AuthorScan {
  const positions = domains.map((_, i) => after[i] ?? -1);
  const authors: AuthorEntry[] = [];
  let active = domains.map((_, i) => i);
  let read = 0;
  while (active.length > 0 && read < max) {
    const nextActive: number[] = [];
    for (let idx = 0; idx < active.length; idx++) {
      const i = active[idx]!;
      const remaining = max - read;
      if (remaining <= 0) { nextActive.push(...active.slice(idx)); break; }
      const domainsLeft = active.length - idx;
      const limit = Math.min(SCAN_PAGE, Math.max(1, Math.ceil(remaining / domainsLeft)));
      const domain = domains[i]!;
      const prefix = entryPrefix(logId, domain);
      const rows = t.db.all<{ k: string; v: ArrayBuffer }>('SELECT k, v FROM log_store WHERE k > ? AND k < ? ORDER BY k LIMIT ?',
        positions[i]! < 0 ? prefix : entryKey(logId, domain, positions[i]!), prefixEnd(prefix), limit);
      for (const row of rows) {
        const position = Number(row.k.slice(prefix.length));
        if (!Number.isSafeInteger(position)) continue;
        positions[i] = Math.max(positions[i]!, position);
        const key = entryAuthor(row.v);
        if (key) {
          const item = { key, domain, position };
          authors.push(item);
          if (match?.(key)) return { positions, authors, matched: item, truncated: false };
        }
      }
      read += rows.length;
      if (rows.length === limit) nextActive.push(i);
    }
    active = nextActive;
  }
  const truncated = active.some(i => lastLogPosition(t, logId, domains[i]!) > positions[i]!);
  return { positions, authors, matched: null, truncated };
}

/**
 * A test for "this author key is an admitted human member's device on this page" (the owner or an
 * invited collaborator, not revoked). Excludes hosted MCP grants (`mcp:*`), granted agents
 * (`agent:*`), host keyrings (`keyring:*`), and uninvited anonymous guests. Null when the page has
 * no log or is in paranoid mode (approval admission).
 */
export async function humanMemberKeyTest(t: Tendril): Promise<((key: string) => boolean) | null> {
  const regs = await pageLogRegisters(t);
  if (regs === null || regs.admissionMode === 'approval') return null;
  const accountOf = (key: string) => regs.accounts.get(key) ?? regs.settledJoins.get(key) ?? regs.delegatedJoins?.get(key);
  return key => {
    if (regs.revoked.has(key)) return false;
    const account = accountOf(key);
    return typeof account === 'string' && account.length > 0 && !account.includes(':');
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
  const accountOf = (key: string) => regs.accounts.get(key) ?? regs.settledJoins.get(key) ?? regs.delegatedJoins?.get(key);
  return key => !regs.revoked.has(key) && accountOf(key) === owner;
}
