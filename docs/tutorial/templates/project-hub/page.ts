import { adoptTokens } from '@tendriller/kit/ui/foundation';
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import type { BrowserPageConfiguration } from '@tendriller/core/browser-owner';
import { createApplicationBackend } from '@chronolog/peer-session/browser';
import type { LogReadView } from '@chronolog/peer-session';
import type { createLiveView } from '@chronolog/peer-session/browser';
import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
import { loadPublicConfiguration } from '@tendriller/kit/helpers/boot-fetch';
import { pageElement, untilLocalOpen } from '@tendriller/kit/helpers/page-element';
import { createPageView } from '@tendriller/kit/helpers/page-view';
import { syncState } from '@tendriller/kit/helpers/persisted-view';
import { openPageStorage } from '@tendriller/kit/helpers/page-storage';
import { memberLabel } from '@tendriller/kit/helpers/member-names';
import { rejectionFeedback } from '@tendriller/kit/helpers/access-feedback';
import { createPageRouter } from '@tendriller/kit/helpers/router';
import { renderMarkdown } from '@tendriller/kit/helpers/markdown';
import { attentionBadgeText, createReadMarks, rankAttentionItems, summarizeAttention } from '@tendriller/kit/helpers/attention';
import type { AttentionItem } from '@tendriller/kit/helpers/attention';
import { askItems, messageDelivery, parseAddressing, verifiedAgentHandle } from '@tendriller/kit/helpers/agent-requests';
import type { AgentFeed, AgentMessage } from '@tendriller/kit/helpers/agent-requests';
import type { CommandPaletteHandle, PaletteItem } from '@tendriller/kit/ui/palette';
import type { MentionCandidate, MentionPickerHandle } from '@tendriller/kit/ui/mention-composer';
import type { AskPromptSpec } from '@tendriller/kit/helpers/session-companion';
import { deriveHubView, hubAgentAliases } from './domain.ts';
import type { HubView as CanonicalHubView, MachineMetrics } from '@tendriller/kit/helpers/project-hub';
import type { LoadedToolModule, ToolMounted } from '@tendriller/kit/helpers/hub-tools';
import { pageApiBase } from '@tendriller/kit/helpers/page-api';

// Inlined from @tendriller/kit/helpers/project-hub to keep its 315 KB SQL schema/reducer bundle off cold open.
const HUB_MACHINE_SIGNAL_TOPIC = 'hub/machine';
const MACHINE_LIVE_MS = 60_000;
const RUNNER_ID_RE = /^runner-([0-9a-f]{64})-[0-9a-f]{32}$/;
const isHubRunnerId = (value: unknown): value is string => typeof value === 'string' && RUNNER_ID_RE.test(value);
const machineLiveMs = ({ ttlMs }: { readonly ttlMs?: unknown }): number =>
  typeof ttlMs === 'number' && Number.isFinite(ttlMs) ? Math.min(300_000, Math.max(200, ttlMs)) : MACHINE_LIVE_MS;

/** Compact relative-time formatter (inlined to avoid pulling session-components on cold open). */
function ago(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return 'never';
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 5_000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

// Lazy loaders for heavy secondary tabs/panels (kept off cold-open JS parse & fetch critical path).
function makeLazy<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => (pending ??= load().catch(err => { pending = null; throw err; }));
}
const loadDevicesView = makeLazy(() => import('@tendriller/kit/helpers/devices-view'));
const loadForksView = makeLazy(() => import('@tendriller/kit/helpers/forks-view'));
const loadBranchView = makeLazy(() => import('@tendriller/kit/helpers/branch-view'));
const loadHubTools = makeLazy(() => import('@tendriller/kit/helpers/hub-tools'));
const loadTunnelHelper = makeLazy(() => import('@tendriller/kit/helpers/tunnel'));
const loadUpstreamUpgrade = makeLazy(() => import('@tendriller/kit/helpers/upstream-upgrade'));
const loadCharts = makeLazy(() => import('@tendriller/kit/ui/charts'));
const loadLazyMedia = makeLazy(() => import('@tendriller/kit/helpers/lazy-media'));
const loadPalette = makeLazy(() => import('@tendriller/kit/ui/palette'));
const loadMentionComposer = makeLazy(() => import('@tendriller/kit/ui/mention-composer'));

type HubSession = CanonicalHubView['activeSessions'][number];
type Worktree = CanonicalHubView['worktrees'][number];
type Channel = CanonicalHubView['channels'][number];
/** A plan's summary row; `hubPlan` answers one whole, with `contentMd`. */
type Plan = Omit<CanonicalHubView['plans'][number], 'contentMd'> & { contentMd: string | null };

type MachineRow = Omit<CanonicalHubView['machines'][number], 'harnesses' | 'processes'> & {
  harnesses: string[];
  processes: { pid: number; name: string; cpu: number; memMb: number }[];
};

interface WidgetImage {
  url?: string;
  ref?: Parameters<ReturnType<typeof import('@tendriller/kit/helpers/lazy-media').createMediaUrlCache>['resolve']>[0];
  caption?: string;
}

/** A widget's saved spec; which fields it has depends on the widget's `kind`. */
interface WidgetSpec {
  kind?: string;
  unit?: string;
  series?: Parameters<typeof import('@tendriller/kit/ui/charts').renderChart>[0]['series'];
  items?: {
    label?: string;
    title?: string;
    done?: boolean;
    checked?: boolean;
    name?: string;
    value?: number;
    unit?: string;
    points?: Parameters<typeof import('@tendriller/kit/ui/charts').renderSparkline>[0];
  }[];
  columns?: unknown[];
  rows?: unknown[][];
  images?: WidgetImage[];
  url?: string;
  ref?: Parameters<ReturnType<typeof import('@tendriller/kit/helpers/lazy-media').createMediaUrlCache>['resolve']>[0];
  caption?: string;
  summary?: string;
  markdown?: string;
  text?: string;
}

type Widget = Omit<CanonicalHubView['widgets'][number], 'spec'> & { spec: WidgetSpec };

type HubTool = Omit<
  CanonicalHubView['tools'][number],
  'facetModule' | 'viewRef' | 'viewSha' | 'executableApproved' | 'previewRef' | 'previewMeta' | 'updatedAt'
> & Partial<Pick<
  CanonicalHubView['tools'][number],
  'facetModule' | 'viewRef' | 'viewSha' | 'executableApproved' | 'previewRef' | 'updatedAt'
>> & {
  previewMeta?: Record<string, unknown>;
};

type HostAction = Omit<CanonicalHubView['hostActions'][number], 'payload' | 'result'> & {
  payload: { branch?: string; target?: string; repo?: string; handle?: string; channel?: string } & Record<string, unknown>;
  result: { branch?: string; error?: string } | null;
};

/** The `hubView` query's answer (`shapeHubView`), narrowed for the JSON fields this page reads. */
type HubView = Omit<CanonicalHubView, 'machines' | 'plans' | 'widgets' | 'tools' | 'hostActions'> & {
  machines: MachineRow[];
  plans: Plan[];
  widgets: Widget[];
  tools: HubTool[];
  hostActions: HostAction[];
};

/** A saved machine row, overlaid with its live signal while that is current. */
type Machine = MachineRow & { liveSignal: boolean };

/** What `hub/machine` signals carry (`createProjectHub().machines.stream`). */
type MachineSignal = MachineMetrics & { id: string; ttlMs?: number };

/** A message being written, and the send whose outcome is unknown. */
interface ChatDraft {
  text: string;
  pending: { operationId: string; input: unknown } | null;
  sending: boolean;
  notice: string;
}

/** The mounted chat view, kept across snapshots so a draft and the scroll position survive. */
interface ChatDom {
  room: string;
  shell: HTMLElement;
  rail: HTMLElement;
  feedEl: HTMLElement;
  targetBar: HTMLElement;
  textarea: HTMLTextAreaElement;
  headTitle: HTMLElement;
  headDesc: HTMLElement;
  updateComposer: () => void;
  mentionPicker: MentionPickerHandle | null;
  /** What each part last rendered. */
  railSig: string;
  msgSig: string;
  targetSig: string;
}

interface MountedTool {
  key: string;
  codeKey: string;
  verified: boolean;
  verifiedTool?: LoadedToolModule['tool'];
  toolId: string;
  wrap: HTMLElement;
  workspace: HTMLElement;
  host: HTMLElement;
  chatDrawer: HTMLElement;
  chatBtn: HTMLElement;
  tabsEl: HTMLElement;
  bridge: ReturnType<typeof import('@tendriller/kit/helpers/hub-tools').createToolSessionBridge> | null;
  mountAssetTree: typeof import('@tendriller/kit/helpers/hub-tools').mountAssetTree | null;
  loaded: LoadedToolModule | null;
  instance: ToolMounted | null;
}

/** What the action dialog was opened about. */
interface ActionContext {
  session?: HubSession;
  worktree?: Worktree;
  machineId?: string;
}

type DialogMode = 'spawn' | 'review' | 'goal';

interface AdmittedMember {
  subject: 'agent' | 'device';
  accountId: string | null;
  label: string;
}

// Tokens first, so nothing paints unstyled; the configured accent replaces theme-color below.
const design = adoptTokens(document);

const $ = (sel: string) => pageElement(sel);
const actionDialog = () => $('#action-dialog') as unknown as HTMLDialogElement;

const configuration = await loadPublicConfiguration({ url: new URL('./configuration.json', import.meta.url) });
await untilLocalOpen();
const params = configuration.params ?? {};
const accentColor = [params.accent, configuration.theme_color].find(c => typeof c === 'string' && /^#[0-9a-f]{3,8}$/iu.test(c.trim()));
if (accentColor) design.setAccent(accentColor.trim());
const setProjectTitle = (name: string) => {
  $('#project-title').textContent = name;
  const mobile = $('#mobile-project-title');
  if (mobile) mobile.textContent = name;
  document.title = name;
};
if (params.title) setProjectTitle(params.title);
if (params.description) $('#project-desc').textContent = params.description;

const profileId = browserProfileId(configuration.applicationId);
const { storage, viewId } = openPageStorage({ profileId });
const readMarks = createReadMarks(`hub:${viewId}`, storage);

let shutDown = false;
let commandPalette: CommandPaletteHandle | null = null;
let openingPalette = false;
let hostedMcp: ReturnType<typeof import('@tendriller/kit/helpers/hosted-mcp').enableHostedMcp> | undefined;
let session: Awaited<ReturnType<typeof openBrowserOwner>>['session'] | undefined;
let attachment: Awaited<ReturnType<typeof openBrowserOwner>> | undefined;
let live: ReturnType<typeof createLiveView> | undefined;
let devices: ReturnType<typeof import('@tendriller/kit/helpers/devices-view').mountDevices> | undefined;
let pageForks: ReturnType<typeof import('@tendriller/kit/helpers/forks-view').mountPageForks> | undefined;
let branchSwitcher: ReturnType<typeof import('@tendriller/kit/helpers/branch-view').mountBranchSwitcher> | undefined;
let mobileBranchSwitcher: ReturnType<typeof import('@tendriller/kit/helpers/branch-view').mountBranchSwitcher> | undefined;
let tunnelWatcher: ReturnType<typeof import('@tendriller/kit/helpers/tunnel').watchTunnels> | undefined;
let upstreamBanner: ReturnType<typeof import('@tendriller/kit/helpers/upstream-upgrade').mountUpstreamUpdateBanner> | undefined;
let hub: HubView | null = null;
let feed: AgentFeed = { messages: [], activity: [], rooms: {}, receipts: {}, asks: [], controls: {} };
let liveTunnels: Parameters<NonNullable<NonNullable<Parameters<typeof import('@tendriller/kit/helpers/tunnel').watchTunnels>[1]>['onChange']>>[0] = [];
let admittedMembers = new Map<string, AdmittedMember>();
let myAccountId: string | null = null;
let sending: Promise<unknown> = Promise.resolve();
let selectedTargetHandle: string | null = null; // null = channel default, '*' = @all, '<handle>' = direct wake
let worktreesOnlyOrphans = false;
let historyMode = 'ongoing'; // 'ongoing' | 'archive' | 'search'
let searchQuery = '';
let searchHits: { kind: string; id: string; title?: string; snippet?: string }[] = [];
let historyRouteQuery: string | null = null, searchRequest = 0, searchPending = false, searchError = '';
let dialogMode: DialogMode = 'spawn';
let dialogSubmitting = false;
let dialogActionId = '';
let refreshLaunchChoices: (() => void) | null = null;
let facetUnmounts: (() => unknown)[] = [];
let mountedTool: MountedTool | null = null;
let toolMountSeq = 0;
let toolSplitChatOpen = false;
// Widget images: fetched when their card nears the screen, at most 64 kept as object URLs
let mediaUrls: ReturnType<typeof import('@tendriller/kit/helpers/lazy-media').createMediaUrlCache> | null = null;
const chatDrafts = new Map<string, ChatDraft>();
const decisionDrafts = new Map<string, string>();
const decisionMultiSelected = new Map<string, Set<string>>();
const deciding = new Set<string>();
const planContentCache = new Map<string, string>();
const planContentInflight = new Map<string, Promise<unknown>>();
const planContentUnavailable = new Set<string>();
const liveMachines = new Map<string, { metrics: MachineSignal; expiresAt: number }>();
let machineExpiryTimer: ReturnType<typeof setTimeout> | null = null;
let chatDom: ChatDom | null = null;
let historyDom: { wrap: HTMLElement; input: HTMLInputElement; seg: HTMLElement; card: HTMLElement } | null = null;
let feedInflight = false, feedDirty = false, lastFeedSig = '', lastAskSig = '';
let signalAbort: AbortController | null = null;

const COLORS = ['#1a5648', '#2563eb', '#7c3aed', '#b45309', '#0f766e', '#be123c', '#4338ca', '#047857'];
const handleColor = (h: string | null | undefined) => {
  let hash = 0;
  for (const ch of String(h ?? 'a')) hash = ((hash << 5) - hash + ch.charCodeAt(0)) | 0;
  return COLORS[Math.abs(hash) % COLORS.length] ?? '#1a5648';
};
const initials = (h: string | null | undefined) => String(h ?? 'ag').slice(0, 2).toUpperCase();
const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string | null,
): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
};

/** The message of a thrown value. */
const errorText = (error: unknown) => (error as Error)?.message;

const router = createPageRouter({
  defaultPath: '/overview',
  onRoute: () => renderCurrentRoute(),
});

$('#skip-to-content').addEventListener('click', event => {
  event.preventDefault();
  $('#stage').focus();
});

const command = (name: string, input: unknown, operationId = `${name}-${crypto.randomUUID()}`) => {
  const opened = session;
  if (!opened) return Promise.reject(Error('Still opening local copy…'));
  const run = sending.then(() => opened.command(name, input, { operationId }));
  sending = run.catch(() => {});
  return run;
};

function chatDraft(room: string): ChatDraft {
  if (!chatDrafts.has(room)) {
    let saved: { text?: unknown; pending?: ChatDraft['pending'] } | null | undefined;
    try { saved = JSON.parse(storage.getItem(`hub-chat:${viewId}:${room}`) ?? 'null'); } catch {}
    chatDrafts.set(room, { text: typeof saved?.text === 'string' ? saved.text : '', pending: saved?.pending ?? null, sending: false, notice: '' });
  }
  return chatDrafts.get(room) as ChatDraft;
}

function saveChatDraft(room: string, draft: ChatDraft) {
  const key = `hub-chat:${viewId}:${room}`;
  try {
    if (draft.text || draft.pending) storage.setItem(key, JSON.stringify({ text: draft.text, pending: draft.pending }));
    else storage.removeItem(key);
  } catch { /* The in-memory draft still works when browser storage is unavailable. */ }
}

async function submitChat(room: string, input?: unknown) {
  const draft = chatDraft(room);
  if (draft.sending || !session) return;
  const retrying = Boolean(draft.pending);
  draft.pending ??= { operationId: `agentMessage-${crypto.randomUUID()}`, input };
  const { operationId, input: originalInput } = draft.pending;
  draft.sending = true;
  draft.notice = '';
  saveChatDraft(room, draft);
  if (chatDom?.room === room) chatDom.updateComposer();
  try {
    const retained = retrying ? await session.operations.get(operationId) : null;
    const op = retained ?? await command('agentMessage', originalInput, operationId);
    const result = await op.materialized({ signal: AbortSignal.timeout(10_000) });
    if (result.outcome === 'accepted') {
      draft.text = '';
      draft.pending = null;
      draft.notice = 'Message saved.';
      void refreshFeed();
    } else if (result.outcome === 'rejected') {
      draft.pending = null;
      draft.notice = `${rejectionFeedback(result, {
        writer_required: 'You need write access to send messages.',
        fallback: `Message rejected (${result.rejectionCode ?? 'unknown reason'}).`,
      })} Your draft is still here.`;
    }
  } catch { /* A missing acknowledgment leaves the original attempt available to check. */ }
  finally {
    draft.sending = false;
    saveChatDraft(room, draft);
    if (chatDom?.room === room) chatDom.updateComposer();
  }
}

async function submitHostCommand(name: string, input: unknown) {
  const op = await command(name, input);
  const result = await op.materialized({ signal: AbortSignal.timeout(10_000) });
  if (result.outcome === 'accepted') return;
  if (result.outcome === 'rejected') {
    throw Error(rejectionFeedback(result, {
      action_unavailable: 'This request has already changed. Check its current status.',
      AGENT_DECIDE_ALREADY_DECIDED: 'Someone has already answered this request.',
      AGENT_CANNOT_DECIDE: 'Only a person can answer this request.',
      writer_required: 'You need write access to change this request.',
      action_exists: 'This request is already in Launch requests.',
      runner_target_required: 'Choose a registered runner before submitting.',
      too_many_host_actions: 'The launch queue is full. Cancel an unused request or wait for a runner.',
      fallback: `The request was rejected (${result.rejectionCode ?? 'unknown reason'}).`,
    }));
  }
  throw Error('The outcome is unconfirmed. Check Launch requests before submitting again.');
}

function showActionStatus(text: string) {
  const status = $('#action-status');
  const label = $('#action-status-text') ?? status;
  label.textContent = text;
  status.hidden = !text;
}
$('#action-status-dismiss')?.addEventListener('click', () => showActionStatus(''));

function setOpenStatus(title: string, { sub = '', tone = 'syncing', steady = false, hidden = false }: { sub?: string; tone?: string; steady?: boolean; hidden?: boolean } = {}) {
  const banner = $('#open-status');
  if (!banner) return;
  banner.hidden = hidden;
  if (hidden) return;
  banner.dataset.tone = tone;
  banner.dataset.compact = hub ? 'true' : 'false';
  if (steady) banner.dataset.steady = 'true';
  else delete banner.dataset.steady;
  const titleEl = $('#open-status-title');
  const subEl = $('#open-status-sub');
  if (titleEl) titleEl.textContent = title;
  else banner.textContent = title;
  if (subEl) {
    subEl.textContent = sub;
    subEl.hidden = !sub;
  }
}

async function refreshAdmissionMembers() {
  try {
    // The page log's members: devices of accounts, and agent devices (the `agent` capability)
    const members = typeof session?.members === 'function' ? await session.members() : null;
    if (!Array.isArray(members)) return;
    const next = new Map<string, AdmittedMember>();
    const myKey = session?.identity?.publicKey?.toLowerCase();
    for (const member of members) {
      const pk = String(member?.principalHex ?? '').toLowerCase();
      if (!pk) continue;
      const accountId = member.accountId ?? null;
      const subject = member.capabilities?.includes('agent') || accountId?.startsWith('agent:') ? 'agent' : 'device';
      // The name the member chose on the log (`display_name`), else anonymous: an alias of its key
      const label = memberLabel(member);
      next.set(pk, { subject, accountId, label });
      if (myKey && pk === myKey && accountId) myAccountId = accountId;
    }
    admittedMembers = next;
  } catch { /* optional */ }
}

async function refreshFeed() {
  if (!session) return;
  if (feedInflight) { feedDirty = true; return; }
  feedInflight = true;
  try {
    do {
      feedDirty = false;
      await refreshAdmissionMembers();
      const res = await session.query('agentFeed', null) as { value?: AgentFeed } | null;
      if (res?.value) {
        const next = res.value;
        const sig = `${next.messages?.length ?? 0}:${next.messages?.at(-1)?.eventId ?? ''}:${next.activity?.length ?? 0}:${next.activity?.at(-1)?.eventId ?? ''}:${Object.values(next.receipts ?? {}).flat().map(receipt => receipt.state[0]).join('')}:${admittedMembers.size}`;
        // Asks waiting for people show on the Overview; an ask or a decision re-renders it
        const askSig = (next.asks ?? []).map(ask => `${ask.operationId}:${ask.decision ? 1 : 0}`).join(',');
        feed = next;
        if (sig !== lastFeedSig || askSig !== lastAskSig) {
          const asksChanged = askSig !== lastAskSig;
          lastFeedSig = sig; lastAskSig = askSig;
          const sec = currentSection();
          if (sec === 'chat' || (sec === 'tools' && toolSplitChatOpen) || (asksChanged && sec === 'overview')) renderCurrentRoute();
          updateNavBadges();
        }
      }
    } while (feedDirty);
  } catch { /* transient */ }
  finally { feedInflight = false; }
}

const channelScope = (room: string) => `channel:${room}`;

function roomMessages(room: string): AgentMessage[] {
  if (room === 'agents') return feed.activity ?? [];
  if (Object.hasOwn(feed.rooms ?? {}, room)) return feed.rooms[room] ?? [];
  return (feed.messages ?? []).filter(m => (m.room ?? 'main') === room);
}

function isMyMessage(m: AgentMessage): boolean {
  const authorKey = String(m.author ?? '').toLowerCase();
  const myKey = session?.identity?.publicKey?.toLowerCase();
  if (!authorKey) return false;
  const member = admittedMembers.get(authorKey) ?? null;
  const roster = window.tendril?.agents?.snapshot?.()?.agents ?? [];
  const aliases = hubAgentAliases(hub);
  const senderHandle = verifiedAgentHandle(m, roster, aliases);
  const isAgent = Boolean(senderHandle || member?.subject === 'agent');
  if (isAgent) return false;
  return authorKey === myKey || (myAccountId !== null && member?.subject === 'device' && member?.accountId === myAccountId);
}

function unreadCountForRoom(room: string): number {
  const timestamps: (number | null | undefined)[] = [];
  for (const m of roomMessages(room)) {
    if (!isMyMessage(m)) timestamps.push(m.atMs);
  }
  return readMarks.unreadCount(channelScope(room), timestamps);
}

function allPrimaryRoomIds(): string[] {
  const ids = new Set<string>(['main']);
  for (const ch of hub?.channels ?? []) {
    if (ch.kind !== 'agents' && !ch.archived) ids.add(ch.id);
  }
  for (const room of Object.keys(feed.rooms ?? {})) {
    if (room && room !== 'agents') ids.add(room);
  }
  return [...ids];
}

function markRoomRead(room: string): boolean {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  const msgs = roomMessages(room);
  const latestMs = msgs.reduce((max, m) => (typeof m.atMs === 'number' && m.atMs > max ? m.atMs : max), 0);
  const prev = readMarks.get(channelScope(room));
  const target = Math.max(Date.now(), latestMs);
  if (target <= prev && unreadCountForRoom(room) === 0) return false;
  readMarks.markRead(channelScope(room), target);
  return true;
}

function markAllChannelsRead() {
  const now = Date.now();
  for (const room of [...allPrimaryRoomIds(), 'agents']) {
    const msgs = roomMessages(room);
    const latestMs = msgs.reduce((max, m) => (typeof m.atMs === 'number' && m.atMs > max ? m.atMs : max), 0);
    readMarks.markRead(channelScope(room), Math.max(now, latestMs));
  }
  updateNavBadges();
  if ((router.current.segments[0] || 'overview') === 'chat') renderCurrentRoute();
}

function clearChatDom() {
  if (!chatDom) return;
  try { chatDom.mentionPicker?.destroy(); } catch {}
  chatDom = null;
}

const PROMPT_TONES = new Set(['default', 'accent', 'warn', 'danger', 'ok']);

function parseAskPrompt(rawData: unknown): AskPromptSpec | null {
  if (typeof rawData !== 'string' || !rawData.trim().startsWith('{')) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(rawData); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const prompt = (parsed as { prompt?: unknown }).prompt;
  if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt)) return null;
  const p = prompt as Record<string, unknown>;
  if (p.mode !== 'input' && p.mode !== 'pick') return null;
  let items: (string | PaletteItem)[] | undefined;
  if (Array.isArray(p.items)) {
    items = [];
    for (const entry of p.items.slice(0, 200)) {
      if (typeof entry === 'string' && entry.trim()) {
        items.push(entry.trim().slice(0, 200));
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 128) : '';
        if (!id) continue;
        const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 200) : id;
        const tone = typeof obj.tone === 'string' && PROMPT_TONES.has(obj.tone)
          ? (obj.tone as PaletteItem['tone'])
          : undefined;
        items.push({
          id,
          title,
          ...(typeof obj.subtitle === 'string' && obj.subtitle ? { subtitle: obj.subtitle.slice(0, 240) } : {}),
          ...(typeof obj.section === 'string' && obj.section ? { section: obj.section.slice(0, 80) } : {}),
          ...(typeof obj.detail === 'string' && obj.detail ? { detail: obj.detail.slice(0, 80) } : {}),
          ...(typeof obj.icon === 'string' && obj.icon ? { icon: obj.icon.slice(0, 32) } : {}),
          ...(tone ? { tone } : {}),
          ...(typeof obj.keywords === 'string' && obj.keywords ? { keywords: obj.keywords.slice(0, 200) } : {}),
          ...(typeof obj.selected === 'boolean' ? { selected: obj.selected } : {}),
        });
      }
    }
  }
  return {
    mode: p.mode,
    ...(typeof p.multiple === 'boolean' ? { multiple: p.multiple } : {}),
    ...(typeof p.placeholder === 'string' ? { placeholder: p.placeholder.slice(0, 200) } : {}),
    ...(typeof p.defaultValue === 'string' ? { defaultValue: p.defaultValue.slice(0, 1000) } : {}),
    ...(typeof p.confirm === 'string' ? { confirm: p.confirm.slice(0, 80) } : {}),
    ...(items ? { items } : {}),
  };
}

function buildAttentionItems(): AttentionItem[] {
  const items: AttentionItem[] = [];
  if (hub) {
    for (const s of hub.activeSessions) {
      if (s.phase === 'blocked' || s.phase === 'waiting' || s.phase === 'error') {
        items.push({
          id: `session:${s.id}`,
          severity: s.phase === 'error' ? 'error' : 'blocked',
          kind: s.phase === 'waiting' ? 'question' : 'status',
          source: `@${s.handle}`,
          title: `@${s.handle} is ${s.phase}`,
          summary: s.statusText || s.title,
          href: `/chat/${encodeURIComponent(s.channel || 'main')}`,
          timestampMs: s.updatedAt,
          unread: true,
          ...(s.progress !== null ? { progress: s.progress } : {}),
        });
      } else if (s.phase === 'done') {
        items.push({
          id: `done:${s.id}`,
          severity: 'done',
          kind: 'review',
          source: `@${s.handle}`,
          title: `@${s.handle} finished · ${s.title}`,
          summary: s.statusText ?? undefined,
          href: `/chat/${encodeURIComponent(s.channel || 'main')}`,
          timestampMs: s.updatedAt,
        });
      }
    }
    for (const w of hub.orphanedWorktrees) {
      if (!w.dirty) continue;
      items.push({
        id: `worktree:${w.id}`,
        severity: 'orphan',
        kind: 'worktree',
        source: w.repoId,
        title: `Orphaned dirty worktree: ${w.branch || shortPath(w.path)}`,
        summary: `${w.repoId} · ${shortPath(w.path)}`,
        href: w.branch ? `/worktrees?branch=${encodeURIComponent(w.branch)}` : '/worktrees',
        timestampMs: w.scannedAt,
      });
    }
  }
  for (const d of askItems(feed)) {
    if (d.decision !== null) continue;
    items.push({
      id: `ask:${d.id}`,
      severity: 'approval',
      kind: d.kind === 'approval' ? 'permission' : 'question',
      source: d.fromHandle ? `@${d.fromHandle}` : 'Agent',
      title: d.title,
      summary: d.detail ?? (d.kind === 'approval' ? 'Approval waiting' : 'Question waiting'),
      href: '/overview',
      timestampMs: d.requestedAt ?? undefined,
      unread: true,
    });
  }
  for (const room of allPrimaryRoomIds()) {
    const unreadMsgs = roomMessages(room).filter(m => !isMyMessage(m) && readMarks.isUnread(channelScope(room), m.atMs));
    if (unreadMsgs.length > 0) {
      const latest = unreadMsgs[unreadMsgs.length - 1];
      items.push({
        id: `unread:${room}`,
        severity: 'mention',
        kind: 'message',
        source: `#${room}`,
        title: `${unreadMsgs.length} unread in #${room}`,
        summary: latest?.text ? latest.text.slice(0, 120) : undefined,
        href: `/chat/${encodeURIComponent(room)}`,
        timestampMs: latest?.atMs ?? undefined,
        unread: true,
      });
    }
  }
  return items;
}

function updateAttentionPill() {
  const pill = $('#attention-pill');
  if (!pill) return;
  const ranked = rankAttentionItems(buildAttentionItems());
  const summary = summarizeAttention(ranked);
  const label = attentionBadgeText(summary);
  pill.hidden = !label;
  if (!label) return;
  pill.textContent = label;
  pill.dataset.urgent = String(summary.urgent > 0);
  pill.title = summary.top ? `${summary.top.title} — click to open Priority Attention (⌘K)` : 'Open Priority Attention (⌘K)';
}

function navigateHref(raw: string) {
  const qIdx = raw.indexOf('?');
  const path = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const query = qIdx >= 0 ? Object.fromEntries(new URLSearchParams(raw.slice(qIdx + 1))) : undefined;
  router.navigate(path, query ? { query } : {});
}

function buildHubPaletteItems(): PaletteItem[] {
  const items: PaletteItem[] = [];
  const rankedAttention = rankAttentionItems(buildAttentionItems());
  for (const item of rankedAttention) {
    const icon: PaletteItem['icon'] = item.severity === 'error' ? 'error'
      : item.severity === 'blocked' || item.severity === 'approval' ? 'warning'
      : item.severity === 'mention' ? 'chat'
      : item.severity === 'orphan' ? 'branch' : 'check';
    const tone: PaletteItem['tone'] = item.severity === 'error' ? 'danger'
      : item.severity === 'blocked' || item.severity === 'approval' || item.severity === 'orphan' ? 'warn'
      : item.severity === 'mention' ? 'accent' : 'ok';
    items.push({
      id: `attn:${item.id}`,
      section: 'Priority Attention',
      icon,
      tone,
      title: item.title,
      subtitle: item.summary,
      detail: item.source,
      keywords: `${item.severity} ${item.kind} ${item.source}`,
      run: () => { if (item.href) navigateHref(item.href); },
    });
  }
  if (hub) {
    for (const s of hub.activeSessions) {
      items.push({
        id: `agent:${s.id}`,
        section: 'Coding Agents',
        icon: 'agent',
        tone: s.phase === 'blocked' || s.phase === 'waiting' ? 'warn' : 'accent',
        title: `@${s.handle} · ${s.title}`,
        subtitle: [s.statusText || s.goal, s.repoId, s.gitBranch].filter(Boolean).join(' · '),
        detail: s.phase,
        keywords: `${s.handle} ${s.harness} ${s.repoId ?? ''} ${s.gitBranch ?? ''}`,
        run: () => startConversationWith({ handle: s.handle, room: s.channel }),
      });
    }
    const knownChannels: (Pick<Channel, 'id' | 'title' | 'kind' | 'description'> & { archived?: boolean })[] = hub.channels.length ? hub.channels : [
      { id: 'main', title: 'Main', kind: 'main', description: 'Primary project room' },
      { id: 'agents', title: 'Agent backchannel', kind: 'agents', description: 'Agent-to-agent handoffs' },
    ];
    for (const ch of knownChannels) {
      if (ch.archived) continue;
      const unread = unreadCountForRoom(ch.id);
      const total = roomMessages(ch.id).length;
      items.push({
        id: `channel:${ch.id}`,
        section: 'Channels',
        icon: 'chat',
        tone: unread > 0 ? 'accent' : 'default',
        title: `#${ch.id} · ${ch.title}`,
        subtitle: ch.description ?? undefined,
        detail: unread > 0 ? `${unread} unread` : `${total} msg${total === 1 ? '' : 's'}`,
        keywords: `${ch.id} ${ch.title} ${ch.kind}`,
        run: () => router.navigate(`/chat/${encodeURIComponent(ch.id)}`),
      });
    }
    for (const p of hub.plans) {
      items.push({
        id: `plan:${p.slug}`,
        section: 'Plans',
        icon: 'document',
        tone: p.status === 'approved' ? 'ok' : 'default',
        title: p.title,
        subtitle: [p.repoId, p.filePath || p.slug, p.authorHandle ? `@${p.authorHandle}` : ''].filter(Boolean).join(' · '),
        detail: p.status,
        keywords: `@plan:${p.slug} ${p.slug} ${p.filePath ?? ''}`,
        run: () => router.navigate(`/plans/${encodeURIComponent(p.slug)}`),
      });
    }
    for (const t of effectiveTools()) {
      items.push({
        id: `tool:${t.id}`,
        section: 'Tools',
        icon: t.icon || 'code',
        tone: t.kind === 'preview' ? 'ok' : 'accent',
        title: t.title,
        subtitle: t.description ?? undefined,
        detail: t.kind,
        keywords: `@tool:${t.id} ${t.id} ${t.kind}`,
        run: () => router.navigate(`/tools/${encodeURIComponent(t.id)}`),
      });
    }
    for (const w of hub.widgets) {
      items.push({
        id: `widget:${w.id}`,
        section: 'Widgets',
        icon: 'star',
        title: w.title,
        subtitle: `${w.kind} widget · ${ago(w.updatedAt)}`,
        detail: w.kind,
        keywords: `@widget:${w.id} ${w.id} ${w.kind}`,
        run: () => router.navigate(`/widgets/${encodeURIComponent(w.id)}`),
      });
    }
    for (const w of hub.worktrees) {
      items.push({
        id: `wt:${w.id}`,
        section: 'Worktrees',
        icon: 'branch',
        tone: w.orphaned && w.dirty ? 'danger' : w.orphaned ? 'warn' : 'default',
        title: `${w.repoId} · ${w.branch || 'detached'}`,
        subtitle: shortPath(w.path),
        detail: [w.orphaned ? 'orphaned' : '', w.dirty ? 'dirty' : 'clean'].filter(Boolean).join(' · '),
        keywords: `@worktree:${w.branch ?? ''} ${w.path} ${w.ownerHandle ?? ''}`,
        run: () => router.navigate('/worktrees', w.branch ? { query: { branch: w.branch } } : {}),
      });
    }
  }
  items.push(
    { id: 'act:spawn', section: 'Actions', icon: 'plus', tone: 'accent', title: 'Start coding session', subtitle: 'Queue a new agent on a connected runner', run: () => openActionDialog('spawn') },
    { id: 'act:review', section: 'Actions', icon: 'code', title: 'Kick off code review', subtitle: 'Launch a review agent against a branch or checkout', run: () => openActionDialog('review') },
    { id: 'act:goal', section: 'Actions', icon: 'plus', title: 'Create project goal', subtitle: 'Track milestones across agents and repos', run: () => openActionDialog('goal') },
    { id: 'act:mark-read', section: 'Actions', icon: 'check', title: 'Mark all channels read', subtitle: 'Clear local unread counters (zero log writes)', run: () => markAllChannelsRead() },
    { id: 'nav:overview', section: 'Navigate', icon: 'globe', title: 'Overview', detail: '#/overview', run: () => router.navigate('/overview') },
    { id: 'nav:goals', section: 'Navigate', icon: 'star', title: 'Goals & Milestones', detail: '#/goals', run: () => router.navigate('/goals') },
    { id: 'nav:machines', section: 'Navigate', icon: 'server', title: 'Connected Machines', detail: '#/machines', run: () => router.navigate('/machines') },
    { id: 'nav:history', section: 'Navigate', icon: 'clock', title: 'History & Search', detail: '#/history', run: () => router.navigate('/history') },
  );
  return items;
}

async function openCommandPalette(initialQuery = '') {
  if (commandPalette) {
    commandPalette.open(initialQuery);
    return;
  }
  if (openingPalette || shutDown) return;
  openingPalette = true;
  try {
    const { createCommandPalette } = await loadPalette();
    if (shutDown) return;
    commandPalette = createCommandPalette({
      placeholder: 'Jump to attention, agent, channel, plan, tool, widget, worktree…',
      shortcut: false,
      items: buildHubPaletteItems,
    });
    commandPalette.open(initialQuery);
  } catch { /* ignore */ }
  finally { openingPalette = false; }
}

const onGlobalPaletteKey = (ev: KeyboardEvent) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k' && !ev.altKey) {
    ev.preventDefault();
    if (commandPalette?.isOpen()) commandPalette.close();
    else void openCommandPalette();
  }
};
document.addEventListener('keydown', onGlobalPaletteKey);
$('#cmd-palette-btn')?.addEventListener('click', () => { void openCommandPalette(); });
$('#attention-pill')?.addEventListener('click', () => { void openCommandPalette(); });

const onVisibilityChange = () => {
  if (document.visibilityState !== 'visible') return;
  const sec = currentSection();
  if (sec === 'chat') {
    if (markRoomRead(router.current.segments[1] || 'main')) {
      updateNavBadges();
      renderCurrentRoute();
    }
  } else if (sec === 'tools' && toolSplitChatOpen && chatDom) {
    if (markRoomRead(chatDom.room)) updateNavBadges();
  }
};
document.addEventListener('visibilitychange', onVisibilityChange);

function buildHubMentionCandidates(): MentionCandidate[] {
  const out: MentionCandidate[] = [];
  const seen = new Set<string>();
  const push = (candidate: MentionCandidate) => {
    if (!candidate.token || seen.has(candidate.token)) return;
    seen.add(candidate.token);
    out.push(candidate);
  };
  for (const s of hub?.activeSessions ?? []) {
    push({
      kind: 'agent',
      id: s.handle,
      label: s.title,
      token: `@${s.handle}`,
      subtitle: `${s.harness} · ${s.phase}`,
      href: router.href(`/chat/${encodeURIComponent(s.channel || 'main')}`),
    });
  }
  for (const p of hub?.plans ?? []) {
    push({
      kind: 'plan',
      id: p.slug,
      label: p.title,
      token: `@plan:${p.slug}`,
      subtitle: p.status,
      href: router.href(`/plans/${encodeURIComponent(p.slug)}`),
    });
  }
  for (const t of effectiveTools()) {
    push({
      kind: 'tool',
      id: t.id,
      label: t.title,
      token: `@tool:${t.id}`,
      subtitle: t.description ?? t.kind,
      href: router.href(`/tools/${encodeURIComponent(t.id)}`),
    });
  }
  for (const w of hub?.widgets ?? []) {
    push({
      kind: 'widget',
      id: w.id,
      label: w.title,
      token: `@widget:${w.id}`,
      subtitle: w.kind,
      href: router.href(`/widgets/${encodeURIComponent(w.id)}`),
    });
  }
  for (const w of hub?.worktrees ?? []) {
    const id = w.branch || w.id;
    push({
      kind: 'worktree',
      id,
      label: `${w.repoId} · ${w.branch || shortPath(w.path)}`,
      token: `@worktree:${id}`,
      subtitle: w.orphaned ? 'orphaned' : (w.dirty ? 'dirty' : 'clean'),
      href: router.href('/worktrees', w.branch ? { query: { branch: w.branch } } : {}),
    });
  }
  const knownChannels: (Pick<Channel, 'id' | 'title' | 'kind' | 'description'> & { archived?: boolean })[] = hub?.channels.length ? hub.channels : [
    { id: 'main', title: 'Main', kind: 'main', description: 'Primary project room' },
    { id: 'agents', title: 'Agent backchannel', kind: 'agents', description: 'Agent-to-agent handoffs' },
  ];
  for (const ch of knownChannels) {
    if (ch.archived) continue;
    push({
      kind: 'channel',
      id: ch.id,
      label: ch.title,
      token: `#${ch.id}`,
      subtitle: ch.description ?? ch.kind,
      href: router.href(`/chat/${encodeURIComponent(ch.id)}`),
    });
  }
  return out;
}

function updateNavBadges() {
  if (!hub) return;
  const openDecisions = askItems(feed).filter(d => d.decision === null).length;
  const totalUnread = allPrimaryRoomIds().reduce((sum, room) => sum + unreadCountForRoom(room), 0);
  const setBadge = (id: string, count: number, tone = '') => {
    const node = $(id);
    if (!node) return;
    node.hidden = !count;
    node.textContent = String(count);
    if (tone) node.dataset.tone = tone;
    else delete node.dataset.tone;
  };
  setBadge('#badge-overview', openDecisions || hub.activeSessions.length, openDecisions ? 'warn' : 'ok');
  setBadge('#badge-chat', totalUnread > 0 ? totalUnread : ((feed.messages?.length ?? 0) > 0 ? feed.messages.length : 0), totalUnread > 0 ? 'accent' : '');
  setBadge('#badge-worktrees', hub.orphanedWorktrees.length || hub.worktrees.length, hub.orphanedWorktrees.length ? 'warn' : '');
  setBadge('#badge-plans', hub.plans.length);
  setBadge('#badge-goals', hub.goals.filter(g => g.status === 'active' || g.status === 'at_risk').length);
  setBadge('#badge-machines', mergedMachines().filter(m => m.runnerOnline).length, 'ok');
  setBadge('#badge-tools', effectiveTools().length, liveTunnels.length ? 'ok' : '');
  setBadge('#badge-widgets', hub.widgets.length);
  updateAttentionPill();
}

const mdOptions = () => ({
  resolveLink: (raw: string) => router.resolveLink(raw),
  onNavigate: (resolved: NonNullable<ReturnType<typeof router.resolveLink>>) => {
    if (resolved.kind === 'spa') router.navigate(resolved.path, { query: resolved.query });
  },
  onMentionClick: (h: string) => startConversationWith({ handle: h }),
});

function renderDecisionsCard(container: HTMLElement) {
  if (!hub) return;
  // Asks (approvals and questions for people) live in the conversation
  const open = askItems(feed).filter(d => d.decision === null);
  const openIds = new Set(open.map(item => item.id));
  for (const id of decisionDrafts.keys()) if (!openIds.has(id)) decisionDrafts.delete(id);
  for (const id of decisionMultiSelected.keys()) if (!openIds.has(id)) decisionMultiSelected.delete(id);
  if (!open.length) return;
  const askDataByRef = new Map<string, string>();
  for (const rawAsk of feed.asks ?? []) {
    if (typeof rawAsk.data === 'string') askDataByRef.set(`${rawAsk.author}:${rawAsk.operationId}`, rawAsk.data);
  }
  const normalizeChoices = (raw: readonly (string | PaletteItem)[]): PaletteItem[] =>
    raw.map(entry => typeof entry === 'string'
      ? { id: entry, title: entry === 'approve' ? 'Approve' : entry === 'deny' ? 'Deny' : entry }
      : { ...entry, title: entry.title || entry.id });
  const card = el('section', 'card');
  card.style.borderColor = 'var(--ds-warn-line)';
  card.style.background = 'color-mix(in srgb,var(--ds-warn) 5%,var(--ds-surface))';
  card.style.boxShadow = 'inset 3px 0 0 var(--ds-warn)';
  card.innerHTML = `<header class="card-head"><h3>Needs your decision</h3><p class="card-meta">${open.length} waiting</p></header>`;
  const stack = el('div', 'stack');
  for (const item of open) {
    const prompt = parseAskPrompt(askDataByRef.get(`${item.ref.messageAuthor}:${item.ref.messageOperationId}`));
    const box = el('div');
    box.style.cssText = 'display:grid;gap:8px;padding:12px;border-radius:var(--ds-r);background:var(--ds-surface);border:1px solid var(--ds-line)';
    const titleRow = el('div', 'agent-meta');
    titleRow.append(el('span', 'chip chip-warn', item.kind === 'approval' ? 'Approval' : 'Question'), el('strong', '', item.title));
    box.append(titleRow);
    const launch = hub.hostActions.find(action => action.id === item.id && action.status === 'awaiting_approval');
    if (launch) box.append(el('p', 'card-meta', launchTarget(launch)));
    if (item.detail) box.append(el('p', 'empty', item.detail));
    const input = el('input');
    input.dataset.decisionDraft = item.id;
    input.setAttribute('aria-label', item.kind === 'approval' ? `Note for ${item.title}` : `Answer to ${item.title}`);
    input.placeholder = prompt?.placeholder ?? (item.kind === 'approval' ? 'Optional note…' : 'Your answer…');
    input.value = decisionDrafts.get(item.id) ?? (prompt?.mode === 'input' ? (prompt.defaultValue ?? '') : '');
    input.addEventListener('input', () => decisionDrafts.set(item.id, input.value));
    input.style.cssText = 'font:inherit;padding:8px 10px;border-radius:8px;border:1px solid var(--ds-line-strong);background:var(--ds-paper);color:var(--ds-ink)';
    const actions = el('div', 'agent-meta');
    const decide = async (decision: string) => {
      if (deciding.has(item.id)) return;
      deciding.add(item.id);
      for (const button of box.querySelectorAll('button')) button.disabled = true;
      try {
        await submitHostCommand('agentDecide', { ...item.ref, decision, ...(item.kind === 'approval' && input.value.trim() ? { note: input.value.trim() } : {}) });
        decisionMultiSelected.delete(item.id);
        showActionStatus(item.kind === 'approval' ? (decision === 'approve' && launch ? 'Approved and queued. Follow the review in Launch requests.' : 'Decision saved.') : 'Answer saved.');
      } catch (error) {
        showActionStatus(errorText(error));
      } finally {
        deciding.delete(item.id);
        const current = $('#view-root').querySelector(`[data-decision-draft="${CSS.escape(item.id)}"]`);
        for (const button of current?.parentElement?.querySelectorAll('button') ?? []) button.disabled = false;
      }
    };
    if (prompt?.mode === 'pick' && item.kind !== 'approval') {
      const choices = normalizeChoices(prompt.items?.length ? prompt.items : (item.options ?? []));
      if (prompt.multiple) {
        const existingChosen = decisionMultiSelected.get(item.id);
        const chosen: Set<string> = existingChosen ?? new Set(choices.filter(entry => entry.selected).map(entry => entry.id));
        if (!existingChosen) decisionMultiSelected.set(item.id, chosen);
        const confirmBtn = el('button', 'btn btn-primary btn-sm', `${prompt.confirm ?? 'Confirm selected'} (${chosen.size})`);
        confirmBtn.type = 'button';
        /** The choices `ids` in the order they were offered, then what was typed beside them. */
        const answerOf = (ids: ReadonlySet<string>) =>
          [...choices.filter(entry => ids.has(entry.id)).map(entry => entry.id), input.value.trim()].filter(Boolean).join(', ').slice(0, 2000);
        const syncMulti = () => {
          confirmBtn.textContent = `${prompt.confirm ?? 'Confirm selected'} (${chosen.size})`;
          confirmBtn.disabled = deciding.has(item.id) || !answerOf(chosen);
        };
        syncMulti();
        input.addEventListener('input', syncMulti);
        confirmBtn.addEventListener('click', () => { const answer = answerOf(chosen); if (answer) void decide(answer); });
        if (choices.length > 0) {
          const picks = el('div', 'agent-meta');
          for (const entry of choices.slice(0, 6)) {
            const pill = el('button', 'target-pill', chosen.has(entry.id) ? `✓ ${entry.title}` : entry.title);
            pill.type = 'button';
            pill.setAttribute('aria-pressed', String(chosen.has(entry.id)));
            if (entry.subtitle) pill.title = entry.subtitle;
            pill.addEventListener('click', () => {
              if (chosen.has(entry.id)) chosen.delete(entry.id);
              else chosen.add(entry.id);
              pill.setAttribute('aria-pressed', String(chosen.has(entry.id)));
              pill.textContent = chosen.has(entry.id) ? `✓ ${entry.title}` : entry.title;
              syncMulti();
            });
            picks.append(pill);
          }
          box.append(picks);
          if (choices.length > 6) {
            box.append(el('p', 'decision-pick-hint', `Showing 6 of ${choices.length} choices — open picker to search all.`));
          }
        }
        const openPicker = el('button', `btn btn-sm ${choices.length > 6 || chosen.size === 0 ? 'btn-primary' : ''}`, 'Open picker…');
        openPicker.type = 'button';
        openPicker.disabled = deciding.has(item.id);
        openPicker.addEventListener('click', () => {
          void loadPalette().then(({ promptPick }) => promptPick({
            title: item.title,
            subtitle: item.detail ?? undefined,
            placeholder: prompt.placeholder,
            confirm: prompt.confirm,
            multiple: true,
            items: choices.map(entry => ({ ...entry, selected: chosen.has(entry.id) })),
          })).then(picked => {
            if (picked && picked.length > 0) void decide(answerOf(new Set(picked)));
          }).catch(() => {});
        });
        actions.append(openPicker, confirmBtn);
        box.append(input, actions);
      } else {
        if (choices.length > 0) {
          const picks = el('div', 'agent-meta');
          for (const entry of choices.slice(0, 6)) {
            const b = el('button', 'btn btn-sm', entry.title);
            b.type = 'button';
            b.disabled = deciding.has(item.id);
            if (entry.subtitle) b.title = entry.subtitle;
            b.addEventListener('click', () => void decide(entry.id));
            picks.append(b);
          }
          box.append(picks);
          if (choices.length > 6) {
            box.append(el('p', 'decision-pick-hint', `Showing 6 of ${choices.length} choices — open picker to search all.`));
          }
        }
        const openPicker = el('button', 'btn btn-primary btn-sm', 'Open picker…');
        openPicker.type = 'button';
        openPicker.disabled = deciding.has(item.id);
        openPicker.addEventListener('click', () => {
          void loadPalette().then(({ promptPick }) => promptPick({
            title: item.title,
            subtitle: item.detail ?? undefined,
            placeholder: prompt.placeholder,
            confirm: prompt.confirm,
            multiple: false,
            items: choices,
          })).then(picked => {
            if (picked !== null && picked.trim()) void decide(picked.trim().slice(0, 2000));
          }).catch(() => {});
        });
        const send = el('button', 'btn btn-sm', prompt.confirm ?? 'Send answer');
        send.type = 'button';
        send.disabled = deciding.has(item.id);
        send.addEventListener('click', () => { if (input.value.trim()) void decide(input.value.trim()); });
        actions.append(openPicker, send);
        box.append(input, actions);
      }
      stack.append(box);
      continue;
    }
    for (const opt of item.options ?? []) {
      const b = el('button', `btn btn-sm ${/^approve$/i.test(opt) ? 'btn-primary' : /^deny$/i.test(opt) ? 'btn-danger' : ''}`, opt === 'approve' ? 'Approve' : opt === 'deny' ? 'Deny' : opt);
      b.type = 'button';
      b.disabled = deciding.has(item.id);
      b.addEventListener('click', () => void decide(opt));
      actions.append(b);
    }
    if (item.kind === 'approval' && prompt?.mode === 'pick') {
      const choices = normalizeChoices(prompt.items?.length ? prompt.items : (item.options ?? []));
      const openPicker = el('button', 'btn btn-sm', 'Open picker…');
      openPicker.type = 'button';
      openPicker.disabled = deciding.has(item.id);
      openPicker.addEventListener('click', () => {
        void loadPalette().then(({ promptPick }) => promptPick({
          title: item.title,
          subtitle: item.detail ?? undefined,
          placeholder: prompt.placeholder,
          confirm: prompt.confirm,
          multiple: false,
          items: choices,
        })).then(picked => {
          if (picked !== null && (item.options ?? []).includes(picked)) void decide(picked);
        }).catch(() => {});
      });
      actions.append(openPicker);
    }
    if (item.kind === 'question') {
      const send = el('button', 'btn btn-primary btn-sm', prompt?.confirm ?? 'Send answer');
      send.type = 'button';
      send.disabled = deciding.has(item.id);
      send.addEventListener('click', () => { if (input.value.trim()) void decide(input.value.trim()); });
      actions.append(send);
      if (prompt?.mode === 'input') {
        const answerModal = el('button', 'btn btn-sm', 'Answer…');
        answerModal.type = 'button';
        answerModal.disabled = deciding.has(item.id);
        answerModal.addEventListener('click', () => {
          void loadPalette().then(({ promptInput }) => promptInput({
            title: item.title,
            subtitle: item.detail ?? undefined,
            placeholder: prompt.placeholder,
            value: input.value || prompt.defaultValue || '',
            confirm: prompt.confirm,
          })).then(val => {
            if (val !== null && val.trim()) void decide(val.trim().slice(0, 2000));
          }).catch(() => {});
        });
        actions.append(answerModal);
      }
    }
    box.append(input, actions);
    stack.append(box);
  }
  card.append(stack);
  container.append(card);
}

function launchTarget(action: HostAction, machines: Machine[] = mergedMachines()) {
  const machine = machines.find(item => item.id === action.targetMachine);
  const branch = action.result?.branch ?? (action.payload?.branch || action.payload?.target);
  return [machine?.hostname ?? (isHubRunnerId(action.targetMachine) ? 'Selected runner' : null), action.payload?.repo, branch].filter(Boolean).join(' · ');
}

function renderHostActions(container: HTMLElement, machines: Machine[]) {
  if (!hub) return;
  const actions = hub.hostActions.filter(action => action.kind !== 'scan_worktrees' && action.status !== 'awaiting_approval');
  if (!actions.length) return;
  const card = el('section', 'card');
  card.id = 'launch-requests';
  card.append(el('h3', '', 'Launch requests'));
  const rows = el('div', 'stack');
  const pending = new Set(['queued', 'running', 'started']);
  const statuses: Record<string, string> = { queued: 'Queued', running: 'Starting', started: 'Waiting for check-in', connected: 'Session connected', done: 'Completed', failed: 'Failed', cancelled: 'Cancelled' };
  const recent = [...actions.filter(item => pending.has(item.status)), ...actions.filter(item => !pending.has(item.status)).slice(0, 10)];
  for (const action of recent) {
    const row = el('article', 'agent-card');
    const header = el('div', 'agent-top');
    const kind = ({ start_review: 'Review', spawn_session: 'Coding session', custom: 'Custom action' } as Record<string, string>)[action.kind];
    const title = action.payload?.handle ? `${kind} · @${action.payload.handle}` : kind;
    header.append(el('strong', '', title), el('span', 'chip', statuses[action.status] ?? action.status));
    row.append(header, el('div', 'card-meta', launchTarget(action, machines)));
    if (action.status === 'queued') {
      const hint = el('p', 'empty');
      hint.dataset.launchWait = action.targetMachine ?? '';
      row.append(hint);
      const cancel = el('button', 'btn btn-sm', 'Cancel request');
      cancel.type = 'button';
      cancel.addEventListener('click', async () => {
        cancel.disabled = true;
        try { await submitHostCommand('updateHostAction', { id: action.id, status: 'cancelled' }); }
        catch (error) { showActionStatus(errorText(error)); cancel.disabled = false; }
      });
      row.append(cancel);
    }
    if (action.status === 'running' || action.status === 'started') {
      const hint = el('p', 'empty', 'Check-in overdue. Check the runner before requesting another launch.');
      hint.dataset.launchOverdue = String(action.updatedAt);
      row.append(hint);
    }
    if (action.status === 'failed') row.append(el('p', 'empty', action.result?.error ?? 'The runner could not complete this request.'));
    if (action.status === 'connected' && action.payload?.channel) {
      const chat = el('a', 'btn btn-sm', 'Open session chat');
      chat.href = router.href(`/chat/${encodeURIComponent(action.payload.channel)}`);
      row.append(chat);
    }
    rows.append(row);
  }
  card.append(rows);
  container.append(card);
  updateLaunchHints(card, machines);
}

function updateLaunchHints(root: Element | null = $('#launch-requests'), machines = mergedMachines()) {
  if (!root) return;
  for (const hint of root.querySelectorAll('[data-launch-wait]')) {
    const target = hint.dataset.launchWait;
    hint.hidden = machines.some(item => item.id === target && item.runnerOnline);
    hint.textContent = isHubRunnerId(target)
      ? 'Waiting for the selected runner to come online.'
      : 'This request has no eligible runner. Cancel it and choose a runner in a new request.';
  }
  for (const hint of root.querySelectorAll('[data-launch-overdue]')) {
    hint.hidden = Date.now() - Number(hint.dataset.launchOverdue) <= 60_000;
  }
}

function renderWidgetBody(widget: Widget, bodyEl: HTMLElement) {
  const spec = widget.spec ?? {};
  if (widget.kind === 'chart') {
    const series = Array.isArray(spec.series) ? spec.series : [];
    const slot = el('div');
    bodyEl.append(slot);
    void loadCharts().then(({ renderChart }) => {
      if (shutDown || !slot.isConnected) return;
      slot.replaceChildren(renderChart({ title: widget.title, kind: spec.kind ?? 'line', unit: spec.unit ?? '', width: 520, series }));
    }).catch(() => {});
  } else if (widget.kind === 'metrics') {
    const grid = el('div', 'grid-3');
    bodyEl.append(grid);
    void loadCharts().then(({ formatValue, renderSparkline }) => {
      if (shutDown || !grid.isConnected) return;
      grid.replaceChildren();
      for (const [idx, m] of (spec.items ?? []).entries()) {
        const tile = el('div');
        tile.style.cssText = 'border:1px solid var(--ds-line);border-radius:12px;padding:12px;background:var(--ds-surface-2)';
        tile.append(el('div', 'kpi-label', m.name ?? 'Metric'), el('div', 'kpi-value', formatValue(m.value ?? 0, m.unit ?? '')));
        if (Array.isArray(m.points) && m.points.length) tile.append(renderSparkline(m.points, { color: `var(--ds-series-${(idx % 8) + 1})` }));
        grid.append(tile);
      }
    }).catch(() => {});
  } else if (widget.kind === 'table') {
    const wrap = el('div', 'table-wrap');
    const table = el('table', 'ph-table');
    const cols = Array.isArray(spec.columns) ? spec.columns : [];
    const thead = el('thead'), trH = el('tr');
    for (const c of cols) trH.append(el('th', '', String(c)));
    thead.append(trH); table.append(thead);
    const tbody = el('tbody');
    for (const r of (spec.rows ?? [])) {
      const tr = el('tr');
      for (const cell of r) tr.append(el('td', '', String(cell ?? '')));
      tbody.append(tr);
    }
    table.append(tbody); wrap.append(table); bodyEl.append(wrap);
  } else if (widget.kind === 'image' || widget.kind === 'gallery') {
    const imgs = widget.kind === 'gallery' ? (spec.images ?? []) : [spec];
    const row = el('div', 'grid-2');
    for (const item of imgs) {
      const fig = el('figure'); fig.style.margin = '0';
      const img = el('img');
      img.alt = item.caption ?? widget.title;
      img.style.cssText = 'width:100%;border-radius:10px;border:1px solid var(--ds-line);display:block';
      img.loading = 'lazy'; img.decoding = 'async';
      if (item.url && /^(https?:\/\/|data:image\/)/.test(item.url)) {
        img.src = item.url;
      } else if (item.ref && session?.content?.get) {
        const targetRef = item.ref as NonNullable<typeof item.ref>;
        void loadLazyMedia().then(({ createMediaUrlCache, whenNearScreen }) => {
          if (shutDown || !img.isConnected) return;
          whenNearScreen(img, async () => {
            const url = await (mediaUrls ??= createMediaUrlCache(session!)).resolve(targetRef);
            if (!shutDown && img.isConnected && url) img.src = url;
          });
        }).catch(() => {});
      }
      fig.append(img);
      if (item.caption) fig.append(el('figcaption', 'empty', item.caption));
      row.append(fig);
    }
    bodyEl.append(row);
  } else if (widget.kind === 'facet') {
    const host = el('div');
    bodyEl.append(host);
    if (window.tendril?.publication?.mountFacets) {
      void window.tendril.publication.mountFacets(host, { manifest: 'facets.json' }).then(api => {
        if (shutDown || !host.isConnected) api.dispose?.();
        else facetUnmounts.push(() => api.dispose?.());
      }).catch(() => { host.replaceChildren(el('p', 'empty', 'This live widget could not be loaded.')); });
    } else {
      host.append(el('p', 'empty', spec.summary || 'Hot-swappable facet slot (facets/stage.mjs).'));
    }
  } else {
    // No Markdown body: show the widget's fields as a readable list, never raw JSON.
    const fields = Object.entries(spec).filter(([k, v]) => !['type', 'id', 'kind'].includes(k) && v !== null && v !== undefined && v !== '');
    const humanize = (k: string) => { const t = k.replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2'); return (t[0] ?? '').toUpperCase() + t.slice(1); };
    const show = (v: unknown): string => (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : Array.isArray(v) ? v.map(x => (typeof x === 'object' ? Object.values(x ?? {}).join(' · ') : String(x))).join(', ') : typeof v === 'object' ? Object.entries(v as object).map(([k, x]) => `${humanize(k)}: ${typeof x === 'object' ? '…' : x}`).join(' · ') : String(v));
    const md = spec.markdown ?? spec.text ?? (fields.length ? fields.map(([k, v]) => `- **${humanize(k)}:** ${show(v)}`).join('\n') : '_This widget has nothing to show yet._');
    bodyEl.append(renderMarkdown(md, mdOptions()));
  }
}

function renderOverview(root: HTMLElement) {
  if (!hub) return;
  const focused = document.activeElement as HTMLInputElement | null;
  const decisionId = focused && root.contains(focused) ? focused.dataset.decisionDraft : null;
  const caret = focused && decisionId ? [focused.selectionStart, focused.selectionEnd] as const : null;
  $('#view-title').textContent = 'Overview';
  $('#view-sub').textContent = `${hub.activeSessions.length} active session${hub.activeSessions.length === 1 ? '' : 's'}`;
  const wrap = el('div', 'stack');
  const allMachines = mergedMachines();
  renderDecisionsCard(wrap);
  renderHostActions(wrap, allMachines);

  // KPI strip
  const kpis = el('div', 'kpi-strip');
  const addKpi = (href: string, label: string, value: number, sub: string, tone = '') => {
    const a = el('a', 'kpi'); a.href = router.href(href);
    if (tone) a.dataset.tone = tone;
    a.append(el('span', 'kpi-label', label), el('span', 'kpi-value', String(value)), el('span', 'kpi-sub', sub));
    kpis.append(a);
    return a;
  };
  addKpi('/chat/main', 'Active agents', hub.activeSessions.length, `${hub.counts?.archivedSessions ?? hub.archivedSessions.length} completed in history`);
  addKpi('/worktrees', 'Orphaned worktrees', hub.orphanedWorktrees.length, `${hub.worktrees.length} total tracked`, hub.orphanedWorktrees.length ? 'warn' : '');
  addKpi('/goals', 'Active goals', hub.goals.filter(g => g.status === 'active' || g.status === 'at_risk').length, `${hub.plans.length} plan docs linked`);
  const machinesKpi = addKpi('/machines', 'Runners online', allMachines.filter(m => m.runnerOnline).length, `${allMachines.length} host${allMachines.length === 1 ? '' : 's'} registered`);
  machinesKpi.id = 'overview-machines';

  // Active agents & sessions
  const sessCard = el('section', 'card');
  sessCard.innerHTML = '<header class="card-head"><h3>Active coding agents</h3></header>';
  if (!hub.activeSessions.length) {
    sessCard.append(el('p', 'empty', 'Connect an existing coding session from this repository. Open its chat to send a message once it appears here.'));
    const setup = el('div', 'setup-steps');
    setup.append(setupCommand('In your coding session', 'tendril hub join --handle my-task'));
    const runner = setupCommand('To start sessions from the browser, run on the machine with the checkout', 'tendril hub runner');
    runner.id = 'setup-runner';
    runner.hidden = allMachines.some(machine => machine.runnerOnline);
    setup.append(runner);
    sessCard.append(setup);
  } else {
    const grid = el('div', 'grid-2');
    for (const s of hub.activeSessions) {
      const card = el('article', 'agent-card');
      const top = el('div', 'agent-top');
      const idBox = el('div', 'agent-id');
      const av = el('div', 'avatar', initials(s.handle)); av.style.background = handleColor(s.handle);
      const textBox = el('div'); textBox.style.minWidth = '0';
      const handleBtn = el('button', 'agent-handle btn-ghost', `@${s.handle}`);
      handleBtn.type = 'button';
      handleBtn.style.cssText = 'border:0;padding:0;background:transparent;color:var(--ds-ink);cursor:pointer;text-align:left;font:inherit;font-weight:750;font-size:.96rem';
      handleBtn.title = `Open chat with @${s.handle}`;
      handleBtn.addEventListener('click', () => startConversationWith({ handle: s.handle, room: s.channel ?? undefined }));
      textBox.append(handleBtn, el('div', 'agent-title', s.title));
      idBox.append(av, textBox);
      top.append(idBox, el('span', `chip ${s.phase === 'blocked' || s.phase === 'waiting' ? 'chip-warn' : 'chip-accent'}`, s.phase));
      card.append(top);
      if (s.statusText || s.goal) card.append(el('p', 'agent-status', s.statusText || s.goal));
      const meta = el('div', 'agent-meta');
      meta.append(el('span', 'chip', s.harness));
      if (s.machineId) meta.append(el('span', 'chip', allMachines.find(m => m.id === s.machineId)?.hostname ?? 'Runner'));
      if (s.repoId) meta.append(el('span', 'chip chip-mono', s.repoId));
      if (s.gitBranch) meta.append(branchChip(s.gitBranch, { repoId: s.repoId, handle: s.handle, path: s.worktreePath }));
      card.append(meta);
      if (s.progress !== null) {
        const bar = el('div', 'bar'), fill = el('span');
        fill.style.width = `${Math.round(s.progress * 100)}%`;
        bar.append(fill); card.append(bar);
      }
      const foot = el('div', 'agent-foot');
      const leftBtns = el('div', 'agent-meta');
      const chatBtn = el('a', 'btn btn-sm', `#${s.channel}`);
      chatBtn.href = router.href(`/chat/${encodeURIComponent(s.channel)}`);
      leftBtns.append(chatBtn);
      if (s.uiBranch) {
        const uiBtn = el('a', 'btn btn-sm', `View ~${s.uiBranch} →`);
        uiBtn.href = router.branchUrl(s.uiBranch, '/overview');
        leftBtns.append(uiBtn);
      }
      const pinnedTool = (hub.tools ?? []).find(t => t.status !== 'archived' && (t.sessionId === s.id || (t.channel && t.channel === s.channel)));
      if (pinnedTool) {
        const toolBtn = el('a', 'btn btn-sm', `${pinnedTool.icon ? `${pinnedTool.icon} ` : ''}${pinnedTool.title} →`);
        toolBtn.href = router.href(`/tools/${encodeURIComponent(pinnedTool.id)}`);
        leftBtns.append(toolBtn);
      }
      const liveTunnel = liveTunnels.find(t => (t.sessionId && t.sessionId === s.id) || (t.handle && t.handle.toLowerCase() === s.handle.toLowerCase()));
      if (liveTunnel && pinnedTool?.id !== 'live-preview') {
        const previewBtn = el('a', 'btn btn-sm', `🌐 Preview${liveTunnel.port ? ` :${liveTunnel.port}` : ''} →`);
        previewBtn.href = router.href('/tools/live-preview');
        leftBtns.append(previewBtn);
      }
      const revBtn = el('button', 'btn btn-ghost btn-sm', 'Review');
      revBtn.type = 'button';
      revBtn.addEventListener('click', () => openActionDialog('review', { session: s }));
      leftBtns.append(revBtn);
      foot.append(leftBtns, el('span', 'card-meta', ago(s.updatedAt)));
      card.append(foot);
      grid.append(card);
    }
    sessCard.append(grid);
  }
  wrap.append(sessCard);
  wrap.append(kpis);

  // Two-column bottom: Goals preview + Featured widgets
  const lower = el('div', 'grid-2');
  const goalsCard = el('section', 'card');
  goalsCard.innerHTML = `<header class="card-head"><h3>Goals &amp; milestones</h3><a class="btn btn-ghost btn-sm" href="${router.href('/goals')}">All goals →</a></header>`;
  if (!hub.goals.length) {
    goalsCard.append(el('p', 'empty', 'No goals tracked yet.'));
  } else {
    const gStack = el('div', 'stack');
    for (const g of hub.goals.slice(0, 3)) {
      const box = el('div'); box.style.display = 'grid'; box.style.gap = '6px';
      const head = el('div', 'meter-head');
      head.append(el('strong', '', g.title), el('span', '', `${Math.round(g.progress * 100)}%`));
      const bar = el('div', 'bar'), fill = el('span'); fill.style.width = `${Math.round(g.progress * 100)}%`;
      bar.append(fill); box.append(head, bar); gStack.append(box);
    }
    goalsCard.append(gStack);
  }
  lower.append(goalsCard);

  const widCard = el('section', 'card');
  widCard.innerHTML = `<header class="card-head"><h3>Recent plans &amp; widgets</h3><a class="btn btn-ghost btn-sm" href="${router.href('/widgets')}">All widgets →</a></header>`;
  const items = el('div', 'stack');
  for (const p of hub.plans.slice(0, 2)) {
    const a = el('a', 'plan-item'); a.href = router.href(`/plans/${encodeURIComponent(p.slug)}`);
    a.append(el('strong', '', `📄 ${p.title}`), el('span', 'card-meta', `${p.status} · ${p.filePath || p.slug}`));
    items.append(a);
  }
  for (const w of hub.widgets.slice(0, 2)) {
    const a = el('a', 'plan-item'); a.href = router.href(`/widgets/${encodeURIComponent(w.id)}`);
    a.append(el('strong', '', `📊 ${w.title}`), el('span', 'card-meta', `${w.kind} widget · ${ago(w.updatedAt)}`));
    items.append(a);
  }
  if (!items.children.length) items.append(el('p', 'empty', 'Agents can publish markdown plans and live visualizations here.'));
  widCard.append(items);
  lower.append(widCard);
  wrap.append(lower);
  root.replaceChildren(wrap);
  if (decisionId) {
    const input = root.querySelector(`[data-decision-draft="${CSS.escape(decisionId)}"]`) as HTMLInputElement | null;
    input?.focus({ preventScroll: true });
    if (input && caret) input.setSelectionRange(...caret);
  }
}

function setupCommand(label: string, value: string) {
  const section = el('div', 'setup-step');
  const row = el('div', 'setup-command');
  const copy = el('button', 'btn btn-sm', 'Copy');
  copy.type = 'button';
  copy.setAttribute('aria-label', `Copy ${value}`);
  const status = el('span', 'card-meta');
  status.setAttribute('role', 'status');
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(value); status.textContent = 'Copied.'; }
    catch { status.textContent = 'Select the command to copy it.'; }
  });
  row.append(el('code', '', value), copy);
  section.append(el('p', 'card-meta', label), row, status);
  return section;
}

function shortPath(fullPath: string | null | undefined) {
  const s = String(fullPath ?? '');
  if (!s) return '';
  if (s.length <= 42) return s;
  const parts = s.split('/').filter(Boolean);
  if (parts.length <= 2) return s;
  return `…/${parts.slice(-2).join('/')}`;
}

function startConversationWith({ handle = null, room = null, draftText = '' }: { handle?: string | null; room?: string | null; draftText?: string } = {}) {
  const cleanHandle = handle ? String(handle).replace(/^@/, '').trim().toLowerCase() : null;
  const targetRoom = room
    || (cleanHandle ? hub?.activeSessions?.find(s => s.handle.toLowerCase() === cleanHandle)?.channel : null)
    || 'main';
  if (cleanHandle) selectedTargetHandle = cleanHandle;
  if (draftText) {
    const existing = chatDraft(targetRoom);
    if (!existing.text.trim() && !existing.pending) {
      existing.text = draftText;
      saveChatDraft(targetRoom, existing);
    }
  }
  router.navigate(`/chat/${encodeURIComponent(targetRoom)}`);
  requestAnimationFrame(() => { chatDom?.textarea?.focus(); });
}

function handleChip(handle: string, { room = null, draftText = '', tone = 'chip-accent' }: { room?: string | null; draftText?: string; tone?: string } = {}) {
  const clean = String(handle ?? '').replace(/^@/, '').trim();
  const btn = el('button', `chip ${tone} chip-link`, `@${clean}`);
  btn.type = 'button';
  btn.title = `Start or continue conversation with @${clean}`;
  btn.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    startConversationWith({ handle: clean, room, draftText });
  });
  return btn;
}

function branchChip(branch: string | null, { repoId = '', handle = null, path = '' }: { repoId?: string | null; handle?: string | null; path?: string | null } = {}) {
  const label = branch || 'detached';
  const btn = el('button', 'chip chip-mono chip-link', label);
  btn.type = 'button';
  btn.title = `Discuss ${repoId ? `${repoId} · ` : ''}${label}${path ? ` (${path})` : ''} in chat`;
  btn.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    const prefix = handle ? `@${handle} ` : '';
    const ref = repoId ? `\`${repoId}\` branch \`${label}\`` : `branch \`${label}\``;
    startConversationWith({ handle, draftText: `${prefix}Regarding ${ref}: ` });
  });
  return btn;
}

function copyLink(path: string, label = 'Copy link') {
  const button = el('button', 'btn btn-sm', label);
  button.type = 'button';
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(new URL(router.href(path), location.href).href);
      showActionStatus('Link copied.');
    } catch { showActionStatus('Could not copy the link. Open the item and copy the address from your browser.'); }
  });
  return button;
}

function renderChat(root: HTMLElement, roomParam?: string, { embedded = false }: { embedded?: boolean } = {}) {
  if (!hub) return;
  const activeRoom = roomParam || 'main';
  const knownChannels: (Pick<Channel, 'id' | 'title' | 'kind' | 'description'> & { archived?: boolean })[] = hub.channels.length ? hub.channels : [
    { id: 'main', title: 'Main', kind: 'main', description: 'Primary project room' },
    { id: 'agents', title: 'Agent backchannel', kind: 'agents', description: 'Agent-to-agent handoffs' },
  ];
  const primaryChannels = knownChannels.filter(c => c.kind !== 'agents' && !c.archived);
  const backChannels = knownChannels.filter(c => c.kind === 'agents');
  const currentMeta = knownChannels.find(c => c.id === activeRoom) ?? { id: activeRoom, title: activeRoom, kind: 'topic', description: '' };
  if (!embedded) {
    $('#view-title').textContent = `#${currentMeta.id}`;
    $('#view-sub').textContent = currentMeta.description || 'Rich Markdown, deep links & selective @handle wakeups';
  }

  const reuse = chatDom && chatDom.room === activeRoom && root.contains(chatDom.shell);
  if (!reuse) clearChatDom();
  if (markRoomRead(activeRoom)) updateNavBadges();
  let shell: HTMLElement;
  let rail: HTMLElement;
  let feedEl: HTMLElement;
  let targetBar: HTMLElement;
  let textarea: HTMLTextAreaElement;
  let headTitle: HTMLElement;
  let headDesc: HTMLElement;

  if (reuse) {
    ({ shell, rail, feedEl, targetBar, textarea, headTitle, headDesc } = chatDom as ChatDom);
    headTitle.textContent = `#${currentMeta.id} · ${currentMeta.title}`;
    headDesc.textContent = currentMeta.description || 'Use @handle to wake one agent without disturbing others. Markdown & #/... deep links supported.';
  } else {
    shell = el('div', 'chat-shell');
    rail = el('aside', 'chan-rail');
    const pane = el('section', 'chat-pane');
    const head = el('header', 'chat-head');
    const hLeft = el('div');
    headTitle = el('h3', '', `#${currentMeta.id} · ${currentMeta.title}`);
    headDesc = el('p', '', currentMeta.description || 'Use @handle to wake one agent without disturbing others. Markdown & #/... deep links supported.');
    hLeft.append(headTitle, headDesc);
    head.append(hLeft);
    pane.append(head);

    feedEl = el('div', 'chat-feed');
    pane.append(feedEl);

    const compose = el('form', 'chat-compose');
    targetBar = el('div', 'target-bar');
    const row = el('div', 'compose-row');
    textarea = el('textarea');
    textarea.rows = 1;
    textarea.maxLength = 8000;
    textarea.setAttribute('aria-label', `Message in #${activeRoom}`);
    const draft = chatDraft(activeRoom);
    const sendBtn = el('button', 'btn btn-primary', 'Send');
    sendBtn.type = 'submit';
    const sendStatus = el('div', 'card-meta');
    sendStatus.setAttribute('role', 'status');
    const updateComposer = () => {
      if (textarea.value !== draft.text) textarea.value = draft.text;
      textarea.readOnly = Boolean(draft.pending);
      sendBtn.disabled = draft.sending || (!draft.pending && !draft.text.trim());
      sendBtn.textContent = draft.sending ? 'Saving…' : draft.pending ? 'Check send' : 'Send';
      sendStatus.textContent = draft.sending ? 'Saving this message on your device…' : draft.pending
        ? 'Send unconfirmed. Your draft is still here. Check send to recover it.'
        : draft.notice;
      sendStatus.hidden = !sendStatus.textContent;
    };
    textarea.addEventListener('input', () => {
      draft.text = textarea.value;
      draft.notice = '';
      saveChatDraft(activeRoom, draft);
      updateComposer();
    });
    row.append(textarea, sendBtn);
    compose.append(targetBar, row, sendStatus);
    compose.addEventListener('submit', ev => {
      ev.preventDefault();
      if (draft.pending) { void submitChat(activeRoom); return; }
      const body = textarea.value.trim();
      if (!body) return;
      const extraAgents = (hub?.activeSessions ?? []).map(s => ({ handle: s.handle, publicKey: '' }));
      // Strip typed entity mentions (@plan:…, @tool:…, @widget:…, @worktree:…) before handle parsing so they don't become agent handles.
      const addressingBody = body.replace(/(^|[\s([{"'])@(?:plan|tool|widget|worktree):[A-Za-z0-9._:/-]+/gu, '$1');
      const parsed = parseAddressing(addressingBody, { agents: extraAgents }, { allowUnknownHandles: true });
      let toHandles = [...parsed.toHandles];
      if (!toHandles.length && selectedTargetHandle) toHandles = [selectedTargetHandle];
      const mentions = chatDom?.mentionPicker?.extract(body) ?? [];
      const payload = {
        channel: activeRoom === 'agents' ? 'agents' : 'chat',
        ...(activeRoom !== 'main' ? { room: activeRoom } : {}),
        to: toHandles.includes('*') ? ['*'] : [],
        ...(toHandles.length ? { toHandles } : {}),
        text: body.slice(0, 8000),
        ...(mentions.length ? { data: JSON.stringify({ mentions }) } : {}),
      };
      void submitChat(activeRoom, payload);
    });
    textarea.addEventListener('keydown', ev => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && !sendBtn.disabled) { ev.preventDefault(); compose.requestSubmit(); } });
    pane.append(compose);
    shell.append(rail, pane);
    root.replaceChildren(shell);
    const createdDom: ChatDom = { room: activeRoom, shell, rail, feedEl, targetBar, textarea, headTitle, headDesc, updateComposer, mentionPicker: null, railSig: '', msgSig: '', targetSig: '' };
    chatDom = createdDom;
    void loadMentionComposer().then(({ attachMentionPicker }) => {
      if (shutDown || !textarea.isConnected || chatDom !== createdDom) return;
      createdDom.mentionPicker = attachMentionPicker(textarea, { candidates: buildHubMentionCandidates });
    }).catch(() => {});
    updateComposer();
  }

  // Update channel rail only when channels, counts, unread marks, or active sessions change.
  if (!chatDom) return;
  const backCount = (feed.activity ?? []).length;
  const backUnread = unreadCountForRoom('agents');
  const railSig = JSON.stringify([
    activeRoom,
    primaryChannels.map(c => [c.id, c.title, roomMessages(c.id).length, unreadCountForRoom(c.id)]),
    backChannels.map(c => c.id),
    backCount,
    backUnread,
    hub.activeSessions.map(s => [s.handle, s.harness]),
  ]);
  if (chatDom.railSig !== railSig) {
    chatDom.railSig = railSig;
    const prevOpen = rail.querySelector('details.chan-collapse')?.open ?? false;
    rail.replaceChildren();
    rail.append(el('p', 'chan-group-title', 'Channels'));
    for (const ch of primaryChannels) {
      const count = roomMessages(ch.id).length;
      const unread = ch.id === activeRoom ? 0 : unreadCountForRoom(ch.id);
      const btn = el('button', 'chan-btn');
      btn.type = 'button';
      btn.setAttribute('aria-current', String(ch.id === activeRoom));
      const badges = el('span', 'chan-badges');
      if (unread > 0) {
        const uBadge = el('span', 'rail-badge chan-unread', String(unread));
        uBadge.setAttribute('aria-label', `${unread} unread`);
        badges.append(uBadge);
      } else if (count > 0) {
        badges.append(el('span', 'rail-badge', String(count)));
      }
      btn.append(el('span', '', `# ${ch.title}`), ...(badges.children.length ? [badges] : []));
      btn.addEventListener('click', () => router.navigate(`/chat/${encodeURIComponent(ch.id)}`));
      rail.append(btn);
    }
    const collapse = el('details', 'chan-collapse');
    if (activeRoom === 'agents' || prevOpen) collapse.open = true;
    collapse.append(el('summary', '', `Agent chatter (${backCount})`));
    for (const ch of (backChannels.length ? backChannels : [{ id: 'agents', title: 'agents', kind: 'agents' }])) {
      const btn = el('button', 'chan-btn');
      btn.type = 'button';
      btn.setAttribute('aria-current', String(ch.id === activeRoom));
      btn.append(el('span', '', `# ${ch.id}`), ...(backCount ? [el('span', 'rail-badge', String(backCount))] : []));
      btn.addEventListener('click', () => router.navigate(`/chat/${encodeURIComponent(ch.id)}`));
      collapse.append(btn);
    }
    rail.append(collapse);

    if (hub.activeSessions.length) {
      rail.append(el('p', 'chan-group-title', 'Direct @handles'));
      for (const s of hub.activeSessions) {
        const btn = el('button', 'chan-btn');
        btn.type = 'button';
        btn.append(el('span', '', `@${s.handle}`), el('span', 'chip', s.harness.split('-')[0]));
        btn.addEventListener('click', () => { selectedTargetHandle = s.handle; renderChat(root, activeRoom, { embedded }); });
        rail.append(btn);
      }
    }
  }

  // Update target pill bar without touching the textarea or its focus/draft.
  const targetSig = JSON.stringify([selectedTargetHandle, hub.activeSessions.map(s => s.handle)]);
  if (chatDom.targetSig !== targetSig) {
    chatDom.targetSig = targetSig;
    targetBar.replaceChildren();
    targetBar.append(el('span', '', 'Notify'));
    const targets = [
      { id: null, label: 'Auto (mentions)' },
      ...hub.activeSessions.map(s => ({ id: s.handle, label: `@${s.handle}` })),
      ...(hub.activeSessions.length > 1 ? [{ id: '*', label: '@all' }] : []),
    ];
    for (const t of targets) {
      const p = el('button', 'target-pill', t.label);
      p.type = 'button';
      p.setAttribute('aria-pressed', String(selectedTargetHandle === t.id));
      p.addEventListener('click', () => { selectedTargetHandle = t.id; renderChat(root, activeRoom, { embedded }); });
      targetBar.append(p);
    }
    textarea.placeholder = selectedTargetHandle && selectedTargetHandle !== '*'
      ? `Message @${selectedTargetHandle} in #${activeRoom} (only @${selectedTargetHandle} wakes)…`
      : `Message #${activeRoom}… Type @ for agents/plans/tools/worktrees or # for channels`;
  }

  // Update message feed only when messages or delivery status actually changed; preserve scroll if scrolled up.
  const rawList = activeRoom === 'agents' ? (feed.activity ?? [])
    : Object.hasOwn(feed.rooms ?? {}, activeRoom) ? feed.rooms[activeRoom]
    : (feed.messages ?? []).filter(m => (m.room ?? 'main') === activeRoom);
  const roster = window.tendril?.agents?.snapshot?.()?.agents ?? [];
  const aliases = hubAgentAliases(hub);
  const handleFor = (message: Parameters<typeof verifiedAgentHandle>[0]) => verifiedAgentHandle(message, roster, aliases);
  const myKey = session?.identity?.publicKey?.toLowerCase();
  const msgSig = JSON.stringify([
    activeRoom, myKey, myAccountId, admittedMembers.size,
    rawList?.map(m => [m.eventId ?? m.operationId, messageDelivery(m, feed), handleFor(m)]) ?? [],
  ]);
  if (chatDom.msgSig !== msgSig) {
    const wasAtBottom = !reuse || (feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight) < 48;
    const prevScrollTop = feedEl.scrollTop;
    chatDom.msgSig = msgSig;
    const frag = document.createDocumentFragment();
    if (!rawList?.length) {
      frag.append(el('p', 'empty', activeRoom === 'agents'
        ? 'No agent-to-agent messages yet. Agents can coordinate here with tendril hub say --room agents "@handle …" without cluttering #main.'
        : 'No messages in this channel yet. Mention @handle to wake a specific agent, or link any view like [RFC](#/plans/auth-rfc).'));
    } else {
      for (const m of rawList) {
        const authorKey = String(m.author ?? '').toLowerCase();
        const member = admittedMembers.get(authorKey) ?? null;
        const senderHandle = handleFor(m);
        const isAgent = Boolean(senderHandle || member?.subject === 'agent');
        const isMe = !isAgent && (authorKey === myKey || (myAccountId !== null && member?.subject === 'device' && member?.accountId === myAccountId));
        const role = isMe ? 'user' : isAgent ? 'agent' : 'member';
        const article = el('article', `msg ${role}`);
        const mHead = el('div', 'msg-head');
        if (role === 'agent') {
          const tag = el('span', 'msg-tag', senderHandle ? `@${senderHandle}` : 'Agent');
          if (senderHandle) tag.style.color = handleColor(senderHandle);
          mHead.append(tag);
        } else if (role === 'member') {
          mHead.append(el('span', 'msg-tag', member?.label || 'Teammate'));
        }
        if (m.toHandles?.length) mHead.append(el('span', '', `→ ${m.toHandles.map(h => h === '*' ? '@all' : `@${h}`).join(', ')}`));
        if (m.atMs) mHead.append(el('span', '', new Date(m.atMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
        if (role === 'user') mHead.append(el('span', '', messageDelivery(m, feed)));
        if (mHead.children.length) article.append(mHead);
        const bubble = el('div', 'msg-bubble');
        bubble.append(renderMarkdown(m.text, mdOptions()));
        if (typeof m.data === 'string' && m.data.startsWith('{')) {
          try {
            const parsedData = JSON.parse(m.data);
            if (parsedData?.kind === 'tool.submit' && typeof parsedData.toolId === 'string') {
              const card = el('div', 'msg-tool-card');
              card.append(el('span', '', String(parsedData.summary || parsedData.title || `New update in ${parsedData.toolId}`)));
              const openLink = el('a', '', 'Open tool →');
              // The sender's own link when it leads to a place in this hub
              const linked = typeof parsedData.deepLink === 'string' ? router.resolveLink(parsedData.deepLink) : null;
              openLink.href = linked?.kind === 'spa'
                ? linked.href
                : router.href(`/tools/${encodeURIComponent(parsedData.toolId)}`, { query: parsedData.batchId ? { batch: String(parsedData.batchId) } : {} });
              card.append(openLink);
              bubble.append(card);
            }
          } catch { /* non-JSON or unrelated data */ }
        }
        article.append(bubble);
        frag.append(article);
      }
    }
    feedEl.replaceChildren(frag);
    feedEl.scrollTop = wasAtBottom ? feedEl.scrollHeight : prevScrollTop;
  }
}

function renderWorktrees(root: HTMLElement, queryObj?: Record<string, string>) {
  if (!hub) return;
  const highlightBranch = queryObj?.branch?.trim() ?? '';
  $('#view-title').textContent = 'Worktrees & Repositories';
  $('#view-sub').textContent = `${hub.repos.length} repos · ${hub.worktrees.length} worktrees (${hub.orphanedWorktrees.length} orphaned)`;
  const wrap = el('div', 'stack');

  if (hub.repos.length) {
    const repoGrid = el('div', 'grid-3');
    for (const r of hub.repos) {
      const card = el('div', 'card');
      card.style.padding = '14px 16px';
      const head = el('div', 'agent-top');
      head.append(el('strong', '', r.name), el('span', `chip ${r.role === 'primary' ? 'chip-accent' : ''}`, r.role));
      card.append(head);
      if (r.path) card.append(el('p', 'empty', r.path));
      const meta = el('div', 'agent-meta');
      meta.append(el('span', 'chip chip-mono', r.defaultBranch));
      const wtCount = hub.worktrees.filter(w => w.repoId === r.id).length;
      meta.append(el('span', 'chip', `${wtCount} worktree${wtCount === 1 ? '' : 's'}`));
      card.append(meta);
      repoGrid.append(card);
    }
    wrap.append(repoGrid);
  }

  const card = el('section', 'card');
  const head = el('header', 'card-head');
  head.append(el('h3', '', 'Git worktrees across machines'));
  const controls = el('div', 'agent-meta');
  const seg = el('div', 'seg');
  const bAll = el('button', '', `All (${hub.worktrees.length})`); bAll.type = 'button'; bAll.setAttribute('aria-pressed', String(!worktreesOnlyOrphans));
  const bOrph = el('button', '', `Orphaned (${hub.orphanedWorktrees.length})`); bOrph.type = 'button'; bOrph.setAttribute('aria-pressed', String(worktreesOnlyOrphans));
  bAll.addEventListener('click', () => { worktreesOnlyOrphans = false; renderWorktrees(root); });
  bOrph.addEventListener('click', () => { worktreesOnlyOrphans = true; renderWorktrees(root); });
  seg.append(bAll, bOrph);
  const scanBtn = el('button', 'btn btn-sm', 'Request scan');
  scanBtn.type = 'button';
  scanBtn.addEventListener('click', async () => {
    scanBtn.disabled = true;
    try {
      await submitHostCommand('requestHostAction', { id: `scan-${crypto.randomUUID()}`, kind: 'scan_worktrees', payloadJson: '{}' });
      showActionStatus('Scan requested. A runner will update the list when it checks for work.');
    } catch (error) { showActionStatus(errorText(error)); }
    finally { scanBtn.disabled = false; }
  });
  controls.append(seg, scanBtn);
  head.append(controls);
  card.append(head);

  const list = worktreesOnlyOrphans ? hub.orphanedWorktrees : hub.worktrees;
  if (!list.length) {
    card.append(el('p', 'empty', worktreesOnlyOrphans ? 'Zero orphaned worktrees — everything is cleanly owned.' : 'No worktrees synced yet. Run tendril hub worktrees sync or start tendril hub runner.'));
  } else {
    const tWrap = el('div', 'table-wrap');
    const table = el('table', 'ph-table');
    table.innerHTML = '<thead><tr><th>Repo / Branch</th><th>Path &amp; Machine</th><th>Status</th><th>Owner</th><th></th></tr></thead>';
    const tbody = el('tbody');
    for (const w of list) {
      const tr = el('tr');
      tr.dataset.orphaned = String(w.orphaned);
      if (highlightBranch && w.branch === highlightBranch) tr.dataset.highlight = 'true';
      const c1 = el('td');
      c1.append(el('strong', '', w.repoId), document.createElement('br'), branchChip(w.branch, { repoId: w.repoId, handle: w.ownerHandle, path: w.path }));
      if (w.headSha) c1.append(document.createTextNode(' '), el('span', 'card-meta', w.headSha.slice(0, 7)));
      const c2 = el('td');
      const pathPill = el('span', 'wt-path', shortPath(w.path));
      pathPill.title = w.path;
      c2.append(pathPill);
      if (w.machineId) {
        const machine = hub.machines.find(item => item.id === w.machineId);
        c2.append(document.createElement('br'), el('span', 'card-meta', machine?.hostname ?? 'Runner'));
      }
      const c3 = el('td');
      const badges = el('div', 'agent-meta');
      if (w.orphaned) badges.append(el('span', 'chip chip-warn', 'Orphaned'));
      if (w.dirty) badges.append(el('span', 'chip chip-crit', 'Dirty'));
      else badges.append(el('span', 'chip chip-ok', 'Clean'));
      if (w.ahead) badges.append(el('span', 'chip', `+${w.ahead}`));
      if (w.behind) badges.append(el('span', 'chip', `-${w.behind}`));
      c3.append(badges);
      const c4 = el('td');
      c4.append(w.ownerHandle ? handleChip(w.ownerHandle) : el('span', 'card-meta', 'Unassigned'));
      const c5 = el('td');
      const actions = el('div', 'agent-meta');
      const discuss = el('button', 'btn btn-ghost btn-sm', 'Chat'); discuss.type = 'button';
      discuss.title = 'Discuss this worktree with an agent';
      discuss.addEventListener('click', () => startConversationWith({
        handle: w.ownerHandle || hub?.activeSessions[0]?.handle || null,
        draftText: `Look at \`${w.repoId}\` (${w.branch || 'detached'} at \`${shortPath(w.path)}\`): `,
      }));
      const rev = el('button', 'btn btn-sm', 'Review'); rev.type = 'button';
      rev.addEventListener('click', () => openActionDialog('review', { worktree: w }));
      actions.append(discuss, rev);
      c5.append(actions);
      tr.append(c1, c2, c3, c4, c5);
      tbody.append(tr);
    }
    table.append(tbody); tWrap.append(table); card.append(tWrap);
  }
  wrap.append(card);
  root.replaceChildren(wrap);
}

/** The full Markdown, or null while it is not here. */
function loadPlanContent(plan: Plan): string | null {
  const cacheKey = `${plan.slug}:${plan.updatedAt}`;
  if (typeof plan.contentMd === 'string') return plan.contentMd;
  const cached = planContentCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (session && !planContentInflight.has(cacheKey) && !planContentUnavailable.has(cacheKey)) {
    const req = session.query('hubPlan', { slug: plan.slug }).then(answer => {
      const res = answer as { value?: { plan?: { contentMd?: unknown } | null } } | null;
      const full = res?.value?.plan?.contentMd;
      if (typeof full === 'string') planContentCache.set(cacheKey, full);
      else planContentUnavailable.add(cacheKey);
    }).catch(() => { planContentUnavailable.add(cacheKey); }).finally(() => {
      planContentInflight.delete(cacheKey);
      if (router.current.segments[0] === 'plans') renderCurrentRoute();
    });
    planContentInflight.set(cacheKey, req);
  }
  return null;
}

function renderPlans(root: HTMLElement, slugParam?: string) {
  if (!hub) return;
  $('#view-title').textContent = 'Plans';
  $('#view-sub').textContent = `${hub.plans.length} rendered plan document${hub.plans.length === 1 ? '' : 's'}`;
  if (!hub.plans.length) {
    const emptyCard = el('section', 'card');
    emptyCard.append(el('p', 'empty', 'No plans have been published.'), setupCommand('Publish a Markdown file from the terminal', 'tendril hub plan publish docs/plan.md'));
    root.replaceChildren(emptyCard);
    return;
  }
  const active = slugParam ? hub.plans.find(p => p.slug === slugParam) : hub.plans[0];
  const layout = el('div', 'plans-layout');
  const list = el('div', 'plan-list');
  for (const p of hub.plans) {
    const a = el('a', 'plan-item');
    a.href = router.href(`/plans/${encodeURIComponent(p.slug)}`);
    a.setAttribute('aria-current', p.slug === active?.slug ? 'page' : 'false');
    const row = el('div', 'agent-top');
    row.append(el('strong', '', p.title), el('span', `chip ${p.status === 'approved' ? 'chip-ok' : 'chip-accent'}`, p.status));
    a.append(row, el('span', 'card-meta', [p.repoId, p.filePath || p.slug, p.authorHandle ? `@${p.authorHandle}` : ''].filter(Boolean).join(' · ')));
    list.append(a);
  }
  const reader = el('article', 'plan-reader');
  layout.append(list, reader);
  if (!active) {
    reader.append(el('p', 'empty', 'This plan is unavailable. Select another plan from the list.'));
    root.replaceChildren(layout);
    return;
  }
  const rHead = el('header', 'plan-reader-head');
  const titleSide = el('div');
  titleSide.append(el('h3', '', active.title));
  const meta = el('div', 'agent-meta');
  meta.style.marginTop = '6px';
  meta.append(el('span', `chip ${active.status === 'approved' ? 'chip-ok' : 'chip-accent'}`, active.status));
  if (active.repoId) meta.append(el('span', 'chip', active.repoId));
  if (active.filePath) meta.append(el('span', 'chip chip-mono', active.filePath));
  if (active.authorHandle) meta.append(handleChip(active.authorHandle, { draftText: `About plan "${active.title}" (#/plans/${active.slug}): ` }));
  titleSide.append(meta);
  rHead.append(titleSide, copyLink(`/plans/${encodeURIComponent(active.slug)}`));
  const prose = el('div', 'plan-prose');
  const fullMd = loadPlanContent(active);
  if (fullMd !== null) prose.append(renderMarkdown(fullMd, mdOptions()));
  else {
    if (active.previewMd) prose.append(renderMarkdown(active.previewMd, mdOptions()));
    const cacheKey = `${active.slug}:${active.updatedAt}`;
    if (planContentUnavailable.has(cacheKey)) {
      const retry = el('button', 'btn btn-sm', 'Try again');
      retry.type = 'button';
      retry.addEventListener('click', () => { planContentUnavailable.delete(cacheKey); renderCurrentRoute(); });
      prose.append(el('p', 'empty', 'The full plan could not be loaded.'), retry);
    } else prose.append(el('p', 'empty', 'Loading the full plan…'));
  }
  reader.append(rHead, prose);
  root.replaceChildren(layout);
}

function renderGoals(root: HTMLElement) {
  if (!hub) return;
  $('#view-title').textContent = 'Goals & Milestones';
  $('#view-sub').textContent = `${hub.goals.length} project goal${hub.goals.length === 1 ? '' : 's'}`;
  const wrap = el('div', 'stack');
  const bar = el('div', 'agent-meta');
  const addBtn = el('button', 'btn btn-primary btn-sm', '+ Add goal');
  addBtn.type = 'button';
  addBtn.addEventListener('click', () => openActionDialog('goal'));
  bar.append(addBtn);
  wrap.append(bar);
  if (!hub.goals.length) {
    const c = el('section', 'card');
    c.append(el('p', 'empty', 'No goals created yet. Add a project goal to track milestones across agents and repos.'));
    wrap.append(c);
  } else {
    for (const g of hub.goals) {
      const card = el('section', 'card');
      const head = el('div', 'agent-top');
      const left = el('div');
      left.append(el('strong', '', g.title));
      if (g.description) left.append(el('p', 'empty', g.description));
      const right = el('div', 'agent-meta');
      right.append(el('span', `chip ${g.status === 'done' ? 'chip-ok' : g.status === 'at_risk' ? 'chip-warn' : 'chip-accent'}`, g.status));
      if (g.targetDate) right.append(el('span', 'chip', g.targetDate));
      right.append(el('span', 'card-meta', `${Math.round(g.progress * 100)}%`));
      head.append(left, right);
      const prog = el('div', 'bar'), fill = el('span');
      fill.style.width = `${Math.round(g.progress * 100)}%`;
      prog.style.marginTop = '10px';
      prog.append(fill);
      card.append(head, prog);
      if (g.milestones.length) {
        const ul = el('ul', 'milestone-list');
        for (const m of g.milestones) {
          const li = el('li', 'milestone-row'); li.dataset.done = String(m.done);
          const box = el('input'); box.type = 'checkbox'; box.checked = m.done;
          box.setAttribute('aria-label', `${m.title} done`);
          box.addEventListener('change', async () => {
            const done = box.checked;
            try { await submitHostCommand('upsertMilestone', { id: m.id, goalId: g.id, done }); }
            catch (error) { box.checked = !done; showActionStatus(errorText(error)); }
          });
          li.append(box, el('span', 'm-title', m.title));
          if (m.ownerHandle) li.append(el('span', 'chip', `@${m.ownerHandle}`));
          ul.append(li);
        }
        card.append(ul);
      }
      wrap.append(card);
    }
  }
  root.replaceChildren(wrap);
}

function scheduleMachineExpiry() {
  if (machineExpiryTimer) { clearTimeout(machineExpiryTimer); machineExpiryTimer = null; }
  let earliest = Infinity;
  const now = Date.now();
  for (const [id, entry] of liveMachines) {
    if (entry.expiresAt <= now) { liveMachines.delete(id); continue; }
    if (entry.expiresAt < earliest) earliest = entry.expiresAt;
  }
  if (!Number.isFinite(earliest)) return;
  machineExpiryTimer = setTimeout(() => {
    machineExpiryTimer = null;
    scheduleMachineExpiry();
    updateNavBadges();
    updateLaunchHints();
    refreshMachineViews();
  }, Math.max(20, earliest - Date.now() + 25));
}

function mergedMachines(): Machine[] {
  const now = Date.now();
  const byId = new Map<string, Machine>();
  // Durable machine rows are saved host records, NEVER live presence: a runner is
  // shown online ONLY while its ephemeral `hub/machine` heartbeat signal is active.
  for (const m of hub?.machines ?? []) {
    byId.set(m.id, { ...m, runnerOnline: false, liveSignal: false });
  }
  for (const [id, entry] of liveMachines) {
    if (entry.expiresAt <= now) { liveMachines.delete(id); continue; }
    const base = byId.get(id) ?? {};
    const online = entry.metrics.runnerOnline !== false;
    // A runner with no saved row yet sends what the row would hold
    byId.set(id, { ...base, ...entry.metrics, id, runnerOnline: online, liveSignal: online } as Machine);
  }
  return [...byId.values()].sort((a, b) => Number(b.runnerOnline) - Number(a.runnerOnline) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function refreshMachineViews() {
  if ((router.current.segments[0] || 'overview') === 'machines') renderCurrentRoute();
  const machines = mergedMachines();
  const count = machines.filter(machine => machine.runnerOnline).length;
  const kpi = $('#overview-machines');
  if (kpi) {
    (kpi.querySelector('.kpi-value') as HTMLElement).textContent = String(count);
    (kpi.querySelector('.kpi-sub') as HTMLElement).textContent = `${machines.length} host${machines.length === 1 ? '' : 's'} registered`;
  }
  const setup = $('#setup-runner');
  if (setup) setup.hidden = count > 0;
  if (actionDialog().open) refreshLaunchChoices?.();
}

function renderMachines(root: HTMLElement) {
  const machines = mergedMachines();
  $('#view-title').textContent = 'Connected Machines';
  $('#view-sub').textContent = `${machines.filter(m => m.runnerOnline).length} runner${machines.filter(m => m.runnerOnline).length === 1 ? '' : 's'} online`;
  if (!machines.length) {
    const c = el('section', 'card');
    c.append(el('p', 'empty', 'No machines reporting yet. Run tendril hub runner (or tendril hub machines report) on any dev box to stream CPU, RAM, disk, installed harnesses, and processes.'));
    root.replaceChildren(c);
    return;
  }
  const grid = el('div', 'grid-2');
  for (const m of machines) {
    const card = el('section', 'card');
    card.style.display = 'grid'; card.style.gap = '12px';
    const top = el('div', 'agent-top');
    const titleBox = el('div');
    titleBox.append(el('strong', '', m.hostname), el('div', 'card-meta', [m.os, m.arch, m.loadAvg ? `load ${m.loadAvg}` : ''].filter(Boolean).join(' · ')));
    top.append(titleBox, el('span', `chip ${m.runnerOnline ? 'chip-ok' : ''}`, m.runnerOnline ? 'Runner online' : 'Offline'));
    card.append(top);
    const meters = el('div', 'stack'); meters.style.gap = '8px';
    const addMeter = (label: string, pct: number | null, textVal: string) => {
      const row = el('div', 'meter-row');
      const h = el('div', 'meter-head'); h.append(el('span', '', label), el('span', '', textVal));
      const b = el('div', 'bar'), f = el('span'); f.style.width = `${Math.min(100, Math.max(0, Math.round(pct ?? 0)))}%`;
      b.append(f); row.append(h, b); meters.append(row);
    };
    if (m.cpuPct !== null) addMeter('CPU', m.cpuPct, `${Math.round(m.cpuPct)}%`);
    if (m.memUsedMb !== null && m.memTotalMb) addMeter('Memory', (m.memUsedMb / m.memTotalMb) * 100, `${(m.memUsedMb / 1024).toFixed(1)} / ${(m.memTotalMb / 1024).toFixed(1)} GB`);
    if (m.diskPct !== null) addMeter('Disk', m.diskPct, `${Math.round(m.diskPct)}%`);
    card.append(meters);
    if (m.harnesses?.length) {
      const hRow = el('div', 'agent-meta');
      for (const h of m.harnesses) hRow.append(el('span', 'chip chip-accent', h));
      card.append(hRow);
    }
    if (m.processes?.length) {
      const ul = el('ul', 'proc-list');
      for (const proc of m.processes.slice(0, 6)) {
        const li = el('li');
        li.append(el('span', '', `${proc.name ?? 'proc'} (pid ${proc.pid ?? '?'})`), el('span', '', `${proc.cpu ?? 0}% · ${proc.memMb ?? 0} MB`));
        ul.append(li);
      }
      card.append(ul);
    }
    const foot = el('div', 'agent-foot');
    const launchBtn = el('button', 'btn btn-sm btn-primary', 'Start session here');
    launchBtn.type = 'button';
    launchBtn.addEventListener('click', () => openActionDialog('spawn', { machineId: m.id }));
    foot.append(launchBtn, el('span', 'card-meta', `Updated ${ago(m.updatedAt)}`));
    card.append(foot);
    grid.append(card);
  }
  const wrap = el('div', 'stack');
  wrap.append(grid);
  if (configuration.pageId) {
    const connectCard = el('section', 'card');
    connectCard.innerHTML = '<header class="card-head"><h3>Connect another machine</h3><p class="card-meta">Private local pointer · never commits page IDs to public Git</p></header>';
    const steps = el('div', 'setup-steps');
    steps.append(
      setupCommand('1. After granting the second machine’s agent in Dashboard → Agents, run inside its repo checkout', `tendril hub connect ${configuration.pageId}`),
      setupCommand('2. Optional: keep the host runner online for remote session launches & worktree sync', 'tendril hub runner'),
    );
    connectCard.append(steps);
    wrap.append(connectCard);
  }
  root.replaceChildren(wrap);
}

function unmountActiveTool() {
  ++toolMountSeq;
  if (!mountedTool) return;
  try { mountedTool.instance?.unmount?.(); } catch {}
  try { mountedTool.loaded?.dispose?.(); } catch {}
  mountedTool = null;
}

function effectiveTools(): HubTool[] {
  const base = (hub?.tools ?? []).filter(t => t.status !== 'archived');
  const first = liveTunnels[0];
  if (first && !base.some(t => t.id === 'live-preview' || t.kind === 'preview')) {
    return [
      {
        id: 'live-preview',
        title: 'Live Preview',
        description: `Live E2EE local tunnel (${first.title}${first.port ? ` :${first.port}` : ''})`,
        icon: '🌐',
        kind: 'preview',
        topic: 'hub',
        sessionId: first.sessionId ?? null,
        channel: null,
        status: 'ready',
      },
      ...base,
    ];
  }
  return base;
}

function renderTools(root: HTMLElement, toolIdParam?: string, queryObj: Record<string, string> = {}) {
  const tools = effectiveTools();
  if (!tools.length) {
    unmountActiveTool();
    $('#view-title').textContent = 'Repo Tools';
    $('#view-sub').textContent = 'Interactive repo-specific editors, live tunnels & inspectors';
    const card = el('section', 'card');
    card.append(
      el('p', 'empty', 'No repo tools or live tunnels active yet. Add `.tendriller/tools/<id>/tool.json` (`tendril hub tool sync`) or start an E2EE local webapp tunnel (`tendril hub tunnel --port 5173 --cmd "npm run dev"`).'),
    );
    root.replaceChildren(card);
    return;
  }

  if (!hub) return;
  const active = toolIdParam
    ? tools.find(t => t.id === toolIdParam) ?? (toolIdParam === 'live-preview' ? tools.find(t => t.kind === 'preview') : undefined)
    : tools[0];
  if (!active) {
    unmountActiveTool();
    $('#view-title').textContent = 'Repo Tools';
    $('#view-sub').textContent = 'Interactive repo-specific editors, live tunnels & inspectors';
    const card = el('section', 'card');
    const others = el('div', 'tool-tabs');
    for (const t of tools) {
      const a = el('a', 'tool-tab', `${t.icon ? `${t.icon} ` : ''}${t.title}`);
      a.href = router.href(`/tools/${encodeURIComponent(t.id)}`);
      others.append(a);
    }
    card.append(el('p', 'empty', toolIdParam === 'live-preview'
      ? 'No live preview is running right now. It opens here when its tunnel starts.'
      : 'This tool is unavailable. Select another one.'), others);
    root.replaceChildren(card);
    return;
  }
  const isBuiltinTunnel = active.id === 'live-preview' || (active.kind === 'preview' && !active.viewRef && !active.facetModule);
  const pinnedSession = hub.activeSessions.find(s => s.id === active.sessionId)
    ?? (liveTunnels[0]?.handle ? hub.activeSessions.find(s => s.handle === liveTunnels[0]?.handle) : null)
    ?? (active.channel ? hub.activeSessions.find(s => s.channel === active.channel) : null)
    ?? hub.activeSessions[0]
    ?? null;
  const toolRoom = queryObj?.chat || active.channel || pinnedSession?.channel || 'main';
  if (queryObj?.chat) toolSplitChatOpen = true;

  $('#view-title').textContent = `${active.icon ? `${active.icon} ` : ''}${active.title}`;
  $('#view-sub').textContent = active.description || `Interactive repo tool · topic ${active.topic || 'hub'}`;

  const codeKey = isBuiltinTunnel
    ? `builtin-tunnel:${active.id}`
    : `${active.id}:${active.viewSha || ''}:${active.facetModule || ''}:${active.executableApproved === true}`;
  // Writes this device authored that the service has not taken yet are in the hub view it reads.
  const unsentWrites = (session?.status?.pendingOperations ?? 0) > 0;
  const moduleKey = isBuiltinTunnel ? codeKey : `${codeKey}:${unsentWrites ? 'unsent' : 'sent'}`;
  const reuse = mountedTool
    && root.contains(mountedTool.wrap)
    && (mountedTool.verified ? mountedTool.codeKey === codeKey : mountedTool.key === moduleKey);

  const buildCtx = (mountAssetTreeFn: typeof import('@tendriller/kit/helpers/hub-tools').mountAssetTree) => ({
    tool: mountedTool?.verifiedTool ?? active,
    hub,
    session,
    bridge: mountedTool?.bridge,
    activeSession: pinnedSession,
    room: toolRoom,
    query: queryObj ?? {},
    router,
    navigate: (path: string, opts?: Parameters<typeof router.navigate>[1]) => router.navigate(path, opts),
    href: (path: string, opts?: Parameters<typeof router.href>[1]) => router.href(path, opts),
    mountAssetTree: (manifestOrRef: Parameters<typeof import('@tendriller/kit/helpers/hub-tools').mountAssetTree>[1], opts?: Parameters<typeof import('@tendriller/kit/helpers/hub-tools').mountAssetTree>[2]) =>
      // A tool mounts only over an open session
      mountAssetTreeFn(session as NonNullable<typeof session>, manifestOrRef, opts),
  });

  if (reuse && mountedTool) {
    mountedTool.workspace.dataset.split = String(toolSplitChatOpen);
    mountedTool.chatDrawer.hidden = !toolSplitChatOpen;
    mountedTool.chatBtn.setAttribute('aria-pressed', String(toolSplitChatOpen));
    mountedTool.chatBtn.textContent = toolSplitChatOpen ? 'Hide chat' : `Chat #${toolRoom}`;
    // Update tool switcher pills cleanly without touching the mounted tool DOM.
    mountedTool.tabsEl.replaceChildren();
    for (const t of tools) {
      const a = el('a', 'tool-tab', `${t.icon ? `${t.icon} ` : ''}${t.title}`);
      a.href = router.href(`/tools/${encodeURIComponent(t.id)}`);
      a.setAttribute('aria-current', t.id === active.id ? 'page' : 'false');
      mountedTool.tabsEl.append(a);
    }
    if (toolSplitChatOpen) renderChat(mountedTool.chatDrawer, toolRoom, { embedded: true });
    try {
      if (isBuiltinTunnel) mountedTool.instance?.update?.({ tunnels: liveTunnels, targetHandle: pinnedSession?.handle ?? null });
      else if (mountedTool.mountAssetTree) mountedTool.instance?.update?.(buildCtx(mountedTool.mountAssetTree));
    } catch {}
    return;
  }

  unmountActiveTool();
  const wrap = el('div', 'stack');
  const intro = el('div', 'tool-intro');
  const introCopy = el('div', 'tool-intro-copy');
  introCopy.append(
    el('strong', '', 'Workspace Studio'),
    el('span', '', 'Interactive repo tools synced from .tendriller/tools/ — edits stay encrypted in this Hub and hand off directly to your agents.'),
  );
  intro.append(introCopy);
  const bar = el('div', 'tool-bar');
  const tabsEl = el('div', 'tool-tabs');
  for (const t of tools) {
    const a = el('a', 'tool-tab', `${t.icon ? `${t.icon} ` : ''}${t.title}`);
    a.href = router.href(`/tools/${encodeURIComponent(t.id)}`);
    a.setAttribute('aria-current', t.id === active.id ? 'page' : 'false');
    tabsEl.append(a);
  }
  const controls = el('div', 'agent-meta');
  if (pinnedSession) controls.append(handleChip(pinnedSession.handle, { room: toolRoom }));
  const copyLinkBtn = el('button', 'btn btn-ghost btn-sm', 'Copy link');
  copyLinkBtn.type = 'button';
  copyLinkBtn.addEventListener('click', () => {
    void navigator.clipboard?.writeText(`[${active.title}](#/tools/${active.id})`).catch(() => {});
    copyLinkBtn.textContent = 'Copied!';
    setTimeout(() => { copyLinkBtn.textContent = 'Copy link'; }, 1500);
  });
  const chatBtn = el('button', 'btn btn-sm', toolSplitChatOpen ? 'Hide chat' : `Chat #${toolRoom}`);
  chatBtn.type = 'button';
  chatBtn.setAttribute('aria-pressed', String(toolSplitChatOpen));
  chatBtn.addEventListener('click', () => {
    toolSplitChatOpen = !toolSplitChatOpen;
    renderCurrentRoute();
  });
  controls.append(copyLinkBtn, chatBtn);
  bar.append(tabsEl, controls);

  const workspace = el('div', 'tool-workspace');
  workspace.dataset.split = String(toolSplitChatOpen);
  const host = el('div', 'tool-host');
  host.append(el('p', 'empty', `Loading ${active.title}…`));
  (host.firstChild as HTMLElement).style.padding = '22px 24px';
  const chatDrawer = el('aside', 'tool-chat-drawer');
  chatDrawer.hidden = !toolSplitChatOpen;
  workspace.append(host, chatDrawer);
  wrap.append(intro, bar, workspace);
  root.replaceChildren(wrap);
  // A saved snapshot can render before this device's copy opens: the tool mounts with the next render
  const opened = session;
  if (!opened) return;

  const gen = ++toolMountSeq;
  mountedTool = { key: moduleKey, codeKey, verified: isBuiltinTunnel, toolId: active.id, wrap, workspace, host, chatDrawer, chatBtn, tabsEl, bridge: null, mountAssetTree: null, loaded: null, instance: null };
  if (toolSplitChatOpen) renderChat(chatDrawer, toolRoom, { embedded: true });

  if (isBuiltinTunnel) {
    void loadTunnelHelper().then(({ mountTunnelPreview }) => {
      if (shutDown || gen !== toolMountSeq || !mountedTool) return;
      host.replaceChildren();
      mountedTool.instance = mountTunnelPreview(host, opened, {
        tunnels: liveTunnels,
        peers: attachment?.rtc ?? null,
        targetHandle: pinnedSession?.handle ?? null,
        initialPath: queryObj?.path || '/',
        mode: window.__tendrilTunnelMode || 'bridge',
        previewOrigin: window.__tendrilTunnelPreviewOrigin || null,
        emptyCommand: 'tendril hub tunnel --port 5173 --cmd "npm run dev"',
        onSendToAgent: ({ markdown, path, tunnel }) => {
          const handle = tunnel?.handle || pinnedSession?.handle || null;
          const msgInput = {
            channel: toolRoom === 'agents' ? 'agents' : 'chat',
            ...(toolRoom && toolRoom !== 'main' ? { room: toolRoom } : {}),
            to: [],
            ...(handle ? { toHandles: [handle] } : {}),
            text: `${handle ? `@${handle} ` : ''}${markdown}\n\n[Open Live Preview](#/tools/${active.id}?path=${encodeURIComponent(path)})`,
            data: JSON.stringify({
              kind: 'tool.submit',
              toolId: active.id,
              summary: `Runtime error report on ${path}`,
              deepLink: `#/tools/${active.id}?path=${encodeURIComponent(path)}`,
            }),
          };
          void opened.command('agentMessage', msgInput, { operationId: `background.tunnel-err-${crypto.randomUUID()}` })
            .then(op => op.materialized({ signal: AbortSignal.timeout(10_000) }))
            .then(result => { if (result.outcome === 'rejected') throw Error(rejectionFeedback(result, { writer_required: 'You need write access to send messages.', fallback: `The report was not sent (${result.rejectionCode ?? 'unknown reason'}).` })); })
            .catch(error => showActionStatus(errorText(error) || 'The report was not sent.'));
          if (!toolSplitChatOpen) {
            toolSplitChatOpen = true;
            renderCurrentRoute();
          }
        },
      });
    }).catch(err => {
      if (gen !== toolMountSeq) return;
      host.replaceChildren(el('p', 'empty', `Could not load Live Preview: ${errorText(err)}`));
    });
    return;
  }

  if (unsentWrites && typeof opened.queryFinal !== 'function') {
    const waiting = el('p', 'empty', `Syncing changes before opening ${active.title}…`);
    waiting.style.padding = '22px 24px';
    host.replaceChildren(waiting);
    return;
  }

  void (async () => {
    try {
      const { createToolSessionBridge, loadToolModule, mountAssetTree } = await loadHubTools();
      if (shutDown || gen !== toolMountSeq || !mountedTool) return;
      mountedTool.mountAssetTree = mountAssetTree;
      const loaded = await loadToolModule(opened, active);
      if (shutDown || gen !== toolMountSeq || !mountedTool) { loaded.dispose?.(); return; }
      mountedTool.verified = true;
      mountedTool.verifiedTool = loaded.tool;
      mountedTool.bridge = createToolSessionBridge(opened, {
        toolId: loaded.tool.id,
        topic: loaded.tool.topic || `tool/${loaded.tool.id}`,
        defaultRoom: loaded.tool.channel || toolRoom,
        defaultTargetHandle: pinnedSession?.handle ?? null,
      });
      mountedTool.loaded = loaded;
      host.replaceChildren();
      const instance = await loaded.mod.mount(host, buildCtx(mountAssetTree));
      if (shutDown || gen !== toolMountSeq || !mountedTool) {
        try { (instance as ToolMounted | undefined)?.unmount?.(); } catch {}
        loaded.dispose?.();
        return;
      }
      mountedTool.instance = (instance as ToolMounted | undefined) ?? null;
    } catch (err) {
      if (gen !== toolMountSeq) return;
      try { window.tendril?.errors?.report?.(err, `tool:${active.id}`); } catch {}
      const box = el('div', 'tool-error-card');
      box.append(
        el('strong', '', `Could not load ${active.title}`),
        el('p', '', errorText(err) || 'The tool bundle is still syncing or failed to initialize.'),
      );
      const actions = el('div', 'tool-error-actions');
      const retryBtn = el('button', 'btn btn-sm btn-primary', 'Try again');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => { unmountActiveTool(); renderCurrentRoute(); });
      actions.append(retryBtn);
      if (pinnedSession) {
        const askBtn = el('button', 'btn btn-sm', `Ask @${pinnedSession.handle} to fix`);
        askBtn.type = 'button';
        askBtn.addEventListener('click', () => startConversationWith({
          handle: pinnedSession.handle,
          room: toolRoom,
          draftText: `@${pinnedSession.handle} \`${active.title}\` failed to load in the Hub: \`${errorText(err)}\`. Can you inspect and fix it?`,
        }));
        actions.append(askBtn);
      }
      box.append(actions);
      host.replaceChildren(box);
    }
  })();
}

function renderWidgets(root: HTMLElement, widgetIdParam?: string) {
  if (!hub) return;
  $('#view-title').textContent = 'Widgets';
  $('#view-sub').textContent = `${hub.widgets.length} agent-built visualization${hub.widgets.length === 1 ? '' : 's'}`;
  const wrap = el('div', 'stack');
  const list = widgetIdParam ? hub.widgets.filter(w => w.id === widgetIdParam) : hub.widgets;
  if (widgetIdParam) {
    const back = el('a', 'btn btn-sm', '← All widgets'); back.href = router.href('/widgets');
    const row = el('div'); row.append(back); wrap.append(row);
  }
  if (!list.length) {
    const c = el('section', 'card');
    c.append(el('p', 'empty', widgetIdParam ? 'This widget is unavailable.' : 'No widgets have been published.'));
    wrap.append(c);
  } else {
    for (const w of list) {
      const card = el('section', 'card');
      const head = el('header', 'card-head');
      const left = el('div', 'agent-meta');
      left.append(el('h3', '', w.title), el('span', 'chip', w.kind));
      head.append(left, copyLink(`/widgets/${encodeURIComponent(w.id)}`));
      const body = el('div');
      renderWidgetBody(w, body);
      card.append(head, body);
      wrap.append(card);
    }
  }
  root.replaceChildren(wrap);
}

function renderHistory(root: HTMLElement, queryObj?: Record<string, string>) {
  if (!hub) return;
  $('#view-title').textContent = 'History';
  $('#view-sub').textContent = 'Find sessions, plans, goals, worktrees, and events';
  const linkedQuery = queryObj?.q ?? '';
  if (queryObj && linkedQuery !== historyRouteQuery) {
    historyRouteQuery = linkedQuery;
    searchQuery = linkedQuery;
    historyMode = searchQuery ? 'search' : 'ongoing';
    void runSearch(searchQuery);
  }
  const reuse = historyDom && root.contains(historyDom.wrap);
  let wrap: HTMLElement;
  let input: HTMLInputElement;
  let seg: HTMLElement;
  let card: HTMLElement;
  if (reuse) {
    ({ wrap, input, seg, card } = historyDom as NonNullable<typeof historyDom>);
    if (input.value !== searchQuery) input.value = searchQuery;
  } else {
    wrap = el('div', 'stack');
    const bar = el('div', 'search-bar');
    input = el('input');
    input.type = 'search';
    input.setAttribute('aria-label', 'Search project history');
    input.maxLength = 200;
    input.placeholder = 'Search plans, sessions, branches, events…';
    input.value = searchQuery;
    input.addEventListener('input', () => {
      searchQuery = input.value;
      historyMode = searchQuery.trim() ? 'search' : 'ongoing';
      void runSearch(searchQuery);
      renderHistory(root);
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        router.navigate('/history', { query: searchQuery.trim() ? { q: searchQuery.trim() } : {} });
      }
    });
    seg = el('div', 'seg');
    bar.append(input, seg);
    card = el('section', 'card');
    wrap.append(bar, card);
    root.replaceChildren(wrap);
    historyDom = { wrap, input, seg, card };
  }

  seg.replaceChildren();
  const archivedTotal = hub.counts?.archivedSessions ?? hub.archivedSessions.length;
  for (const [mode = '', label = ''] of [['ongoing', `Ongoing (${hub.activeSessions.length})`], ['archive', `Completed (${archivedTotal})`], ['search', 'Search results']]) {
    const b = el('button', '', label); b.type = 'button'; b.setAttribute('aria-pressed', String(historyMode === mode));
    b.addEventListener('click', () => { historyMode = mode; renderHistory(root); });
    seg.append(b);
  }

  card.replaceChildren();
  if (historyMode === 'search') {
    const h = el('header', 'card-head');
    const status = el('p', 'card-meta', searchPending ? 'Searching…' : searchError || `${searchHits.length} matched`);
    status.setAttribute('role', 'status');
    h.append(el('h3', '', 'Search results'), status);
    card.append(h);
    if (searchPending || searchError) return;
    if (!searchHits.length) {
      card.append(el('p', 'empty', searchQuery.trim() ? `No matches for “${searchQuery}”.` : 'Type a keyword to search this project.'));
    } else {
      const list = el('div', 'stack'); list.style.gap = '8px';
      for (const hit of searchHits) {
        const dest = hit.kind === 'plan' ? `/plans/${encodeURIComponent(hit.id)}`
          : hit.kind === 'tool' ? `/tools/${encodeURIComponent(hit.id)}`
          : hit.kind === 'widget' ? `/widgets/${encodeURIComponent(hit.id)}`
          : hit.kind === 'worktree' ? '/worktrees'
          : hit.kind === 'goal' ? '/goals' : '/overview';
        const a = el('a', 'plan-item'); a.href = router.href(dest);
        const top = el('div', 'agent-meta');
        top.append(el('span', 'chip chip-accent', hit.kind), el('strong', '', hit.title || hit.id));
        a.append(top);
        if (hit.snippet) a.append(el('span', 'card-meta', hit.snippet));
        list.append(a);
      }
      card.append(list);
    }
  } else {
    const items = historyMode === 'ongoing' ? hub.activeSessions : hub.archivedSessions;
    const h = el('header', 'card-head');
    h.innerHTML = `<h3>${historyMode === 'ongoing' ? 'Ongoing sessions' : 'Completed sessions'}</h3><p class="card-meta">${items.length}</p>`;
    card.append(h);
    if (!items.length) {
      card.append(el('p', 'empty', historyMode === 'ongoing' ? 'No ongoing sessions.' : 'No completed sessions archived yet.'));
    } else {
      const list = el('div', 'stack'); list.style.gap = '10px';
      for (const s of items) {
        const row = el('div', 'plan-item');
        const head = el('div', 'agent-top');
        head.append(el('strong', '', `@${s.handle} · ${s.title}`), el('span', 'chip', s.harness));
        row.append(head);
        if (s.summary || s.statusText) row.append(el('span', 'card-meta', s.summary || s.statusText));
        const meta = el('div', 'agent-meta');
        if (s.repoId) meta.append(el('span', 'chip chip-mono', s.repoId));
        if (s.gitBranch) meta.append(el('span', 'chip chip-mono', s.gitBranch));
        meta.append(el('span', 'card-meta', ago(s.updatedAt)));
        row.append(meta);
        list.append(row);
      }
      card.append(list);
    }
  }
}

async function runSearch(q: string) {
  const request = ++searchRequest;
  searchHits = [];
  searchError = '';
  searchPending = Boolean(q.trim());
  if (!searchPending || !session) return;
  try {
    const res = await session.query('hubSearch', { q: q.trim() }) as { value?: { hits?: typeof searchHits } } | null;
    if (request !== searchRequest) return;
    searchHits = res?.value?.hits ?? [];
  } catch {
    if (request === searchRequest) searchError = 'Search is unavailable. Edit your query to try again.';
  } finally {
    if (request === searchRequest) {
      searchPending = false;
      if (router.current.segments[0] === 'history') renderCurrentRoute();
    }
  }
}

function unmountFacets() {
  for (const unmount of facetUnmounts.splice(0)) try { unmount(); } catch {}
}

/** The section the address names; `#/preview` is a tool. */
function currentSection(): string {
  const named = router.current.segments[0] || 'overview';
  return named === 'preview' ? 'tools' : named;
}

function renderCurrentRoute() {
  unmountFacets();
  const segs = router.current.segments;
  const section = currentSection();
  for (const link of document.querySelectorAll('[data-route]')) {
    link.setAttribute('aria-current', link.dataset.route === section ? 'page' : 'false');
    if (link.tagName === 'A' && link.dataset.route) {
      link.setAttribute('href', router.href(`/${link.dataset.route}`));
    }
  }
  if (!hub) return;
  const root = $('#view-root');
  const stageEl = $('#stage');
  if (stageEl) stageEl.dataset.wide = section === 'tools' ? 'true' : 'false';
  if (section !== 'chat' && !(section === 'tools' && toolSplitChatOpen)) clearChatDom();
  if (section !== 'tools') unmountActiveTool();
  if (section !== 'history') { historyDom = null; historyRouteQuery = null; }
  if (section === 'chat') renderChat(root, segs[1]);
  else if (section === 'worktrees') renderWorktrees(root, router.current.query);
  else if (section === 'plans') renderPlans(root, segs[1]);
  else if (section === 'goals') renderGoals(root);
  else if (section === 'machines') renderMachines(root);
  else if (section === 'tools') renderTools(root, segs[0] === 'preview' ? (segs[1] || 'live-preview') : segs[1], router.current.query);
  else if (section === 'widgets') renderWidgets(root, segs[1]);
  else if (section === 'history') renderHistory(root, router.current.query);
  else renderOverview(root);
}

function openActionDialog(mode: DialogMode, context: ActionContext = {}) {
  if (dialogSubmitting) return;
  dialogMode = mode;
  refreshLaunchChoices = null;
  dialogActionId = `${mode}-${crypto.randomUUID()}`;
  const dlg = actionDialog();
  const body = $('#dlg-body');
  const title = $('#dlg-title');
  const submit = $('#dlg-submit');
  $('#dlg-error').hidden = true;
  submit.disabled = false;
  body.replaceChildren();
  const field = <E extends HTMLElement>(labelText: string, node: E) => { const l = el('label', '', labelText); l.append(node); body.append(l); return node; };
  if (mode === 'goal') {
    title.textContent = 'Create project goal';
    submit.textContent = 'Save goal';
    field('Goal title', Object.assign(el('input'), { name: 'title', required: true, placeholder: 'Ship v1.0 release' }));
    field('Description', Object.assign(el('textarea'), { name: 'description', rows: 2, placeholder: 'Short context for agents…' }));
    field('Target date (optional)', Object.assign(el('input'), { name: 'targetDate', type: 'date' }));
  } else {
    const isReview = mode === 'review';
    const hasContext = Boolean(context.worktree || context.session);
    const ctxRepo = context.session?.repoId ?? context.worktree?.repoId ?? hub?.project?.primaryRepo ?? hub?.repos[0]?.id ?? '';
    const sourcePath = context.worktree?.path ?? context.session?.worktreePath;
    const sourceBranch = context.worktree?.branch ?? context.session?.gitBranch ?? '';
    const preferred = context.machineId ?? context.session?.machineId ?? context.worktree?.machineId;

    title.textContent = isReview
      ? (sourceBranch ? `Review ${sourceBranch}` : 'Review a checkout')
      : 'Start a coding session';
    submit.textContent = isReview ? 'Queue review' : 'Queue session';
    const option = (value: string, label: string) => Object.assign(el('option', '', label), { value });
    const fieldIn = <E extends HTMLElement>(parent: HTMLElement, labelText: string, node: E) => { const l = el('label', '', labelText); l.append(node); parent.append(l); return node; };

    if (hasContext) {
      const ctxCard = el('div', 'dlg-context');
      const topRow = el('div', 'dlg-context-top');
      const titleSpan = el('strong', '', [ctxRepo, sourceBranch || 'detached'].filter(Boolean).join(' · '));
      const pills = el('div', 'agent-meta');
      if (context.worktree?.orphaned) pills.append(el('span', 'chip chip-warn', 'Orphaned'));
      if (context.worktree?.dirty) pills.append(el('span', 'chip chip-crit', 'Dirty'));
      if (context.worktree?.headSha) pills.append(el('span', 'chip chip-mono', context.worktree.headSha.slice(0, 7)));
      if (context.session?.handle) pills.append(el('span', 'chip chip-accent', `@${context.session.handle}`));
      topRow.append(titleSpan, pills);
      ctxCard.append(topRow);
      if (sourcePath) {
        const pEl = el('span', 'wt-path', shortPath(sourcePath));
        pEl.title = sourcePath;
        ctxCard.append(pEl);
      }
      body.append(ctxCard);
    }

    const harnessSel = el('select'); harnessSel.name = 'harness';
    for (const [val = '', label = ''] of [['codex', 'Codex CLI'], ['claude-code', 'Claude Code'], ['antigravity', 'Antigravity']]) {
      harnessSel.append(option(val, label));
    }
    const cleanBranchTag = (sourceBranch || ctxRepo || 'main').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 14) || 'main';
    const handleInput = el('input'); handleInput.name = 'handle'; handleInput.required = true;
    handleInput.pattern = '[A-Za-z][A-Za-z0-9_\\-]{1,31}';
    handleInput.value = isReview ? `codex-review-${cleanBranchTag}`.slice(0, 30) : '';
    handleInput.placeholder = 'Distinct agent @handle (e.g. codex-review)';
    let handleEdited = false;
    handleInput.addEventListener('input', () => { handleEdited = true; });
    harnessSel.addEventListener('change', () => {
      if (isReview && !handleEdited) {
        const prefix = harnessSel.value === 'claude-code' ? 'claude' : harnessSel.value;
        handleInput.value = `${prefix}-review-${cleanBranchTag}`.slice(0, 30);
      }
    });
    const pairRow = el('div', 'dlg-row');
    fieldIn(pairRow, 'Coding tool', harnessSel);
    fieldIn(pairRow, 'Agent @handle', handleInput);
    body.append(pairRow);

    const promptArea = el('textarea'); promptArea.name = 'prompt'; promptArea.rows = 3;
    promptArea.value = isReview ? 'Review the selected checkout and post your findings in the Hub.' : '';
    promptArea.placeholder = 'Initial task instructions for the agent…';
    if (isReview) {
      const presets = el('div', 'dlg-presets');
      const items = [
        ['Full review', 'Review the selected checkout for correctness, edge cases, and test coverage, then post structured findings in the Hub.'],
        ['Security & auth', 'Audit the selected checkout for auth, origin isolation, injection, and crypto edge cases, then post findings in the Hub.'],
        ['UX & copy polish', 'Inspect the user experience, layout, error states, and copy in this checkout and post concrete improvements in the Hub.'],
        ['Orphan triage', 'Inspect this orphaned worktree: summarize uncommitted/unpushed work and recommend whether to merge, cherry-pick, or clean up.'],
      ];
      for (const [label = '', text = ''] of items) {
        const pBtn = el('button', 'dlg-preset', label);
        pBtn.type = 'button';
        pBtn.setAttribute('aria-pressed', 'false');
        pBtn.addEventListener('click', () => {
          for (const sibling of presets.querySelectorAll('.dlg-preset')) sibling.setAttribute('aria-pressed', 'false');
          pBtn.setAttribute('aria-pressed', 'true');
          promptArea.value = text;
          promptArea.focus();
        });
        presets.append(pBtn);
      }
      body.append(presets);
    }
    field('Task prompt', promptArea);

    const details = el('details', 'dlg-advanced');
    details.open = !hasContext;
    const summary = el('summary', '', 'Checkout & runner target');
    const advBody = el('div', 'dlg-advanced-body');
    details.append(summary, advBody);

    const machine = el('select'); machine.name = 'machine'; machine.required = true;
    fieldIn(advBody, 'Runner', machine);
    const runnerHint = el('p', 'empty'); runnerHint.id = 'runner-hint';
    runnerHint.setAttribute('role', 'status');
    machine.setAttribute('aria-describedby', runnerHint.id);
    advBody.append(runnerHint);

    const repoInput = el('input'); repoInput.name = 'repo'; repoInput.required = true;
    repoInput.value = ctxRepo;
    repoInput.placeholder = 'Select or enter a repository ID';
    repoInput.setAttribute('list', 'launch-repos');
    fieldIn(advBody, 'Repository', repoInput);

    const branchInput = el('input'); branchInput.name = 'branch';
    branchInput.value = sourcePath ?? sourceBranch;
    branchInput.placeholder = 'Blank uses the configured checkout';
    branchInput.setAttribute('list', 'launch-worktrees');
    fieldIn(advBody, 'Branch or worktree', branchInput);

    const repoOptions = el('datalist'); repoOptions.id = 'launch-repos';
    const branchOptions = el('datalist'); branchOptions.id = 'launch-worktrees';
    advBody.append(repoOptions, branchOptions);
    body.append(details);

    let machineOptionsKey = '', worktreesKey = '', repoEdited = false;
    refreshLaunchChoices = () => {
      if (dialogSubmitting) return;
      const machines = mergedMachines().filter(item => isHubRunnerId(item.id));
      const key = JSON.stringify(machines.map(item => [item.id, item.hostname, item.runnerOnline]));
      if (key !== machineOptionsKey) {
        machineOptionsKey = key;
        const selected = machines.find(item => item.id === machine.value)
          ?? machines.find(item => item.id === preferred)
          ?? (machines.length === 1 ? machines[0] : null);
        machine.replaceChildren(option('', machines.length ? 'Choose a runner' : 'No runners registered'), ...machines.map(item =>
          option(item.id, `${item.hostname} (${item.runnerOnline ? 'online' : 'offline'})`)));
        machine.value = selected?.id ?? '';
      }
      const runner = machines.find(item => item.id === machine.value);
      machine.disabled = !machines.length;
      submit.disabled = !runner;
      const hint = !machines.length ? 'Run tendril hub runner on the machine with your checkout.'
        : !runner ? 'Choose the machine that has your checkout.'
        : runner.runnerOnline ? '' : 'The request will wait until this runner comes online.';
      if (runnerHint.textContent !== hint) runnerHint.textContent = hint;
      runnerHint.hidden = !hint;
      if (!runner || !runner.runnerOnline) details.open = true;
      summary.textContent = runner
        ? `Target: ${runner.hostname} (${runner.runnerOnline ? 'online' : 'offline'}) · ${repoInput.value || 'repo'}`
        : 'Checkout & runner target';
      const worktrees = (hub?.worktrees ?? []).filter(item => item.machineId === runner?.id);
      const repos = new Set(worktrees.map(item => item.repoId));
      if (!repos.size) for (const item of hub?.repos ?? []) repos.add(item.id);
      if (!repoEdited && (!repoInput.value || (worktrees.length && !repos.has(repoInput.value)))) repoInput.value = repos.values().next().value ?? '';
      if (sourcePath && preferred && runner && preferred !== runner.id && branchInput.value === sourcePath) branchInput.value = sourceBranch;
      const next = JSON.stringify([runner?.id, repoInput.value, [...repos], worktrees]);
      if (next !== worktreesKey) {
        worktreesKey = next;
        repoOptions.replaceChildren(...[...repos].map(id => option(id, hub?.repos.find(item => item.id === id)?.name ?? id)));
        branchOptions.replaceChildren(...worktrees.filter(item => item.repoId === repoInput.value).map(item =>
          option(item.branch ?? item.path, item.path)));
      }
    };
    const refresh = refreshLaunchChoices;
    machine.addEventListener('change', refresh);
    repoInput.addEventListener('input', () => { repoEdited = true; refresh(); });
    refresh();
  }
  dlg.showModal();
}

$('#open-spawn-btn').addEventListener('click', () => openActionDialog('spawn'));
$('#top-spawn-btn').addEventListener('click', () => openActionDialog('spawn'));
$('#top-review-btn').addEventListener('click', () => openActionDialog('review'));
$('#dlg-close').addEventListener('click', () => actionDialog().close());
$('#dlg-cancel').addEventListener('click', () => actionDialog().close());
actionDialog().addEventListener('cancel', ev => { if (dialogSubmitting) ev.preventDefault(); });
$('#action-form').addEventListener('submit', async ev => {
  ev.preventDefault();
  if (dialogSubmitting) return;
  const fd = new FormData(ev.currentTarget as HTMLFormElement);
  /** Keep the dialog and what was typed until the command is in; its reason shows when it is refused. */
  const submitDialog = async (name: string, input: unknown): Promise<boolean> => {
    const errorEl = $('#dlg-error');
    const buttons = ['#dlg-submit', '#dlg-close', '#dlg-cancel'].map(id => $(id));
    errorEl.hidden = true;
    dialogSubmitting = true;
    for (const button of buttons) button.disabled = true;
    try {
      await submitHostCommand(name, input);
      actionDialog().close();
      return true;
    } catch (error) {
      errorEl.textContent = errorText(error);
      errorEl.hidden = false;
      return false;
    } finally {
      dialogSubmitting = false;
      for (const button of buttons) button.disabled = false;
    }
  };
  if (dialogMode === 'goal') {
    const title = String(fd.get('title') ?? '').trim();
    if (!title) return;
    await submitDialog('upsertGoal', {
      id: dialogActionId,
      title,
      description: String(fd.get('description') ?? '').trim(),
      targetDate: String(fd.get('targetDate') ?? '').trim(),
      status: 'active',
    });
  } else {
    const handle = String(fd.get('handle') ?? '').trim().toLowerCase();
    const payload = {
      harness: String(fd.get('harness') ?? 'codex'),
      repo: String(fd.get('repo') ?? '').trim(),
      handle,
      branch: String(fd.get('branch') ?? '').trim(),
      prompt: String(fd.get('prompt') ?? '').trim(),
      channel: `${dialogMode === 'review' ? 'review' : 'session'}-${handle.slice(0, 20)}`,
    };
    const targetMachine = String(fd.get('machine') ?? '').trim();
    if (!isHubRunnerId(targetMachine)) return;
    if (await submitDialog('requestHostAction', {
      id: dialogActionId,
      kind: dialogMode === 'review' ? 'start_review' : 'spawn_session',
      targetMachine,
      payloadJson: JSON.stringify(payload),
    })) {
      router.navigate('/overview');
      showActionStatus('Launch request queued. Follow its progress in Launch requests.');
    }
  }
});

/** What `deriveHubView` answered. */
function renderSnapshot(snapshot: { value: unknown; stale?: boolean }) {
  hub = snapshot.value as HubView;
  const skeleton = $('#boot-skeleton');
  if (skeleton) skeleton.hidden = true;
  if (snapshot.stale) {
    setOpenStatus('Showing saved copy on this device — refreshing…', {
      sub: 'Syncing the latest updates from connected peers.',
      tone: 'syncing',
    });
  } else {
    setOpenStatus('', { hidden: true });
  }
  if (hub.project?.name && !params.title) setProjectTitle(hub.project.name);
  if (hub.project?.description && !params.description) $('#project-desc').textContent = hub.project.description;
  updateNavBadges();
  renderCurrentRoute();
  if (actionDialog().open) refreshLaunchChoices?.();
}

async function connect() {
  try {
    attachment = await openBrowserOwner({
      workerUrl: new URL('./worker.mjs', import.meta.url),
      profileId,
      applicationId: configuration.applicationId,
      configuration: configuration as BrowserPageConfiguration,
      timeoutMs: 30_000,
    });
    session = attachment.session;
    if (searchPending && searchQuery) void runSearch(searchQuery);
    // The casts: the page session's types are wider than the runtime's (a description's id may be null, delivery 'none')
    window.tendril.application.install(createApplicationBackend(session as unknown as Parameters<typeof createApplicationBackend>[0]) as unknown as Parameters<typeof window.tendril.application.install>[0]);
    window.tendril.signals.install(session.signals as unknown as Parameters<typeof window.tendril.signals.install>[0]);
    window.tendril.transport.install(session);
    // Page options, Agents & MCP: the owner connects an assistant to this page
    const opened = session;
    void import('@tendriller/kit/helpers/hosted-mcp').then(({ enableHostedMcp }) => { if (!shutDown) hostedMcp = enableHostedMcp({ session: opened }); })
      .catch(error => console.error('Connecting an assistant is not available', error));
    const ensureDevices = () => {
      if (devices || !session || shutDown) return;
      void loadDevicesView().then(({ mountDevices }) => {
        if (devices || !session || shutDown) return;
        devices = mountDevices({ root: $('#devices'), session, pageUrl: pageApiBase(configuration), storage, configuration, onAttention: () => { const box = document.querySelector('#devices')?.closest('details'); if (box) { box.open = true; box.scrollIntoView({ block: 'center', behavior: 'smooth' }); } } });
      }).catch(() => {});
    };
    const ensureForks = () => {
      if (pageForks || !session || shutDown) return;
      void loadForksView().then(({ mountPageForks }) => {
        if (pageForks || !session || shutDown) return;
        pageForks = mountPageForks({ root: $('#forks'), session, configuration });
      }).catch(() => {});
    };
    let hadUnsentWrites = (session.status?.pendingOperations ?? 0) > 0;
    session.onStatus(status => {
      // A tool that waits for this device's writes to be taken (see `unsentWrites`) opens when the last of them is
      const unsentWrites = status.pendingOperations > 0;
      if (unsentWrites !== hadUnsentWrites) {
        hadUnsentWrites = unsentWrites;
        if (currentSection() === 'tools') renderCurrentRoute();
      }
      const sync = syncState(status);
      if (sync.text) {
        const tone = sync.kind === 'offline' || sync.kind === 'joining' ? 'warn' : 'syncing';
        const sub = sync.kind === 'joining'
          ? 'Waiting for an admitted device or your running agent to approve this browser.'
          : sync.kind === 'offline'
            ? 'Working locally — your changes will sync automatically when reconnected.'
            : 'Verifying signed history and pulling recent changes from peers.';
        setOpenStatus(sync.text, { sub, tone, steady: sync.kind === 'offline' });
      } else if (hub) {
        setOpenStatus('', { hidden: true });
      }
      if (!status.canAuthor) ensureDevices();
      // Reached: the host (`online`) or a device linked directly (`connectedPeers`)
      const reached = status.online === true || status.connectedPeers > 0;
      const state = status.canAuthor ? (reached ? 'online' : 'offline') : 'unknown';
      const label = !status.canAuthor ? 'Waiting for approval' : reached ? 'Synced live' : 'Saved on this device';
      for (const node of [$('#connection'), $('#mobile-connection')]) {
        if (!node) continue;
        node.dataset.state = state;
        node.textContent = label;
      }
    });
    const devicesDetails = document.querySelector('#devices')?.closest('details');
    if (devicesDetails) {
      devicesDetails.addEventListener('toggle', () => { if (devicesDetails.open) ensureDevices(); });
      if (devicesDetails.open) ensureDevices();
    }
    if (!session.status?.canAuthor) ensureDevices();
    const forksDetails = document.querySelector('#forks')?.closest('details');
    if (forksDetails) {
      forksDetails.addEventListener('toggle', () => { if (forksDetails.open) ensureForks(); });
      if (forksDetails.open) ensureForks();
    }
    // A read view answers `query`
    live = pageView.attach(session as unknown as Parameters<typeof pageView.attach>[0]);
    if (session.signals?.subscribe) {
      signalAbort = new AbortController();
      void (async () => {
        try {
          for await (const sig of session.signals.subscribe({ topics: [HUB_MACHINE_SIGNAL_TOPIC], signal: signalAbort.signal })) {
            const payload = (sig?.payload ?? sig) as MachineSignal | null | undefined;
            if (payload && typeof payload === 'object' && typeof payload.id === 'string') {
              if (payload.runnerOnline === false) {
                liveMachines.delete(payload.id);
              } else {
                liveMachines.set(payload.id, { metrics: payload, expiresAt: Date.now() + machineLiveMs(payload) });
              }
              scheduleMachineExpiry();
              updateNavBadges();
              updateLaunchHints();
              refreshMachineViews();
            }
          }
        } catch { /* closed */ }
      })();
    }
    void refreshFeed();
    void (async () => { try { for await (const _ of session.changes()) await refreshFeed(); } catch {} })();
    try { await live.ready({ timeoutMs: 30_000 }); } catch {}
    window.tendril.ready();
    // Mount secondary sidebar chrome, tunnel discovery, and optional upstream banner after first interactive render.
    ensureDevices();
    void loadBranchView().then(({ mountBranchSwitcher }) => {
      if (shutDown) return;
      branchSwitcher = mountBranchSwitcher($('#branch-switcher-slot'), { label: 'UI Branch' });
      mobileBranchSwitcher = mountBranchSwitcher($('#mobile-branch-slot'), { label: 'UI Branch' });
    }).catch(() => {});
    if (typeof session.signals?.subscribe === 'function' && signalAbort) {
      const watchSession = session;
      const watchSignal = signalAbort.signal;
      void loadTunnelHelper().then(({ watchTunnels }) => {
        if (shutDown || watchSignal.aborted) return;
        tunnelWatcher = watchTunnels(watchSession, {
          signal: watchSignal,
          onChange: next => {
            liveTunnels = next;
            updateNavBadges();
            const sec = currentSection();
            if (sec === 'tools' || sec === 'overview') renderCurrentRoute();
          },
        });
      }).catch(() => {});
    }
    const stageTarget = $('#view-root');
    if (params.upstream && stageTarget) {
      const bannerSession = session;
      void loadUpstreamUpgrade().then(({ mountUpstreamUpdateBanner }) => {
        if (shutDown || !stageTarget.isConnected) return;
        const hostEl = document.createElement('div');
        hostEl.style.marginBottom = '12px';
        stageTarget.parentElement?.insertBefore(hostEl, stageTarget);
        upstreamBanner = mountUpstreamUpdateBanner(hostEl, {
          session: bannerSession,
          configuration,
          slug: params.slug || 'project-hub',
          paranoid: Boolean(configuration?.paranoid),
          // The hub's chat is its own #main room: post the request there, addressed to the hub's agents,
          // with the update attached as the message's context.
          ask: async ({ label, data, cliCmd, versionLabel }) => {
            const handles = [...new Set((hub?.activeSessions ?? []).map(s => s.handle).filter(Boolean))];
            const op = await command('agentMessage', {
              channel: 'chat',
              to: handles.length ? [] : ['*'],
              ...(handles.length ? { toHandles: handles } : {}),
              text: `${handles.map(h => `@${h}`).join(' ')} Upstream template update **${versionLabel}** is available and this hub has local changes. Please run \`${cliCmd}\`, publish the result with \`tendril source publish ${params.slug || 'project-hub'} --ref main --branch upgrade-upstream\`, and share the [Preview](#~upgrade-upstream/overview) link for review.`.trim(),
              data: JSON.stringify({ context: { label, data } }),
            });
            const result = await op.materialized({ signal: AbortSignal.timeout(10_000) });
            if (result.outcome !== 'accepted') throw Error('The request was not saved. Try again.');
          },
        });
      }).catch(() => {});
    }
  } catch (err) {
    const skeleton = $('#boot-skeleton');
    if (skeleton) skeleton.hidden = true;
    setOpenStatus(`Could not open local copy: ${errorText(err)}`, { sub: 'Reload to retry, or inspect Devices & access in the sidebar.', tone: 'danger', steady: true });
  }
}

// The first paint, before the Worker opens: from the picture this device kept or the page's signers published
const pageView = createPageView(profileId, deriveHubView as unknown as (view: LogReadView) => Promise<unknown>, {
  render: renderSnapshot,
  onError: err => setOpenStatus(`View not current: ${errorText(err)}`, { sub: 'Showing the most recent readable snapshot.', tone: 'danger', steady: true }),
});
live = pageView.live;
const launchHintTimer = setInterval(updateLaunchHints, 10_000);
function shutdown() {
  if (shutDown) return;
  shutDown = true;
  document.removeEventListener('keydown', onGlobalPaletteKey);
  document.removeEventListener('visibilitychange', onVisibilityChange);
  commandPalette?.destroy();
  clearChatDom();
  hostedMcp?.close();
  clearInterval(launchHintTimer);
  if (machineExpiryTimer) { clearTimeout(machineExpiryTimer); machineExpiryTimer = null; }
  tunnelWatcher?.close?.();
  upstreamBanner?.destroy?.();
  signalAbort?.abort();
  unmountActiveTool();
  unmountFacets();
  router.close();
  branchSwitcher?.unmount?.();
  mobileBranchSwitcher?.unmount?.();
  live?.close?.();
  devices?.close?.();
  pageForks?.close?.();
  void attachment?.detach?.().catch(() => {});
}
window.addEventListener('pagehide', ev => { if (ev.persisted) void attachment?.suspend().catch(() => {}); else shutdown(); });
window.addEventListener('pageshow', ev => { if (ev.persisted) void attachment?.resume().catch(() => {}); });
window.tendril?.local?.onClose?.(shutdown);
void connect();
