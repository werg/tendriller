// Unified Priority Attention Inbox (`tendril attention [--json]`).
//
// Aggregates what needs human attention across active standalone session pages and
// the repo's configured Project Hub:
//   - blocked agents (permission / question / paused)
//   - errored sessions
//   - pending approvals & open asks
//   - unread / unanswered chat messages
//   - orphaned Git worktrees
//   - recently completed sessions
//
// Sorted with the same deterministic priority weights as `@tendriller/kit/helpers/attention`.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { attachPage } from './agent.ts';
import type { Flags } from './args.ts';
import { findHubConfig, type HubView, type ProjectHub } from './hub.ts';
import { listInstances } from './page-publish.ts';
import { sweepLeases } from './session-leases.ts';
import { findSessionWorkspace, findWorkspace, openWorkspace, type Workspace } from './workspace.ts';

export type AttentionSeverity = 'blocked' | 'error' | 'approval' | 'mention' | 'orphan' | 'done';
export type AttentionKind = 'permission' | 'question' | 'auth' | 'review' | 'message' | 'status' | 'worktree' | 'network';

export interface CliAttentionItem {
  readonly id: string;
  readonly severity: AttentionSeverity;
  readonly kind: AttentionKind;
  readonly source: string;
  readonly pageSlug: string;
  readonly title: string;
  readonly summary?: string;
  readonly url?: string;
  readonly timestampMs?: number;
  readonly unread?: boolean;
}

export interface CliAttentionSummary {
  readonly total: number;
  readonly urgent: number;
  readonly blocked: number;
  readonly errors: number;
  readonly approvals: number;
  readonly mentions: number;
  readonly orphans: number;
  readonly done: number;
}

export interface CliAttentionReport {
  readonly summary: CliAttentionSummary;
  readonly items: readonly CliAttentionItem[];
  readonly sources: {
    readonly workspace: string | null;
    readonly hubSlug: string | null;
    readonly sessionSlugs: readonly string[];
  };
  readonly warnings: readonly string[];
}

const SEVERITY_WEIGHT: Readonly<Record<AttentionSeverity, number>> = {
  blocked: 600,
  error: 500,
  approval: 450,
  mention: 300,
  orphan: 200,
  done: 100,
};

const KIND_WEIGHT: Readonly<Record<AttentionKind, number>> = {
  permission: 50,
  auth: 45,
  network: 40,
  question: 35,
  review: 30,
  message: 20,
  worktree: 15,
  status: 10,
};

export function rankAttention(items: readonly CliAttentionItem[]): CliAttentionItem[] {
  return [...items].sort((a, b) => {
    const scoreA = SEVERITY_WEIGHT[a.severity] + KIND_WEIGHT[a.kind] + (a.unread ? 25 : 0);
    const scoreB = SEVERITY_WEIGHT[b.severity] + KIND_WEIGHT[b.kind] + (b.unread ? 25 : 0);
    if (scoreA !== scoreB) return scoreB - scoreA;
    const timeDiff = (b.timestampMs ?? 0) - (a.timestampMs ?? 0);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

function summarize(items: readonly CliAttentionItem[]): CliAttentionSummary {
  let blocked = 0;
  let errors = 0;
  let approvals = 0;
  let mentions = 0;
  let orphans = 0;
  let done = 0;
  for (const item of items) {
    if (item.severity === 'blocked') blocked++;
    else if (item.severity === 'error') errors++;
    else if (item.severity === 'approval') approvals++;
    else if (item.severity === 'mention') mentions++;
    else if (item.severity === 'orphan') orphans++;
    else if (item.severity === 'done') done++;
  }
  return {
    total: items.length,
    urgent: blocked + errors + approvals,
    blocked,
    errors,
    approvals,
    mentions,
    orphans,
    done,
  };
}

const kitModule = (workspace: Pick<Workspace, 'root'>, path: string): string => {
  const local = join(workspace.root, path);
  if (existsSync(local)) return pathToFileURL(local).href;
  const pkgPath = join(workspace.root, 'node_modules', '@tendriller', 'kit', path.replace(/^shared\//u, ''));
  if (existsSync(pkgPath)) return pathToFileURL(pkgPath).href;
  return `@tendriller/kit/${path.replace(/^shared\//u, '').replace(/\.mjs$/u, '')}`;
};

interface SessionLikeView {
  session?: { title?: string; state?: string } | null;
  status?: { text?: string; phase?: string; at?: number } | null;
  decisions?: readonly {
    id: string;
    kind: string;
    title: string;
    detail?: string | null;
    decision?: string | null;
    requestedAt?: number | null;
  }[];
}

async function inspectSessionPage(
  workspace: Workspace,
  slug: string,
  signal: AbortSignal | undefined,
  items: CliAttentionItem[],
  warnings: string[],
): Promise<void> {
  const timeout = AbortSignal.timeout(4000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const page = await workspace.page(slug).catch(() => null);
  const pageUrl = page?.open_url ?? page?.page_url ?? undefined;
  let owned: Awaited<ReturnType<typeof attachPage>> | undefined;
  try {
    owned = await attachPage(workspace, slug, { signal: combined });
    const { createCompanion } = await import(kitModule(workspace, 'shared/helpers/session-companion.mjs'));
    const companion = createCompanion(owned.session, { flushMs: 0 });
    const [view, inbox] = await Promise.all([
      companion.view().catch(() => null) as Promise<SessionLikeView | null>,
      companion.inbox().catch(() => []) as Promise<readonly { operationId: string; text: string; atMs?: number | null; kind?: string }[]>,
    ]);
    const label = view?.session?.title ?? slug;
    const phase = String(view?.status?.phase ?? '').toLowerCase();
    if (phase === 'blocked' || phase === 'waiting' || phase === 'paused') {
      items.push({
        id: `session:${slug}:status`,
        severity: 'blocked',
        kind: phase === 'waiting' ? 'question' : 'permission',
        source: `session/${slug}`,
        pageSlug: slug,
        title: `${label} is ${phase}`,
        summary: view?.status?.text ?? undefined,
        url: pageUrl,
        timestampMs: view?.status?.at ?? undefined,
        unread: true,
      });
    } else if (phase === 'error' || phase === 'failed') {
      items.push({
        id: `session:${slug}:error`,
        severity: 'error',
        kind: 'status',
        source: `session/${slug}`,
        pageSlug: slug,
        title: `${label} reported an error`,
        summary: view?.status?.text ?? undefined,
        url: pageUrl,
        timestampMs: view?.status?.at ?? undefined,
        unread: true,
      });
    }
    for (const d of view?.decisions ?? []) {
      if (d.decision) continue;
      items.push({
        id: `session:${slug}:ask:${d.id}`,
        severity: 'approval',
        kind: d.kind === 'approval' ? 'permission' : 'question',
        source: `session/${slug}`,
        pageSlug: slug,
        title: d.title,
        summary: d.detail ?? undefined,
        url: pageUrl,
        timestampMs: d.requestedAt ?? undefined,
        unread: true,
      });
    }
    for (const msg of inbox) {
      items.push({
        id: `session:${slug}:msg:${msg.operationId}`,
        severity: 'mention',
        kind: 'message',
        source: `session/${slug}`,
        pageSlug: slug,
        title: `Unread message on ${label}`,
        summary: String(msg.text ?? '').replace(/\s+/gu, ' ').slice(0, 140),
        url: pageUrl,
        timestampMs: msg.atMs ?? undefined,
        unread: true,
      });
    }
  } catch (error) {
    const code = (error as { code?: string })?.code;
    warnings.push(`session/${slug}: ${code === 'OWNER_UNREACHABLE' ? 'agent daemon not running' : (error instanceof Error ? error.message : String(error))}`);
  } finally {
    await owned?.detach().catch(() => {});
  }
}

interface DetailedHubView extends HubView {
  activeSessions: (HubView['activeSessions'][number] & {
    phase?: string;
    statusText?: string;
    title?: string;
    updatedAt?: number;
  })[];
  orphanedWorktrees: {
    id?: string;
    path?: string;
    branch?: string | null;
    repoId?: string;
    dirty?: boolean;
  }[];
  decisions?: readonly {
    id: string;
    kind: string;
    title: string;
    detail?: string | null;
    decision?: string | null;
    requestedAt?: number | null;
  }[];
}

async function inspectHubPage(
  workspace: Workspace,
  slug: string,
  signal: AbortSignal | undefined,
  items: CliAttentionItem[],
  warnings: string[],
): Promise<void> {
  const timeout = AbortSignal.timeout(4000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const page = await workspace.page(slug).catch(() => null);
  const baseUrl = page?.open_url ?? page?.page_url ?? undefined;
  let owned: Awaited<ReturnType<typeof attachPage>> | undefined;
  try {
    owned = await attachPage(workspace, slug, { signal: combined });
    const { createProjectHub } = await import(kitModule(workspace, 'shared/helpers/project-hub.mjs')) as {
      createProjectHub: (session: Awaited<ReturnType<typeof attachPage>>['session']) => ProjectHub;
    };
    const hub = createProjectHub(owned.session);
    const [view, inbox] = await Promise.all([
      hub.view() as Promise<DetailedHubView>,
      hub.chat.inbox({}).catch(() => []) as Promise<readonly { operationId: string; text: string; room?: string; fromHandle?: string; atMs?: number | null }[]>,
    ]);

    for (const s of view.activeSessions ?? []) {
      const phase = String(s.phase ?? '').toLowerCase();
      const ch = s.channel ? `#/chat/${s.channel}` : '';
      const url = baseUrl ? `${baseUrl}${ch}` : undefined;
      if (phase === 'blocked' || phase === 'waiting' || phase === 'paused') {
        items.push({
          id: `hub:${slug}:session:${s.id}`,
          severity: 'blocked',
          kind: phase === 'waiting' ? 'question' : 'permission',
          source: `hub/${slug}/@${s.handle}`,
          pageSlug: slug,
          title: `@${s.handle} is ${phase}`,
          summary: s.statusText ?? s.title ?? undefined,
          url,
          timestampMs: s.updatedAt,
          unread: true,
        });
      } else if (phase === 'error' || phase === 'failed') {
        items.push({
          id: `hub:${slug}:session-err:${s.id}`,
          severity: 'error',
          kind: 'status',
          source: `hub/${slug}/@${s.handle}`,
          pageSlug: slug,
          title: `@${s.handle} errored`,
          summary: s.statusText ?? s.title ?? undefined,
          url,
          timestampMs: s.updatedAt,
          unread: true,
        });
      }
    }

    for (const action of view.hostActions ?? []) {
      if (action.status !== 'pending' && action.status !== 'awaiting_approval') continue;
      items.push({
        id: `hub:${slug}:action:${action.id}`,
        severity: 'approval',
        kind: action.kind === 'review' ? 'review' : 'permission',
        source: `hub/${slug}`,
        pageSlug: slug,
        title: `Pending ${action.kind} action (${action.id})`,
        summary: action.targetMachine ? `Target machine: ${action.targetMachine}` : undefined,
        url: baseUrl ? `${baseUrl}#/overview` : undefined,
        unread: true,
      });
    }

    for (const d of view.decisions ?? []) {
      if (d.decision) continue;
      items.push({
        id: `hub:${slug}:ask:${d.id}`,
        severity: 'approval',
        kind: d.kind === 'approval' ? 'permission' : 'question',
        source: `hub/${slug}`,
        pageSlug: slug,
        title: d.title,
        summary: d.detail ?? undefined,
        url: baseUrl ? `${baseUrl}#/overview` : undefined,
        timestampMs: d.requestedAt ?? undefined,
        unread: true,
      });
    }

    for (const msg of inbox) {
      const room = msg.room ?? 'main';
      items.push({
        id: `hub:${slug}:msg:${msg.operationId}`,
        severity: 'mention',
        kind: 'message',
        source: `hub/${slug}/#${room}`,
        pageSlug: slug,
        title: `${msg.fromHandle ? `@${msg.fromHandle}` : 'Message'} in #${room}`,
        summary: String(msg.text ?? '').replace(/\s+/gu, ' ').slice(0, 140),
        url: baseUrl ? `${baseUrl}#/chat/${room}` : undefined,
        timestampMs: msg.atMs ?? undefined,
        unread: true,
      });
    }

    for (const wt of view.orphanedWorktrees ?? []) {
      const name = wt.branch || wt.path || wt.id || 'worktree';
      items.push({
        id: `hub:${slug}:orphan:${wt.id ?? name}`,
        severity: 'orphan',
        kind: 'worktree',
        source: `hub/${slug}`,
        pageSlug: slug,
        title: `Orphaned worktree: ${name}${wt.dirty ? ' (dirty)' : ''}`,
        summary: wt.path,
        url: baseUrl ? `${baseUrl}#/worktrees` : undefined,
      });
    }
  } catch (error) {
    const code = (error as { code?: string })?.code;
    warnings.push(`hub/${slug}: ${code === 'OWNER_UNREACHABLE' ? 'agent daemon not running' : (error instanceof Error ? error.message : String(error))}`);
  } finally {
    await owned?.detach().catch(() => {});
  }
}

export async function collectAttention(
  flags: Flags,
  { cwd = process.cwd(), workspaceDir, signal }: { cwd?: string; workspaceDir?: string; signal?: AbortSignal } = {},
): Promise<CliAttentionReport> {
  const resolvedCwd = resolve(cwd);
  const warnings: string[] = [];
  const items: CliAttentionItem[] = [];
  const wsRoot = workspaceDir ?? findWorkspace({ cwd: resolvedCwd }) ?? findSessionWorkspace({ cwd: resolvedCwd });

  if (!wsRoot) {
    warnings.push('No Tendriller workspace found. Run `tendril workspace default <dir>` or pass --workspace DIR.');
    return {
      summary: summarize(items),
      items,
      sources: { workspace: null, hubSlug: null, sessionSlugs: [] },
      warnings,
    };
  }

  let workspace: Workspace;
  try {
    workspace = await openWorkspace({ root: wsRoot });
  } catch (error) {
    warnings.push(`Could not open workspace ${wsRoot}: ${error instanceof Error ? error.message : String(error)}`);
    return {
      summary: summarize(items),
      items,
      sources: { workspace: wsRoot, hubSlug: null, sessionSlugs: [] },
      warnings,
    };
  }

  // Resolve configured Project Hub (via --page or .tendriller/hub*.json)
  let hubSlug: string | null = null;
  try {
    if (flags.page) {
      hubSlug = (await workspace.page(flags.page)).slug;
    } else {
      const found = await findHubConfig(resolvedCwd);
      const ref = found?.config.pageId ?? found?.config.slug;
      if (ref) {
        const page = await workspace.page(ref).catch(() => null);
        hubSlug = page?.slug ?? null;
      }
    }
  } catch { /* no hub configured */ }

  // Active standalone session pages from active leases + recent session instances
  const sessionSlugs = new Set<string>();
  try {
    const swept = await sweepLeases(workspace);
    for (const lease of swept.active) {
      if (lease.slug && lease.slug !== hubSlug && !lease.sessionId.startsWith('hub')) {
        sessionSlugs.add(lease.slug);
      }
    }
  } catch { /* ignore lease sweep failure */ }

  try {
    const instances = await listInstances(workspace.root);
    for (const inst of instances) {
      if (inst.session && inst.slug !== hubSlug && sessionSlugs.size < 8) {
        sessionSlugs.add(inst.slug);
      }
    }
  } catch { /* ignore instance listing failure */ }

  const jobs: Promise<void>[] = [];
  if (hubSlug) {
    jobs.push(inspectHubPage(workspace, hubSlug, signal, items, warnings));
  }
  for (const slug of sessionSlugs) {
    jobs.push(inspectSessionPage(workspace, slug, signal, items, warnings));
  }
  await Promise.all(jobs);

  const ranked = rankAttention(items);
  return {
    summary: summarize(ranked),
    items: ranked,
    sources: {
      workspace: workspace.root,
      hubSlug,
      sessionSlugs: [...sessionSlugs].sort(),
    },
    warnings,
  };
}

export function formatAttentionText(report: CliAttentionReport): string {
  const { summary, items, warnings } = report;
  const lines: string[] = [];
  if (items.length === 0) {
    lines.push('All clear — no blocked agents, pending approvals, unread messages, or orphaned worktrees.');
  } else {
    lines.push(
      `Priority Attention (${summary.total} total · ${summary.urgent} urgent: ${summary.blocked} blocked, ${summary.errors} errors, ${summary.approvals} approvals, ${summary.mentions} unread, ${summary.orphans} orphans)`,
      '',
    );
    const sevWidth = 9;
    const srcWidth = Math.min(28, Math.max(12, ...items.map(i => i.source.length)));
    for (const item of items) {
      const badge = `[${item.severity.toUpperCase()}]`.padEnd(sevWidth + 2);
      const src = item.source.slice(0, srcWidth).padEnd(srcWidth);
      const detail = item.summary ? ` — ${item.summary}` : '';
      lines.push(`  ${badge} ${src}  ${item.title}${detail}`);
      if (item.url) lines.push(`  ${' '.repeat(sevWidth + 2 + srcWidth + 2)}${item.url}`);
    }
  }
  if (warnings.length > 0) {
    lines.push('', 'Notes:', ...warnings.map(w => `  - ${w}`));
  }
  return lines.join('\n');
}

/** Top-level `tendril attention [--json]` command handler. */
export async function attentionCommand(
  flags: Flags,
  options: { cwd?: string; workspaceDir?: string; signal?: AbortSignal } = {},
): Promise<{ data: CliAttentionReport; text: string }> {
  const report = await collectAttention(flags, options);
  return { data: report, text: formatAttentionText(report) };
}
