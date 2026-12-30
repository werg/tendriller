// Browser-native "Customize with AI" panel for autonomous self-evolving Tendriller pages.
// Dispatches customization prompts to a connected agent (or Hosted MCP), discovers live
// `proposal-*` branches (with verifiable `buildAttestation` status), and offers 1-click
// preview (`#~proposal-*` / `~proposal-*/`), promote to `main`, or discard.
import { branchUrl, sessionBranch } from './branch-view.ts';
import type { BuildAttestation, OpenedRelease, ReleaseRecord } from './branch-view.ts';

export type { BuildAttestation, OpenedRelease, ReleaseRecord };

export const CUSTOMIZE_REQUEST_KIND = 'customize_request';

const BRANCH_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

const messageOf = (error: unknown): string | undefined =>
  (error as { message?: string } | null | undefined)?.message;

/** The page owner's session, as this module uses it. */
export interface OwnerSession {
  extensions?: { call: (method: string, args?: readonly unknown[]) => Promise<unknown> } | null;
  command?: (name: string, input: unknown, options?: { operationId?: string }) => Promise<{ materialized?: () => Promise<unknown> } | null | undefined>;
  onChange?: (listener: () => void) => (() => void) | undefined;
}

/** What `privatePub.list` answers. */
export interface Publications {
  publicationsByGroup?: Record<string, { branches?: Record<string, { revision?: number; current?: ReleaseRecord } | undefined> } | undefined>;
}

/** A `proposal-*` branch. A public one states no revision, tree, time or attestation. */
export interface Proposal {
  kind: 'private' | 'public';
  group: string;
  branch: string;
  revision: number | null;
  treeRoot: string | null;
  timestampMs: number | null;
  buildAttestation: Partial<BuildAttestation> | null;
  previewUrl: string;
}

/** An encrypted promotion also carries what `privatePub.publish` answered. */
export interface Promotion {
  promoted: true;
  encrypted: boolean;
  from: string;
  to: string;
  group?: string;
  [published: string]: unknown;
}

export interface CustomizeRequest {
  kind: string;
  branch: string;
  baseBranch: string;
  prompt: string;
  requestedAtMs: number;
}

export interface ListProposalBranchesOptions {
  session?: OwnerSession | null;
  runtime?: Window['tendril'] | null;
  prefix?: string;
}

export interface PromoteProposalBranchOptions {
  branch?: string;
  targetBranch?: string;
  group?: string;
}

export interface DiscardProposalBranchOptions {
  branch?: string;
  group?: string;
}

export interface MountCustomizePanelOptions {
  session?: OwnerSession | null;
  runtime?: Window['tendril'] | null;
  /** The agent a request is addressed to. */
  targetHandle?: string | null;
  /** Default: an `agentMessage`. */
  onSendRequest?: ((request: CustomizeRequest) => unknown) | null;
  /** Default: navigate to it. */
  onPreviewBranch?: ((proposal: Proposal) => unknown) | null;
  /** Adds a Diff button. */
  onCompareBranch?: ((proposal: Proposal) => unknown) | null;
  onApproved?: ((promotion: Promotion, proposal: Proposal) => unknown) | null;
  onDiscarded?: ((proposal: Proposal) => unknown) | null;
  title?: string;
  placeholder?: string;
  collapsed?: boolean;
}

export interface CustomizePanelHandle {
  refresh: () => Promise<Proposal[]>;
  unmount: () => void;
}

/** Derive a clean, unique proposal branch slug from a user prompt. */
export function proposalBranchId(prompt: string | null | undefined = ''): string {
  const words = String(prompt ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 26)
    .replace(/-+$/gu, '');
  const suffix = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/gu, '').slice(0, 6)
    : Math.random().toString(36).slice(2, 8));
  const candidate = `proposal-${words ? `${words}-` : ''}${suffix}`;
  return BRANCH_RE.test(candidate) ? candidate : `proposal-${suffix}`;
}

/**
 * List active `proposal-*` branches across both encrypted private releases (`privatePub.list`)
 * and public published branches (`sessionBranch()`).
 */
export async function listProposalBranches({
  session = null,
  runtime = typeof window !== 'undefined' ? window.tendril : null,
  prefix = 'proposal-',
}: ListProposalBranchesOptions = {}): Promise<Proposal[]> {
  const proposals: Proposal[] = [];
  const seen = new Set<string>();
  if (typeof session?.extensions?.call === 'function') {
    const listed = (await session.extensions.call('privatePub.list', []).catch(() => null)) as Publications | null;
    for (const [group, state] of Object.entries(listed?.publicationsByGroup ?? {})) {
      for (const [branch, entry] of Object.entries(state?.branches ?? {})) {
        if (!branch.startsWith(prefix) || !entry?.current) continue;
        const key = `private:${group}:${branch}`;
        if (seen.has(key)) continue;
        seen.add(key);
        proposals.push({
          kind: 'private',
          group,
          branch,
          revision: entry.revision ?? 1,
          treeRoot: entry.current.treeRoot ?? null,
          timestampMs: entry.current.timestampMs ?? null,
          buildAttestation: entry.current.buildAttestation ?? null,
          previewUrl: `#~${encodeURIComponent(branch)}`,
        });
      }
    }
  }
  const info = sessionBranch(runtime);
  for (const name of Array.isArray(info?.readable) ? info.readable : []) {
    if (!String(name).startsWith(prefix)) continue;
    if (proposals.some(p => p.branch === name)) continue;
    proposals.push({
      kind: 'public',
      group: 'public',
      branch: name,
      revision: null,
      treeRoot: null,
      timestampMs: null,
      buildAttestation: null,
      previewUrl: branchUrl(name, { runtime, explicit: true }),
    });
  }
  proposals.sort((a, b) => (b.timestampMs ?? 0) - (a.timestampMs ?? 0) || a.branch.localeCompare(b.branch));
  return proposals;
}

/**
 * Promote a reviewed proposal branch (`proposal-*`) onto `targetBranch` (default `'main'`).
 * On encrypted pages, opens the proposal's decrypted files and republishes them on `targetBranch`
 * preserving its `buildAttestation`.
 */
export async function promoteProposalBranch(
  session: OwnerSession | null | undefined,
  { branch, targetBranch = 'main', group = 'default' }: PromoteProposalBranchOptions = {},
): Promise<Promotion> {
  if (!branch || !BRANCH_RE.test(branch)) {
    throw Object.assign(new Error(`Invalid proposal branch: ${branch}`), { code: 'proposal_branch_invalid' });
  }
  if (typeof session?.extensions?.call !== 'function') {
    throw Object.assign(new Error('Promoting a proposal branch requires an attached page owner session.'), { code: 'owner_required' });
  }
  const listed = (await session.extensions.call('privatePub.list', []).catch(() => null)) as Publications | null;
  const entry = listed?.publicationsByGroup?.[group]?.branches?.[branch]?.current ?? null;
  if (entry) {
    const opened = (await session.extensions.call('privatePub.open', [{ release: entry }])) as OpenedRelease;
    const files = (opened.files ?? []).map(f => ({
      path: f.path,
      bytes: f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes),
      type: f.type,
    }));
    const promoted = (await session.extensions.call('privatePub.publish', [{
      files,
      entry: opened.entry ?? entry.entry,
      css: opened.css ?? entry.css ?? [],
      params: opened.params ?? entry.params ?? {},
      ...(entry.buildAttestation ? { buildAttestation: { ...entry.buildAttestation, promotedFrom: branch } } : {}),
      group,
      branch: targetBranch,
    }])) as Record<string, unknown> | null | undefined;
    await session.extensions.call('privatePub.unpublish', [{ group, branch }]).catch(() => {});
    return { promoted: true, encrypted: true, from: branch, to: targetBranch, group, ...promoted };
  }
  // Public branch route promotion fallback.
  await session.extensions.call('branches.route', ['default', branch]);
  return { promoted: true, encrypted: false, from: branch, to: 'default' };
}

/** Discard / unpublish a proposal branch. */
export async function discardProposalBranch(
  session: OwnerSession | null | undefined,
  { branch, group = 'default' }: DiscardProposalBranchOptions = {},
): Promise<unknown> {
  if (!branch || !BRANCH_RE.test(branch)) {
    throw Object.assign(new Error(`Invalid proposal branch: ${branch}`), { code: 'proposal_branch_invalid' });
  }
  if (typeof session?.extensions?.call !== 'function') {
    throw Object.assign(new Error('Discarding a proposal requires an attached page owner session.'), { code: 'owner_required' });
  }
  return session.extensions.call('privatePub.unpublish', [{ group, branch }]);
}

/**
 * Mount a reusable "Customize with AI" panel into `container`.
 * Works on both public and encrypted Tendrils with zero external dependencies.
 */
export function mountCustomizePanel(
  container: Element | null | undefined,
  {
    session = null,
    runtime = typeof window !== 'undefined' ? window.tendril : null,
    targetHandle = null,
    onSendRequest = null,
    onPreviewBranch = null,
    onCompareBranch = null,
    onApproved = null,
    onDiscarded = null,
    title = 'Customize with AI',
    placeholder = 'Describe a UI or workflow change (e.g. "Add a Kanban board tab and CSV export")…',
    collapsed = false,
  }: MountCustomizePanelOptions = {},
): CustomizePanelHandle {
  if (!container) return { refresh: async () => [], unmount() {} };

  const section = document.createElement('section');
  section.className = 'tendril-customize-panel';
  section.setAttribute('aria-label', title);
  section.style.cssText = 'border:1px solid var(--ds-line-strong,rgba(128,128,128,.28));border-radius:12px;padding:12px 14px;background:var(--ds-surface,Canvas);color:var(--ds-ink,CanvasText);font:13.5px/1.45 var(--ds-font,system-ui,sans-serif)';

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.textContent = collapsed ? 'Expand' : 'Hide';
  toggleBtn.style.cssText = 'font:600 12px/1 var(--ds-font,system-ui,sans-serif);padding:5px 9px;border-radius:8px;border:1px solid var(--ds-line-strong,rgba(128,128,128,.3));background:transparent;color:inherit;cursor:pointer';
  header.append(heading, toggleBtn);

  const body = document.createElement('div');
  body.hidden = Boolean(collapsed);

  const form = document.createElement('form');
  form.style.cssText = 'display:flex;flex-direction:column;gap:8px';
  const textarea = document.createElement('textarea');
  textarea.rows = 2;
  textarea.placeholder = placeholder;
  textarea.setAttribute('aria-label', 'Customization request');
  textarea.style.cssText = 'width:100%;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid var(--ds-line-strong,rgba(128,128,128,.3));background:var(--ds-bg,Canvas);color:inherit;font:inherit;resize:vertical';

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap';
  const statusEl = document.createElement('span');
  statusEl.style.cssText = 'font-size:12px;opacity:.78';
  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.textContent = 'Propose change';
  submitBtn.style.cssText = 'font:600 12.5px/1 var(--ds-font,system-ui,sans-serif);padding:7px 12px;border-radius:8px;border:0;background:var(--ds-accent,#165c43);color:#fff;cursor:pointer';
  row.append(statusEl, submitBtn);
  form.append(textarea, row);

  const listWrap = document.createElement('div');
  listWrap.style.cssText = 'margin-top:10px;display:flex;flex-direction:column;gap:6px';

  body.append(form, listWrap);
  section.append(header, body);
  container.appendChild(section);

  toggleBtn.addEventListener('click', () => {
    body.hidden = !body.hidden;
    toggleBtn.textContent = body.hidden ? 'Expand' : 'Hide';
  });

  const renderProposals = (proposals: Proposal[]): void => {
    listWrap.innerHTML = '';
    if (!proposals.length) return;
    const label = document.createElement('div');
    label.textContent = `Live proposals (${proposals.length})`;
    label.style.cssText = 'font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;opacity:.7';
    listWrap.appendChild(label);

    for (const item of proposals) {
      const card = document.createElement('div');
      card.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:7px 10px;border-radius:9px;border:1px solid var(--ds-line,rgba(128,128,128,.22))';

      const info = document.createElement('div');
      info.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap';
      const nameEl = document.createElement('code');
      nameEl.textContent = item.branch;
      info.appendChild(nameEl);
      if (item.buildAttestation?.sourceCommit) {
        const badge = document.createElement('span');
        badge.textContent = `Attested · ${String(item.buildAttestation.sourceCommit).slice(0, 7)}`;
        badge.style.cssText = 'font-size:11px;padding:2px 6px;border-radius:999px;background:rgba(22,92,67,.14);color:var(--ds-accent,#165c43);font-weight:600';
        info.appendChild(badge);
      }

      const actions = document.createElement('div');
      actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
      const mkBtn = (text: string, primary = false): HTMLButtonElement => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = text;
        b.style.cssText = primary
          ? 'font:600 12px/1 var(--ds-font,system-ui,sans-serif);padding:5px 9px;border-radius:7px;border:0;background:var(--ds-accent,#165c43);color:#fff;cursor:pointer'
          : 'font:600 12px/1 var(--ds-font,system-ui,sans-serif);padding:5px 9px;border-radius:7px;border:1px solid var(--ds-line-strong,rgba(128,128,128,.3));background:transparent;color:inherit;cursor:pointer';
        return b;
      };

      const previewBtn = mkBtn('Preview');
      previewBtn.addEventListener('click', () => {
        if (typeof onPreviewBranch === 'function') {
          onPreviewBranch(item);
          return;
        }
        if (item.kind === 'private') {
          location.hash = `~${encodeURIComponent(item.branch)}`;
          location.reload();
        } else {
          location.assign(item.previewUrl);
        }
      });
      actions.appendChild(previewBtn);

      if (typeof onCompareBranch === 'function') {
        const diffBtn = mkBtn('Diff');
        diffBtn.addEventListener('click', () => onCompareBranch(item));
        actions.appendChild(diffBtn);
      }

      const approveBtn = mkBtn('Approve & Promote', true);
      approveBtn.addEventListener('click', async () => {
        approveBtn.disabled = true;
        statusEl.textContent = `Promoting ${item.branch}…`;
        try {
          const res = await promoteProposalBranch(session, { branch: item.branch, group: item.group });
          statusEl.textContent = `Promoted ${item.branch} to main.`;
          onApproved?.(res, item);
          await refresh();
        } catch (err) {
          statusEl.textContent = `Promote failed: ${messageOf(err) ?? err}`;
        } finally {
          approveBtn.disabled = false;
        }
      });

      const discardBtn = mkBtn('Discard');
      discardBtn.addEventListener('click', async () => {
        discardBtn.disabled = true;
        try {
          await discardProposalBranch(session, { branch: item.branch, group: item.group });
          statusEl.textContent = `Discarded ${item.branch}.`;
          onDiscarded?.(item);
          await refresh();
        } catch (err) {
          statusEl.textContent = `Discard failed: ${messageOf(err) ?? err}`;
        } finally {
          discardBtn.disabled = false;
        }
      });

      actions.append(approveBtn, discardBtn);
      card.append(info, actions);
      listWrap.appendChild(card);
    }
  };

  let stopped = false;
  const refresh = async (): Promise<Proposal[]> => {
    if (stopped) return [];
    const proposals = await listProposalBranches({ session, runtime }).catch((): Proposal[] => []);
    if (!stopped) renderProposals(proposals);
    return proposals;
  };

  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    const prompt = textarea.value.trim();
    if (!prompt) return;
    submitBtn.disabled = true;
    const branch = proposalBranchId(prompt);
    const activeInfo = sessionBranch(runtime);
    const baseBranch = runtime?.privateApp?.branch ?? activeInfo?.id ?? 'main';
    const request: CustomizeRequest = {
      kind: CUSTOMIZE_REQUEST_KIND,
      branch,
      baseBranch,
      prompt,
      requestedAtMs: Date.now(),
    };
    statusEl.textContent = `Sending customization request (${branch})…`;
    try {
      if (typeof onSendRequest === 'function') {
        await onSendRequest(request);
      } else if (typeof session?.command === 'function') {
        const op = await session.command('agentMessage', {
          channel: 'chat',
          to: targetHandle ? [targetHandle] : [],
          text: `Customize page on branch \`${branch}\`: ${prompt}\n\nCommit the change to the source branch \`${branch}\`, check that it builds (\`tendril source check\`), and publish it as a preview: \`tendril source publish <page> --branch ${branch}\`.`,
          data: request,
          expectReply: true,
        }, { operationId: `customize-${branch}` });
        if (typeof op?.materialized === 'function') await op.materialized();
      } else {
        throw new Error('No agent messaging route is available on this session.');
      }
      textarea.value = '';
      statusEl.textContent = `Requested on ${branch}. Waiting for agent preview…`;
    } catch (err) {
      statusEl.textContent = `Could not send request: ${messageOf(err) ?? err}`;
    } finally {
      submitBtn.disabled = false;
    }
  });

  const stopChange = session?.onChange?.(() => { void refresh(); });
  void refresh();

  return {
    refresh,
    unmount(): void {
      stopped = true;
      try { stopChange?.(); } catch {}
      section.remove();
    },
  };
}
