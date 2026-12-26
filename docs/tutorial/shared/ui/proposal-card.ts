// Calm, zero-jargon review card for AI Agent "Data PRs" (SQL branch proposals).
import type { PageSession } from '@tendriller/core/page-session';
import { approveSqlProposal, dismissSqlProposal } from '../helpers/proposals.ts';
import { adoptDesign, el, icon, badge, toast, timeAgo } from './design.ts';
import { useStyle } from './foundation.ts';

export interface TableDiff {
  table: string;
  inserted?: readonly unknown[];
  updated?: readonly { key?: unknown; after?: unknown }[];
  deleted?: readonly unknown[];
}

export interface ChangeSummary {
  totalChanges: number;
  inserted: number;
  updated: number;
  deleted: number;
  tables?: readonly (string | { table: string })[];
}

/** A queued proposal, as the workflow's `list` query gives it. */
export interface ProposalItem {
  id: string;
  title?: string;
  author?: string;
  proposer?: string;
  createdAtMs?: number;
  at?: number;
  payload?: {
    summary?: ChangeSummary;
    diff?: { tables?: readonly TableDiff[] };
    author?: string;
    createdAtMs?: number;
  };
}

/** What approving or dismissing answered. */
export interface ProposalResult {
  applied?: boolean;
  approvalPending?: boolean;
  conflictRecorded?: boolean;
  dismissed?: boolean;
  reason?: string | null;
}

export interface RenderProposalCardOptions {
  workflowTopic?: string;
  onResolved?: (result: ProposalResult) => unknown;
}

const STYLE = `
.tendril-proposal-card [hidden],.tendril-proposal-card[hidden]{display:none!important}
.tendril-proposal-card,.tendril-proposal-card *{box-sizing:border-box}
.tendril-proposal-card{display:grid;gap:.7rem;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface);margin-bottom:.6rem}
.tendril-proposal-header{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap}
.tendril-proposal-header .bubble{display:grid;place-items:center;width:2.3rem;height:2.3rem;border-radius:11px;background:color-mix(in srgb,var(--ds-accent) 12%,var(--ds-surface));color:var(--ds-accent-ink);flex:none}
.tendril-proposal-header strong{flex:1;min-width:8rem;font-size:1rem}
.tendril-proposal-header small{display:block;font-weight:400;color:var(--ds-muted);font-size:.82rem}
.tendril-proposal-counts{display:flex;gap:.35rem;flex-wrap:wrap}
.tendril-proposal-card details summary{cursor:pointer;font-weight:600;font-size:.88rem;color:var(--ds-muted)}
.tendril-proposal-card details ul{list-style:none;margin:.5rem 0 0;padding:0;display:grid;gap:.3rem;max-height:16rem;overflow:auto}
.tendril-proposal-card details li{display:grid;grid-template-columns:1.3rem minmax(0,1fr);gap:.5rem;padding:.4rem .6rem;border-radius:10px;background:var(--ds-surface-2);font-size:.86rem;overflow-wrap:anywhere}
.tendril-proposal-card details li .mark{font-weight:800;text-align:center}
.tendril-proposal-card li[data-change=add] .mark{color:var(--ds-ok)}.tendril-proposal-card li[data-change=update] .mark{color:var(--ds-info)}.tendril-proposal-card li[data-change=remove] .mark{color:var(--ds-danger)}
.tendril-proposal-card li small{color:var(--ds-muted)}
.tendril-proposal-actions{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}
.tendril-proposal-actions [role=status]{font-size:.86rem;color:var(--ds-muted)}
`;

const humanKey = (key: unknown): string => String(key).replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
const humanValue = (value: unknown): string => value === null || value === undefined ? '—'
  : typeof value === 'object' ? (Array.isArray(value) ? value.map(humanValue).join(', ') : Object.entries(value).map(([k, v]) => `${humanKey(k)} ${humanValue(v)}`).join(', '))
    : String(value);
/** One row as "Name: value · Name: value", leading with its most identifying field. */
const describeRow = (row: unknown): string => !row || typeof row !== 'object' ? humanValue(row)
  : Object.entries(row).slice(0, 6).map(([k, v]) => `${humanKey(k)}: ${humanValue(v)}`).join(' · ') + (Object.keys(row).length > 6 ? ' · …' : '');

/**
 * Render a reviewable proposal card showing plain-English change counts, an expandable
 * readable list of what would change, and one-tap Approve / Dismiss.
 */
export function renderProposalCard(
  session: PageSession,
  item: ProposalItem,
  { workflowTopic = 'proposals', onResolved }: RenderProposalCardOptions = {},
) {
  adoptDesign(document, { page: false });
  useStyle('proposal-card-style', STYLE);
  const summary = item?.payload?.summary ?? { totalChanges: 0, inserted: 0, updated: 0, deleted: 0, tables: [] };
  const by = item.author ?? item.proposer ?? item.payload?.author;
  const at = item.createdAtMs ?? item.at ?? item.payload?.createdAtMs;

  const header = el('div.tendril-proposal-header', el('span.bubble', icon('inbox')),
    el('strong', item.title || 'Suggested changes',
      el('small', [
        `${summary.totalChanges} change${summary.totalChanges === 1 ? '' : 's'}`,
        summary.tables?.length ? `in ${summary.tables.map(table => typeof table === 'string' ? table : table.table).join(', ')}` : null,
        by ? `from ${String(by).slice(0, 12)}` : null,
        at ? timeAgo(at) : null,
      ].filter(Boolean).join(' · '))));
  // Kept for scripts: the compact "+inserted / ~updated / -deleted" line.
  const counts = el(
    'div.tendril-proposal-counts.tendril-proposal-badge',
    { title: `${summary.totalChanges} change${summary.totalChanges === 1 ? '' : 's'} (+${summary.inserted} / ~${summary.updated} / -${summary.deleted})` },
    summary.inserted ? badge(`${summary.inserted} added`, 'ok') : null,
    summary.updated ? badge(`${summary.updated} changed`, 'info') : null,
    summary.deleted ? badge(`${summary.deleted} removed`, 'danger') : null,
  );

  const list = el('ul');
  const line = (change: 'add' | 'update' | 'remove', mark: string, table: string, text: string) =>
    list.append(el('li', { dataset: { change } }, el('span.mark', mark), el('span', el('small', `${humanKey(table)} · `), text)));
  for (const tbl of item?.payload?.diff?.tables ?? []) {
    for (const row of tbl.inserted ?? []) line('add', '+', tbl.table, describeRow(row));
    for (const upd of tbl.updated ?? []) line('update', '~', tbl.table, upd.after ? describeRow(upd.after) : `${describeRow(upd.key)} updated`);
    for (const row of tbl.deleted ?? []) line('remove', '−', tbl.table, describeRow(row));
  }
  const details = el('details', el('summary', list.children.length ? 'See what would change' : 'No row details included'), list);

  const status = el('span', { role: 'status' });
  const approveBtn = el('button.ds-btn.sm', { type: 'button' }, icon('check'), 'Approve & apply');
  const dismissBtn = el('button.ds-btn.ghost.sm', { type: 'button' }, 'Dismiss');
  const busy = (value: boolean) => { approveBtn.disabled = value; dismissBtn.disabled = value; };
  approveBtn.addEventListener('click', async () => {
    busy(true); status.textContent = 'Applying…';
    try {
      const res = await approveSqlProposal(session, { id: item.id, workflowTopic });
      status.textContent = res.applied ? 'Applied.' : res.approvalPending ? 'Your approval is recorded. Waiting for the other reviewers.' : res.conflictRecorded ? 'The data changed during review. A conflict is saved for you to resolve.' : `Couldn’t apply: ${res.reason || 'the data changed meanwhile'}. Ask for a fresh suggestion.`;
      if (res.applied) toast('Changes applied');
      onResolved?.(res);
    } catch (err) { status.textContent = err instanceof Error ? err.message : String(err); busy(false); }
  });
  dismissBtn.addEventListener('click', async () => {
    busy(true);
    try {
      const res = await dismissSqlProposal(session, { id: item.id, workflowTopic });
      status.textContent = res.dismissed ? 'Dismissed.' : 'Couldn’t dismiss.';
      onResolved?.(res);
    } catch (err) { status.textContent = err instanceof Error ? err.message : String(err); busy(false); }
  });
  return el('section.tendril-proposal-card', header, counts, details, el('div.tendril-proposal-actions', approveBtn, dismissBtn, status));
}
