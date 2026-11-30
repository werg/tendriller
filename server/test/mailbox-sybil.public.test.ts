// Anonymous `openWrite` contributors share ONE pooled public share of the public mailbox, inside
// which each signed author holds a small sub-share. Both are fixed budgets over the whole history
// (hot, spilled and archived rows alike): a full one refuses new anonymous ops (`quota`) and never
// evicts, so every accepted op stays durable and minting keys buys neither space nor archive.
// Member ops are never evicted by anonymous writes.
import { describe, expect, it } from 'vitest';
import type { ControlState } from '../src/control-state';
import { archiveHistory } from '../src/history-archive';
import { MAILBOX_LIMITS, storeMailboxOps } from '../src/mailbox';
import { MAILBOX_SHARES } from '../src/capacity';
import { create, inDO } from './helpers';

const LOG = 'ab'.repeat(32);
/** A public open-write log as `storeMailboxOps` and the archive read it. */
const openWriteState = {
  logId: LOG, genesis: { privateLog: false },
  control: { roster: { openWrite: true, writers: [], administrators: [], blockedAuthors: [] }, topics: {}, admissionSchedule: [], admission: { closedThroughMs: null } },
} as unknown as ControlState;
const hex = (n: number, width = 64) => n.toString(16).padStart(width, '0');
let next = 0;
const op = (author: string, bytes: number) => ({ opId: hex(++next), author, authorTs: next, raw: new Uint8Array(bytes).fill(next % 251), logId: LOG });
const ANONYMOUS = { uploader: 'public:link', owner: false };

describe('public mailbox shares', () => {
  it('refuses anonymous ops once the whole-history pool is full, keeps every accepted op, and never touches member ops', async () => {
    const h = await create();
    const size = 4096;
    const memberOps = 64;
    const poolItems = Math.floor(MAILBOX_LIMITS.items * MAILBOX_SHARES.publicPool);
    const authorItems = Math.max(64, Math.floor(MAILBOX_LIMITS.items * MAILBOX_SHARES.publicAuthor));
    const first = await inDO(h.id, t => {
      let out!: { accepted: number; refused: string[]; members: number; anonymous: number; anonymousLive: number; perAuthorMax: number; accepted0: string[] };
      t.transaction(() => {
        // A member's ops (an ordinary participant uploader, judged writable by the open-write roster).
        storeMailboxOps(t, openWriteState, Array.from({ length: memberOps }, () => op('cd'.repeat(32), size)), { uploader: 'account:member', owner: false });
        // 400 freshly minted anonymous keys, 40 ops each: far more than the pool.
        let accepted = 0;
        const refused: string[] = [];
        for (let k = 0; k < 400; k++) {
          const author = hex(10_000 + k);
          const stored = storeMailboxOps(t, openWriteState, Array.from({ length: 40 }, () => op(author, size)), ANONYMOUS);
          accepted += stored.added.length;
          refused.push(...stored.refused.map(r => r.reason));
        }
        // One author alone cannot exceed its sub-share either.
        const greedy = storeMailboxOps(t, openWriteState, Array.from({ length: authorItems + 8 }, () => op(hex(99_999), 64)), ANONYMOUS);
        refused.push(...greedy.refused.map(r => r.reason));
        const count = (where: string) => t.db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM mailbox_ops WHERE ${where}`)!.n;
        out = {
          accepted,
          refused: [...new Set(refused)],
          members: count("uploader = 'account:member' AND LENGTH(raw) > 0 AND spill = 0"),
          anonymous: count("uploader LIKE 'public-author:%'"),
          anonymousLive: count("uploader LIKE 'public-author:%' AND LENGTH(raw) > 0"),
          perAuthorMax: t.db.one<{ n: number }>("SELECT MAX(c) AS n FROM (SELECT COUNT(*) AS c FROM mailbox_ops WHERE uploader LIKE 'public-author:%' GROUP BY uploader)")!.n,
          accepted0: t.db.all<{ op_id: string }>("SELECT op_id FROM mailbox_ops WHERE uploader LIKE 'public-author:%' ORDER BY seq").map(row => row.op_id),
        };
      });
      return out;
    });
    expect(first.members).toBe(memberOps);
    expect(first.refused).toEqual(['quota']);
    expect(first.anonymous).toBeLessThanOrEqual(poolItems);
    expect(first.anonymous * size).toBeLessThanOrEqual(Math.floor(MAILBOX_LIMITS.totalBytes * MAILBOX_SHARES.publicPool) + 64 * authorItems);
    expect(first.perAuthorMax).toBeLessThanOrEqual(authorItems);
    // Nothing accepted was evicted: every accepted op is still held with its bytes.
    expect(first.anonymousLive).toBe(first.anonymous);

    // The archive moves accepted anonymous ops to segments; they stay fetchable there, and still
    // count against the pool: a new anonymous op is refused, a member op is not.
    const second = await inDO(h.id, async t => {
      await archiveHistory(t, openWriteState, { segmentOps: 256, controlSegmentOps: 1_000_000 });
      const archived = t.db.all<{ op_id: string; segment: string; size: number }>("SELECT op_id, segment, size FROM mailbox_ops WHERE uploader LIKE 'public-author:%' AND LENGTH(raw) = 0");
      let fetchable = 0;
      for (const segment of new Set(archived.map(row => row.segment))) {
        const object = await t.env.FILES.get(`t/${t.tid}/history/${segment}`);
        if (object) fetchable += archived.filter(row => row.segment === segment).length;
        await object?.body.cancel();
      }
      let refused: string[] = [], member = 0;
      t.transaction(() => {
        refused = storeMailboxOps(t, openWriteState, [op(hex(77_777), size)], ANONYMOUS).refused.map(r => r.reason);
        member = storeMailboxOps(t, openWriteState, [op('cd'.repeat(32), size)], { uploader: 'account:member', owner: false }).added.length;
      });
      return { archived: archived.length, sizes: archived.every(row => row.size === size || row.size === 64), fetchable, refused, member,
        total: t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM mailbox_ops WHERE uploader LIKE 'public-author:%'")!.n };
    });
    expect(second.archived).toBeGreaterThan(0);
    expect(second.sizes).toBe(true);
    expect(second.fetchable).toBe(second.archived);
    expect(second.refused).toEqual(['quota']);
    expect(second.member).toBe(1);
    expect(second.total).toBe(first.anonymous);
  }, 120_000);
});
