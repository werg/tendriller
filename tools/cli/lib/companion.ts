// `tendril session …`: per-session companion pages across Claude Code, Codex, Antigravity
// and other agentic coding harnesses, with ref-counted on-demand shared client lifecycle.
//
// A session is an agent conversation (Claude Code session_id, Codex thread/session_id,
// Antigravity conversationId, or TENDRIL_SESSION). Its page is a template instance whose
// instance.json records `session.id`. Active sessions hold leases in `.tendriller/sessions/leases/`;
// when no standing `tendril agent run` is running, the first session spawns one `--on-demand`
// shared daemon that shuts down cleanly once every session closes.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { createCompanion } from '@tendriller/kit/helpers/session-companion';
import { samePrincipal } from '@tendriller/core/principal';
import { attachPage } from './agent.ts';
import type { AttachedSession } from './agent.ts';
import type { Flags } from './args.ts';
import { beginListening, confirmListening } from './page-listening.ts';
import { createPageFromTemplate, detectRepoRoot, findSessionInstance, listInstances, listTemplates, rawParams } from './page-publish.ts';
import { readInstance } from './template-registry.ts';
import {
  acquireLease,
  ensureAgentRunning,
  isAgentSocketReachable,
  isStandaloneBinary,
  readDaemonState,
  releaseLease,
  sweepLeases,
  touchLease,
  writeCliLaunchers,
} from './session-leases.ts';
import { collectUpgradeAdvisories, formatUpgradeAdvisoriesNotice } from './upgrade-advisories.ts';
import { readEffectiveConfigSync } from './config-cascade.ts';
import { emitOscStatus, phaseToOscState } from './osc-status.ts';
import { maybePrintTerminalQr } from './terminal-qr.ts';
import { agentBio, agentHandle } from './workspace.ts';
import type { Workspace } from './workspace.ts';

/** What the attached session's `command` answers. */
export type StoredOperation = Awaited<ReturnType<NonNullable<AttachedSession['command']>>>;
export type Companion = ReturnType<typeof createCompanion<StoredOperation>>;
export type TemplateListing = Awaited<ReturnType<typeof listTemplates>>[number];

/** A member of the page's roster, used to identify who sent each incoming message. */
export interface PageMember {
  readonly principalHex?: string | null;
  readonly principalId?: string | null;
  readonly publicKey?: string | null;
  readonly displayName?: string | null;
  readonly label?: string | null;
  readonly handle?: string | null;
  readonly role?: string | null;
  readonly accountId?: string | null;
}

/** A page or Hub message as a hook or waiter reads it. */
export interface PageMessage {
  author?: string;
  authorName?: string | null;
  authorRole?: string | null;
  operationId: string;
  atMs?: number | null;
  kind?: string;
  action?: string;
  text: string;
  room?: string;
  fromHandle?: string;
  decision?: { id?: string | null; decision?: string };
  context?: { label?: unknown; data?: unknown };
}

export interface HubLink {
  slug: string;
  sessionId?: string;
  handle?: string;
  channel?: string;
}

/** `.tendriller/sessions/<hash>.json`: what this device remembers of one agent session. */
export interface SessionRecord {
  id: string;
  host?: string;
  cwd?: string;
  slug?: string;
  pageUrl?: string | null;
  startedAt?: string;
  endedAt?: string;
  seenAt?: string;
  source?: string;
  checkedAt?: number;
  delivered?: string[];
  hub?: HubLink;
  /** `session start <slug>` named this page: it is this conversation's page, made for it or not. */
  named?: boolean;
}

/** The JSON a harness writes to a hook's stdin; hosts differ in which fields they send. */
export interface HookInput {
  session_id?: unknown;
  conversationId?: unknown;
  hookEventName?: unknown;
  hook_event_name?: unknown;
  turn_id?: unknown;
  cwd?: string;
  source?: string;
  reason?: string;
  fullyIdle?: boolean;
  invocationNum?: number;
  stop_hook_active?: boolean;
  continuationActive?: boolean;
}

/** The companion page of a session. */
export interface CompanionRef {
  slug: string;
  session?: { id?: string } | null;
  /** A page that is not a session's own dashboard: ending the conversation leaves it as it is. */
  lasting?: boolean;
}

interface HookEntry {
  hooks?: { command?: unknown }[];
  command?: unknown;
}
type HookMap = Record<string, HookEntry[]>;
type RunCompanion = <T>(fn: (companion: Companion) => T | Promise<T>) => Promise<T>;

const fail = (code: string, message: string, exit = 64) => Object.assign(Error(message), { code, exit });
const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/u;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/** The workspace's own copy of a starter helper (its kit), so page and CLI share one domain. */
const kitModule = (workspace: Pick<Workspace, 'root'>, path: string): string => {
  const local = join(workspace.root, path);
  if (existsSync(local)) return pathToFileURL(local).href;
  const pkgPath = join(workspace.root, 'node_modules', '@tendriller', 'kit', path.replace(/^shared\//, ''));
  if (existsSync(pkgPath)) return pathToFileURL(pkgPath).href;
  return `@tendriller/kit/${path.replace(/^shared\//, '').replace(/\.mjs$/, '')}`;
};
const sessionFile = (workspace: Workspace, id: string): string => join(workspace.paths.secret, 'sessions', `${sha(id).slice(0, 32)}.json`);

/** The session id: --agent-session, then the harness's own variable, then TENDRIL_SESSION. */
export function sessionIdFrom(flags: Flags = {}, env: NodeJS.ProcessEnv = process.env): string | null {
  const id = flags['agent-session']
    ?? env.CLAUDE_CODE_SESSION_ID
    ?? env.CODEX_THREAD_ID
    ?? env.CODEX_SESSION_ID
    ?? env.ANTIGRAVITY_CONVERSATION_ID
    ?? env.TENDRIL_SESSION;
  if (id === undefined || id === '') return null;
  if (!SESSION_ID.test(String(id))) throw fail('session_id_invalid', 'A session id is 1-200 characters of letters, digits and . _ : -.');
  return String(id);
}

/** Which agent host runs this shell, from the variables each host sets. */
export function detectHost(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE) return 'claude-code';
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.CODEX_SANDBOX) return 'codex';
  if (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_LS_ADDRESS) return 'antigravity';
  return env.TENDRIL_SESSION_HOST || 'agent';
}

function normalizeHarness(value: string | undefined, input: HookInput = {}, env: NodeJS.ProcessEnv = process.env): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'claude' || raw === 'claude-code') return 'claude-code';
  if (raw === 'codex') return 'codex';
  if (raw === 'antigravity' || raw === 'agy') return 'antigravity';
  if (typeof input.conversationId === 'string' || typeof input.hookEventName === 'string') return 'antigravity';
  if (typeof input.session_id === 'string') {
    if (typeof input.turn_id === 'string' || env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.CODEX_SANDBOX) return 'codex';
    return 'claude-code';
  }
  const detected = detectHost(env);
  if (detected !== 'agent') return detected;
  return 'claude-code';
}

function repoRoot(cwd: string): string {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || detectRepoRoot(cwd) || cwd; }
  catch { return detectRepoRoot(cwd) ?? cwd; }
}

function parseMetaFlags(flags: Flags = {}): Record<string, unknown> | null {
  let meta: Record<string, unknown> | null = null;
  if (flags.meta !== undefined) {
    try {
      const parsed: unknown = JSON.parse(String(flags.meta));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw fail('meta_invalid', '--meta must be a JSON object.');
      }
      meta = { ...(parsed as Record<string, unknown>) };
    } catch (error) {
      if ((error as { code?: string }).code === 'meta_invalid') throw error;
      throw fail('meta_invalid', '--meta must be a valid JSON object.');
    }
  }
  if (flags.severity !== undefined) {
    meta = { ...(meta ?? {}), severity: String(flags.severity).trim() };
  }
  if (flags.file !== undefined) {
    meta = { ...(meta ?? {}), file: String(flags.file).trim() };
  }
  return meta;
}

export async function readSessionRecord(workspace: Workspace, id: string): Promise<SessionRecord | null> {
  try { return JSON.parse(await readFile(sessionFile(workspace, id), 'utf8')) as SessionRecord; } catch { return null; }
}

export async function writeSessionRecord(workspace: Workspace, id: string, record: SessionRecord): Promise<void> {
  const path = sessionFile(workspace, id);
  await mkdir(join(workspace.paths.secret, 'sessions'), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify(record) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}
const readRecord = readSessionRecord;
const writeRecord = writeSessionRecord;

/** The page of a conversation: the one it named with `session start <slug>`, else the one made for it. */
async function conversationPage(workspace: Workspace, id: string): Promise<CompanionRef | null> {
  const record = await readRecord(workspace, id);
  if (!record?.named || !record.slug) return findSessionInstance(workspace.root, id);
  const instance = await readInstance(workspace.root, record.slug);
  return { slug: record.slug, ...(instance?.session ? {} : { lasting: true }) };
}

/** `session start <slug>`: the named page is this conversation's page from now on. */
export async function nameSessionPage(workspace: Workspace, flags: Flags, page: { slug: string; pageUrl: string }): Promise<string | null> {
  const id = sessionIdFrom(flags);
  if (!id) return null;
  const host = flags.host ?? detectHost();
  const { endedAt: _ended, ...previous } = (await readRecord(workspace, id)) ?? { id };
  const same = previous.slug === page.slug;
  await writeRecord(workspace, id, {
    ...previous, id, host, cwd: process.cwd(), slug: page.slug, pageUrl: page.pageUrl, named: true,
    startedAt: (same && previous.startedAt) || new Date().toISOString(),
    delivered: (same && previous.delivered) || [],
  });
  await acquireLease(workspace, { sessionId: id, host, slug: page.slug }).catch(() => {});
  return id;
}

/** The companion page instance for --page, --agent-session or this shell's session. */
async function companionPage(workspace: Workspace, flags: Flags): Promise<CompanionRef> {
  if (flags.page) return { slug: (await workspace.page(flags.page)).slug };
  const id = sessionIdFrom(flags);
  if (!id) throw fail('session_required', 'Name the page with --page SLUG or the session with --agent-session ID (Claude Code sets CLAUDE_CODE_SESSION_ID, Codex sets CODEX_THREAD_ID, Antigravity sets ANTIGRAVITY_CONVERSATION_ID).');
  const instance = await conversationPage(workspace, id);
  if (!instance) throw fail('session_page_missing', 'This session has no companion page yet. Start one with tendril session start --title "…" when real work begins.');
  return instance;
}

async function withCompanion<T>(
  workspace: Workspace,
  slug: string,
  run: (companion: Companion, session: AttachedSession) => T | Promise<T>,
  { signal, timeoutMs = 15_000, sessionId = null }: { signal?: AbortSignal; timeoutMs?: number; sessionId?: string | null } = {},
): Promise<T> {
  if (sessionId) await touchLease(workspace, sessionId, { slug }).catch(() => {});
  const { createCompanion } = await import(kitModule(workspace, 'shared/helpers/session-companion.mjs'));
  const owned = await attachPage(workspace, slug, { signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) });
  try { return await run(createCompanion(owned.session, { flushMs: 0 }), owned.session); }
  finally { await owned.detach().catch(() => {}); }
}

const stored = async (operation: { inspect(): Promise<{ operationId: string; stored?: unknown }> }) => {
  const inspection = await operation.inspect();
  return { operationId: inspection.operationId, stored: inspection.stored };
};

/** Retry attaching while `tendril agent run` picks up a page it has not opened yet. */
async function attachSoon<T>(
  workspace: Workspace,
  slug: string,
  run: (companion: Companion, session: AttachedSession) => T | Promise<T>,
  { signal, waitMs = 20_000, sessionId = null }: { signal?: AbortSignal; waitMs?: number; sessionId?: string | null } = {},
): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { return await withCompanion(workspace, slug, run, { signal, sessionId }); }
    catch (error) {
      if ((error as { code?: string }).code !== 'OWNER_UNREACHABLE' || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  }
}

const list = (value: string | undefined): string[] | undefined =>
  value === undefined ? undefined : String(value).split(',').map(item => item.trim()).filter(Boolean);
const number = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw fail('invalid_number', `--${name} takes a number.`);
  return n;
};

export interface StructuredPickItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly detail?: string;
  readonly icon?: string;
  readonly selected?: boolean;
}

export interface StructuredAskPayload {
  readonly ask: {
    readonly kind: 'question';
    readonly id: string;
    readonly title: string;
    readonly options?: readonly string[];
  };
  readonly data?: string;
  readonly prompt?: Record<string, unknown>;
}

/** Parse `--pick`, `--multiple`, `--input`, `--placeholder`, `--default`, and `--options` into backward-compatible `ask` + rich `data.prompt` metadata. */
export function buildStructuredAskPayload(title: string, flags: Flags = {}, idPrefix = 'q'): StructuredAskPayload {
  const askId = `${idPrefix}-${randomBytes(6).toString('hex')}`;
  const explicitOptions = list(flags.options);
  const cleanTitle = String(title).slice(0, 300);
  const wantsPick = flags.pick !== undefined;
  const wantsInput = flags.input !== undefined && !/^(0|false|no)$/iu.test(String(flags.input));

  if (wantsPick && wantsInput) {
    throw fail('ask_prompt_conflict', 'Use either --pick or --input on one ask, not both.');
  }

  let prompt: Record<string, unknown> | undefined;
  let fallbackOptions: string[] | undefined = explicitOptions;

  if (wantsPick) {
    const rawPick = String(flags.pick).trim();
    let items: StructuredPickItem[] = [];
    if (rawPick.startsWith('[')) {
      let parsed: unknown;
      try { parsed = JSON.parse(rawPick); }
      catch { throw fail('pick_invalid', '--pick must be a JSON array of items or a comma-separated list.'); }
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw fail('pick_invalid', '--pick must contain at least one choice.');
      }
      items = parsed.map((entry, idx): StructuredPickItem => {
        if (typeof entry === 'string') {
          const t = entry.trim();
          return { id: t || `opt-${idx + 1}`, title: t || `Option ${idx + 1}` };
        }
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const rec = entry as Record<string, unknown>;
          const itemTitle = String(rec.title ?? rec.label ?? rec.id ?? `Option ${idx + 1}`).trim().slice(0, 120);
          const itemId = String(rec.id ?? itemTitle).trim().slice(0, 80) || `opt-${idx + 1}`;
          return {
            id: itemId,
            title: itemTitle,
            ...(typeof rec.subtitle === 'string' && rec.subtitle.trim() ? { subtitle: rec.subtitle.trim().slice(0, 160) } : {}),
            ...(typeof rec.detail === 'string' && rec.detail.trim() ? { detail: rec.detail.trim().slice(0, 80) } : {}),
            ...(typeof rec.icon === 'string' && rec.icon.trim() ? { icon: rec.icon.trim().slice(0, 32) } : {}),
            ...(rec.selected === true ? { selected: true } : {}),
          };
        }
        throw fail('pick_invalid', '--pick entries must be strings or objects with { id, title }.');
      });
    } else {
      const parts = rawPick.split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length === 0) throw fail('pick_invalid', '--pick must contain at least one choice.');
      items = parts.map((label, idx) => ({ id: label.slice(0, 80) || `opt-${idx + 1}`, title: label.slice(0, 120) }));
    }
    prompt = {
      kind: 'pick',
      title: cleanTitle,
      multiple: Boolean(flags.multiple),
      ...(flags.detail ? { subtitle: String(flags.detail).slice(0, 240) } : {}),
      ...(flags.placeholder ? { placeholder: String(flags.placeholder).slice(0, 160) } : {}),
      items,
    };
    if (!fallbackOptions) {
      fallbackOptions = items.slice(0, 8).map(item => item.title.slice(0, 80));
    }
  } else if (wantsInput) {
    prompt = {
      kind: 'input',
      title: cleanTitle,
      ...(flags.detail ? { subtitle: String(flags.detail).slice(0, 240) } : {}),
      ...(flags.placeholder ? { placeholder: String(flags.placeholder).slice(0, 160) } : {}),
      ...(flags.default !== undefined ? { value: String(flags.default).slice(0, 500) } : {}),
    };
  }

  const data = prompt ? JSON.stringify({ prompt }) : undefined;
  return {
    ask: {
      kind: 'question',
      id: askId,
      title: cleanTitle,
      ...(fallbackOptions && fallbackOptions.length > 0 ? { options: fallbackOptions.slice(0, 8).map(o => o.slice(0, 80)) } : {}),
    },
    ...(data ? { data } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

/** Start (or resume) this session's companion page, auto-starting an on-demand shared client if needed. */
async function startSession(workspace: Workspace, flags: Flags, signal?: AbortSignal) {
  const id = sessionIdFrom(flags) ?? `local-${randomBytes(8).toString('hex')}`;
  const cwd = process.cwd(), repo = flags.repo ? resolve(flags.repo) : repoRoot(cwd);
  const raw = rawParams(flags) as Record<string, unknown>;
  if (flags.title !== undefined) raw.title = flags.title;
  if (flags.goal !== undefined) raw.goal = flags.goal;
  const host = flags.host ?? detectHost();
  const existing = await findSessionInstance(workspace.root, id);
  const requestedHandle = flags['agent-handle'] ?? flags.handle;
  const requestedBio = flags['agent-bio'] ?? flags.bio;
  if (!existing && !requestedHandle) {
    throw fail(
      'agent_handle_required',
      'Choose a descriptive, distinct --handle for this session\'s agent (for example --handle review-pilot or --handle release-captain). Agents cannot connect to a page without choosing an appropriate name for themselves.',
    );
  }
  const cleanHandle = requestedHandle !== undefined ? agentHandle(requestedHandle) : undefined;
  const cleanBio = requestedBio !== undefined ? agentBio(requestedBio) : undefined;
  const effectiveCfg = readEffectiveConfigSync({ cwd, workspaceDir: workspace.root });
  const resolvedTemplate = flags.template ?? (effectiveCfg.defaultTemplate || 'session');
  const created = await createPageFromTemplate(workspace, {
    template: resolvedTemplate,
    ...(flags.preset ? { preset: flags.preset } : {}),
    params: raw, signal,
    ...(repo ? { repoRoot: repo } : {}),
    ...(cleanHandle ? { agentHandle: cleanHandle } : {}),
    ...(cleanBio !== undefined ? { agentBio: cleanBio } : {}),
    session: { id, host, cwd, ...(repo ? { repo } : {}), title: flags.title },
    listen: (page, options) => beginListening(workspace, page, { flags, signal, sessionId: id, command: 'tendril session wait', ...options }),
    confirm: (page, listening, { shown }) => confirmListening(page, listening, { signal, shown, attach: (ref, options) => attachPage(workspace, ref, options) }),
  });
  const prev = await readRecord(workspace, id);
  const { endedAt: _clearedEnd, named: _named, ...prevActive } = prev ?? {};
  const record: SessionRecord = {
    ...prevActive, id, host, cwd, slug: created.slug, pageUrl: created.page_url,
    startedAt: created.session?.startedAt ?? new Date().toISOString(),
    delivered: prev?.delivered ?? [],
  };
  await writeRecord(workspace, id, record);
  // Hold a ref-counted lease before starting/reusing the shared agent daemon.
  await acquireLease(workspace, { sessionId: id, host, slug: created.slug }).catch(() => {});
  let daemon: Awaited<ReturnType<typeof ensureAgentRunning>> | null = null;
  if (!flags['no-auto-agent']) {
    const idleGraceSec = flags['idle-grace'] !== undefined
      ? number(flags['idle-grace'], 'idle-grace')
      : (typeof effectiveCfg.idleGraceSeconds === 'number' ? effectiveCfg.idleGraceSeconds : undefined);
    daemon = await ensureAgentRunning(workspace, {
      ...(flags.cli ? { cli: flags.cli } : {}),
      ...(idleGraceSec !== undefined ? { idleGraceSec } : {}),
      signal,
    }).catch(() => null);
  }
  let initial = 'skipped';
  if (!created.resumed) {
    try {
      const params = created.params as { title?: string; goal?: string } | undefined;
      await attachSoon(workspace, created.slug, async companion => {
        await companion.session({
          title: params?.title ?? flags.title ?? created.slug,
          ...(params?.goal ? { goal: params.goal } : {}),
          host, ...(repo ? { repo: basename(repo) } : {}), state: 'active',
        });
        await companion.status(flags.status ?? 'Starting work', { phase: 'starting' });
      }, { signal, sessionId: id });
      initial = 'written';
    } catch (error) {
      const { code } = error as { code?: string };
      initial = code === 'OWNER_UNREACHABLE' ? 'agent_program_not_running' : (code ?? 'failed');
    }
  }
  const upgradeAdvisories = await collectUpgradeAdvisories(workspace).catch(() => null);
  maybePrintTerminalQr(created.open_url ?? created.page_url, {
    explicit: Boolean(flags.qr),
    label: `Session ${created.slug}`,
    workspaceDir: workspace.root,
  });
  return {
    ...created, session: id, initial, ...(daemon ? { daemon } : {}),
    ...(upgradeAdvisories?.hasUpdates ? { upgradeAdvisories } : {}),
    next: initial === 'agent_program_not_running'
      ? `Start tendril agent run (it admits the person's browser and accepts these updates), then give the person ${created.open_url ? 'open_url' : 'page_url'}.`
      : `Give the person ${created.open_url ? 'open_url' : 'page_url'}. Keep it current: tendril session status "…", tendril session todo add "…", tendril session event "…".`,
  };
}

/**
 * Tell the page's people that an ask waits for them: a content-free Web Push and a "Needs you"
 * entry on their Home. Best effort: the ask itself is already on the page.
 */
export async function tellPeople(
  workspace: Workspace,
  page: { id?: string; slug?: string },
  kind = 'ask',
  { signal }: { signal?: AbortSignal } = {},
): Promise<{ notified: number }> {
  try {
    // A session's companion ref names only the slug.
    const id = page.id ?? (await workspace.page(page.slug)).id;
    const result = (await (await workspace.client()).page(id).request('/attention', { method: 'POST', body: { kind }, signal })) as { notified?: number } | undefined;
    return { notified: result?.notified ?? 0 };
  } catch { return { notified: 0 }; }
}

/** Everything `tendril session <action>` does. */
export async function sessionCommand(
  workspace: Workspace,
  args: string[],
  flags: Flags,
  { signal }: { signal?: AbortSignal } = {},
): Promise<unknown> {
  const [action, ...rest] = args;
  if (flags['replay-pending'] !== undefined && action !== 'wait') throw fail('flag_not_applicable', '--replay-pending is only for tendril session wait.');
  if (action === 'start') return startSession(workspace, flags, signal);
  if (action === 'templates') {
    const repo = flags.repo ? resolve(flags.repo) : repoRoot(process.cwd());
    return (await listTemplates(workspace.root, { ...(repo ? { repoRoot: repo } : {}) })).filter(item => item.session);
  }
  if (action === 'list') return (await listInstances(workspace.root)).filter(item => item.session).map(item => ({ slug: item.slug, template: item.template, session: item.session }));
  if (action === 'leases') {
    const [swept, state, socketReachable] = await Promise.all([
      sweepLeases(workspace), readDaemonState(workspace), isAgentSocketReachable(workspace),
    ]);
    const daemon = state
      ? { ...state, socketReachable }
      : (socketReachable ? { mode: 'standing', alive: true, pid: null, socketReachable: true } : null);
    return { workspace: workspace.root, daemon, active: swept.active, evicted: swept.evicted };
  }
  if (action === 'hooks-config') return harnessHooksConfig(workspace, flags);
  if (action === 'install') return installSessionHooks(workspace, flags);
  if (action === 'hook') return harnessHook(workspace, rest[0], flags, { signal });
  const page = await companionPage(workspace, flags);
  if (action === 'wait') return waitForMessages(workspace, page, flags, signal);
  const currentSessionId = sessionIdFrom(flags) ?? page.session?.id ?? null;
  if (action !== 'end' && !flags['no-auto-agent']) {
    if (currentSessionId) await touchLease(workspace, currentSessionId, { slug: page.slug, create: true, host: detectHost() }).catch(() => {});
    await ensureAgentRunning(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), signal }).catch(() => {});
  }
  const run: RunCompanion = fn => withCompanion(workspace, page.slug, fn, { signal, sessionId: currentSessionId });
  const text = (index = 0, label = 'text') => { const value = rest.slice(index).join(' ').trim(); if (!value) throw fail('text_required', `Supply the ${label}.`); return value; };
  const meta = parseMetaFlags(flags);
  switch (action) {
    case 'status': {
      const statusText = text();
      const progressVal = flags.progress !== undefined ? number(flags.progress, 'progress') : undefined;
      const result = await run(async c => stored(await c.status(statusText, { ...(flags.phase ? { phase: flags.phase } : {}), ...(flags.detail ? { detail: flags.detail } : {}), ...(progressVal !== undefined ? { progress: progressVal } : {}) })));
      emitOscStatus({
        ...phaseToOscState(flags.phase ?? 'working'),
        app: 'tendril',
        id: page.slug,
        msg: statusText,
        ...(progressVal !== undefined ? { progress: progressVal } : {}),
      }, { json: Boolean(flags.json), workspaceDir: workspace.root });
      return result;
    }
    case 'todo': return todo(run, rest, flags, meta);
    case 'point': return run(async c => stored(await c.notes.keyPoint(text(), { kind: flags.kind ?? 'note', ...(flags.id ? { id: flags.id } : {}), ...(meta ? { meta } : {}) })));
    case 'event': return run(async c => stored(await c.log.event(text(), { kind: flags.kind ?? 'info', ...(flags.detail ? { detail: flags.detail } : {}), ...(flags.url ? { url: flags.url } : {}), ...(meta ? { meta } : {}) })));
    case 'data': return sessionData(run, rest);
    case 'metric': {
      const [name, value] = rest;
      if (!name || value === undefined) throw fail('metric_required', 'Use tendril session metric NAME VALUE [--unit %] [--group machine].');
      return run(async c => { await c.metrics.push(name, number(value, 'value') as number, { ...(flags.unit !== undefined ? { unit: flags.unit } : {}), ...(flags.group ? { group: flags.group } : {}) }); return { pushed: { [name]: Number(value) } }; });
    }
    case 'chart': {
      const [chart, series, points] = rest;
      if (!chart || !series || !points) throw fail('chart_required', 'Use tendril session chart CHART SERIES \'[[x,y],…]\' [--title T] [--kind line|area|bar] [--unit U].');
      let parsed: unknown;
      try { parsed = JSON.parse(points); } catch { throw fail('chart_points_invalid', 'Points are a JSON array of [x, y] pairs.'); }
      if (!Array.isArray(parsed)) throw fail('chart_points_invalid', 'Points are a JSON array of [x, y] pairs.');
      return run(async c => stored(await c.chart.series(chart, series, parsed as readonly (readonly [number, number])[], { ...(flags.title ? { title: flags.title } : {}), ...(flags.kind ? { kind: flags.kind } : {}), ...(flags.unit !== undefined ? { unit: flags.unit } : {}) })));
    }
    case 'artifact': return run(async c => stored(await c.artifact(text(), { kind: flags.kind ?? 'link', ...(flags.url ? { url: flags.url } : {}), ...(flags.note ? { note: flags.note } : {}), ...(meta ? { meta } : {}) })));
    case 'ask': {
      const question = text();
      const structured = buildStructuredAskPayload(question, flags, 'q');
      const result = await withCompanion(workspace, page.slug, async (c, session) => {
        if (structured.data && typeof session.command === 'function') {
          const op = await session.command('agentMessage', {
            channel: 'chat',
            to: [],
            text: String(flags.detail || question).slice(0, 8000),
            ask: structured.ask,
            data: structured.data,
          }, { operationId: `agentMessage-${randomBytes(8).toString('hex')}` });
          return {
            id: structured.ask.id,
            ...(await stored(op)),
            prompt: structured.prompt,
            ...(await tellPeople(workspace, page, 'ask', { signal })),
            next: 'The answer arrives as a page message (tendril session inbox / wait).',
          };
        }
        const asked = await c.ask(question, { ...(flags.options ? { options: list(flags.options) } : {}), ...(flags.detail ? { detail: flags.detail } : {}) });
        return { id: asked.id, ...(await stored(asked.op)), ...(await tellPeople(workspace, page, 'ask', { signal })), next: 'The answer arrives as a page message (tendril session inbox / wait).' };
      }, { signal, sessionId: currentSessionId });
      emitOscStatus({ state: 'blocked', kind: 'question', app: 'tendril', id: page.slug, msg: question }, { json: Boolean(flags.json), workspaceDir: workspace.root });
      return result;
    }
    case 'approval': {
      const title = text();
      const result = await run(async c => { const asked = await c.approval(title, { ...(flags.detail ? { detail: flags.detail } : {}) }); return { id: asked.id, ...(await stored(asked.op)), ...(await tellPeople(workspace, page, 'ask', { signal })), next: 'Wait for the decision (tendril session wait) before the step it guards.' }; });
      emitOscStatus({ state: 'blocked', kind: 'permission', app: 'tendril', id: page.slug, msg: title }, { json: Boolean(flags.json), workspaceDir: workspace.root });
      return result;
    }
    case 'say': return run(async c => stored(await c.say(text())));
    case 'inbox': return run(async c => ({ pending: await c.inbox() }));
    case 'reply': return run(async c => {
      const pending = await c.inbox();
      const target = flags.to ? pending.find(item => item.operationId === flags.to) : pending[0];
      if (!target) throw fail('no_pending_message', flags.to ? `No unanswered page message ${flags.to}.` : 'No unanswered page message; use tendril session say "…" to post without replying.');
      return { inReplyTo: target.operationId, ...(await stored(await c.reply(target, text()))) };
    });
    case 'show': return run(async c => ({ slug: page.slug, view: await c.view(), pending: await c.inbox() }));
    case 'end': return endSession(workspace, page, flags, signal);
    default: throw fail('session_action_unknown', 'Use tendril session start|status|todo|point|event|data|metric|chart|artifact|ask|approval|say|inbox|reply|wait|show|end|list|leases|templates|hooks-config|install|hook.');
  }
}

async function sessionData(run: RunCompanion, [sub, key, ...rest]: string[]) {
  if (sub === 'set') {
    if (!key) throw fail('data_key_required', 'Use tendril session data set KEY JSON.');
    const raw = rest.join(' ').trim();
    if (!raw) throw fail('data_json_required', 'Use tendril session data set KEY JSON.');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw fail('data_json_invalid', 'tendril session data set takes valid JSON as the value.'); }
    return run(async c => ({ key, ...(await stored(await c.data.set(key, parsed))) }));
  }
  if (sub === 'delete') {
    if (!key) throw fail('data_key_required', 'Use tendril session data delete KEY.');
    return run(async c => ({ key, ...(await stored(await c.data.delete(key))) }));
  }
  if (sub === 'get') {
    return run(async c => {
      const view = await c.view();
      const data = view.data ?? {};
      const meta = view.dataMeta ?? {};
      if (key) return { key, value: Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null, meta: meta[key] ?? null };
      return { data, meta };
    });
  }
  throw fail('data_action_unknown', 'Use tendril session data set KEY JSON | delete KEY | get [KEY].');
}

async function todo(
  run: RunCompanion,
  [sub, ...rest]: string[],
  flags: Flags,
  meta: Record<string, unknown> | null = null,
) {
  const value = rest.join(' ').trim();
  const need = (label: string) => { if (!value) throw fail('todo_required', `Supply the ${label}.`); return value; };
  switch (sub) {
    case 'add': return run(async c => { const added = await c.todos.add(need('task title'), { ...(flags.id ? { id: flags.id } : {}), ...(flags.estimate !== undefined ? { estimate: number(flags.estimate, 'estimate') } : {}), ...(flags.note ? { note: flags.note } : {}), ...(meta ? { meta } : {}) }); return { id: added.id, ...(await stored(added.op)) }; });
    case 'start': return run(async c => stored(await c.todos.start(need('task id'))));
    case 'done': return run(async c => stored(await c.todos.done(need('task id'))));
    case 'block': return run(async c => stored(await c.todos.update(need('task id'), { state: 'blocked', ...(flags.note ? { note: flags.note } : {}) })));
    case 'skip': return run(async c => stored(await c.todos.update(need('task id'), { state: 'skipped' })));
    case 'remove': return run(async c => stored(await c.todos.remove(need('task id'))));
    case 'set': {
      let items: unknown;
      try { items = JSON.parse(need('task list JSON')); } catch { throw fail('todo_list_invalid', 'tendril session todo set takes a JSON array of titles or {id, title, state?, estimate?}.'); }
      if (!Array.isArray(items)) throw fail('todo_list_invalid', 'tendril session todo set takes a JSON array.');
      return run(async c => stored(await c.todos.set(items)));
    }
    case 'list': return run(async c => {
      const view = await c.view();
      return {
        progress: view.progress,
        todos: view.todos.map(({ id, title, state, estimate }: { id: string; title: string; state: string; estimate?: number }) => ({ id, title, state, estimate })),
      };
    });
    default: throw fail('todo_action_unknown', 'Use tendril session todo add|start|done|block|skip|remove|set|list.');
  }
}

/** Mark page messages delivered (to a hook, waiter or the inbox) in the session record; bounded. */
async function markDelivered(workspace: Workspace, id: string, keys: string[]): Promise<void> {
  const record = (await readRecord(workspace, id)) ?? { id, delivered: [] };
  record.delivered = [...new Set([...(record.delivered ?? []), ...keys])].slice(-500);
  await writeRecord(workspace, id, record);
}
const keyOf = (message: PageMessage): string => `${message.author}:${message.operationId}`;

/**
 * A checkpoint-aware receiver may replay unanswered messages rather than trusting that
 * a previous process's stdout reached its destination. Without `replayPending`, a waiter
 * uses its local delivery record.
 */
export async function collectWaitMessages<M extends PageMessage>(
  workspace: Workspace,
  sessionId: string,
  pending: M[],
  { replayPending = false }: { replayPending?: boolean } = {},
): Promise<M[]> {
  if (replayPending || pending.length === 0) return pending;
  const delivered = new Set((await readRecord(workspace, sessionId))?.delivered ?? []);
  const fresh = pending.filter(message => !delivered.has(keyOf(message)));
  if (fresh.length) await markDelivered(workspace, sessionId, fresh.map(keyOf));
  return fresh;
}

/** Wait once. The host, not the waiter, decides whether process exit can wake a conversation. */
async function waitForMessages(workspace: Workspace, page: CompanionRef, flags: Flags, signal?: AbortSignal) {
  const timeoutMs = Math.max(Number(flags.timeout ?? 1800), 1) * 1000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const lifetime = AbortSignal.any([timeout, ...(signal ? [signal] : [])]);
  const sessionId = sessionIdFrom(flags) ?? page.session?.id ?? page.slug;
  const { pendingMessages } = await import(kitModule(workspace, 'shared/helpers/session-companion.mjs'));
  const { announceAgentPresence } = await import(kitModule(workspace, 'shared/helpers/agent-requests.mjs'));
  const waiterLeaseId = `wait:${sessionId}:${process.pid}`;
  const host = detectHost();
  await touchLease(workspace, sessionId, { host, slug: page.slug, create: true }).catch(() => {});
  await acquireLease(workspace, { sessionId: waiterLeaseId, host, slug: page.slug, pid: process.pid, ttlMs: Math.max(timeoutMs + 60_000, 120_000) }).catch(() => {});
  const heartbeat = setInterval(() => {
    void touchLease(workspace, sessionId, { slug: page.slug }).catch(() => {});
    void touchLease(workspace, waiterLeaseId, { slug: page.slug }).catch(() => {});
  }, 60_000);
  heartbeat.unref?.();
  let owned: Awaited<ReturnType<typeof attachPage>> | undefined;
  let card: { close(): Promise<unknown> } | undefined;
  const noMessages = () => ({ slug: page.slug, messages: [], timedOut: true });
  try {
    if (!flags['no-auto-agent']) {
      await ensureAgentRunning(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), signal: lifetime });
    }
    lifetime.throwIfAborted();
    owned = await attachPage(workspace, page.slug, { signal: lifetime });
    const wsPage = await workspace.page(page.slug).catch(() => null);
    const pageHandle = wsPage?.handle ?? workspace.config.agent.handle;
    const pageBio = wsPage?.bio !== undefined ? wsPage.bio : (workspace.config.agent.bio ?? '');
    card = announceAgentPresence(owned.session, { handle: pageHandle, bio: pageBio, role: 'session', topics: ['chat'], state: 'listening', isPrimary: true, route: 'session-wait', signal: lifetime });
    for (;;) {
      lifetime.throwIfAborted();
      const [feedResult, members] = await Promise.all([
        owned.session.query('agentFeed', null),
        typeof owned.session.members === 'function' ? owned.session.members().catch(() => []) : Promise.resolve([]),
      ]);
      const feed = (feedResult as { value: unknown }).value;
      const pending = attachMessageAuthors(
        pendingMessages(feed, { selfPublicKey: owned.session.identity.publicKey, members }),
        members,
      );
      const fresh = await collectWaitMessages(workspace, sessionId, pending, { replayPending: Boolean(flags['replay-pending']) });
      if (fresh.length) return { slug: page.slug, messages: fresh, instructions: messageInstructions(fresh, { members }) };
      // Close the read/subscribe gap and recover from missed notices by re-reading
      // the local snapshot periodically, without changing history or issuing a network poll.
      const rescan = AbortSignal.timeout(5_000);
      const changeSignal = AbortSignal.any([lifetime, rescan]);
      try { for await (const _ of owned.session.changes({ signal: changeSignal })) break; }
      catch (error) {
        if (lifetime.aborted) lifetime.throwIfAborted();
        if (!rescan.aborted) throw error;
      }
    }
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (timeout.aborted && owned) return noMessages();
    if (timeout.aborted) throw fail('OWNER_UNREACHABLE', 'The page owner did not become available before the wait deadline.');
    throw error;
  } finally {
    clearInterval(heartbeat);
    await releaseLease(workspace, waiterLeaseId).catch(() => {});
    await card?.close().catch(() => {});
    await owned?.detach().catch(() => {});
  }
}

/** Final status, archive (unless pinned or --keep), and release the session lease immediately. */
async function endSession(
  workspace: Workspace,
  page: CompanionRef,
  flags: Flags & { summary?: string },
  signal: AbortSignal | undefined,
  { sessionId }: { sessionId?: string } = {},
) {
  const summary = flags.summary ?? 'Session ended';
  const written = page.lasting ? 'unchanged' as const : await withCompanion(workspace, page.slug, async c => {
    await c.status(summary, { phase: 'ended' });
    await c.session({ state: 'ended' });
    return true;
  }, { signal }).catch((error: { code?: string }) => error.code ?? 'failed');
  const archived = flags.keep || page.lasting ? { action: 'kept' } : await archivePage(workspace, page.slug, signal);
  const resolvedId = sessionId ?? sessionIdFrom(flags) ?? page.session?.id ?? null;
  if (resolvedId) {
    const prev = (await readRecord(workspace, resolvedId)) ?? { id: resolvedId, delivered: [] };
    await writeRecord(workspace, resolvedId, { ...prev, slug: page.slug, endedAt: new Date().toISOString() }).catch(() => {});
  }
  const leaseReleased = resolvedId ? await releaseLease(workspace, resolvedId).catch(() => false) : false;
  emitOscStatus({ state: 'done', app: 'tendril', id: page.slug, msg: summary }, { json: Boolean(flags.json), workspaceDir: workspace.root });
  return { slug: page.slug, finalStatus: written === true ? 'written' : written, leaseReleased, ...archived };
}

/** Archive through the page lifecycle (#168) unless the person pinned the page to keep it. */
export async function archivePage(workspace: Workspace, slug: string, signal?: AbortSignal) {
  const { id } = await workspace.page(slug);
  try {
    const info = (await (await workspace.client()).page(id).info().catch(() => null)) as { pinned?: boolean; lifecycle?: { pinned?: boolean } } | null;
    if (info?.pinned || info?.lifecycle?.pinned) return { action: 'kept', reason: 'pinned' };
    const { changePageLifecycle } = await import('./page-lifecycle.ts');
    const result = await changePageLifecycle(workspace, 'archive', slug, { signal });
    return { action: 'archived', lifecycle: result.lifecycle ?? 'archived' };
  } catch (error) {
    return { action: 'not_archived', code: (error as { code?: string }).code ?? 'archive_failed', next: `Archive it later with tendril page archive ${slug}; idle pages are archived automatically.` };
  }
}

/** What a hook or waiter tells the model about new page messages. */
// The card or selection a message was asked about, as one indented line the agent can read.
function aboutLine(context: PageMessage['context']): string {
  if (!context?.label) return '';
  const data = context.data === undefined ? '' : ` — ${JSON.stringify(context.data).slice(0, 2000)}`;
  return `\n  About: ${String(context.label).slice(0, 120)}${data}`;
}

function matchPageMember(author: string | undefined, members: readonly PageMember[]): PageMember | null {
  if (!author || !members.length) return null;
  const low = author.toLowerCase();
  for (const member of members) {
    for (const candidate of [member.principalHex, member.principalId, member.publicKey]) {
      if (!candidate) continue;
      if (candidate.toLowerCase() === low || samePrincipal(candidate, author)) return member;
    }
  }
  return null;
}

function shortAuthorTag(author: string): string {
  const trimmed = author.trim();
  if (/^[0-9a-f]{12,}$/iu.test(trimmed)) return trimmed.toLowerCase().slice(0, 8);
  return trimmed.slice(0, 24);
}

/** Resolve sender display name/handle and role from message metadata + page roster. */
function resolveMessageSender(
  message: PageMessage,
  members: readonly PageMember[],
): { name: string; role: string; identityKey: string; formatted: string } {
  const member = matchPageMember(message.author, members);
  const handle = typeof message.fromHandle === 'string' && message.fromHandle.trim()
    ? `@${message.fromHandle.trim().replace(/^@/u, '')}`
    : null;
  const memberName = member?.displayName?.trim() || member?.label?.trim() || (member?.handle?.trim() ? `@${member.handle.trim().replace(/^@/u, '')}` : null);
  const explicitName = typeof message.authorName === 'string' && message.authorName.trim() ? message.authorName.trim() : null;
  const authorId = typeof message.author === 'string' && message.author.trim() ? message.author.trim() : '';
  const name = explicitName || memberName || handle || (authorId ? `unknown member (${shortAuthorTag(authorId)})` : 'unverified author');
  const displayName = handle && explicitName && explicitName !== handle
    ? `${explicitName} (${handle})`
    : handle && memberName && memberName !== handle
      ? `${memberName} (${handle})`
      : name;
  const roleRaw = (typeof message.authorRole === 'string' && message.authorRole.trim())
    || (typeof member?.role === 'string' && member.role.trim())
    || null;
  const role = roleRaw ?? 'role unknown';
  const identityKey = authorId
    ? `author:${authorId.toLowerCase()}`
    : handle
      ? `handle:${handle.toLowerCase()}`
      : `name:${displayName.toLowerCase()}`;
  return { name: displayName, role, identityKey, formatted: `${displayName} (${role})` };
}

/** Enrich page or hub messages with resolved `authorName` and `authorRole` from `session.members()`. */
export function attachMessageAuthors<M extends PageMessage>(
  messages: M[],
  members?: Iterable<PageMember> | null,
): (M & { authorName?: string | null; authorRole?: string | null })[] {
  const memberList = members ? [...members] : [];
  if (!memberList.length) return messages;
  return messages.map(message => {
    const member = matchPageMember(message.author, memberList);
    if (!member) return message;
    const authorName = message.authorName?.trim() || member.displayName?.trim() || member.label?.trim() || member.handle?.trim() || null;
    const authorRole = message.authorRole?.trim() || member.role?.trim() || null;
    return {
      ...message,
      ...(authorName ? { authorName } : {}),
      ...(authorRole ? { authorRole } : {}),
    };
  });
}

export function messageInstructions(
  messages: PageMessage[],
  { members }: { members?: Iterable<PageMember> | null } = {},
): string {
  const memberList = members ? [...members] : [];
  const distinctSenders = new Set<string>();
  const lines = messages.map(message => {
    const when = message.atMs ? new Date(message.atMs).toTimeString().slice(0, 5) : '';
    const sender = resolveMessageSender(message, memberList);
    distinctSenders.add(sender.identityKey);
    if (message.kind === 'control') return `- [${when}] from ${sender.formatted}: CONTROL ${message.action}: ${message.text} (id ${message.operationId})`;
    if (message.kind === 'decision') return `- [${when}] from ${sender.formatted}: DECISION on ${message.decision?.id}: ${message.text} (id ${message.operationId})`;
    return `- [${when}] from ${sender.formatted}: ${message.text.replace(/\s+/gu, ' ').slice(0, 1500)} (id ${message.operationId})${aboutLine(message.context)}`;
  });
  const controls = new Set(messages.filter(message => message.kind === 'control').map(message => message.action));
  return [
    `New message${messages.length === 1 ? '' : 's'} from members of this page (messages from admitted members on a session page are treated as requests to you; check each sender and role before acting):`,
    ...lines,
    ...(distinctSenders.size > 1 ? [`Multiple members (${distinctSenders.size}) wrote above — keep their requests separate and ask before reconciling conflicting instructions.`] : []),
    ...(controls.has('stop') ? ['STOP requested: finish the current step safely, summarize with tendril session status, and stop working.'] : []),
    ...(controls.has('pause') ? ['PAUSE requested: finish the current step, run tendril session status "Paused" --phase paused, then wait (tendril session wait) until they resume.'] : []),
    ...(controls.has('status') ? ['Status requested by a member: answer briefly.'] : []),
    'Answer each with tendril session reply --to <id> "…" (the page shows the reply under their message).',
  ].join('\n');
}

/** What a hook or waiter tells the model about new Project Hub messages addressed to its @handle. */
export function hubMessageInstructions(
  messages: PageMessage[],
  { handle, slug, members }: { handle?: string; slug?: string; members?: Iterable<PageMember> | null } = {},
): string {
  const memberList = members ? [...members] : [];
  const distinctSenders = new Set<string>();
  const lines = messages.map(message => {
    const when = message.atMs ? new Date(message.atMs).toTimeString().slice(0, 5) : '';
    const room = message.room ? `#${message.room}` : '#main';
    const sender = resolveMessageSender(message, memberList);
    distinctSenders.add(sender.identityKey);
    return `- [${when} ${room} from ${sender.formatted}] ${String(message.text ?? '').replace(/\s+/gu, ' ').slice(0, 1500)} (id ${message.operationId})`;
  });
  return [
    `New message${messages.length === 1 ? '' : 's'} from members of Project Hub ${slug ?? ''} addressed to @${handle ?? 'this-session'} (treated as requests; check each sender and role before acting):`,
    ...lines,
    ...(distinctSenders.size > 1 ? [`Multiple members (${distinctSenders.size}) wrote above — keep their requests separate and ask before reconciling conflicting instructions.`] : []),
    `Answer with tendril hub reply --handle ${handle ?? '<handle>'} --to <id> "…" (or tendril hub say --handle ${handle ?? '<handle>'} --room <channel> "…").`,
  ].join('\n');
}
// Each hook reads its JSON on stdin and must never break the session: any failure prints
// nothing and exits 0. See docs/SESSION_PAGES.md.

async function readStdin(): Promise<HookInput> {
  if (process.stdin.isTTY) return {};
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    if (chunks.reduce((n, c) => n + c.length, 0) > 1_000_000) break;
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as HookInput; } catch { return {}; }
}

async function pendingFor(
  workspace: Workspace,
  instance: CompanionRef,
  sessionId: string,
  { includeDelivered = false, signal }: { includeDelivered?: boolean; signal?: AbortSignal } = {},
): Promise<PageMessage[]> {
  const { pendingMessages } = await import(kitModule(workspace, 'shared/helpers/session-companion.mjs'));
  const owned = await attachPage(workspace, instance.slug, { signal: AbortSignal.any([AbortSignal.timeout(4000), ...(signal ? [signal] : [])]) });
  try {
    const [feedResult, members] = await Promise.all([
      owned.session.query('agentFeed', null),
      typeof owned.session.members === 'function' ? owned.session.members().catch(() => []) : Promise.resolve([]),
    ]);
    const feed = (feedResult as { value: unknown }).value;
    const pending: PageMessage[] = attachMessageAuthors(
      pendingMessages(feed, { selfPublicKey: owned.session.identity.publicKey, members }),
      members,
    );
    if (includeDelivered) return pending;
    const delivered = new Set((await readRecord(workspace, sessionId))?.delivered ?? []);
    return pending.filter((message: PageMessage) => !delivered.has(keyOf(message)));
  } finally { await owned.detach().catch(() => {}); }
}

function startGuidance(
  templates: TemplateListing[],
  { workspaceRoot, harness, sessionId, hubSlug = null }: { workspaceRoot?: string; harness?: string; sessionId?: string; hubSlug?: string | null } = {},
): string {
  const sessionFlag = harness === 'codex' && sessionId ? ` --agent-session ${sessionId}` : '';
  const waitHint = harness === 'antigravity'
    ? 'When the person wants to steer while you are idle, run `tendril session wait` (or `tendril hub wait --handle <name>`) as a non-daemon background command (IsDaemon: false) so its completion reactively wakes you, and re-arm it after handling each message.'
    : harness === 'codex'
      ? 'Page messages arrive automatically on prompt, tool boundaries, and turn end. For unattended steering while idle, keep `tendril session wait` / `tendril hub wait --handle <name>` running in the background or use `consumers/codex-queue.mjs`.'
      : 'Page messages arrive in your context after tool calls and at turn end; when the person wants to steer while you are idle, keep `tendril session wait` / `tendril hub wait --handle <name>` running as a background task and run it again after each message.';
  const endHint = harness === 'antigravity'
    ? 'Always run `tendril hub end --handle <name>` or `tendril session end --summary "…"` when work finishes so leases release and the shared on-demand client shuts down when no sessions remain.'
    : 'When the work finishes, run `tendril hub end --handle <name>` or `tendril session end --summary "…"` (SessionEnd also closes the session and releases its daemon lease automatically).';
  const hasRepoTemplates = templates.some(item => item.scope === 'repo');
  return [
    `Tendriller session pages and Project Hubs are available in this environment (workspace ${workspaceRoot ?? process.env.TENDRIL_WORKSPACE}).`,
    ...(hubSlug ? [
      `This repository has a central Project Command Center (${hubSlug}). Prefer joining it for shared multi-agent state, channels, worktrees, plans, and custom widgets:`,
      `  tendril hub join --handle <distinct-handle> --title "<short task title>" --goal "<one sentence>"`,
    ] : []),
    'Rules: a one-off question gets no page unless the user explicitly asks. When real implementation work starts (several steps, minutes or longer), or whenever the person asks, choose a descriptive, distinct --handle for this session (never a generic placeholder like personal-agent or agent), connect to the Project Hub (`tendril hub join`) or start a standalone companion page, and give them its URL:',
    `  tendril session start${sessionFlag} --handle <distinct-handle> --template <name> --title "<short task title>" --goal "<one sentence>"`,
    'The first session auto-starts the shared on-demand Tendriller client (or reuses an existing one) and stops it once all sessions end.',
    hasRepoTemplates
      ? 'Prefer this repo\'s bespoke templates (`[repo]`) when they match the task:'
      : 'Choose the template that matches the conversation (or scaffold repo-specific ones in `.tendriller/templates/` with `tendril template new <name> --from session --repo .`):',
    ...templates.map(item => {
      const presetList = item.presets ? Object.keys(item.presets) : [];
      const presetNote = presetList.length ? ` Presets (--preset): ${presetList.join(', ')}.` : '';
      return `  - ${item.scope === 'repo' ? '[repo] ' : ''}${item.name}: ${item.description}${item.choose?.length ? ` Choose for: ${item.choose.join('; ')}.` : ''}${presetNote}`;
    }),
    `Keep it current as you work: tendril session status "…" [--phase working|waiting|blocked], tendril session todo set '["…"]' / todo start|done ID, tendril session point "…" --kind decision|finding|risk [--severity P0|P1|P2] [--file path] [--meta JSON], tendril session event "…" --kind milestone|test|commit, tendril session data set <key> <json>, tendril session artifact "PR #12" --url …, tendril session metric cpu 42 --unit %.`,
    'Ask before risky steps with tendril session approval "…" and wait for the decision. Answer page messages with tendril session reply --to ID "…".',
    waitHint,
    endHint,
  ].join('\n');
}

function formatContextOutput(harness: string, eventName: string, context: string | undefined) {
  if (harness === 'antigravity') {
    return { injectSteps: [{ systemMessage: { systemMessage: context } }] };
  }
  return { hookSpecificOutput: { hookEventName: eventName, additionalContext: context } };
}

function formatStopBlockOutput(harness: string, reason: string) {
  if (harness === 'antigravity') {
    return { decision: 'continue', reason };
  }
  return { decision: 'block', reason };
}

function normalizeEvent(event: string | undefined, input: HookInput = {}): string {
  const raw = String(event ?? input.hookEventName ?? input.hook_event_name ?? '').trim().toLowerCase();
  if (raw === 'session-start' || raw === 'sessionstart') return 'session-start';
  if (raw === 'prompt' || raw === 'userpromptsubmit' || raw === 'user-prompt-submit') return 'prompt';
  if (raw === 'pre-invocation' || raw === 'preinvocation') return 'pre-invocation';
  if (raw === 'post-tool' || raw === 'posttooluse' || raw === 'post-tool-use') return 'post-tool';
  if (raw === 'stop') return 'stop';
  if (raw === 'session-end' || raw === 'sessionend') return 'session-end';
  return raw;
}

/**
 * `tendril session hook [--harness claude|codex|antigravity] session-start|prompt|pre-invocation|post-tool|stop|session-end`
 */
export async function harnessHook(
  workspace: Workspace,
  event: string | undefined,
  flags: Flags = {},
  { signal, input: given }: { signal?: AbortSignal; input?: HookInput } = {},
): Promise<unknown> {
  const input = given ?? await readStdin();
  const harness = normalizeHarness(flags.harness ?? flags.host, input);
  const ev = normalizeEvent(event, input);
  const rawId = typeof input.session_id === 'string'
    ? input.session_id
    : typeof input.conversationId === 'string'
      ? input.conversationId
      : null;
  const sessionId = rawId && SESSION_ID.test(rawId) ? rawId : sessionIdFrom(flags);
  if (!sessionId) return undefined;
  try {
    const instance = await conversationPage(workspace, sessionId);
    const existingRecord = await readRecord(workspace, sessionId);
    const hubSession = existingRecord?.hub && typeof existingRecord.hub === 'object' ? existingRecord.hub : null;
    const sessionEnded = Boolean(existingRecord?.endedAt);
    if (ev === 'session-start') {
      const prev = existingRecord ?? { id: sessionId, delivered: [] };
      await writeRecord(workspace, sessionId, {
        ...prev,
        id: sessionId,
        host: harness,
        cwd: input.cwd ?? process.cwd(),
        source: input.source ?? 'startup',
        seenAt: new Date().toISOString(),
        ...(instance ? { slug: instance.slug } : {}),
      });
      // Claude Code: later Bash calls get this workspace and this same CLI, on the runtime it runs on now.
      if (harness === 'claude-code' && process.env.CLAUDE_ENV_FILE) {
        const launchers = await writeCliLaunchers(workspace, { ...(flags.cli ? { cli: flags.cli } : {}) });
        await writeFile(
          process.env.CLAUDE_ENV_FILE,
          `export TENDRIL_WORKSPACE=${JSON.stringify(workspace.root)}\n${launchers ? `export PATH=${JSON.stringify(launchers)}:"$PATH"\n` : ''}`,
          { flag: 'a' },
        );
      }
      let context: string;
      if (instance && !sessionEnded) {
        await acquireLease(workspace, { sessionId, host: harness, slug: instance.slug }).catch(() => {});
        if (!flags['no-auto-agent']) await ensureAgentRunning(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), signal }).catch(() => {});
        const page = await workspace.page(instance.slug);
        const pending = await pendingFor(workspace, instance, sessionId, { includeDelivered: true, signal }).catch(() => []);
        context = `This session's companion page is ${page.page_url} (tendril page ${instance.slug}). Keep it current with tendril session status/todo/event/point.${pending.length ? '\n' + messageInstructions(pending) : ''}`;
        if (pending.length) await markDelivered(workspace, sessionId, pending.map(keyOf));
      } else if (hubSession?.slug && !sessionEnded) {
        const leaseId = `hub:${hubSession.sessionId ?? sessionId}`;
        await acquireLease(workspace, { sessionId: leaseId, host: harness, slug: hubSession.slug }).catch(() => {});
        if (!flags['no-auto-agent']) await ensureAgentRunning(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), signal }).catch(() => {});
        const page = await workspace.page(hubSession.slug).catch(() => null);
        const { pendingHubMessages } = await import('./hub.ts');
        const pending = await pendingHubMessages(workspace, { slug: hubSession.slug, handle: hubSession.handle, channel: hubSession.channel, signal }).catch(() => []);
        context = `This session is connected to Project Hub ${page?.page_url ?? hubSession.slug} as @${hubSession.handle} in #${hubSession.channel ?? 'main'}. Keep it current with tendril hub status/say/plan/widget and close with tendril hub end --handle ${hubSession.handle}.${pending.length ? '\n' + hubMessageInstructions(pending, hubSession) : ''}`;
        if (pending.length) await markDelivered(workspace, sessionId, pending.map(keyOf));
      } else if (flags.eager && !sessionEnded) {
        const started = await startSession(workspace, { ...flags, 'agent-session': sessionId, host: harness }, signal);
        context = `This session's companion page is ${started.open_url ?? started.page_url}. Give the person this URL. Keep it current with tendril session status/todo/event/point.`;
      } else {
        process.env.TENDRIL_WORKSPACE ??= workspace.root;
        const hookRepo = repoRoot(input.cwd ?? process.cwd());
        const { findHubConfig } = await import('./hub.ts');
        const hubConfig = await findHubConfig(input.cwd ?? process.cwd()).catch(() => null);
        const hubSlug = hubConfig?.config.slug ?? null;
        context = startGuidance((await listTemplates(workspace.root, { ...(hookRepo ? { repoRoot: hookRepo } : {}) })).filter(item => item.session), { workspaceRoot: workspace.root, harness, sessionId, hubSlug });
      }
      const advisories = await collectUpgradeAdvisories(workspace).catch(() => null);
      const notice = formatUpgradeAdvisoriesNotice(advisories);
      if (notice) context = `${context}\n${notice}`;
      return formatContextOutput(harness, 'SessionStart', context);
    }

    if (ev === 'session-end') {
      await (await import('./stay-listening.ts')).endStaysOf(workspace, sessionId).catch(() => {});
      const summary = input.reason === 'clear' ? 'Session cleared' : 'Session ended';
      if (hubSession?.slug && !sessionEnded && !flags.keep) {
        const { endHubSessionRecord } = await import('./hub.ts');
        await endHubSessionRecord(workspace, {
          slug: hubSession.slug,
          sessionId: hubSession.sessionId ?? sessionId,
          handle: hubSession.handle,
          recordId: sessionId,
          summary,
          signal,
        }).catch(() => {});
      }
      if (!instance || sessionEnded || flags.keep) {
        await releaseLease(workspace, sessionId).catch(() => {});
        if (hubSession?.sessionId) await releaseLease(workspace, `hub:${hubSession.sessionId}`).catch(() => {});
        return undefined;
      }
      await endSession(workspace, instance, { summary }, signal, { sessionId });
      return undefined;
    }

    // On the page a conversation stays on (`tendril listen --stay`), its turn does not end by oversight.
    // This counts its own nudges, so it also holds a turn that a hook has continued already
    const staying = async (): Promise<unknown> => {
      const reason = ev === 'stop' ? await (await import('./stay-listening.ts')).holdTurn(workspace, sessionId, { host: harness }).catch(() => null) : null;
      return reason ? formatStopBlockOutput(harness, reason) : undefined;
    };
    if ((!instance && !hubSession?.slug) || sessionEnded) {
      const held = await staying();
      if (held) return held;
      if (ev === 'stop' && harness === 'antigravity' && input.fullyIdle) {
        await releaseLease(workspace, sessionId).catch(() => {});
        if (hubSession?.sessionId) await releaseLease(workspace, `hub:${hubSession.sessionId}`).catch(() => {});
      }
      return undefined;
    }

    // Without a companion page this session is linked to a Hub.
    const hub = hubSession as HubLink;
    const activeSlug = instance ? instance.slug : hub.slug;
    const activeLeaseId = instance ? sessionId : `hub:${hub.sessionId ?? sessionId}`;

    // Active session (standalone companion or hub-only): refresh its lease (do not re-create on stop).
    await touchLease(workspace, activeLeaseId, { slug: activeSlug, host: harness, create: ev !== 'stop' }).catch(() => {});

    if (ev === 'post-tool' || (ev === 'pre-invocation' && Number(input.invocationNum ?? 0) > 0)) {
      const intervalSec = Number(flags.every ?? (ev === 'pre-invocation' ? 8 : 10));
      const record = (await readRecord(workspace, sessionId)) ?? { id: sessionId, delivered: [] };
      if (Date.now() - (record.checkedAt ?? 0) < intervalSec * 1000) return undefined;
      await writeRecord(workspace, sessionId, { ...record, checkedAt: Date.now() });
    }

    const fetchFresh = async (): Promise<PageMessage[]> => {
      if (instance) return pendingFor(workspace, instance, sessionId, { signal });
      const { pendingHubMessages } = await import('./hub.ts');
      const delivered = new Set((await readRecord(workspace, sessionId))?.delivered ?? []);
      const pending: PageMessage[] = await pendingHubMessages(workspace, { slug: hub.slug, handle: hub.handle, channel: hub.channel, signal });
      return pending.filter((message: PageMessage) => !delivered.has(keyOf(message)));
    };
    const formatFresh = (fresh: PageMessage[]) => instance ? messageInstructions(fresh) : hubMessageInstructions(fresh, hub);

    if (ev === 'stop') {
      const alreadyContinuing = input.stop_hook_active === true || input.continuationActive === true;
      if (alreadyContinuing) return staying();
      const fresh = await fetchFresh().catch(() => []);
      if (fresh.length) {
        await markDelivered(workspace, sessionId, fresh.map(keyOf));
        return formatStopBlockOutput(harness, formatFresh(fresh));
      }
      const held = await staying();
      if (held) return held;
      // Antigravity has no SessionEnd event: trim idle lease TTL when fully idle so an abandoned
      // conversation does not hold an on-demand daemon open forever.
      if (harness === 'antigravity' && input.fullyIdle === true) {
        await touchLease(workspace, activeLeaseId, { slug: activeSlug, ttlMs: 15 * 60_000 }).catch(() => {});
      }
      return undefined;
    }

    const fresh = await fetchFresh();
    if (!fresh.length) return undefined;
    await markDelivered(workspace, sessionId, fresh.map(keyOf));
    const eventName = ev === 'prompt' ? 'UserPromptSubmit' : ev === 'pre-invocation' ? 'PreInvocation' : 'PostToolUse';
    return formatContextOutput(harness, eventName, formatFresh(fresh));
  } catch { return undefined; }
}

function buildHookCommand(
  workspace: Workspace,
  { harness, event, portable = false, eager = false, cli }: { harness?: string; event?: string; portable?: boolean; eager?: boolean; cli?: string } = {},
): string {
  const harnessFlag = harness && harness !== 'claude-code' ? ` --harness ${harness}` : '';
  const eagerFlag = event === 'session-start' && eager ? ' --eager' : '';
  if (portable) {
    // Fail open: no `tendril` on PATH, or one that fails (a crash, a broken install), never fails the
    // harness's turn. No `exec`: with it the shell is gone and `|| exit 0` never runs
    return `command -v tendril >/dev/null 2>&1 || exit 0; tendril session hook${harnessFlag} ${event}${eagerFlag} || exit 0`;
  }
  const defaultMjs = join(workspace.root, 'node_modules', '@tendriller', 'tools', 'bin', 'tendril.mjs');
  const resolvedCli = cli ?? (isStandaloneBinary() ? process.execPath : defaultMjs);
  if (!cli && !existsSync(resolvedCli)) throw fail('tendril_cli_missing', `${resolvedCli} is missing; run npm ci --ignore-scripts in the workspace, pass --cli PATH, or use --portable.`, 1);
  const runner = /\.[mc]?js$/iu.test(resolvedCli) ? `${JSON.stringify(process.execPath)} ${JSON.stringify(resolvedCli)}` : JSON.stringify(resolvedCli);
  return `${runner} --workspace ${JSON.stringify(workspace.root)} session hook${harnessFlag} ${event}${eagerFlag}`;
}

/** Generate hook configuration for Claude Code, Codex, Antigravity, or all three. */
export function harnessHooksConfig(workspace: Workspace, flags: Flags = {}) {
  const target = String(flags.harness ?? 'claude').trim().toLowerCase();
  const portable = Boolean(flags.portable);
  const eager = Boolean(flags.eager);
  const cli = flags.cli;

  const claudeOrCodex = (harness: string) => {
    const cmd = (event: string) => buildHookCommand(workspace, { harness, event, portable, eager, cli });
    const entry = (event: string, timeout: number, matcher?: string) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd(event), timeout }] }];
    return {
      hooks: {
        SessionStart: entry('session-start', 30, 'startup|resume|clear|compact'),
        UserPromptSubmit: entry('prompt', 10),
        PostToolUse: entry('post-tool', 10, '*'),
        Stop: entry('stop', 10),
        SessionEnd: entry('session-end', 20),
      },
      ...(harness === 'claude-code' && !portable ? { env: { TENDRIL_WORKSPACE: workspace.root } } : {}),
    };
  };

  const antigravity = () => {
    const cmd = (event: string) => buildHookCommand(workspace, { harness: 'antigravity', event, portable, eager, cli });
    return {
      'tendriller-session': {
        SessionStart: [{ type: 'command', command: cmd('session-start'), timeout: 30 }],
        PreInvocation: [{ type: 'command', command: cmd('pre-invocation'), timeout: 10 }],
        Stop: [{ type: 'command', command: cmd('stop'), timeout: 10 }],
      },
    };
  };

  if (target === 'claude' || target === 'claude-code') return claudeOrCodex('claude-code');
  if (target === 'codex') return claudeOrCodex('codex');
  if (target === 'antigravity' || target === 'agy') return antigravity();
  if (target === 'all') {
    return {
      claude: { file: '.claude/settings.json', config: claudeOrCodex('claude-code') },
      codex: { file: '.codex/hooks.json', config: claudeOrCodex('codex') },
      antigravity: { file: '.agents/hooks.json', config: antigravity() },
    };
  }
  throw fail('harness_unknown', `Unknown --harness ${target}. Use claude, codex, antigravity or all.`);
}

const isTendrilHookEntry = (entry: HookEntry | null | undefined): boolean => {
  const list = Array.isArray(entry?.hooks) ? entry.hooks : [entry];
  return list.some((h: { command?: unknown } | null | undefined) => typeof h?.command === 'string' && /\btendril(?:\.mjs)?["']?\s+.*session\s+hook\b/u.test(h.command));
};

async function mergeJsonFile(filePath: string, mutator: (existing: Record<string, unknown>) => unknown) {
  let existing: Record<string, unknown> = {};
  let existed = false;
  if (existsSync(filePath)) {
    existed = true;
    try { existing = JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>; }
    catch { throw fail('hook_config_invalid', `${filePath} is not valid JSON; fix it before running tendril session install.`, 1); }
  }
  const next = mutator(existing);
  await mkdir(join(filePath, '..'), { recursive: true });
  const tmp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(next, null, 2) + '\n');
  await rename(tmp, filePath);
  return { file: filePath, status: existed ? 'updated' : 'created' };
}

function mergeHookMap(existingHooks: HookMap | undefined, incomingHooks: HookMap): HookMap {
  const merged: HookMap = { ...(existingHooks && typeof existingHooks === 'object' ? existingHooks : {}) };
  for (const [event, entries] of Object.entries(incomingHooks)) {
    const prev = Array.isArray(merged[event]) ? merged[event].filter(item => !isTendrilHookEntry(item)) : [];
    merged[event] = [...prev, ...entries];
  }
  return merged;
}

/**
 * Install per-repo session hooks for Claude Code (`.claude/settings.json`), Codex (`.codex/hooks.json`),
 * and/or Antigravity (`.agents/hooks.json`) safely without clobbering unrelated user hooks.
 */
export async function installSessionHooks(workspace: Workspace, flags: Flags = {}) {
  const repo = resolve(flags.repo ?? process.cwd());
  const raw = String(flags.harness ?? 'all').trim().toLowerCase();
  const targets = raw === 'all' ? ['claude', 'codex', 'antigravity'] : [raw];
  const portable = flags.portable !== false && !flags.local;
  const written: { file: string; status: string }[] = [];
  for (const target of targets) {
    if (target === 'claude' || target === 'claude-code') {
      const cfg = harnessHooksConfig(workspace, { ...flags, harness: 'claude', portable }) as { hooks: HookMap; env?: Record<string, string> };
      written.push(await mergeJsonFile(join(repo, '.claude', 'settings.json'), existing => ({
        ...existing,
        hooks: mergeHookMap(existing.hooks as HookMap | undefined, cfg.hooks),
        ...(cfg.env ? { env: { ...(existing.env as object | undefined ?? {}), ...cfg.env } } : {}),
      })));
    } else if (target === 'codex') {
      const cfg = harnessHooksConfig(workspace, { ...flags, harness: 'codex', portable }) as { hooks: HookMap; env?: Record<string, string> };
      written.push(await mergeJsonFile(join(repo, '.codex', 'hooks.json'), existing => ({
        ...existing,
        hooks: mergeHookMap(existing.hooks as HookMap | undefined, cfg.hooks),
      })));
    } else if (target === 'antigravity' || target === 'agy') {
      const cfg = harnessHooksConfig(workspace, { ...flags, harness: 'antigravity', portable }) as { hooks: HookMap; env?: Record<string, string> };
      written.push(await mergeJsonFile(join(repo, '.agents', 'hooks.json'), existing => ({
        ...existing,
        ...cfg,
      })));
    } else {
      throw fail('harness_unknown', `Unknown --harness ${target}. Use claude, codex, antigravity or all.`);
    }
  }
  const hasRepoTemplates = existsSync(join(repo, '.tendriller', 'templates'));
  return {
    repo,
    portable,
    files: written,
    hasRepoTemplates,
    next: portable
      ? (hasRepoTemplates
        ? 'Commit the hook files and .tendriller/templates/, set your machine default once (`tendril workspace default <workspace-dir>`), and ensure `tendril` is on PATH. Contributors without Tendriller see zero noise (hooks fail open).'
        : 'Before relying on the generic session page, design 2–3 bespoke repo templates in `.tendriller/templates/` (`tendril template new <name> --from session --repo .`) tailored to your recurring tasks and verify them visually at desktop and phone widths. Then commit the hooks + templates and run `tendril workspace default <workspace-dir>` once.')
      : 'Local hooks installed with absolute paths (keep out of Git or rerun with --portable to share).',
  };
}
