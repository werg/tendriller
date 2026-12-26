// One visual language for how final a change is, on every page: saving, saved on this device,
// synced with the page, settled, superseded, needs a look, not applied. Pages show the same
// words, tones and marks so people learn them once. `operationStatus(identity, inspection)` (or a
// session's operation view) gives the state; `inspection.finalized` turns "synced" into "settled".
import type { LogOperation } from '@chronolog/peer-session';
import { useStyle } from './foundation.ts';

export type { LogOperation };

/** The states, their words and what they promise. */
export const FINALITY = Object.freeze({
  saving: Object.freeze({ label: 'Saving…', tone: 'pending', detail: 'Writing this change on this device.' }),
  local: Object.freeze({ label: 'Saved here', tone: 'provisional', detail: 'Saved on this device. Others see it when it syncs; an earlier change from someone else can still come first.' }),
  synced: Object.freeze({ label: 'Synced', tone: 'ok', detail: 'The page has accepted this change. A late change made earlier offline can still be ordered before it.' }),
  settled: Object.freeze({ label: 'Settled', tone: 'final', detail: 'Final: nothing can be ordered before this change any more.' }),
  superseded: Object.freeze({ label: 'Superseded', tone: 'muted', detail: 'An earlier change took precedence, so this one did not apply. Nothing you wrote is lost.' }),
  conflicted: Object.freeze({ label: 'Needs a look', tone: 'warn', detail: 'A change made at the same time touched the same thing. Choose which to keep.' }),
  rejected: Object.freeze({ label: 'Not applied', tone: 'danger', detail: 'The page refused this change.' }),
  unknown: Object.freeze({ label: 'Checking…', tone: 'pending', detail: 'Looking up this change.' }),
});

export type FinalityKey = keyof typeof FINALITY;

/**
 * The finality state of an operation from its status (`operationStatus`) and inspection.
 * `pending` → saving, `provisional` → local, `accepted` → synced (settled once finalized),
 * `excluded` → superseded, `conflicted`, `rejected`, else unknown.
 */
export function finalityOf(
  status: string | null | undefined,
  inspection: { readonly finalized?: unknown } | null = null,
): FinalityKey {
  switch (status) {
    case 'pending': return 'saving';
    case 'provisional': return 'local';
    case 'accepted': return inspection?.finalized ? 'settled' : 'synced';
    case 'excluded': return 'superseded';
    case 'conflicted': return 'conflicted';
    case 'rejected': return 'rejected';
    default: return 'unknown';
  }
}

const STYLE = `
.finality{display:inline-flex;align-items:center;gap:.35rem;font-size:.76rem;font-weight:540;line-height:1.4;color:var(--ds-muted)}
.finality::before{content:"";width:.45rem;height:.45rem;border-radius:50%;flex:none;border:1.5px solid currentColor}
.finality[data-tone=pending]{color:var(--ds-faint)}.finality[data-tone=pending]::before{border-style:dashed;animation:ds-pulse 1.2s ease-in-out infinite}
.finality[data-tone=provisional]{color:var(--ds-warn)}
.finality[data-tone=ok]{color:var(--ds-ok)}.finality[data-tone=ok]::before{background:currentColor;opacity:.5}
.finality[data-tone=final]{color:var(--ds-ok)}.finality[data-tone=final]::before{background:currentColor}
.finality[data-tone=muted]{color:var(--ds-faint);text-decoration:line-through}
.finality[data-tone=warn]{color:var(--ds-warn);font-weight:600}
.finality[data-tone=danger]{color:var(--ds-danger);font-weight:600}
.finality-provisional{opacity:.78}.finality-superseded{opacity:.55}
@keyframes ds-pulse{50%{opacity:.25;transform:scale(.7)}}
`;

/**
 * A small status mark for one change: `mark.update(state, { reason })` re-renders it in place.
 * A rejected change can carry its reason. The mark's CSS installs itself; rows can take
 * `finality-provisional` / `finality-superseded` to fade with it.
 */
export function mountFinality(container: Element, state = 'unknown', { reason }: { reason?: string } = {}) {
  useStyle('finality-style', STYLE);
  const mark = document.createElement('span');
  mark.className = 'finality';
  mark.setAttribute('role', 'status');
  const update = (next: string, extra: { reason?: string } = {}) => {
    const info = FINALITY[next as FinalityKey] ?? FINALITY.unknown;
    mark.dataset.state = next in FINALITY ? next : 'unknown';
    mark.dataset.tone = info.tone;
    mark.textContent = info.label;
    mark.title = extra.reason ? `${info.detail} (${extra.reason})` : info.detail;
  };
  update(state, { reason });
  container.append(mark);
  return Object.freeze({ element: mark, update, remove: () => mark.remove() });
}

/**
 * Confirm one transaction that everyone must agree on before something irreversible happens (a
 * payment handed to an outside system, a unique name claim, an announced result). Not for saves,
 * edits or anything a page shows: those read `op.materialized()` and never wait for finality.
 *
 * `onPending(local)` gets the local outcome at once, to show as pending; the promise resolves
 * with the final outcome once the page log's signer has anchored the write (minutes, by default),
 * or rejects on `signal`. `final.outcome` may differ from the local one: an earlier claim won.
 */
export async function confirmTransaction(
  op: Pick<LogOperation, 'materialized' | 'finalized'>,
  { onPending, signal }: { onPending?: (local: Awaited<ReturnType<LogOperation['materialized']>>) => unknown; signal?: AbortSignal } = {},
) {
  const local = await op.materialized();
  onPending?.(local);
  const final = await op.finalized({ signal });
  return { local, final, confirmed: final.outcome === 'accepted' };
}

/** A crossed edit the topic keeps until someone resolves it. */
export interface UnresolvedConflict {
  readonly opId: string;
  readonly code?: string;
  readonly [field: string]: unknown;
}

/** List unresolved assumption/precondition conflicts recorded in a `chronolog/sql` topic. */
export async function listUnresolvedConflicts(
  session: { query(topic: string, input: unknown): unknown },
  sqlTopic = 'db',
): Promise<UnresolvedConflict[]> {
  const res = (await session.query(sqlTopic, { query: 'conflicts', arguments: { unresolvedOnly: true } })) as { conflicts?: UnresolvedConflict[] } | null | undefined;
  return Array.isArray(res?.conflicts) ? res.conflicts : [];
}

/** Mark a conflict resolved after a person or agent keeps an alternative or dismisses it. */
export async function resolveConflictEntry(
  session: { write(topic: string, command: string, payload: { command: string; arguments: { opId: string; resolution: string } }): Promise<Pick<LogOperation, 'materialized'>> },
  { sqlTopic = 'db', opId, resolution = 'resolved' }: { sqlTopic?: string; opId: string; resolution?: string },
) {
  const op = await session.write(sqlTopic, 'resolveConflict', { command: 'resolveConflict', arguments: { opId, resolution } });
  const mat = await op.materialized();
  return { ok: mat.outcome === 'accepted', reason: mat.rejectionCode };
}
