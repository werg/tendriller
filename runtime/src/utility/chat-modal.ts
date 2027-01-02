import type {
  PagePersonEntry,
  RuntimeApi,
  RuntimeChatActivity,
  RuntimeChatAttachment,
  RuntimeChatMessage,
  RuntimeChatStream,
} from "../../../contract/index.ts";
import type { AsrEngineId, PageVoiceConfig, WakeMode } from "../voice/types";
import { KEYS_LATE_MS } from "../../../contract/limits.ts";
import { createChatFeed } from "../../../session/chat-feed.ts";
import { chatView, mentionName } from "../chat";
import { admissionMember, openToRead } from "../transport";
import { relayedAnswer, directedRequest, RELAY_LABELS } from "../../../session/chat-relay.ts";
import type { ChatFeed, ChatFeedSnapshot, ChatReadiness } from "../../../session/chat-feed.ts";
import { btn, clearChildren, el, handleColor, iconEl, setData } from "./dom";
import { addressedDraft, roomThreads, codeBlock, renderRoomText, roomAgentTarget, roomCopy, roomDay, roomExcerpt, roomReactions } from "./group-chat";
import { ChatStreamController } from "./chat-streams";

type VoiceModule = typeof import("../voice/index");
type VoiceAdapter = ReturnType<VoiceModule["createVoice"]>;

const LANGUAGES = [
  ["en-US", "English"], ["es-ES", "Español"], ["it-IT", "Italiano"], ["pt-PT", "Português"],
  ["de-DE", "Deutsch"], ["fr-FR", "Français"], ["nl-NL", "Nederlands"], ["pl-PL", "Polski"],
  ["ru-RU", "Русский"], ["uk-UA", "Українська"], ["ja-JP", "日本語"], ["ko-KR", "한국어"],
  ["zh-Hans", "中文 (简体)"], ["ar-SA", "العربية"], ["hi-IN", "हिन्दी"], ["tr-TR", "Türkçe"],
  ["sv-SE", "Svenska"], ["cs-CZ", "Čeština"],
] as const;
const BUILTIN_WAKE_MODELS = [
  { id: "hey_jarvis", label: "Hey Jarvis", phrase: "Hey Jarvis" },
  { id: "hey_livekit", label: "Hey LiveKit", phrase: "Hey LiveKit" },
] as const;
const CUSTOM_WAKE_VALUE = "__custom__";
let chatModalSequence = 0;

const STATUS_LABELS: Record<NonNullable<RuntimeChatMessage["status"]>, string> = {
  sending: "Sending…",
  delivered: "Saved here",
  seen: "Seen by agent",
  thinking: "Thinking…",
  answered: "Answered",
  error: "Failed",
};

/** Normalize 3904-char hex or 1952-byte base64url/base64 ML-DSA-65 public key to lowercase hex. */
function normalizeKeyHex(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (/^[a-f0-9]{3904}$/i.test(trimmed)) return trimmed.toLowerCase();
  if (/^[A-Za-z0-9+/_-]{2603,2604}={0,2}$/.test(trimmed)) {
    try {
      const b64 = trimmed.replace(/-/g, "+").replace(/_/g, "/");
      const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
      const bin = atob(padded);
      if (bin.length !== 1952) return null;
      let hex = "";
      for (let i = 0; i < 1952; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
      return hex;
    } catch { return null; }
  }
  return null;
}

export interface TalkDockState {
  unreadCount: number;
  pingCount?: number;
  glowing: boolean;
  recording: boolean;
  working: boolean;
  wakeActive: boolean;
  speaking: boolean;
  audioLevel: number;
  presenceStatus: "online" | "busy" | "offline" | "stopped" | "unknown";
  statusChip: string;
  errorMessage: string;
  errorKind?: "voice" | "chat";
  talkBackAndWake: boolean;
  /** The page cannot take a chat message (no `agentMessage` command or chat topic binding); dictation is disabled. */
  assistantUnavailable: boolean;
  /** True when the page has no chat enabled (no chat provider, no ready built-in pipe, and no conversational agents). */
  hideTalkPill: boolean;
  /** Human-friendly label for the floating chat button (e.g., "Room Chat" or "Assistant chat"). */
  chatTitle: string;
}

export interface ChatModalController {
  readonly headerExtra: HTMLElement;
  readonly headerTitle: HTMLElement;
  readonly headerSub: HTMLElement;
  readonly body: HTMLElement;
  onOpen(): void;
  onClose(): void;
  closeSubpanel(): boolean;
  startHoldVoice(): void;
  finishHoldVoice(): void;
  cancelHoldVoice(): void;
  toggleDockVoice(): void;
  dismissVoiceError(): void;
  upgradeToTalkBackAndWake(): void;
  focusInput(): void;
  scrollToBottom(): void;
  getDockState(): TalkDockState;
  dispose(): void;
}

export interface ChatModalCallbacks {
  onDockStateChange(state: TalkDockState): void;
  onOpenAgentsModal(): void;
  onOpenVoiceModal(): void;
  onRequestOpen(): void;
}

/**
 * Unified Assistant Chat Modal + Hold-to-Talk Voice Engine + Auto Chronolog Session Bridge.
 * Zero eager network fetches and zero eager voice/mic loads until explicit user interaction.
 */
export function createChatModal(api: RuntimeApi, callbacks: ChatModalCallbacks): ChatModalController {
  const pageId = api.identity?.page || api.identity?.base || "page";
  const draftKey = `tendril:utility-chat-draft:${pageId}`;
  const pendingSendKey = `tendril:utility-chat-pending:${pageId}`;
  const prefsKey = `tendril:utility-chat-voice:${pageId}`;

  // The page chat's command, feed query and exactly-once send live in session/chat-feed.mjs;
  // this modal only renders snapshots and composes payloads.
  const pendingStorage = {
    getItem: (k: string) => sessionStorage.getItem(k),
    setItem: (k: string, v: string) => sessionStorage.setItem(k, v),
    removeItem: (k: string) => sessionStorage.removeItem(k),
  };
  let chatFeed: ChatFeed | null = null;
  const feedFor = (): ChatFeed => chatFeed ??= createChatFeed(api.application.backend, {
    storage: pendingStorage,
    key: pendingSendKey,
    signals: api.signals,
  });
  let feedWatch: { refresh(): Promise<void>; stop(): void } | null = null;

  // Whether the page can take a message at all, known before anyone types: it must declare the `agentMessage`
  // command and `agentFeed` query and bind the chat topics (session/chat-feed.mjs `readiness`). `null` until
  // checked, and while a custom chat provider or no application session handles messages instead.
  let assistant: ChatReadiness | null = null;
  const assistantBlocked = (): boolean => assistant !== null && !assistant.ready;
  const assistantSummary = (): string => assistant?.reason === "topic_unbound"
    ? "The Assistant is unavailable on this page: its chat topics are not bound yet."
    : "The Assistant is unavailable on this page: it cannot take messages yet.";
  /** For the page's author: exactly what is missing and how to add it. Everyone else just sees it is unavailable. */
  const assistantHint = (): string => {
    if (!assistant || assistant.ready) return "";
    const author = rosterSnap().viewer?.role !== "guest";
    if (!author) return "The Assistant is not available on this page.";
    const missing = assistant.missing.join(", ");
    return assistant.reason === "topic_unbound"
      ? `This page declares the chat command but ${missing} ${assistant.missing.length > 1 ? "are" : "is"} not bound in this page\'s reducer configuration. See BUILD_AN_APP.md, \"The built-in Assistant needs the agent request pipe\", to update this page\'s bindings without changing its privacy settings.`
      : `This page does not declare ${missing}. Add agentRequestCommands and agentRequestQueries to its definition and bind the declared state owner (agent/message for the standalone pipe), or start from a template that ships them (see BUILD_AN_APP.md, \"The built-in Assistant needs the agent request pipe\").`;
  };
  let assistantChecking = false;
  const checkAssistant = async (): Promise<void> => {
    if (disposed || assistantChecking) return;
    if (!api.application?.available) {
      if (assistant !== null) { assistant = null; renderControls(); emitDockState(); }
      return;
    }
    assistantChecking = true;
    try {
      const next = await feedFor().readiness();
      if (disposed) return;
      const changed = assistant?.ready !== next.ready || assistant?.reason !== next.reason || assistant?.missing.join() !== next.missing.join();
      assistant = next;
      if (changed) { renderControls(); emitDockState(); }
    } catch { /* an unreadable backend is judged when a message is sent */ }
    finally { assistantChecking = false; }
  };

  // A key on its way is no news, and what is sent meanwhile waits on this device
  let lackingSince: number | null = null, lateTimer: ReturnType<typeof setTimeout> | null = null;
  const waitingForKeys = "Waiting for the page key. Keep a device or agent that holds the key online. You can keep typing while you wait.";
  const pageSendBlockInfo = (): { message: string; signInUrl?: string } | null => {
    // The feed writes data on this device: control-log authoring is not data access.
    if (!api.application?.available) return null;
    const status = api.application.backend.status;
    if (!status) return null;
    if (status.phase === "closed") return { message: "This page connection closed. Reopen the page before sending. Your draft stays here." };
    if (!status.awaitingKeys) lackingSince = null;
    else {
      const left = (lackingSince ??= Date.now()) + KEYS_LATE_MS - Date.now();
      if (left <= 0) return { message: waitingForKeys };
      lateTimer ??= setTimeout(() => { lateTimer = null; if (!disposed) renderControls(); }, left);
    }
    const canAuthorData = "canAuthorData" in status ? status.canAuthorData : status.canAuthor;
    if (canAuthorData === false) {
      const viewerRole = rosterSnap().viewer?.role;
      const isAnonymousGuest = viewerRole === "guest" || (status as { openPublic?: boolean }).openPublic === true;
      const signInUrl = api.local?.signInUrl;
      if (isAnonymousGuest && typeof signInUrl === "string" && /^(?:https?:\/\/|\/)/i.test(signInUrl)) {
        return { message: "Sign in to send messages on this page. Your draft stays here.", signInUrl };
      }
      if ((status as { extensions?: { history?: unknown } }).extensions?.history === "awaiting-admission") {
        const progress = status.connectedPeers === 0 ? " No page device or agent is connected to this browser yet." : "";
        return { message: `Waiting for this browser to join. Keep an admitted device or the page’s agent online to approve it and share the key.${progress} You can keep typing while you wait.` };
      }
      return { message: "This browser cannot send messages with its current page access. Check Devices & access. Your draft stays here." };
    }
    return null;
  };
  const pageSendBlock = (): string | null => pageSendBlockInfo()?.message ?? null;
  const canAutoSendVoice = () => autoSendVoice && !assistantBlocked() && !pageSendBlock()
    && !chatSnap()?.composerNotice?.disableComposer
    && !(threadRoot || conversation || replyDraft || roomAgentTarget(textarea.value))
    && Boolean(api.application?.available);
  let offPageStatus = () => {};

  let disposed = false;
  let isOpen = false;
  let rosterOpen = false;
  let configOpen = false;
  let sending = false;
  let agentsFetched = false;

  // Local voice quick-config state (only written on user change; never touches localStorage on boot)
  let autoSendVoice = true;
  let autoSpeak = false;
  let handsFreeLoop = false;
  let bargeInEnabled = true;
  let voiceOutputEngine: "browser" | "fast" | "neural" = "browser";
  let asrEngine: AsrEngineId = "auto";
  let wakeModelId = "hey_jarvis";
  let wakePhrase = "Hey Jarvis";
  let wakeMode: WakeMode = "wakeword";
  let speechLang = (typeof navigator !== "undefined" && navigator.language) || "en-US";
  try {
    const saved = localStorage.getItem(prefsKey);
    if (saved) {
      const parsed = JSON.parse(saved) as Record<string, unknown>;
      if (typeof parsed.autoSendVoice === "boolean") autoSendVoice = parsed.autoSendVoice;
      if (typeof parsed.autoSpeak === "boolean") autoSpeak = parsed.autoSpeak;
      if (typeof parsed.handsFreeLoop === "boolean") handsFreeLoop = parsed.handsFreeLoop;
      if (typeof parsed.bargeInEnabled === "boolean") bargeInEnabled = parsed.bargeInEnabled;
      if (parsed.voiceOutputEngine === "browser" || parsed.voiceOutputEngine === "fast" || parsed.voiceOutputEngine === "neural") voiceOutputEngine = parsed.voiceOutputEngine;
      if (parsed.asrEngine === "auto" || parsed.asrEngine === "tinyasr" || parsed.asrEngine === "whistle" || parsed.asrEngine === "browser-local") asrEngine = parsed.asrEngine;
      if (typeof parsed.wakeModelId === "string" && parsed.wakeModelId.trim()) wakeModelId = parsed.wakeModelId.trim();
      if (typeof parsed.wakePhrase === "string" && parsed.wakePhrase.trim().length >= 3) wakePhrase = parsed.wakePhrase.trim();
      if (parsed.wakeMode === "wakeword" || parsed.wakeMode === "model" || parsed.wakeMode === "local" || parsed.wakeMode === "browser") wakeMode = parsed.wakeMode;
      if (typeof parsed.speechLang === "string" && parsed.speechLang) speechLang = parsed.speechLang;
    }
  } catch { /* ignore */ }
  const saveVoicePrefs = () => {
    try {
      localStorage.setItem(prefsKey, JSON.stringify({ autoSendVoice, autoSpeak, handsFreeLoop, bargeInEnabled, voiceOutputEngine, asrEngine, wakeModelId, wakePhrase, wakeMode, speechLang }));
    } catch { /* ignore */ }
  };

  // Lazy voice adapter (never imported until trusted click/hold)
  let voiceModulePromise: Promise<VoiceModule> | null = null;
  let voice: VoiceAdapter | null = null;
  let finishCanSend: boolean | null = null;
  const startVoiceCapture = (adapter: VoiceAdapter) => {
    finishCanSend = null;
    adapter.setAsrEngine(asrEngine);
    return adapter.startCapture();
  };
  const startWakeVoice = (adapter: VoiceAdapter, mode: WakeMode) => {
    finishCanSend = null;
    adapter.setAsrEngine(asrEngine);
    return adapter.startWake({
      phrase: wakePhrase,
      mode,
      ...(mode === "wakeword" ? { modelId: wakeModelId } : {}),
    });
  };
  const finishVoiceCapture = () => {
    if (!voice) return;
    // The label at finish time is the most the person authorized. A
    // later admission or preference change cannot turn review into send.
    finishCanSend = canAutoSendVoice();
    voice.finishCapture();
  };
  let captureState: "idle" | "working" | "recording" | "error" = "idle";
  let wakeState = "off";
  let voiceDetail = "";
  let voiceError = "";
  let errorKind: "voice" | "chat" = "voice";
  const setChatError = (msg: string) => { voiceError = msg; errorKind = "chat"; };
  let outputState: "idle" | "loading" | "ready" | "error" | "speaking" = "idle";
  let outputDetail = "";
  let speaking = false;
  let outputDucked = false;
  let audioLevel = 0;
  let holdRecordingActive = false;
  let micHolding = false;
  let pendingWakeArm = false;
  let keepWakeAfterSpeech = false;
  let wakeRearmTimer: ReturnType<typeof setTimeout> | null = null;
  let handsFreeTimer: ReturnType<typeof setTimeout> | null = null;
  const spokenIds = new Set<string>();

  // Staged image attachments + lazy P2P ObjectURL cache (all revoked on dispose)
  interface PendingImage {
    id: string;
    file: File;
    previewUrl: string;
    name: string;
    mime: string;
    size: number;
  }
  const MAX_PENDING_IMAGES = 6;
  const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
  let pendingImages: PendingImage[] = [];
  const imageUrlCache = new Map<string, string>();
  const ownedObjectUrls = new Set<string>();
  const imageLoadsInflight = new Map<string, Promise<string | null>>();
  const createManagedUrl = (blob: Blob): string => {
    const url = URL.createObjectURL(blob);
    ownedObjectUrls.add(url);
    return url;
  };
  const revokeManagedUrl = (url: string) => {
    if (!ownedObjectUrls.delete(url)) return;
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  };

  // Auto-wired Chronolog session state (used when api.application is available & no custom chat provider registered)
  let sessionMessages: RuntimeChatMessage[] = [];
  let sessionActivity: RuntimeChatActivity[] = [];
  const optimistic = new Map<string, RuntimeChatMessage>();
  const ownOperationIds = new Set<string>();
  let sessionAbort: AbortController | null = null;
  let hushed = false;
  let sessionSeeded = false;
  const seenSessionIds = new Set<string>();
  let localTarget: string | null | "*" = null;
  let localUserHandle = "you";
  let sessionFeedStarted = false;
  let threadRoot: string | null = null;
  let conversation: "cloud" | "local" | null = null;
  let threads = roomThreads([]);
  let replyDraft: RuntimeChatMessage | null = null;
  // Progress of an @cloud / @local request this browser is asking, shown under the request
  const relayNotices = new Map<string, RuntimeChatMessage>();
  let lastRoomMessages: ReadonlySet<string> | null = null;
  let unreadInView = 0;
  let reactionPicker: string | null = null;
  const reacting = new Set<string>();
  const applying = new Set<string>();
  const saved = new Map<string, string>();
  const deciding = new Set<string>();
  const askDrafts = new Map<string, string>();
  const reviewing = new Map<string, HTMLDetailsElement>();
  const roomRows = new Map<string, HTMLElement>();

  // Mention autocomplete state
  type MentionCandidate = { handle: string; kind: "agent" | "person" | "all"; badge?: string; meta?: string };
  let mentionMatches: MentionCandidate[] = [];
  let mentionIndex = 0;
  let mentionStart = -1;

  const rosterSnap = () => api.agents?.snapshot?.() ?? { primary_agent_id: null, agents: [], live: {} };
  const chatSnap = () => api.chat?.snapshot?.() ?? null;
  // The view the runtime's chat writes: the store computes pings and unread from it
  const view = chatView(api.chat);
  const roomGroup = () => chatSnap()?.group ?? { replies: true, reactions: true, attachments: true, cloud: false, local: false, files: false, connectAgent: false };
  const chatRoom = () => chatSnap()?.room ?? "main";
  const acceptsImages = () => roomGroup().attachments;

  const currentSelfKey = (): string | null => {
    if (!api.application?.available) return null;
    try { return normalizeKeyHex(api.application.backend.identity?.publicKey); } catch { return null; }
  };

  const cleanAuthorLabel = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    const trimmed = value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").trim().slice(0, 48);
    return trimmed || null;
  };

  const presenceLabelFor = (keyHex: string): string | null => {
    if (!api.application?.available) return null;
    try {
      const pres = (api.application.backend as { presence?: { entries?: () => readonly { device?: string; state?: { who?: { label?: string } } }[] } }).presence;
      if (typeof pres?.entries !== "function") return null;
      for (const entry of pres.entries()) {
        if ((normalizeKeyHex(entry?.device) ?? entry?.device) === keyHex) {
          const label = cleanAuthorLabel(entry?.state?.who?.label);
          if (label) return label;
        }
      }
    } catch { /* ignore */ }
    return null;
  };

  const resolveAuthorLabel = (keyHex: string | null, self: boolean): string | null => {
    if (!keyHex) return null;
    try {
      const custom = cleanAuthorLabel(view?.options?.resolveAuthor?.(keyHex, { self }));
      if (custom) return custom;
    } catch { /* ignore */ }
    return presenceLabelFor(keyHex);
  };

  const currentPeople = (): readonly PagePersonEntry[] => {
    const fromStore = chatSnap()?.people;
    if (fromStore && fromStore.length > 0) return fromStore;
    return rosterSnap().people ?? [];
  };

  const currentUserHandle = () => {
    const fromStore = chatSnap()?.userHandle;
    if (fromStore && fromStore !== "you") return fromStore;
    const fromRoster = rosterSnap().viewer?.handle;
    const selfInPeople = currentPeople().find(p => p.is_self);
    const rosterIsGenericGuest = fromRoster === "guest" && !selfInPeople;
    if (fromRoster && !rosterIsGenericGuest) return fromRoster;
    const selfKey = currentSelfKey();
    if (selfKey) {
      const resolved = resolveAuthorLabel(selfKey, true);
      if (resolved) return resolved;
      const member = admissionMember(api.transport, selfKey) as { displayName?: unknown } | null;
      const memberDisplay = cleanAuthorLabel(member?.displayName);
      if (memberDisplay) return memberDisplay;
      return `anon-${selfKey.slice(0, 4)}`;
    }
    return localUserHandle;
  };

  /** What other people's pages may call this reader: the page's name for them, their admitted name, or their key's. */
  const selfNames = (): string[] => {
    const key = currentSelfKey();
    if (!key) return [];
    const member = admissionMember(api.transport, key) as { displayName?: unknown } | null;
    return [resolveAuthorLabel(key, true), resolveAuthorLabel(key, false), cleanAuthorLabel(member?.displayName), `anon-${key.slice(0, 4)}`]
      .filter(name => name !== null);
  };

  const currentTarget = () => chatSnap()?.targetId ?? localTarget;
  const setTarget = (next: string | null | "*") => {
    localTarget = next;
    api.chat?.setTarget?.(next);
    renderRoster();
  };

  // The store holds the conversation as read (shared by the dock modal and any embedded chat)
  const effectiveMessages = (): readonly RuntimeChatMessage[] => {
    const merged = [...(chatSnap()?.messages ?? sessionMessages), ...relayNotices.values()];
    for (const item of optimistic.values()) {
      if (!merged.some(m => m.id === item.id)) merged.push(item);
    }
    return merged;
  };

  const effectiveStreams = (): readonly RuntimeChatStream[] => chatSnap()?.streams ?? chatStreams.snapshot();
  const effectiveActivity = (): readonly RuntimeChatActivity[] => chatSnap()?.activity ?? sessionActivity;
  const unreadCount = () => chatSnap()?.unreadCount ?? 0;

  // When a message reaches an agent, from what its workers report (the kit's `deliveryPromise`)
  type Delivery = { mode: "live" | "turn" | "inbox" | "offline" | "unknown"; label: string; detail: string };
  const liveOfAgent = (a: { id: string; public_key: string }) => {
    const roster = rosterSnap();
    const hexKey = normalizeKeyHex(a.public_key);
    return (hexKey ? roster.live?.[hexKey] : undefined) ?? roster.live?.[a.public_key] ?? roster.live?.[a.id];
  };
  const deliveryOf = (a: { id: string; public_key: string; kind?: string }): Delivery => {
    if (a.kind === "hosted-mcp") return { mode: "inbox", label: "When asked", detail: "A connected model reads messages when someone asks it to." };
    const live = liveOfAgent(a);
    if (!live || live.state === "unknown") return { mode: "unknown", label: "Status unknown", detail: "This agent has not reported how it receives messages." };
    if (live.state === "stopped" || live.state === "offline") return { mode: "offline", label: "Away", detail: "Nothing is listening now. Your message is kept and read when the agent is back." };
    const wake = live.wake ?? (live.chatReceiverActive ? "turn" : "inbox");
    if (wake === "live" && live.idleWakeVerified !== false) return { mode: "live", label: "Live", detail: "Your message reaches the running conversation now." };
    if (wake === "live" || wake === "turn") return { mode: "turn", label: "Next turn", detail: "The agent reads your message when its current turn ends." };
    return { mode: "inbox", label: "When asked", detail: "The agent reads messages when someone asks it to check its inbox." };
  };
  /** Who the current draft reaches and when: the addressed agents, or the primary. */
  const draftRecipients = () => {
    const roster = rosterSnap();
    const keys = parseAddressing(textarea.value);
    if (keys.includes("*")) return roster.agents;
    if (keys.length) return roster.agents.filter(a => keys.includes(normalizeKeyHex(a.public_key) ?? a.public_key));
    const primary = roster.agents.find(a => a.id === roster.primary_agent_id || a.is_primary);
    return primary ? [primary] : [];
  };

  const presenceSummary = (): { status: "online" | "busy" | "offline" | "stopped" | "unknown"; label: string } => {
    const roster = rosterSnap();
    if (roster.agents.length === 0) {
      return { status: api.application?.available ? "online" : "unknown", label: api.application?.available ? "Session ready" : "No agents yet" };
    }
    const primary = roster.agents.find(a => a.id === roster.primary_agent_id || a.is_primary) ?? roster.agents[0]!;
    const target = currentTarget();
    const focused = (target && target !== "*") ? (roster.agents.find(a => a.id === target || a.public_key === target) ?? primary) : primary;
    const liveOf = (a: typeof primary) => {
      const hexKey = normalizeKeyHex(a.public_key);
      return (hexKey ? roster.live?.[hexKey] : undefined) ?? roster.live?.[a.public_key] ?? roster.live?.[a.id];
    };
    const stateOf = (a: typeof primary): "online" | "busy" | "offline" | "stopped" | "unknown" => {
      if (a.kind === "hosted-mcp") return "online";
      const live = liveOf(a);
      if (live?.state === "online" || live?.state === "busy" || live?.state === "offline" || live?.state === "stopped" || live?.state === "unknown") {
        return live.state;
      }
      // Absent worker presence is distinct from confirmed offline status.
      return "unknown";
    };
    const st = stateOf(focused);
    const focusedLive = liveOf(focused);
    const othersOnline = roster.agents.filter(a => a.id !== focused.id && ["online", "busy"].includes(stateOf(a))).length;
    const word = focusedLive?.detail
      ? focusedLive.detail
      : st === "online" ? "Online"
        : st === "busy" ? "Thinking…"
          : st === "stopped" ? "Stopped"
            : st === "offline" ? "Offline"
              : "Status unknown";
    return {
      status: st,
      label: `@${focused.handle}${focused.id === roster.primary_agent_id ? " · Primary" : ""} · ${word}${othersOnline > 0 ? ` · +${othersOnline} online` : ""}`,
    };
  };

  const getDockState = (): TalkDockState => {
    const unread = unreadCount();
    const wakeActive = !["off", "paused", "error"].includes(wakeState);
    const rec = captureState === "recording";
    const work = captureState === "working";
    const pres = presenceSummary().status;
    let statusChip = "";
    const willSend = canAutoSendVoice();
    if (rec) statusChip = holdRecordingActive
      ? (willSend ? "Listening… release to send" : "Dictating… release to review")
      : (willSend ? "Listening… tap mic to send" : "Dictating… tap mic to review");
    else if (work) statusChip = voiceDetail || "Transcribing…";
    else if (wakeActive) statusChip = `Wake word: “${wakePhrase}”`;
    const blocked = assistantBlocked();
    const hasAgents = rosterSnap().agents.length > 0;
    const chatHidden = Boolean(chatView(api.chat)?.options.hidden);
    const hideTalkPill = chatHidden || (blocked && !hasAgents && !rec && !work && !wakeActive);
    const chatTitle = chatSnap()?.title || "Assistant";
    return {
      unreadCount: unread,
      pingCount: chatSnap()?.pingIds?.length,
      glowing: !isOpen && unread > 0,
      recording: rec,
      working: work,
      wakeActive,
      speaking,
      audioLevel,
      presenceStatus: pres,
      statusChip,
      errorMessage: voiceError,
      errorKind: captureState === "error" ? "voice" : errorKind,
      talkBackAndWake: Boolean(autoSpeak && (keepWakeAfterSpeech || pendingWakeArm || wakeActive)),
      assistantUnavailable: blocked,
      hideTalkPill,
      chatTitle,
    };
  };

  const emitDockState = () => {
    if (!disposed) callbacks.onDockStateChange(getDockState());
  };

  // ── Header elements exposed to the modal host ─────────────────────────
  const headerTitle = el("h2", "Assistant"); headerTitle.tabIndex = -1;
  const presenceBtn = btn("", "chat-presence-btn");
  presenceBtn.setAttribute("aria-expanded", "false");
  const presenceDot = el("span", undefined, "pdot");
  const presenceText = el("span", "Ready");
  presenceBtn.append(presenceDot, presenceText);
  const headerSub = presenceBtn;

  const headerExtra = el("div", undefined, "row");
  const stopSpeakBtn = btn("Stop", "btn sm danger");
  stopSpeakBtn.hidden = true;
  const speakToggleBtn = btn("", "voice-out-pill");
  speakToggleBtn.setAttribute("aria-label", "Toggle spoken replies");
  speakToggleBtn.setAttribute("aria-pressed", String(autoSpeak));
  speakToggleBtn.title = "Toggle spoken agent replies";
  speakToggleBtn.append(iconEl(autoSpeak ? "speakerOn" : "speakerOff"), el("span", autoSpeak ? "Voice on" : "Voice"));
  const configBtn = btn("", "btn icon-only");
  configBtn.setAttribute("aria-label", "Voice and chat settings");
  configBtn.setAttribute("aria-pressed", "false");
  configBtn.title = "Voice, wake word & handle";
  configBtn.append(iconEl("settings"));
  headerExtra.append(stopSpeakBtn, speakToggleBtn, configBtn);

  // ── Modal Body ────────────────────────────────────────────────────────
  const body = el("div", undefined, "modal-body chat-body");

  // Prominent Spoken Replies (Voice Generation) quick bar — visible when voice output is active, loading, or errored
  const voiceOutBar = el("div", undefined, "voice-out-bar");
  voiceOutBar.hidden = true;
  const voiceEngineSeg = el("div", undefined, "voice-engine-seg");
  voiceEngineSeg.setAttribute("role", "group");
  voiceEngineSeg.setAttribute("aria-label", "Spoken reply voice engine");
  const engineBrowserBtn = btn("Browser");
  engineBrowserBtn.setAttribute("aria-pressed", String(voiceOutputEngine === "browser"));
  const engineFastBtn = btn("Fast (~9.5 MB)");
  engineFastBtn.setAttribute("aria-pressed", String(voiceOutputEngine === "fast"));
  const engineNeuralBtn = btn("Neural (~65 MB)");
  engineNeuralBtn.setAttribute("aria-pressed", String(voiceOutputEngine === "neural"));
  voiceEngineSeg.append(engineBrowserBtn, engineFastBtn, engineNeuralBtn);
  const voiceOutWakeBtn = btn("Wake word", "voice-wake-pill");
  voiceOutWakeBtn.setAttribute("aria-pressed", "false");
  voiceOutWakeBtn.title = "Listen for on-device wake phrase after replies";
  const voiceOutMsg = el("span", "", "voice-out-bar-msg");
  voiceOutMsg.setAttribute("role", "status");
  const voiceOutRetryBtn = btn("Retry", "btn sm");
  voiceOutRetryBtn.hidden = true;
  voiceOutBar.append(voiceEngineSeg, voiceOutWakeBtn, voiceOutMsg, voiceOutRetryBtn);

  // Roster popover (agents + people)
  const rosterPanel = el("div", undefined, "chat-subpanel");
  rosterPanel.hidden = true;

  // Quick Config drawer (handle, voice, wake word, spoken output)
  const configPanel = el("div", undefined, "chat-subpanel");
  configPanel.hidden = true;

  const handleField = el("div", undefined, "field");
  const handleLabel = el("label", "Your chat @handle");
  const handleRow = el("div", undefined, "row");
  const handleInput = el("input", undefined, "input");
  handleInput.type = "text"; handleInput.maxLength = 32; handleInput.placeholder = "e.g. alex";
  handleInput.setAttribute("aria-label", "Your chat handle");
  handleInput.style.flex = "1";
  const handleSaveBtn = btn("Save", "btn sm");
  handleRow.append(handleInput, handleSaveBtn);
  handleField.append(handleLabel, handleRow);

  const voiceModeField = el("div", undefined, "field");
  voiceModeField.append(el("label", "After speaking"));
  const voiceModeSeg = el("div", undefined, "seg");
  voiceModeSeg.setAttribute("role", "radiogroup");
  voiceModeSeg.setAttribute("aria-label", "Voice input mode");
  const modeSendBtn = btn("Send immediately");
  modeSendBtn.setAttribute("role", "radio");
  modeSendBtn.setAttribute("aria-checked", String(autoSendVoice));
  modeSendBtn.setAttribute("aria-selected", String(autoSendVoice));
  const modeDraftBtn = btn("Review in box");
  modeDraftBtn.setAttribute("role", "radio");
  modeDraftBtn.setAttribute("aria-checked", String(!autoSendVoice));
  modeDraftBtn.setAttribute("aria-selected", String(!autoSendVoice));
  voiceModeSeg.append(modeSendBtn, modeDraftBtn);
  voiceModeField.append(voiceModeSeg);

  const handsFreeWrap = el("label", undefined, "switch-row");
  const handsFreeCopy = el("div", undefined, "switch-copy");
  handsFreeCopy.append(el("strong", "Hands-free loop"), el("span", "Listen again after each spoken reply"));
  const handsFreeCheck = el("input", undefined, "switch-input");
  handsFreeCheck.type = "checkbox"; handsFreeCheck.checked = handsFreeLoop;
  handsFreeWrap.append(handsFreeCopy, handsFreeCheck);

  const bargeInWrap = el("label", undefined, "switch-row");
  const bargeInCopy = el("div", undefined, "switch-copy");
  bargeInCopy.append(el("strong", "Interrupt with speech"), el("span", "Speak naturally to stop and steer streaming replies"));
  const bargeInCheck = el("input", undefined, "switch-input");
  bargeInCheck.type = "checkbox"; bargeInCheck.checked = bargeInEnabled;
  bargeInWrap.append(bargeInCopy, bargeInCheck);

  const langAndTts = el("div", undefined, "quick-grid");
  const langField = el("div", undefined, "field");
  langField.append(el("label", "Speech language"));
  const langSelect = el("select", undefined, "select");
  langSelect.setAttribute("aria-label", "Speech language");
  for (const [val, text] of LANGUAGES) {
    const opt = el("option", text); opt.value = val; langSelect.append(opt);
  }
  if (!LANGUAGES.some(([tag]) => tag.toLowerCase() === speechLang.toLowerCase())) {
    const opt = el("option", speechLang); opt.value = speechLang; langSelect.append(opt);
  }
  langSelect.value = LANGUAGES.find(([tag]) => tag.toLowerCase() === speechLang.toLowerCase())?.[0] ?? speechLang;
  langField.append(langSelect);

  const asrField = el("div", undefined, "field");
  asrField.append(el("label", "Speech engine"));
  const asrSelect = el("select", undefined, "select");
  asrSelect.setAttribute("aria-label", "Speech recognition engine");
  for (const [v, l] of [["auto", "TinyASR (default · 75 langs)"], ["whistle", "Whistle (lightweight 18 MB)"]] as const) {
    const o = el("option", l); o.value = v; asrSelect.append(o);
  }
  asrSelect.value = asrEngine === "whistle" ? "whistle" : "auto";
  asrField.append(asrSelect);

  const ttsField = el("div", undefined, "field");
  ttsField.append(el("label", "Spoken reply voice"));
  const ttsSelect = el("select", undefined, "select");
  ttsSelect.setAttribute("aria-label", "Voice output engine");
  const ttsBrowserOpt = el("option", "Browser voice (instant)"); ttsBrowserOpt.value = "browser";
  const ttsFastOpt = el("option", "Fast voice — Atlas (~9.5 MB CPU)"); ttsFastOpt.value = "fast";
  const ttsNeuralOpt = el("option", "Neural voice (~65 MB)"); ttsNeuralOpt.value = "neural";
  ttsSelect.append(ttsBrowserOpt, ttsFastOpt, ttsNeuralOpt);
  ttsSelect.value = voiceOutputEngine;
  ttsField.append(ttsSelect);
  langAndTts.append(langField, asrField, ttsField);

  const wakeBox = el("div", undefined, "card-box");
  const wakeTop = el("div", undefined, "row-between");
  const wakeStatusPill = el("span", "Off", "pill");
  wakeTop.append(el("strong", "Wake word (LiveKit WakeWord 2)"), wakeStatusPill);
  const wakeFields = el("div", undefined, "quick-grid");
  const wakePresetField = el("div", undefined, "field");
  wakePresetField.append(el("label", "Wake phrase menu"));
  const wakePresetSelect = el("select", undefined, "select");
  wakePresetSelect.setAttribute("aria-label", "Wake phrase menu");
  const populateWakePresets = () => {
    const pageCfg = view?.options?.voice;
    const allowedBuiltins = pageCfg?.wake?.models?.length
      ? new Set(pageCfg.wake.models.map(id => id.toLowerCase()))
      : null;
    const models: Array<{ id: string; label: string; phrase: string }> = BUILTIN_WAKE_MODELS
      .filter(m => !allowedBuiltins || allowedBuiltins.has(m.id))
      .map(m => ({ ...m }));
    for (const custom of pageCfg?.wake?.customModels ?? []) {
      if (custom?.id && custom?.phrase && !models.some(m => m.id === custom.id)) {
        models.push({ id: custom.id, label: custom.label || custom.phrase, phrase: custom.phrase });
      }
    }
    clearChildren(wakePresetSelect);
    for (const m of models) {
      const o = el("option", `${m.label} (LiveKit v2)`); o.value = m.id; wakePresetSelect.append(o);
    }
    if (pageCfg?.wake?.allowCustomAsrPhrase !== false || models.length === 0) {
      const o = el("option", "Custom phrase (on-device ASR)"); o.value = CUSTOM_WAKE_VALUE; wakePresetSelect.append(o);
    }
    const want = wakeMode === "wakeword" && models.some(m => m.id === wakeModelId) ? wakeModelId : (wakeMode === "wakeword" && models[0] ? models[0].id : CUSTOM_WAKE_VALUE);
    wakePresetSelect.value = want;
    if (want !== CUSTOM_WAKE_VALUE) {
      const hit = models.find(m => m.id === want);
      if (hit) { wakeModelId = hit.id; wakePhrase = hit.phrase; }
    }
    wakePhraseField.hidden = wakePresetSelect.value !== CUSTOM_WAKE_VALUE;
  };
  wakePresetField.append(wakePresetSelect);

  const wakePhraseField = el("div", undefined, "field");
  wakePhraseField.append(el("label", "Custom wake phrase"));
  const wakePhraseInput = el("input", undefined, "input");
  wakePhraseInput.type = "text"; wakePhraseInput.maxLength = 64; wakePhraseInput.value = wakePhrase;
  wakePhraseInput.setAttribute("aria-label", "Wake phrase");
  wakePhraseField.append(wakePhraseInput);

  const wakeModeField = el("div", undefined, "field");
  wakeModeField.append(el("label", "Wake engine"));
  const wakeModeSelect = el("select", undefined, "select");
  wakeModeSelect.setAttribute("aria-label", "Wake engine");
  for (const [v, l] of [["wakeword", "LiveKit WakeWord 2 (ONNX)"], ["model", "On-device ASR phrase"], ["local", "Browser on-device"], ["browser", "Browser speech"]] as const) {
    const o = el("option", l); o.value = v; wakeModeSelect.append(o);
  }
  wakeModeSelect.value = wakeMode;
  wakeModeField.append(wakeModeSelect);
  populateWakePresets();
  wakeFields.append(wakePresetField, wakePhraseField, wakeModeField);

  const wakeActions = el("div", undefined, "row");
  const wakeToggleBtn = btn("Start wake word", "btn sm primary");
  const fullVoiceBtn = btn("Full voice studio", "btn sm");
  wakeActions.append(wakeToggleBtn, fullVoiceBtn);
  wakeBox.append(wakeTop, el("p", "Listens locally while this page is visible. Ambient audio stays on this device.", "muted"), wakeFields, wakeActions);

  configPanel.append(voiceModeField, langAndTts, handsFreeWrap, bargeInWrap, wakeBox, handleField);

  // Feed
  const feed = el("div", undefined, "chat-feed");
  const scrollChatToLatest = () => { feed.scrollTop = feed.scrollHeight; };
  feed.setAttribute("role", "log");
  feed.setAttribute("aria-live", "polite");
  feed.setAttribute("aria-label", "Conversation");
  const roomNav = el("div", undefined, "room-nav");
  roomNav.hidden = true;
  const jumpLatest = btn("Jump to latest", "room-text-button room-latest");
  roomNav.append(jumpLatest);
  const roomAnnounce = el("div", undefined, "room-sr-only");
  roomAnnounce.setAttribute("role", "status");

  // Agent activity backchannel
  const activityDetails = el("details", undefined, "chat-activity");
  activityDetails.hidden = true;
  const activitySummary = el("summary", "Agent activity (0)");
  const activityList = el("ul");
  activityDetails.append(activitySummary, activityList);

  // Status strip
  const statusStrip = el("div", undefined, "chat-status");
  statusStrip.hidden = true;
  const statusText = el("span");
  const statusActions = el("div", undefined, "chat-status-actions");
  const statusRetry = btn("Try again", "btn sm primary");
  statusRetry.hidden = true;
  const statusCancel = btn("Cancel", "btn sm");
  statusCancel.hidden = true;
  const statusDismiss = btn("Dismiss", "btn sm");
  statusDismiss.hidden = true;
  statusActions.append(statusRetry, statusCancel, statusDismiss);
  statusStrip.append(statusText, statusActions);

  // Shown instead of a usable composer when the page cannot take a message.
  const assistantNotice = el("div", undefined, "chat-status");
  assistantNotice.hidden = true;
  assistantNotice.setAttribute("role", "status");
  assistantNotice.setAttribute("data-assistant-unavailable", "true");
  const assistantNoticeText = el("span");
  assistantNotice.append(assistantNoticeText);
  const pageSendNotice = el("div", undefined, "chat-status");
  pageSendNotice.hidden = true;
  pageSendNotice.setAttribute("role", "status");
  pageSendNotice.setAttribute("data-chat-page-access", "true");
  const pageSendNoticeText = el("span");
  const pageSendNoticeLink = el("a", "", "btn sm primary");
  pageSendNoticeLink.hidden = true;
  pageSendNoticeLink.target = "_top";
  pageSendNoticeLink.rel = "noopener";
  pageSendNotice.append(pageSendNoticeText, pageSendNoticeLink);
  const providerNotice = el("div", undefined, "chat-status");
  providerNotice.hidden = true;
  providerNotice.setAttribute("role", "status");
  providerNotice.setAttribute("data-chat-provider-notice", "true");
  const providerNoticeText = el("span");
  const providerNoticeLink = el("a", "", "btn sm primary");
  providerNoticeLink.hidden = true;
  providerNoticeLink.target = "_top";
  providerNoticeLink.rel = "noopener";
  const providerNoticeBtn = btn("", "btn sm primary");
  providerNoticeBtn.hidden = true;
  providerNoticeBtn.addEventListener("click", () => {
    const notice = chatSnap()?.composerNotice;
    if (notice?.actionKind === "connect-agent") {
      const connect = chatView(api.chat)?.options.connectAgent;
      if (typeof connect === "function") void Promise.resolve(connect()).catch(() => {});
      else callbacks.onOpenAgentsModal();
    }
  });
  providerNotice.append(providerNoticeText, providerNoticeLink, providerNoticeBtn);

  // Composer (unified, context-adaptive single-action bar — zero dead buttons)
  const composer = el("div", undefined, "chat-composer");
  const roomBar = el("div", undefined, "room-thread-bar");
  const backToRoom = btn("← Room", "room-text-button");
  const threadLabel = el("strong");
  const pingButton = btn("", "room-text-button room-agent");
  pingButton.setAttribute("aria-live", "polite");
  roomBar.append(backToRoom, threadLabel, pingButton);
  const roomTools = el("div", undefined, "room-tools");
  roomTools.hidden = true;
  const cloudBtn = btn("@cloud", "room-text-button room-agent");
  const localBtn = btn("@local", "room-text-button room-agent");
  const connectAgentBtn = btn("", "room-text-button room-connect");
  connectAgentBtn.append(iconEl("agents"), el("span", "Connect your agent"));
  // People can hush every agent in this room at once (agents stop answering chat until unhushed)
  const hushBtn = btn("", "room-text-button room-hush");
  hushBtn.dataset.chatAction = "hush";
  roomTools.append(cloudBtn, localBtn, connectAgentBtn, hushBtn);
  const hushBanner = el("div", undefined, "chat-status room-hushed");
  hushBanner.setAttribute("role", "status");
  hushBanner.hidden = true;
  const routeNotice = el("p", undefined, "room-route-notice");
  // Who sees a message and when it reaches an agent, stated before sending
  const audienceLine = el("p", undefined, "chat-audience");
  audienceLine.setAttribute("aria-live", "polite");
  const audienceText = el("span");
  const audienceAction = btn("", "room-text-button");
  audienceAction.hidden = true;
  audienceLine.append(audienceText, audienceAction);
  let audienceActionRun: (() => Promise<void> | void) | null = null;
  routeNotice.hidden = true;
  routeNotice.setAttribute("role", "status");
  const replyTray = el("div", undefined, "room-reply-tray");
  replyTray.hidden = true;
  const replyLabel = el("strong");
  const replyExcerpt = el("span");
  const replyCopy = el("div");
  replyCopy.append(replyLabel, replyExcerpt);
  const cancelReply = btn("", "room-text-button");
  cancelReply.setAttribute("aria-label", "Cancel reply");
  cancelReply.append(iconEl("close"));
  replyTray.append(replyCopy, cancelReply);
  // What the next message is about (a dashboard card, a selection): set by the page, sent once
  const contextTray = el("div", undefined, "room-reply-tray chat-context");
  contextTray.hidden = true;
  const contextLabel = el("strong");
  const clearContext = btn("", "room-text-button");
  clearContext.setAttribute("aria-label", "Remove context");
  clearContext.append(iconEl("close"));
  contextTray.append(contextLabel, clearContext);
  clearContext.addEventListener("click", () => { api.chat?.configure({ context: null }); textarea.focus(); });
  const roomActionNotice = el("div", undefined, "room-action-notice");
  roomActionNotice.hidden = true;
  roomActionNotice.setAttribute("role", "status");
  const mentionMenu = el("div", undefined, "mention-menu");
  mentionMenu.id = `chat-mentions-${++chatModalSequence}`;
  mentionMenu.setAttribute("role", "listbox");
  mentionMenu.setAttribute("aria-label", "Mention an agent or person");
  mentionMenu.hidden = true;

  const pendingAttTray = el("div", undefined, "pending-attachments");
  pendingAttTray.hidden = true;

  const imageInput = el("input");
  imageInput.type = "file";
  imageInput.accept = "image/png,image/jpeg,image/webp,image/gif,image/avif";
  imageInput.multiple = true;
  imageInput.hidden = true;

  const composerRow = el("div", undefined, "composer-row");
  const attachBtn = btn("", "attach-btn");
  attachBtn.setAttribute("aria-label", "Attach image");
  attachBtn.title = "Attach image (or paste/drop)";
  attachBtn.append(iconEl("image"));

  const textarea = el("textarea", undefined, "composer-input");
  textarea.rows = 1; textarea.maxLength = 8000; textarea.value = "";
  textarea.placeholder = "Message or tap mic…";
  textarea.setAttribute("aria-label", "Message");
  textarea.setAttribute("aria-controls", mentionMenu.id);
  textarea.setAttribute("aria-autocomplete", "list");
  try {
    const saved = sessionStorage.getItem(draftKey);
    if (saved) textarea.value = saved;
  } catch { /* ignore */ }

  const micBtn = btn("", "mic-btn primary-mic");
  micBtn.setAttribute("aria-label", "Tap or hold to speak");
  micBtn.title = "Tap to speak · Hold to talk";
  micBtn.append(iconEl("mic"));

  const sendBtn = btn("", "send-btn");
  sendBtn.setAttribute("aria-label", "Send message");
  sendBtn.title = "Send message";
  sendBtn.append(iconEl("send"));
  sendBtn.hidden = true;
  composerRow.append(imageInput, attachBtn, textarea, micBtn, sendBtn);

  // Live voice capture bar (replaces composerRow while recording/transcribing)
  const voiceBar = el("div", undefined, "voice-bar");
  voiceBar.hidden = true;
  const voiceCancelBtn = btn("", "voice-cancel-btn");
  voiceCancelBtn.setAttribute("aria-label", "Cancel voice input");
  voiceCancelBtn.title = "Cancel";
  voiceCancelBtn.append(iconEl("close"));

  const voiceWaveWrap = el("div", undefined, "voice-wave-wrap");
  const voiceDot = el("span", undefined, "rec-pulse");
  const voiceMeter = el("span", undefined, "voice-meter");
  voiceMeter.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 5; i++) voiceMeter.append(el("i"));
  const voiceBarLabel = el("span", "Listening…", "voice-bar-label");
  voiceWaveWrap.append(voiceDot, voiceMeter, voiceBarLabel);

  const voiceUpgradeBtn = btn("+ Talk back & wake", "voice-upgrade-btn");
  voiceUpgradeBtn.setAttribute("aria-pressed", "false");
  voiceUpgradeBtn.title = "Switch to spoken replies and on-device wake word in the same go";

  const voiceFinishBtn = btn("", "voice-finish-btn");
  voiceFinishBtn.setAttribute("aria-label", "Stop and send voice message");
  voiceFinishBtn.append(iconEl("send"), el("span", "Send"));
  voiceBar.append(voiceCancelBtn, voiceWaveWrap, voiceUpgradeBtn, voiceFinishBtn);

  composer.append(hushBanner, mentionMenu, replyTray, contextTray, pendingAttTray, composerRow, voiceBar, roomTools, routeNotice, audienceLine);

  body.append(voiceOutBar, rosterPanel, configPanel, roomBar, feed, roomNav, roomAnnounce, activityDetails, statusStrip,
    roomActionNotice, assistantNotice, pageSendNotice, providerNotice, composer);

  // ── Voice Engine (Strictly Lazy!) ─────────────────────────────────────
  const clearHandsFree = () => {
    if (handsFreeTimer !== null) { clearTimeout(handsFreeTimer); handsFreeTimer = null; }
  };
  const clearWakeRearm = () => {
    if (wakeRearmTimer !== null) { clearTimeout(wakeRearmTimer); wakeRearmTimer = null; }
  };
  const armModelWakeSoon = (delayMs: number) => {
    clearWakeRearm();
    if (disposed || !keepWakeAfterSpeech) return;
    wakeRearmTimer = setTimeout(() => {
      wakeRearmTimer = null;
      if (disposed || !keepWakeAfterSpeech || speaking || captureState === "recording" || captureState === "working") return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      const active = !["off", "paused", "error"].includes(wakeState);
      if (active) return;
      void ensureVoice().then(v => {
        if (disposed || !keepWakeAfterSpeech || speaking || captureState === "recording" || captureState === "working") return;
        v.language(speechLang);
        return startWakeVoice(v, wakeMode);
      }).catch(err => {
        if (!disposed) {
          voiceError = err instanceof Error ? err.message : "Could not start wake word.";
          renderControls();
          emitDockState();
        }
      });
    }, delayMs);
  };

  const primeBrowserSpeech = () => {
    try {
      if (typeof window === "undefined" || !window.speechSynthesis || typeof SpeechSynthesisUtterance === "undefined") return;
      window.speechSynthesis.resume?.();
      // Unlock speechSynthesis synchronously within the user gesture (Safari/iOS/Chrome)
      const primer = new SpeechSynthesisUtterance("");
      primer.volume = 0;
      window.speechSynthesis.speak(primer);
    } catch { /* ignore */ }
  };

  const speakNow = (text: string) => {
    primeBrowserSpeech();
    chatStreams.speakNow(text);
  };

  const restoreDraftWithoutOverwrite = (text: string) => {
    const piece = text.trim();
    if (!piece) return;
    const current = (textarea.value ?? "").trim();
    if (!current) textarea.value = piece;
    else if (!current.includes(piece)) textarea.value = `${current}\n${piece}`;
    autoResize();
    try { sessionStorage.setItem(draftKey, textarea.value); } catch { /* ignore */ }
  };

  const formatSendError = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err ?? "");
    const code = (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string")
      ? (err as { code: string }).code : "";
    if ((code === "EPOCH_KEY_REQUIRED" || /^EPOCH_KEY_REQUIRED(?:\b|$)/.test(raw))) {
      // The key can rotate between checking readiness and submitting. Keep the
      // technical cause in local diagnostics rather than the primary message.
      api.errors?.report?.(new Error("EPOCH_KEY_REQUIRED"), "Built-in Assistant send");
      return "Could not send while this browser waits for the page key. Keep a device or agent that holds the key online. Your draft stays here.";
    }
    if (/ENDPOINT_CLOSED/i.test(raw) || /ENDPOINT_CLOSED/i.test(code)) {
      return "Page session endpoint closed before delivery could be confirmed. Your message is preserved in the box below — wait for reconnection or reload before retrying.";
    }
    return raw ? `${raw} Your message is preserved in the box below.` : "Could not confirm message delivery. Your message is preserved in the box below.";
  };

  const ensureVoice = async (): Promise<VoiceAdapter> => {
    if (voice) return voice;
    if (!voiceModulePromise) {
      const loader = api.loadVoice() as unknown as Promise<VoiceModule>;
      voiceModulePromise = loader.catch(err => {
        if (voiceModulePromise === loader) voiceModulePromise = null;
        throw err;
      });
    }
    const mod = await voiceModulePromise;
    if (disposed) throw new Error("Disposed");
    if (!voice) {
      const pageCfg = view?.options?.voice;
      const agentTerms = rosterSnap().agents.map(a => `@${a.handle}`);
      const mergedVoiceConfig: PageVoiceConfig = {
        ...pageCfg,
        asr: asrEngine === "whistle" ? "whistle" : (pageCfg?.asr ?? "auto"),
        context: {
          title: pageCfg?.context?.title || (typeof document !== "undefined" ? document.title : "") || chatSnap()?.title || undefined,
          description: pageCfg?.context?.description,
          caption: pageCfg?.context?.caption,
          terms: [...(pageCfg?.context?.terms ?? []), ...agentTerms],
          score: pageCfg?.context?.score,
        },
      };
      voice = mod.createVoice(api, {
        consentMode: "auto",
        autoOutput: autoSpeak ? voiceOutputEngine : false,
        bargeIn: bargeInEnabled ? "auto" : "off",
        voiceConfig: mergedVoiceConfig,
        onInterrupt(ev) {
          if (disposed) return;
          clearHandsFree();
          chatStreams.interruptAll(ev.reason);
          renderControls();
          emitDockState();
        },
        transcript(text) {
          const permittedAtFinish = finishCanSend;
          finishCanSend = null;
          const trimmed = text.trim();
          if (disposed || !trimmed) return;
          holdRecordingActive = false;
          voiceError = "";
          errorKind = "voice";
          const needsRouteReview = roomAgentTarget(trimmed);
          if (!needsRouteReview && permittedAtFinish !== false && canAutoSendVoice() && !sending) {
            void sendMessage(trimmed, "voice");
          } else {
            restoreDraftWithoutOverwrite(trimmed);
            if (sending) voiceError = "Voice transcript kept in the box while the previous message finishes.";
            if (!isOpen) callbacks.onRequestOpen();
            renderControls();
            textarea.focus();
          }
          emitDockState();
        },
        level(lvl) {
          if (disposed) return;
          audioLevel = lvl;
          micBtn.style.setProperty?.("--level", lvl.toFixed(3));
          voiceBar.style.setProperty?.("--level", lvl.toFixed(3));
          emitDockState();
        },
        status(st) {
          if (disposed) return;
          if (st.kind === "capture") {
            captureState = (st.state === "recording" || st.state === "working" || st.state === "error") ? st.state : "idle";
            if (captureState !== "recording") holdRecordingActive = false;
            voiceDetail = st.message || (st.state === "recording" ? "Listening…" : "");
            if (st.state === "error") {
              finishCanSend = null;
              voiceError = st.message || "Voice input failed. You can type instead.";
              pendingWakeArm = false;
            } else if (captureState === "idle" && pendingWakeArm) {
              pendingWakeArm = false;
              armModelWakeSoon(350);
            }
          } else if (st.kind === "wake") {
            wakeState = st.state;
            if (st.state === "error") {
              voiceError = st.message || "Wake word could not start.";
              keepWakeAfterSpeech = false;
              pendingWakeArm = false;
            } else if (st.state === "off") {
              keepWakeAfterSpeech = false;
              pendingWakeArm = false;
            }
          } else if (st.kind === "output") {
            const wasSpeaking = speaking;
            speaking = Boolean(st.speaking);
            outputDucked = Boolean(st.ducked);
            if (st.state === "loading" || st.state === "ready" || st.state === "error" || st.state === "speaking" || st.state === "idle") {
              outputState = st.state;
            }
            if (typeof st.message === "string" && st.message) outputDetail = st.message;
            if (speaking) { clearHandsFree(); clearWakeRearm(); }
            if (wasSpeaking && !speaking && st.completed === true) {
              if (chatStreams.onSpeechCompleted()) { /* next queued reply started */ }
              else if (keepWakeAfterSpeech && document.visibilityState === "visible") {
                armModelWakeSoon(450);
              } else if (handsFreeLoop && isOpen && document.visibilityState === "visible") {
                clearHandsFree();
                handsFreeTimer = setTimeout(() => {
                  handsFreeTimer = null;
                  if (!disposed && handsFreeLoop && isOpen && voice && !voice.listening && document.visibilityState === "visible") {
                    void startVoiceCapture(voice);
                  }
                  renderControls();
                }, 550);
              }
            }
          }
          renderControls();
          emitDockState();
        },
      });
      voice.language(speechLang);
    }
    return voice;
  };

  /** Stop every reply being written or spoken here, and tell the agents writing them. */
  const interruptReplies = (reason: "user_speech" | "wake" | "user_stop") => {
    chatStreams.interruptAll(reason);
    voice?.interruptOutput(reason);
  };

  const startHoldVoice = () => {
    if (disposed) return;
    if (chatSnap()?.composerNotice?.disableComposer) {
      if (!isOpen) callbacks.onRequestOpen();
      renderControls();
      return;
    }
    if (assistantBlocked()) { voiceError = assistantSummary(); renderControls(); emitDockState(); return; }
    clearHandsFree();
    voiceError = "";
    errorKind = "voice";
    holdRecordingActive = true;
    captureState = "working";
    voiceDetail = "Preparing microphone…";
    renderControls();
    emitDockState();
    void ensureVoice().then(v => {
      if (disposed || !holdRecordingActive) return;
      if (v.speaking || chatStreams.hasActiveStreams) {
        interruptReplies("user_speech");
      }
      return startVoiceCapture(v);
    }).catch(err => {
      holdRecordingActive = false;
      captureState = "error";
      voiceError = err instanceof Error ? err.message : "Could not start voice input.";
      renderControls();
      emitDockState();
    });
  };

  const finishHoldVoice = () => {
    if (!holdRecordingActive && captureState !== "recording") return;
    holdRecordingActive = false;
    // Never wipe out a visible voice recognition error when the user releases the button.
    if (captureState === "error") {
      emitDockState();
      return;
    }
    if (captureState === "recording") finishVoiceCapture();
    else voice?.cancelCapture();
    emitDockState();
  };

  const cancelHoldVoice = () => {
    holdRecordingActive = false;
    pendingWakeArm = false;
    clearHandsFree();
    clearWakeRearm();
    const wakeActive = !["off", "paused", "error"].includes(wakeState);
    if (wakeActive) {
      keepWakeAfterSpeech = false;
      voice?.stopWake();
      wakeState = "off";
    }
    finishCanSend = null;
    voice?.cancelCapture();
    captureState = "idle";
    voiceDetail = "";
    renderControls();
    emitDockState();
  };

  const dismissVoiceError = () => {
    voiceError = "";
    errorKind = "voice";
    if (captureState === "error") captureState = "idle";
    if (outputState === "error") { outputState = "idle"; outputDetail = ""; }
    renderControls();
    emitDockState();
  };

  const upgradeToTalkBackAndWake = () => {
    if (disposed) return;
    const wakeActive = !["off", "paused", "error"].includes(wakeState);
    const alreadyUpgraded = autoSpeak && (keepWakeAfterSpeech || pendingWakeArm || wakeActive);
    if (alreadyUpgraded) {
      pendingWakeArm = false;
      keepWakeAfterSpeech = false;
      clearWakeRearm();
      if (wakeActive) {
        voice?.stopWake();
        wakeState = "off";
      }
      renderControls();
      emitDockState();
      return;
    }
    // Synchronously unlock browser speech inside the user gesture.
    primeBrowserSpeech();
    for (const m of effectiveMessages()) {
      if (m.role === "agent") spokenIds.add(m.id);
    }
    autoSpeak = true;
    const preferredWakeMode: WakeMode = wakePresetSelect.value !== CUSTOM_WAKE_VALUE ? "wakeword" : "model";
    wakeMode = preferredWakeMode;
    wakeModeSelect.value = preferredWakeMode;
    keepWakeAfterSpeech = true;
    voiceError = "";
    errorKind = "voice";
    saveVoicePrefs();

    const currentlyCapturing = captureState === "recording" || captureState === "working";
    if (currentlyCapturing) {
      // Keep the active single-talk recording uninterrupted; enable spoken replies now and arm model wake word as soon as capture finishes.
      pendingWakeArm = true;
      renderControls();
      emitDockState();
      void ensureVoice().then(async v => {
        if (disposed || !autoSpeak) return;
        const ok = await v.enableOutput(voiceOutputEngine);
        if (!ok && !disposed) {
          voiceError = "Spoken replies were not enabled.";
          renderControls();
          emitDockState();
        }
      }).catch(err => {
        if (!disposed) {
          voiceError = err instanceof Error ? err.message : "Could not enable spoken replies.";
          renderControls();
          emitDockState();
        }
      });
    } else {
      pendingWakeArm = false;
      renderControls();
      emitDockState();
      void ensureVoice().then(async v => {
        if (disposed) return;
        const ok = await v.enableOutput(voiceOutputEngine);
        if (!ok && !disposed) {
          voiceError = "Spoken replies were not enabled.";
          renderControls();
          emitDockState();
          return;
        }
        if (disposed || !keepWakeAfterSpeech) return;
        v.language(speechLang);
        await startWakeVoice(v, wakeMode);
      }).catch(err => {
        if (!disposed) {
          keepWakeAfterSpeech = false;
          voiceError = err instanceof Error ? err.message : "Could not switch to talk-back and wake word mode.";
          renderControls();
          emitDockState();
        }
      });
    }
  };

  const toggleDockVoice = () => {
    if (disposed) return;
    if (assistantBlocked() && captureState !== "recording" && captureState !== "working") { voiceError = assistantSummary(); renderControls(); emitDockState(); return; }
    clearHandsFree();
    voiceError = "";
    errorKind = "voice";
    if (voice?.speaking || chatStreams.hasActiveStreams) {
      interruptReplies("user_speech");
    }
    if (captureState === "recording") {
      holdRecordingActive = false;
      finishVoiceCapture();
      emitDockState();
      return;
    }
    if (captureState === "working") {
      cancelHoldVoice();
      return;
    }
    holdRecordingActive = false;
    captureState = "working";
    voiceDetail = "Preparing microphone…";
    renderControls();
    emitDockState();
    void ensureVoice().then(v => {
      if (disposed || captureState !== "working") return;
      if (v.speaking) v.stop();
      return startVoiceCapture(v);
    }).catch(err => {
      captureState = "error";
      voiceError = err instanceof Error ? err.message : "Could not start voice input.";
      renderControls();
      emitDockState();
    });
  };

  // ── Auto Chronolog Session Bridge (zero-config when application installed) ──
  const parseAddressing = (text: string) => {
    const roster = rosterSnap();
    const byHandle = new Map(roster.agents.map(a => [a.handle.toLowerCase(), a]));
    const to: string[] = [];
    let broadcast = false;
    const addAgentKey = (rawKey: string | undefined) => {
      const normalized = normalizeKeyHex(rawKey);
      if (normalized && !to.includes(normalized)) to.push(normalized);
    };
    for (const m of text.matchAll(/(?:^|[\s([{"'])@([a-z][a-z0-9_-]{1,31})\b/gi)) {
      const h = (m[1] ?? "").toLowerCase();
      if (h === "all" || h === "everyone") { broadcast = true; break; }
      const hit = byHandle.get(h);
      if (hit) addAgentKey(hit.public_key);
    }
    if (broadcast) return ["*"];
    if (to.length > 0) return to;
    const tgt = currentTarget();
    if (tgt === "*") return ["*"];
    if (tgt) {
      const tgtHex = normalizeKeyHex(tgt);
      const chosen = roster.agents.find(a => a.id === tgt || a.public_key === tgt || (tgtHex && normalizeKeyHex(a.public_key) === tgtHex));
      if (chosen && chosen.id !== roster.primary_agent_id && !chosen.is_primary) {
        addAgentKey(chosen.public_key);
        return to;
      }
    }
    return [];
  };

  const refreshSessionFeed = async () => {
    if (disposed || !api.application?.available) return;
    if (feedWatch) { await feedWatch.refresh(); return; }
    const snapshot = await feedFor().read().catch(() => null);
    if (snapshot) await renderSessionFeed(snapshot);
  };

  // Unified live stream + streaming-speech + bilateral-interruption controller
  const streamNodes = new Map<string, { row: HTMLElement; bubble: HTMLElement; roleChip: HTMLElement; meta: HTMLElement; stopBtn: HTMLButtonElement; text: string; status: string }>();
  const openStreamingSpeech = async () => {
    if (disposed || !autoSpeak) return null;
    try {
      const v = await ensureVoice();
      if (disposed || !autoSpeak) return null;
      const ok = v.muted ? await v.enableOutput(voiceOutputEngine) : true;
      if (!ok || disposed || !autoSpeak) return null;
      return v.beginSpeechStream();
    } catch {
      return null;
    }
  };
  const chatStreams = new ChatStreamController({
    getRoom: () => chatRoom(),
    isOwnMessage(author) {
      const member = admissionMember(api.transport, author);
      const own = normalizeKeyHex(api.application?.backend?.identity?.publicKey);
      return (own !== null && normalizeKeyHex(author) === own) || member?.self === true
        || (!!member?.accountId && currentPeople().some(person => person.id === member.accountId && person.is_self === true));
    },
    isAutoSpeak: () => autoSpeak,
    isSpeaking: () => speaking,
    openSpeechStream: () => openStreamingSpeech(),
    speakText: async (text, opts) => {
      if (disposed) return false;
      if (opts?.immediate) {
        voice?.stop();
        speaking = false;
      } else if (!autoSpeak) {
        return false;
      }
      try {
        const v = await ensureVoice();
        if (disposed || (!opts?.immediate && !autoSpeak)) return false;
        const ok = v.muted ? await v.enableOutput(voiceOutputEngine) : true;
        if (!ok || disposed || (!opts?.immediate && !autoSpeak)) return false;
        v.speak(text);
        return true;
      } catch (err) {
        if (!disposed) {
          voiceError = err instanceof Error ? err.message : "Could not play spoken reply.";
          renderControls();
        }
        return false;
      }
    },
    sendInterruptSignal: payload => {
      if (!api.application?.available) return;
      void feedFor().interruptStream(payload);
    },
    onChange(next) {
      view?.setStreams(next);
      syncStreamNodes();
      renderControls();
    },
  });

  const renderSessionFeed = async (declaredFeed: ChatFeedSnapshot) => {
    if (disposed || !api.application?.available) return;
    try {
      const backend = api.application.backend;
      const roster = rosterSnap();
      const byKey = new Map<string, (typeof roster.agents)[number]>();
      for (const a of roster.agents) {
        byKey.set(a.public_key, a);
        const hexKey = normalizeKeyHex(a.public_key);
        if (hexKey) byKey.set(hexKey, a);
      }
      const selfPublicKey = normalizeKeyHex(backend.identity?.publicKey);
      const msgs: RuntimeChatMessage[] = [];
      const acts: RuntimeChatActivity[] = [];

      const formatToHandles = (toList: readonly string[]) => toList.map(t => {
        if (t === "*") return "*";
        const hexT = normalizeKeyHex(t) ?? t;
        return byKey.get(hexT)?.handle ?? byKey.get(t)?.handle ?? t.slice(0, 8);
      });

      const parseAttachments = (rawList: unknown, rawData: unknown): RuntimeChatAttachment[] | undefined => {
        if (!Array.isArray(rawList) || rawList.length === 0) return undefined;
        let refsById: Record<string, unknown> = {};
        if (typeof rawData === "string" && rawData.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(rawData) as { attachmentRefs?: Record<string, unknown> };
            if (parsed && typeof parsed.attachmentRefs === "object" && parsed.attachmentRefs) {
              refsById = parsed.attachmentRefs;
            }
          } catch { /* ignore non-JSON data */ }
        }
        const out: RuntimeChatAttachment[] = [];
        for (const raw of rawList) {
          if (!raw || typeof raw !== "object") continue;
          const a = raw as Record<string, unknown>;
          if (typeof a.contentId !== "string" || !a.contentId) continue;
          const ref = refsById[a.contentId];
          out.push({
            contentId: a.contentId,
            name: typeof a.name === "string" && a.name ? a.name : "image",
            mime: typeof a.mime === "string" && a.mime ? a.mime : "application/octet-stream",
            ...(typeof a.size === "number" ? { size: a.size } : {}),
            ...(ref !== undefined ? { ref } : {}),
          });
        }
        return out.length ? out : undefined;
      };

      {
        const allItems = [...declaredFeed.messages, ...declaredFeed.activity];
        const answeredKeys = new Set<string>();
        for (const item of allItems) {
          if (item.inReplyTo?.author && item.inReplyTo?.operationId && item.author !== item.inReplyTo.author) {
            answeredKeys.add(`${item.inReplyTo.author}:${item.inReplyTo.operationId}`);
          }
        }
        for (const item of declaredFeed.activity) {
          const authorHex = normalizeKeyHex(item.author) ?? item.author;
          const agent = byKey.get(authorHex) ?? byKey.get(item.author);
          const id = item.operationId || `${item.author}:${item.eventId ?? ""}`;
          acts.push({
            id,
            senderHandle: agent?.handle ?? item.author.slice(0, 8),
            toHandles: formatToHandles(Array.isArray(item.to) ? item.to : []),
            text: String(item.text ?? ""),
            at: typeof item.atMs === "number" ? item.atMs : undefined,
          });
        }
        // A person is named by the page's signed admission (its account's handle), never by what a message claims.
        // For unadmitted/public-room agents (e.g. connected to a transitory VM via URL), prefer their signed
        // presence agent card / label, or a non-colliding valid `fromHandle` over an opaque `anon-xxxx`.
        const people = currentPeople();
        const reservedHandles = new Set<string>([
          ...people.map(p => String(p.handle ?? "").toLowerCase()).filter(Boolean),
          ...roster.agents.map(a => String(a.handle ?? "").toLowerCase()).filter(Boolean),
        ]);
        const presenceAgentByKey = new Map<string, { handle: string; label?: string }>();
        // What other devices signed about themselves: every member is checked before use
        type Entry = { device?: string; state?: { agent?: { handle?: unknown }; who?: { kind?: unknown; label?: unknown } } };
        const backendPresence = (backend as { presence?: { entries?: () => readonly Entry[]; list?: () => readonly Entry[] } } | undefined)?.presence;
        const rawPresenceEntries: readonly Entry[] = typeof backendPresence?.entries === "function"
          ? backendPresence.entries()
          : typeof backendPresence?.list === "function"
            ? backendPresence.list()
            : [];
        for (const entry of rawPresenceEntries) {
          const key = normalizeKeyHex(entry?.device);
          const st = entry?.state;
          if (!key || !st || typeof st !== "object") continue;
          const cardHandle = typeof st.agent?.handle === "string" && /^[a-z][a-z0-9_-]{1,31}$/u.test(st.agent.handle)
            ? st.agent.handle
            : "";
          const whoSlug = st.who?.kind === "agent" && typeof st.who?.label === "string"
            ? st.who.label.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 32)
            : "";
          const chosen = cardHandle || (/^[a-z][a-z0-9_-]{1,31}$/u.test(whoSlug) ? whoSlug : "");
          if (chosen && !reservedHandles.has(chosen)) {
            presenceAgentByKey.set(key, { handle: chosen, ...(typeof st.who?.label === "string" ? { label: st.who.label } : {}) });
          }
        }
        const personOf = (author: string, claimedHandle?: unknown): { handle: string; role: "owner" | "guest"; self: boolean } => {
          const authorHex = normalizeKeyHex(author) ?? author;
          const member = admissionMember(api.transport, author);
          const person = member?.accountId ? people.find(p => p.id === member.accountId) : undefined;
          const self = (selfPublicKey !== null && authorHex === selfPublicKey) || member?.self === true || person?.is_self === true;
          const role: "owner" | "guest" = person?.role === "owner" ? "owner" : "guest";
          if (self) return { handle: currentUserHandle(), role, self: true };
          if (person?.handle) return { handle: person.handle, role, self: false };
          const cleanClaim = typeof claimedHandle === "string" ? claimedHandle.trim().toLowerCase() : "";
          if (!member && /^[a-z][a-z0-9_-]{1,31}$/u.test(cleanClaim) && !reservedHandles.has(cleanClaim)) {
            return { handle: cleanClaim, role: "guest", self: false };
          }
          const memberDisplay = cleanAuthorLabel((member as { displayName?: unknown } | null)?.displayName);
          const fallback = resolveAuthorLabel(authorHex, false) ?? memberDisplay ?? `anon-${authorHex.slice(0, 4)}`;
          return { handle: fallback, role, self: false };
        };
        const room = chatRoom();
        hushed = Boolean(declaredFeed.controls?.[room]?.hushed ?? declaredFeed.controls?.["*"]?.hushed);
        const viewerIsAgent = selfPublicKey !== null && byKey.has(selfPublicKey);
        const inRoom = declaredFeed.messages.filter(item => (item.room ?? "main") === room);
        for (const item of inRoom) {
          const authorHex = normalizeKeyHex(item.author) ?? item.author;
          const agent = byKey.get(authorHex) ?? byKey.get(item.author);
          const guestAgent = !agent ? presenceAgentByKey.get(authorHex) : undefined;
          const toHandles = formatToHandles(Array.isArray(item.to) ? item.to : []);
          const id = item.operationId || `${item.author}:${item.eventId ?? ""}`;
          const person = (agent || guestAgent) ? null : personOf(item.author, (item as { fromHandle?: unknown }).fromHandle);
          const isOwn = optimistic.has(id) || ownOperationIds.has(id) || Boolean(person?.self);
          // A relayed answer is the agent's words posted by a person: shown as the agent's, labeled with who posted it
          const isAgent = Boolean(agent) || Boolean(guestAgent) || Boolean(item.relay);
          const isSelf = !agent && !guestAgent && isOwn && !item.relay;
          const refKey = `${item.author}:${item.operationId}`;
          const rStates = (declaredFeed.receipts[refKey] ?? [])
            .filter(r => !r.author || r.author !== item.author)
            .map(r => String(r.state ?? "seen"));
          const status = (answeredKeys.has(refKey) || rStates.includes("done")) ? "answered"
            : rStates.includes("thinking") ? "thinking"
              : rStates.includes("seen") ? "seen"
                : "delivered";
          const wasSeen = seenSessionIds.has(id);
          if (!wasSeen) seenSessionIds.add(id);
          const itemAttachments = parseAttachments((item as { attachments?: unknown }).attachments, (item as { data?: unknown }).data);
          const handleOfKey = (key: string) => {
            const hex = normalizeKeyHex(key) ?? key;
            return byKey.get(hex)?.handle ?? presenceAgentByKey.get(hex)?.handle ?? personOf(key).handle;
          };
          const builtMsg: RuntimeChatMessage = {
            id,
            ref: { author: item.author, operationId: item.operationId },
            room,
            role: isAgent ? "agent" : "user",
            text: String(item.text ?? ""),
            at: typeof item.atMs === "number" ? item.atMs : undefined,
            status: isSelf ? status : undefined,
            senderId: item.author,
            senderHandle: item.relay ? item.relay.handle : agent ? agent.handle : guestAgent ? guestAgent.handle : person!.handle,
            senderRole: isAgent ? "agent" : person!.role,
            isSelf,
            isPrimary: agent ? (agent.id === roster.primary_agent_id || agent.is_primary) : undefined,
            toHandles: toHandles.length ? toHandles : undefined,
            ...(item.inReplyTo?.operationId ? { replyTo: item.inReplyTo.operationId } : {}),
            ...(item.reactions?.length ? { reactions: item.reactions.map(r => ({ emoji: r.emoji, count: r.count, isSelf: selfPublicKey !== null && r.authors.some(a => (normalizeKeyHex(a) ?? a) === selfPublicKey) })) } : {}),
            ...(item.relay ? { relay: { handle: item.relay.handle, label: item.relay.label, by: person!.handle } } : {}),
            ...(item.file ? { file: item.file } : {}),
            ...(item.ask ? { ask: {
              kind: item.ask.kind,
              ...(item.ask.id ? { id: item.ask.id } : {}),
              title: item.ask.title ?? String(item.text ?? "").split("\n")[0]!.slice(0, 300),
              options: item.ask.options,
              forMe: !viewerIsAgent,
              ...(item.decision ? { decision: { decision: item.decision.decision, ...(item.decision.note ? { note: item.decision.note } : {}), by: handleOfKey(item.decision.author), ...(typeof item.decision.atMs === "number" ? { at: item.decision.atMs } : {}) } } : {}),
            } } : {}),
            ...(itemAttachments ? { attachments: itemAttachments } : {}),
          };
          if (isAgent && !spokenIds.has(id)) {
            spokenIds.add(id);
            chatStreams.handleDurableAgentMessage(builtMsg, !wasSeen && sessionSeeded);
          }
          msgs.push(builtMsg);
          optimistic.delete(id);
        }
      }

      const wasSeeded = sessionSeeded;
      sessionSeeded = true;
      sessionMessages = msgs;
      sessionActivity = acts;
      view?.setMessages(msgs, selfNames());
      view?.setActivity(acts);
      // Reconcile a send retained from before a reload or a closed endpoint.
      const retained = feedFor().pending;
      if (retained && !sending) {
        if (msgs.some(m => m.id === retained.operationId)) {
          feedFor().discard();
        } else if (!wasSeeded) {
          const unsent = await feedFor().reconcile();
          if (unsent) {
            restoreDraftWithoutOverwrite(String(unsent.payload.text ?? ""));
            if (!voiceError) setChatError("Previous message was not confirmed before reload — kept in the box to review or retry.");
            renderControls();
          }
        }
      }
      renderMessages();
      renderActivity();
      emitDockState();
    } catch { /* ignore transient read failures */ }
  };

  const attachAutoSession = () => {
    if (disposed || sessionFeedStarted || !api.application?.available) return;
    sessionFeedStarted = true;
    offPageStatus = api.application.backend.onStatus?.(() => {
      if (disposed) return;
      renderControls();
      emitDockState();
    }) ?? (() => {});
    sessionAbort = new AbortController();
    const signal = sessionAbort.signal;
    feedWatch = feedFor().watch(snapshot => { void renderSessionFeed(snapshot); }, { signal });
    // Check before the person types, and again whenever the page changes.
    void checkAssistant();
    void (async () => {
      try {
        for await (const _change of api.application.backend.changes({ signal })) {
          if (disposed || signal.aborted) break;
          if (assistantBlocked()) await checkAssistant();
        }
      } catch { /* the session closed */ }
    })();
    feedFor().watchStreams(frame => {
      // The page's signal rules accept `agent/*` only from agent members, so every frame here
      // is an agent's. Its name comes from the roster, never from the handle it claims.
      const authorHex = normalizeKeyHex(frame.authorId) ?? frame.authorId;
      const agent = rosterSnap().agents.find(a => a.public_key === frame.authorId || normalizeKeyHex(a.public_key) === authorHex);
      chatStreams.handleSignalFrame(frame.authorId, agent?.handle ?? authorHex.slice(0, 8), frame);
    }, { signal });
  };

  // ── Staged Image Attachments & Lazy P2P Loader ────────────────────────
  const renderPendingAttachments = () => {
    if (disposed) return;
    clearChildren(pendingAttTray);
    pendingAttTray.hidden = pendingImages.length === 0;
    for (const item of pendingImages) {
      const wrap = el("div", undefined, "pending-thumb");
      const img = el("img");
      img.src = item.previewUrl;
      img.alt = item.name;
      const rm = btn("×", "pending-thumb-rm");
      rm.setAttribute("aria-label", `Remove ${item.name}`);
      rm.title = `Remove ${item.name}`;
      rm.addEventListener("click", () => removePendingImage(item.id));
      wrap.append(img, rm);
      pendingAttTray.append(wrap);
    }
  };

  const removePendingImage = (id: string) => {
    const idx = pendingImages.findIndex(item => item.id === id);
    if (idx < 0) return;
    const [removed] = pendingImages.splice(idx, 1);
    if (removed) revokeManagedUrl(removed.previewUrl);
    renderPendingAttachments();
    renderControls();
  };

  const SAFE_RASTER_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);
  const isSafeRasterImageMime = (mime: string | undefined): boolean =>
    typeof mime === "string" && SAFE_RASTER_IMAGE_MIMES.has(mime.split(";", 1)[0]!.trim().toLowerCase());
  const isSafePreviewUrl = (url: string | undefined): url is string =>
    typeof url === "string" && (/^(?:blob:|https:\/\/)/i.test(url) || /^data:image\/(?:png|jpeg|webp|gif|avif);base64,/i.test(url));

  const stageImageFiles = (list: Iterable<File> | FileList | null | undefined) => {
    if (!list || disposed || !acceptsImages()) return;
    let added = 0;
    let rejectedReason = "";
    for (const file of Array.from(list)) {
      if (!file) continue;
      const normalizedMime = (file.type || "image/png").split(";", 1)[0]!.trim().toLowerCase();
      if (!SAFE_RASTER_IMAGE_MIMES.has(normalizedMime)) {
        rejectedReason = "Only raster image files (PNG, JPEG, WebP, GIF, AVIF) can be attached to chat messages.";
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        rejectedReason = `${file.name || "Image"} is larger than 25 MB.`;
        continue;
      }
      if (pendingImages.length >= MAX_PENDING_IMAGES) {
        rejectedReason = `You can attach up to ${MAX_PENDING_IMAGES} images per message.`;
        break;
      }
      const id = typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const previewUrl = createManagedUrl(file);
      pendingImages.push({
        id,
        file,
        previewUrl,
        name: file.name || `image-${pendingImages.length + 1}.png`,
        mime: normalizedMime,
        size: file.size,
      });
      added++;
    }
    if (rejectedReason) setChatError(rejectedReason);
    else if (added > 0 && voiceError) voiceError = "";
    renderPendingAttachments();
    renderControls();
  };

  const resolveAttachmentUrl = (att: RuntimeChatAttachment): string | null => {
    if (!isSafeRasterImageMime(att.mime || "image/png")) return null;
    if (isSafePreviewUrl(att.previewUrl)) return att.previewUrl;
    const cached = imageUrlCache.get(att.contentId);
    if (cached) return cached;
    if (!api.application?.available || imageLoadsInflight.has(att.contentId)) return null;
    const safeMime = (att.mime || "image/png").split(";", 1)[0]!.trim().toLowerCase();
    const loader = (async (): Promise<string | null> => {
      try {
        const bytes = await feedFor().getAttachment(att.ref ?? att.contentId);
        if (!bytes || disposed) return null;
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const url = createManagedUrl(new Blob([copy], { type: safeMime }));
        imageUrlCache.set(att.contentId, url);
        if (!disposed) renderMessages();
        return url;
      } catch {
        return null;
      } finally {
        imageLoadsInflight.delete(att.contentId);
      }
    })();
    imageLoadsInflight.set(att.contentId, loader);
    return null;
  };

  const sendMessage = async (text: string, via: "text" | "voice") => {
    const trimmed = text.trim();
    const staged = via === "text" && acceptsImages() ? [...pendingImages] : [];
    if ((!trimmed && staged.length === 0) || disposed) return;
    if (pageSendBlock()) {
      // Check again at the actual send boundary, including Enter and voice.
      // No attachment staging, draft clearing or operation ID exists yet.
      if (via === "voice") restoreDraftWithoutOverwrite(trimmed);
      if (!isOpen) callbacks.onRequestOpen();
      renderControls();
      emitDockState();
      return;
    }
    if (chatSnap()?.composerNotice?.disableComposer) {
      if (via === "voice") restoreDraftWithoutOverwrite(trimmed);
      if (!isOpen) callbacks.onRequestOpen();
      renderControls();
      return;
    }
    if (assistantBlocked()) {
      // The composer is disabled, so this is a voice transcript: keep it, say why it was not sent.
      if (via === "voice") restoreDraftWithoutOverwrite(trimmed);
      voiceError = assistantSummary();
      if (!isOpen) callbacks.onRequestOpen();
      renderControls();
      return;
    }
    if (sending) {
      if (via === "voice") {
        restoreDraftWithoutOverwrite(trimmed);
        voiceError = "Voice transcript kept in the box while the previous message finishes.";
        if (!isOpen) callbacks.onRequestOpen();
        renderControls();
      }
      return;
    }
    closeMentionMenu();
    sending = true;
    voiceError = "";
    errorKind = "voice";
    const messageText = addressedDraft(trimmed, via === "text" ? conversation : null) || (staged.length === 1 ? "Sent an image" : `Sent ${staged.length} images`);
    const reply = via === "text" ? replyDraft ?? effectiveMessages().find(m => m.id === threadRoot) ?? null : null;
    // @cloud / @local: this browser asks the agent, then posts its answer as a relay
    let direct: ReturnType<typeof directedRequest> = null;
    try { direct = directedRequest(messageText); }
    catch (err) { sending = false; setChatError(err instanceof Error ? err.message : String(err)); restoreDraftWithoutOverwrite(trimmed); renderControls(); return; }
    const relay = direct ? chatView(api.chat)?.options.relays?.[direct.target] ?? null : null;
    if (direct && !relay) {
      sending = false;
      setChatError(direct.target === "local" ? "Choose Connect your agent to pair this tab with @local." : "@cloud is not available on this page.");
      restoreDraftWithoutOverwrite(trimmed);
      renderControls();
      return;
    }
    const to = direct ? [] : parseAddressing(messageText);
    const feed = api.application?.available ? feedFor() : null;
    const retained = feed?.pending ?? null;
    // Resubmitting the same retained text reuses its exact operation ID and payload.
    const samePending = staged.length === 0
      && retained !== null
      && retained.payload.text === messageText.slice(0, 8000)
      && JSON.stringify(retained.payload.to) === JSON.stringify(to);
    const operationId = samePending
      ? retained!.operationId
      : (typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

    if (via === "text") {
      textarea.value = "";
      if (reply) replyDraft = null;
      autoResize();
      try { sessionStorage.removeItem(draftKey); } catch { /* ignore */ }
      if (staged.length > 0) {
        pendingImages = [];
        renderPendingAttachments();
      }
    }
    renderControls();
    try {
      if (feed) {
        const uploadedAttachments: RuntimeChatAttachment[] = [];
        const attachmentRefs: Record<string, unknown> = {};
        for (const item of staged) {
          const bytes = new Uint8Array(await item.file.arrayBuffer());
          const { contentId, ref } = await feed.putAttachment(bytes, { mediaType: item.mime });
          imageUrlCache.set(contentId, item.previewUrl);
          attachmentRefs[contentId] = ref;
          uploadedAttachments.push({
            contentId,
            name: item.name,
            mime: item.mime,
            size: item.size,
            previewUrl: item.previewUrl,
            ref,
          });
        }
        ownOperationIds.add(operationId);
        const roster = rosterSnap();
        const toHandles = to.map(t => {
          if (t === "*") return "*";
          const hit = roster.agents.find(a => a.public_key === t || normalizeKeyHex(a.public_key) === t);
          return hit?.handle ?? t.slice(0, 8);
        });
        optimistic.set(operationId, {
          id: operationId,
          role: "user",
          text: messageText,
          at: Date.now(),
          status: "sending",
          senderHandle: currentUserHandle(),
          senderRole: roster.viewer?.role === "guest" ? "guest" : "owner",
          isSelf: true,
          toHandles: toHandles.length ? toHandles : undefined,
          room: chatRoom(),
          ...(reply ? { replyTo: reply.id } : {}),
          ...(uploadedAttachments.length > 0 ? { attachments: uploadedAttachments } : {}),
        });
        renderMessages();
        scrollChatToLatest();
        const room = chatRoom();
        const payload: Record<string, unknown> = samePending ? { ...retained!.payload } : {
          channel: "chat" as const,
          to,
          text: messageText.slice(0, 8000),
          ...(room !== "main" ? { room } : {}),
          ...(reply?.ref ? { inReplyTo: { author: reply.ref.author, operationId: reply.ref.operationId } } : {}),
        };
        const context = samePending ? null : chatView(api.chat)?.options.context ?? null;
        const data: Record<string, unknown> = {};
        if (uploadedAttachments.length > 0) {
          payload.attachments = uploadedAttachments.map(({ contentId, name, mime, size }) => ({
            contentId,
            name,
            mime,
            ...(typeof size === "number" ? { size } : {}),
          }));
          data.attachmentRefs = attachmentRefs;
        }
        if (context) data.context = { label: context.label, ...(context.data !== undefined ? { data: context.data } : {}) };
        const serializedData = Object.keys(data).length ? JSON.stringify(data) : "";
        if (serializedData && serializedData.length <= 16384) payload.data = serializedData;
        else if (context) throw Object.assign(new Error("The attached context is too large to send (16 KiB at most)."), { code: "CHAT_CONTEXT_TOO_LARGE" });
        const sent = await feed.send(payload, { operationId });
        // The context went with this message; the next one starts without it
        if (context && chatView(api.chat)?.options.context === context) api.chat?.configure({ context: null });
        const pending = optimistic.get(operationId);
        if (pending) {
          optimistic.set(operationId, { ...pending, status: "delivered" });
          renderMessages();
        }
        await refreshSessionFeed();
        attentionFor(messageText, reply);
        if (direct && relay) void askRelay(direct, relay, { author: normalizeKeyHex(api.application.backend.identity?.publicKey) ?? "", operationId: sent.operationId });
      } else {
        throw new Error("No app session is connected yet.");
      }
    } catch (err) {
      optimistic.delete(operationId);
      if (!disposed) {
        // feed.send already confirmed any operation that was stored despite the error.
        setChatError(formatSendError(err));
        if (trimmed) restoreDraftWithoutOverwrite(trimmed);
        if (reply && !replyDraft) replyDraft = reply;
        if (staged.length > 0) {
          pendingImages = [...staged, ...pendingImages].slice(0, MAX_PENDING_IMAGES);
          renderPendingAttachments();
        }
        if (!isOpen) callbacks.onRequestOpen();
        renderMessages();
      }
    } finally {
      sending = false;
      renderControls();
    }
  };

  // Tell the people a message addresses (a mention, a reply to them): a content-free notice the
  // host turns into Web Push and a "Needs you" entry on their Home. Best effort; never blocks a send.
  const pageApi = (path: string) => api.identity?.base ? `${api.identity.base}_tendril/${path}` : null;
  const tellAttention = (kind: "mention" | "reply" | "ask", to?: readonly string[]) => {
    const url = pageApi("attention");
    if (!url || (to && !to.length)) return;
    void fetch(url, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind, ...(to ? { to } : {}) }) }).catch(() => {});
  };
  const attentionFor = (text: string, reply: RuntimeChatMessage | null) => {
    const people = currentPeople();
    const self = people.find(p => p.is_self)?.id;
    const mentioned = new Set<string>();
    for (const m of text.matchAll(/(?:^|[\s([{"'])@([a-z][a-z0-9_-]{1,31})\b/gi)) {
      const person = people.find(p => p.handle.toLowerCase() === m[1]!.toLowerCase());
      if (person && person.id !== self) mentioned.add(person.id);
    }
    if (mentioned.size) tellAttention("mention", [...mentioned]);
    const repliedTo = reply?.ref && reply.role === "user" ? admissionMember(api.transport, reply.ref.author)?.accountId : undefined;
    if (repliedTo && repliedTo !== self && !mentioned.has(repliedTo)) tellAttention("reply", [repliedTo]);
  };
  let attentionSeen = false;
  const markAttentionSeen = () => {
    const url = pageApi("attention/seen");
    if (!url || attentionSeen || !rosterSnap().viewer) return;
    attentionSeen = true;
    void fetch(url, { method: "POST", credentials: "same-origin" }).catch(() => { attentionSeen = false; });
  };

  // Ask @cloud / @local from this browser with live streaming enabled by default, then post its answer as a relay
  const askRelay = async (direct: NonNullable<ReturnType<typeof directedRequest>>, relay: NonNullable<NonNullable<ReturnType<typeof chatView>>["options"]["relays"]>["cloud"], ref: { author: string; operationId: string }) => {
    const label = RELAY_LABELS[direct.target];
    const note = (text: string, status: RuntimeChatMessage["status"]) => {
      relayNotices.set(ref.operationId, { id: `notice:${ref.operationId}`, role: "system", status, text, replyTo: ref.operationId });
      renderMessages();
    };
    const room = chatRoom();
    const live = chatStreams.beginRelayStream({
      requestId: ref.operationId,
      senderHandle: direct.target,
      room,
      replyTo: ref.operationId,
    });
    let streamedText = "";
    // Keep what an interrupted agent had already written.
    const savePartial = async (text: string) => {
      const partial = text.trim();
      if (disposed || !partial) return;
      await feedFor().send({
        channel: "chat", to: [], text: `${partial}\n\n_(interrupted)_`,
        relay: { handle: direct.target, label },
        inReplyTo: ref,
        ...(room !== "main" ? { room } : {}),
      });
      await refreshSessionFeed();
    };
    try {
      const rawReply = await relay!.request({
        requestId: ref.operationId,
        text: direct.text,
        stream: true,
        signal: live.signal,
        onEvent(ev) {
          if (disposed || live.signal.aborted) return;
          if (ev.type === "delta" && typeof ev.text === "string" && ev.text !== streamedText + (ev.delta ?? "")) {
            // The agent started its message over, so this text replaces what was shown.
            streamedText = ev.text;
            live.setText(ev.text);
          } else if (ev.type === "delta" && ev.delta) {
            streamedText += ev.delta;
            live.pushDelta(ev.delta);
          } else if (ev.type === "thinking") {
            if (!streamedText) live.setStatus("thinking");
          } else if (ev.type === "tool" && ev.tool) {
            if (!streamedText) live.setStatus("thinking");
          } else if (ev.type === "done" && typeof ev.text === "string" && ev.text.length > streamedText.length) {
            streamedText = ev.text;
            live.setText(ev.text);
          } else if (ev.type === "interrupted") {
            live.interrupt("user_stop");
          }
        },
      });
      if (disposed) return;
      if (rawReply?.interrupted || live.signal.aborted) {
        live.interrupt("user_stop");
        await savePartial(rawReply?.answer || streamedText);
        return;
      }
      const answer = relayedAnswer(rawReply);
      live.finish(answer.answer);
      await feedFor().send({
        channel: "chat", to: [], text: answer.answer,
        relay: { handle: direct.target, label },
        inReplyTo: ref,
        ...(answer.file ? { file: { name: answer.file.name, content: answer.file.content, language: answer.file.name.split(".").pop() } } : {}),
        ...(room !== "main" ? { room } : {}),
      });
      relayNotices.delete(ref.operationId);
      await refreshSessionFeed();
    } catch (err) {
      if (live.signal.aborted) {
        // User interrupted via speech barge-in or Stop button: persist partial answer if meaningful.
        await savePartial(streamedText).catch(() => {});
        return;
      }
      live.fail();
      if (relayNotices.size > 8) relayNotices.delete(relayNotices.keys().next().value!);
      note(`${label} · ${String(err instanceof Error ? err.message : "Request interrupted.").slice(0, 180)}`, "error");
    }
  };

  // ── Mention Autocomplete (ALL agents + ALL users + @all) ──────────────
  const allMentionCandidates = (): MentionCandidate[] => {
    const out: MentionCandidate[] = [];
    const seen = new Set<string>();
    const roster = rosterSnap();
    const group = roomGroup();
    if (group?.cloud) {
      seen.add("cloud");
      out.push({ handle: "cloud", kind: "agent", badge: "Workers AI" });
    }
    if (group?.local) {
      seen.add("local");
      out.push({ handle: "local", kind: "agent", badge: "Paired agent" });
    }
    for (const a of roster.agents) {
      const h = a.handle.toLowerCase();
      if (seen.has(h)) continue;
      seen.add(h);
      out.push({
        handle: a.handle,
        kind: "agent",
        badge: a.id === roster.primary_agent_id || a.is_primary ? "Primary" : a.kind === "hosted-mcp" ? "MCP" : "Agent",
        meta: a.bio || undefined,
      });
    }
    for (const p of currentPeople()) {
      const h = p.handle.toLowerCase();
      if (seen.has(h)) continue;
      seen.add(h);
      out.push({
        handle: p.handle,
        kind: "person",
        badge: p.is_self ? "You" : p.role === "owner" ? "Owner" : "Guest",
        meta: "Person",
      });
    }
    const selfHandle = currentUserHandle();
    if (selfHandle && !seen.has(selfHandle.toLowerCase())) {
      seen.add(selfHandle.toLowerCase());
      out.push({ handle: selfHandle, kind: "person", badge: "You", meta: "Person" });
    }
    if (group) for (const msg of chatSnap()?.messages ?? []) {
      const handle = mentionName(msg.role === "user" ? messageHandle(msg) : msg.senderHandle ?? "");
      if (!handle || seen.has(handle)) continue;
      seen.add(handle);
      out.push({ handle, kind: msg.role === "agent" ? "agent" : "person" });
    }
    if (out.length > 1) {
      out.push({ handle: "all", kind: "all", badge: "Broadcast", meta: "Everyone on this page" });
    }
    return out;
  };

  const closeMentionMenu = () => {
    mentionMatches = [];
    mentionStart = -1;
    mentionMenu.hidden = true;
    textarea.removeAttribute?.("aria-activedescendant");
    textarea.setAttribute("aria-expanded", "false");
    clearChildren(mentionMenu);
  };

  const applyMention = (handle: string) => {
    if (mentionStart < 0) return;
    const caret = textarea.selectionStart ?? textarea.value.length;
    const before = textarea.value.slice(0, mentionStart);
    const after = textarea.value.slice(caret);
    const inserted = `@${handle} `;
    textarea.value = before + inserted + after;
    const nextPos = before.length + inserted.length;
    textarea.setSelectionRange?.(nextPos, nextPos);
    closeMentionMenu();
    autoResize();
    try { sessionStorage.setItem(draftKey, textarea.value); } catch { /* ignore */ }
    renderControls();
    textarea.focus();
  };

  const updateMentionMenu = () => {
    const caret = textarea.selectionStart ?? textarea.value.length;
    const before = textarea.value.slice(0, caret);
    const match = /(?:^|\s)@([\p{L}\p{M}\p{N}_-]*)$/u.exec(before);
    if (!match) { closeMentionMenu(); return; }
    const query = (match[1] ?? "").toLowerCase();
    const leading = before.slice(0, caret - (match[1]?.length ?? 0) - 1).trim() === "";
    const candidates = allMentionCandidates().filter(item => item.handle.toLowerCase().startsWith(query) &&
      (leading || !((item.handle === "cloud" && roomGroup()?.cloud) || (item.handle === "local" && roomGroup()?.local))));
    if (candidates.length === 0) { closeMentionMenu(); return; }
    mentionStart = caret - (match[1]?.length ?? 0) - 1;
    mentionMatches = candidates;
    mentionIndex = Math.min(mentionIndex, candidates.length - 1);
    clearChildren(mentionMenu);
    candidates.forEach((item, idx) => {
      const opt = btn("", "mention-opt");
      opt.setAttribute("role", "option");
      opt.id = `${mentionMenu.id}-${idx}`;
      opt.setAttribute("aria-selected", String(idx === mentionIndex));
      const dot = el("span", undefined, "pdot");
      dot.style.background = item.kind === "all" ? "var(--t-accent)" : handleColor(item.handle, item.kind === "person");
      opt.append(dot, el("strong", `@${item.handle}`));
      if (item.badge) opt.append(el("span", item.badge, item.kind === "person" ? "pill" : "pill accent"));
      if (item.meta) opt.append(el("span", item.meta, "m-meta"));
      opt.addEventListener("mousedown", e => { e.preventDefault(); applyMention(item.handle); });
      opt.addEventListener("click", () => applyMention(item.handle));
      mentionMenu.append(opt);
    });
    mentionMenu.hidden = false;
    textarea.setAttribute("aria-expanded", "true");
    textarea.setAttribute("aria-activedescendant", `${mentionMenu.id}-${mentionIndex}`);
  };

  // ── Rendering ─────────────────────────────────────────────────────────
  const autoResize = () => {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(132, Math.max(42, textarea.scrollHeight || 42))}px`;
  };

  const renderRoster = () => {
    if (disposed) return;
    const roster = rosterSnap();
    const snap = chatSnap();
    const pres = presenceSummary();
    setData(presenceDot, "status", pres.status);
    setData(presenceBtn, "room", "true");
    const target = currentTarget();
    const primary = roster.agents.find(a => a.id === roster.primary_agent_id || a.is_primary) ?? null;
    void snap;
    if (target === "*" && roster.agents.length > 0) {
      presenceText.textContent = `To @all · ${roster.agents.length} agents ▾`;
      textarea.placeholder = "Message @all…";
    } else if (roster.agents.length > 0) {
      presenceText.textContent = `${pres.label} ▾`;
      const focused = (target && target !== "*")
        ? (roster.agents.find(a => a.id === target || a.public_key === target) ?? primary)
        : primary;
      textarea.placeholder = focused ? `Message @${focused.handle}…` : "Message @agent…";
    } else {
      presenceText.textContent = `${pres.label} ▾`;
      textarea.placeholder = "Message or tap mic…";
    }
    headerTitle.textContent = snap?.title || "Assistant";
    handleInput.value = currentUserHandle();

    rosterPanel.hidden = !rosterOpen;
    presenceBtn.setAttribute("aria-expanded", String(rosterOpen));
    if (!rosterOpen) return;
    clearChildren(rosterPanel);

    // Agents section
    const agentsHead = el("div", undefined, "row-between");
    agentsHead.append(el("strong", `Agents (${roster.agents.length})`), (() => {
      const addBtn = btn("+ Add agent", "btn sm");
      addBtn.addEventListener("click", () => callbacks.onOpenAgentsModal());
      return addBtn;
    })());
    rosterPanel.append(agentsHead);
    if (roster.agents.length === 0) {
      rosterPanel.append(el("p", "No agents on this page yet. Add one to chat with models here.", "muted"));
    } else {
      // Grouped by whose they are: the page's own agents, then each member's own ("bring your own")
      const people = currentPeople();
      const selfAccount = people.find(p => p.is_self)?.id;
      const groupOf = (agent: (typeof roster.agents)[number]) => agent.sponsor ?? "";
      const groups = [...new Set(roster.agents.map(groupOf))].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a === selfAccount ? -1 : b === selfAccount ? 1 : 0));
      const ordered = groups.flatMap(group => roster.agents.filter(a => groupOf(a) === group));
      let lastGroup: string | null = null;
      for (const agent of ordered) {
        const group = groupOf(agent);
        if (groups.length > 1 && group !== lastGroup) {
          const sponsorHandle = people.find(p => p.id === group)?.handle;
          rosterPanel.append(el("span", group === "" ? "This page's agents" : group === selfAccount ? "Your agents" : `@${sponsorHandle ?? "a member"}'s agents`, "muted roster-group"));
        }
        lastGroup = group;
        const row = el("div", undefined, "row-between");
        const left = el("div", undefined, "row");
        const dot = el("span", undefined, "pdot");
        const liveKey = normalizeKeyHex(agent.public_key);
        const live = (liveKey ? roster.live?.[liveKey] : undefined) ?? roster.live?.[agent.public_key] ?? roster.live?.[agent.id];
        const agentState = agent.kind === "hosted-mcp" ? "online" : (live?.state ?? "unknown");
        setData(dot, "status", agentState);
        const name = el("strong", `@${agent.handle}`);
        left.append(dot, name);
        if (agent.id === primary?.id) left.append(el("span", "Primary", "pill accent"));
        if (agent.kind === "hosted-mcp") left.append(el("span", "MCP", "pill"));
        // The delivery promise: when a message reaches this agent
        const delivery = deliveryOf(agent);
        const promise = el("span", agentState === "busy" ? `${delivery.label} · working` : delivery.label, `pill delivery-${delivery.mode}`);
        promise.title = live?.detail ? `${delivery.detail} ${live.detail}` : delivery.detail;
        left.append(promise);
        if (agent.bio) name.title = agent.bio;
        const right = el("div", undefined, "row");
        const msgBtn = btn(target === agent.id ? "Targeted" : "Message", "btn sm");
        msgBtn.disabled = target === agent.id;
        msgBtn.addEventListener("click", () => {
          setTarget(agent.id);
          rosterOpen = false;
          renderRoster();
          textarea.focus();
        });
        right.append(msgBtn);
        if (roster.can_manage && agent.id !== primary?.id) {
          const priBtn = btn("Make primary", "btn sm");
          priBtn.addEventListener("click", async () => {
            priBtn.disabled = true;
            try { await api.agents?.setPrimary?.(agent.id); setTarget(null); }
            catch (err) { setChatError(err instanceof Error ? err.message : "Could not update primary."); renderControls(); }
            finally { if (!disposed) priBtn.disabled = false; }
          });
          right.append(priBtn);
        }
        row.append(left, right);
        rosterPanel.append(row);
      }
      if (roster.agents.length > 1) {
        const allRow = el("div", undefined, "row-between");
        allRow.append(el("span", "Broadcast to every agent", "muted"));
        const allBtn = btn(target === "*" ? "Targeting @all" : "Message @all", "btn sm");
        allBtn.disabled = target === "*";
        allBtn.addEventListener("click", () => {
          setTarget("*");
          rosterOpen = false;
          renderRoster();
          textarea.focus();
        });
        allRow.append(allBtn);
        rosterPanel.append(allRow);
      }
    }

    // People section
    const people = currentPeople();
    const peopleList: PagePersonEntry[] = people.length > 0
      ? [...people]
      : [{ id: "self", handle: currentUserHandle(), role: roster.viewer?.role === "guest" ? "guest" : "owner", is_self: true }];
    rosterPanel.append(el("div", undefined, "divider"), el("strong", `People (${peopleList.length})`));
    for (const person of peopleList) {
      const row = el("div", undefined, "row-between");
      const left = el("div", undefined, "row");
      const dot = el("span", undefined, "pdot");
      dot.style.background = handleColor(person.handle, true);
      left.append(dot, el("strong", formatAuthor(person.handle)), el("span", person.is_self ? "You" : person.role === "owner" ? "Owner" : "Guest", "pill"));
      const mentionBtn = btn("Mention", "btn sm");
      mentionBtn.addEventListener("click", () => {
        textarea.value = `${textarea.value ? textarea.value + " " : ""}@${person.handle} `;
        rosterOpen = false;
        renderRoster();
        autoResize();
        renderControls();
        textarea.focus();
      });
      row.append(left, mentionBtn);
      rosterPanel.append(row);
    }
  };

  const formatAuthor = (handle: string) => (/^[a-z][a-z0-9_-]{1,31}$/i.test(handle) ? `@${handle}` : handle);
  const messageHandle = (msg: RuntimeChatMessage) => {
    if (msg.role === "user") {
      if (msg.isSelf) return currentUserHandle();
      if (msg.senderId && (!msg.senderHandle || msg.senderHandle.startsWith("anon-"))) {
        const hex = normalizeKeyHex(msg.senderId) ?? msg.senderId;
        const live = resolveAuthorLabel(hex, false);
        if (live) return live;
      }
    }
    return msg.senderHandle || (msg.role === "agent" ? "agent" : msg.isSelf ? currentUserHandle() : "member");
  };
  const roomAuthor = (msg: RuntimeChatMessage) => formatAuthor(messageHandle(msg));
  const nearLatest = () => feed.scrollHeight - feed.scrollTop - feed.clientHeight < 72;
  const updateRoomNav = () => {
    const atLatest = nearLatest();
    if (atLatest) unreadInView = 0;
    roomNav.hidden = !roomGroup() || atLatest;
    jumpLatest.textContent = unreadInView ? `${unreadInView} new ${unreadInView === 1 ? "message" : "messages"} ↓` : "Jump to latest ↓";
  };
  const showRoomAction = (message: string, error = false) => {
    roomActionNotice.textContent = message;
    roomActionNotice.hidden = !message;
    setData(roomActionNotice, "error", String(error));
  };

  const drawRoomActions = (row: HTMLElement, msg: RuntimeChatMessage) => {
    const group = roomGroup();
    if (!group || msg.role === "system" || msg.status === "sending") return;
    const actions = el("div", undefined, "room-msg-actions");
    const disabled = chatSnap()?.composerNotice?.disableComposer;
    if (group.replies) {
      const reply = btn("Reply", "room-text-button");
      reply.dataset.chatAction = "reply";
      reply.setAttribute("aria-label", `Reply to ${roomAuthor(msg)}`);
      reply.disabled = Boolean(disabled);
      reply.addEventListener("click", () => { if (msg.role !== "agent") conversation = null; replyDraft = msg; renderControls(); textarea.focus(); });
      actions.append(reply);
      const root = threads.roots.get(msg.id);
      if (!threadRoot && root) {
        const count = threads.counts.get(root) ?? 0;
        const open = btn(count ? (count === 1 ? "1 reply" : count + " replies") : "Thread", "room-text-button room-thread-link");
        open.dataset.chatAction = "thread";
        open.addEventListener("click", () => selectThread(root, msg.id));
        actions.append(open);
      }
      if (!msg.isSelf && msg.role === "user" && mentionName(messageHandle(msg))) {
        const ping = btn("Ping", "room-text-button");
        ping.disabled = Boolean(disabled);
        ping.setAttribute("aria-label", "Ping " + roomAuthor(msg));
        ping.addEventListener("click", () => {
          conversation = null;
          textarea.value = `@${mentionName(messageHandle(msg))} ${textarea.value}`;
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
          textarea.focus();
        });
        actions.append(ping);
      }
    }
    const react = async (emoji: string) => {
      if (reacting.has(msg.id) || !msg.ref) return;
      reacting.add(msg.id);
      reactionPicker = null;
      const active = !msg.reactions?.some(item => item.emoji === emoji && item.isSelf);
      renderMessages();
      try { await feedFor().act("agentReaction", { messageAuthor: msg.ref.author, messageOperationId: msg.ref.operationId, emoji, active }); await refreshSessionFeed(); }
      catch (err) { if (!disposed) showRoomAction(err instanceof Error ? err.message : "Could not update reaction.", true); }
      finally { reacting.delete(msg.id); renderMessages(); }
    };
    for (const reaction of msg.reactions ?? []) {
      if (!Number.isSafeInteger(reaction.count) || reaction.count < 1) continue;
      const chip = btn(`${reaction.emoji} ${reaction.count}`, "room-text-button room-reaction");
      chip.dataset.chatAction = `reaction:${reaction.emoji}`;
      chip.setAttribute("aria-label", `${reaction.emoji}, ${reaction.count} ${reaction.count === 1 ? "reaction" : "reactions"}`);
      chip.setAttribute("aria-pressed", String(Boolean(reaction.isSelf)));
      chip.disabled = !group.reactions || Boolean(disabled) || reacting.has(msg.id);
      chip.addEventListener("click", () => void react(reaction.emoji));
      actions.append(chip);
    }
    if (group.reactions && !disabled) {
      const pickerOpen = reactionPicker === msg.id;
      const open = btn("☺+", "room-text-button room-react-toggle");
      open.dataset.chatAction = "pick-reaction";
      open.setAttribute("aria-label", "Add reaction");
      open.setAttribute("aria-expanded", String(pickerOpen));
      open.disabled = reacting.has(msg.id);
      const picker = el("div", undefined, "room-reaction-picker");
      picker.setAttribute("role", "group");
      picker.setAttribute("aria-label", "Choose a reaction");
      picker.hidden = !pickerOpen;
      for (const emoji of roomReactions) {
        const option = btn(emoji, "room-text-button");
        option.dataset.chatAction = `pick:${emoji}`;
        option.setAttribute("aria-label", `React with ${emoji}`);
        option.addEventListener("click", () => void react(emoji));
        picker.append(option);
      }
      open.addEventListener("click", () => {
        reactionPicker = reactionPicker === msg.id ? null : msg.id;
        for (const el of feed.querySelectorAll(".room-reaction-picker")) (el as HTMLElement).hidden = el !== picker || !reactionPicker;
        for (const el of feed.querySelectorAll(".room-react-toggle")) el.setAttribute("aria-expanded", String(el === open && Boolean(reactionPicker)));
        if (reactionPicker) (picker.firstElementChild as HTMLButtonElement | null)?.focus();
      });
      picker.addEventListener("keydown", event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        open.click();
        open.focus();
      });
      actions.append(open, picker);
    }
    if (actions.childElementCount) row.append(actions);
  };

  // A file a message carries: review it, then save it to the page's shared files (when the page can)
  const drawFile = (row: HTMLElement, msg: RuntimeChatMessage, previouslyOpen: ReadonlySet<string>) => {
    const file = msg.file;
    if (!file) return;
    const card = el("section", undefined, "room-proposal");
    card.dataset.fileId = msg.id;
    card.append(el("strong", file.name));
    const key = msg.id;
    const savedPath = saved.get(key);
    if (savedPath) {
      const pathRow = el("div", undefined, "room-proposal-path");
      const { copy, feedback } = roomCopy("path", savedPath);
      pathRow.append(el("code", savedPath), copy, feedback);
      card.append(pathRow);
    }
    const details = el("details");
    details.open = previouslyOpen.has(key);
    details.append(el("summary", "Review file"), codeBlock(file.content, file.language));
    reviewing.set(key, details);
    card.append(details);
    if (savedPath) card.append(el("span", "Saved", "room-proposal-status"));
    else if (roomGroup().files) {
      const save = btn(applying.has(key) ? "Saving…" : "Save to shared files", "btn sm primary room-apply");
      save.dataset.chatAction = "save-file";
      save.disabled = applying.has(key) || Boolean(chatSnap()?.composerNotice?.disableComposer);
      save.addEventListener("click", async () => {
        if (!details.open || applying.has(key)) return;
        applying.add(key);
        showRoomAction("");
        renderMessages();
        try {
          const result = await chatView(api.chat)!.options.saveFile!({ name: file.name, content: file.content, messageId: msg.id });
          saved.set(key, (result && typeof result.path === "string" && result.path) || file.name);
          if (!disposed) showRoomAction("File saved.");
        } catch (err) {
          if (!disposed) showRoomAction(err instanceof Error ? err.message : "Could not save the file.", true);
        } finally { applying.delete(key); renderMessages(); }
      });
      details.append(save);
    }
    row.append(card);
  };

  // An approval or question for people: the first person's answer decides it, and reaches the asker
  const drawAsk = (row: HTMLElement, msg: RuntimeChatMessage) => {
    const ask = msg.ask;
    if (!ask) return;
    const card = el("section", undefined, "room-ask");
    card.dataset.askId = msg.id;
    card.append(el("span", ask.kind === "approval" ? "Approval" : "Question", "room-ask-kind"));
    if (ask.title !== msg.text) card.append(el("strong", ask.title));
    if (ask.decision) {
      const verb = /^approve$/i.test(ask.decision.decision) ? "Approved" : /^deny$/i.test(ask.decision.decision) ? "Denied" : `Answered “${ask.decision.decision}”`;
      card.append(el("p", `${verb} by @${ask.decision.by}${ask.decision.note ? ` — ${ask.decision.note}` : ""}`, "room-ask-outcome"));
      row.append(card);
      return;
    }
    if (!ask.forMe) {
      card.append(el("p", "Waiting for a person to answer.", "muted"));
      row.append(card);
      return;
    }
    const busy = deciding.has(msg.id);
    const note = el("input") as HTMLInputElement;
    note.type = "text";
    note.maxLength = 2000;
    note.placeholder = ask.kind === "approval" ? "Note (optional)" : "Your answer";
    note.setAttribute("aria-label", ask.kind === "approval" ? `Note for ${ask.title}` : `Answer to ${ask.title}`);
    note.value = askDrafts.get(msg.id) ?? "";
    note.addEventListener("input", () => askDrafts.set(msg.id, note.value));
    note.dataset.chatAction = "ask-note";
    const actions = el("div", undefined, "room-ask-actions");
    const decide = async (decision: string) => {
      if (deciding.has(msg.id) || !msg.ref) return;
      deciding.add(msg.id);
      showRoomAction("");
      renderMessages();
      const extra = ask.kind === "approval" && note.value.trim() ? { note: note.value.trim() } : {};
      try {
        await feedFor().act("agentDecide", { messageAuthor: msg.ref.author, messageOperationId: msg.ref.operationId, decision, ...extra });
        askDrafts.delete(msg.id);
        api.chat?.acknowledgePing?.(msg.id);
      } catch (err) {
        const code = String((err as { code?: string })?.code ?? (err instanceof Error ? err.message : ""));
        if (!disposed) showRoomAction(code === "AGENT_DECIDE_ALREADY_DECIDED" ? "Someone already answered this." : code === "AGENT_CANNOT_DECIDE" ? "Only a person can answer this." : `Not sent: ${code || "try again"}`, true);
      } finally { deciding.delete(msg.id); await refreshSessionFeed(); renderMessages(); }
    };
    for (const option of ask.options) {
      const label = option === "approve" ? "Approve" : option === "deny" ? "Deny" : option;
      const choice = btn(label, `btn sm ${/^approve$/i.test(option) ? "primary" : /^deny$/i.test(option) ? "danger" : ""}`);
      choice.dataset.chatAction = `decide:${option}`;
      choice.disabled = busy;
      choice.addEventListener("click", () => void decide(option));
      actions.append(choice);
    }
    if (ask.kind === "question") {
      const answer = btn(busy ? "Sending…" : "Send answer", "btn sm primary");
      answer.dataset.chatAction = "decide-answer";
      answer.disabled = busy;
      answer.addEventListener("click", () => { if (note.value.trim()) void decide(note.value.trim()); else note.focus(); });
      note.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); answer.click(); } });
      actions.append(answer);
    }
    card.append(note, actions);
    row.append(card);
  };

  function selectThread(root: string | null, focusId?: string) {
    if (sending) return;
    threadRoot = root;
    conversation = null;
    replyDraft = null;
    reactionPicker = null;
    renderMessages();
    renderControls();
    const row = focusId && roomRows.get(focusId);
    if (row) {
      row.scrollIntoView({block:"center"});
      row.focus({preventScroll:true});
    } else scrollChatToLatest();
  }
  backToRoom.addEventListener("click", () => selectThread(null, threadRoot ?? undefined));
  pingButton.addEventListener("click", () => {
    const id = chatSnap()?.pingIds?.[0];
    if (!id || sending) return;
    api.chat?.acknowledgePing?.(id);
    selectThread(threads.roots.get(id) ?? null, id);
  });

  const buildStreamRow = (stream: RuntimeChatStream) => {
    const row = el("article", undefined, "chat-msg other streaming");
    row.dataset.streamId = stream.id;
    row.dataset.streamStatus = stream.status ?? "streaming";
    const tag = el("span", undefined, "handle-tag");
    tag.style.setProperty?.("--h-color", handleColor(stream.senderHandle ?? "agent", false));
    const roleChip = el("span", stream.status === "interrupted" ? "Interrupted" : stream.status === "thinking" ? "Thinking" : "Streaming", "handle-role");
    tag.append(el("span", stream.senderHandle ? `@${stream.senderHandle}` : "@agent"), roleChip);
    const bubble = el("div", undefined, "chat-bubble");
    const meta = el("span", "", "chat-meta");
    const stopBtn = btn("Stop", "chat-stream-stop");
    stopBtn.setAttribute("aria-label", "Stop streaming reply");
    stopBtn.addEventListener("click", () => {
      chatStreams.clearSpeechQueue();
      chatStreams.interrupt(stream.id, "user_stop");
      renderControls();
      emitDockState();
    });
    row.append(tag, bubble, meta);
    const node = { row, bubble, roleChip, meta, stopBtn, text: "", status: "" };
    updateStreamRow(node, stream);
    return node;
  };

  const updateStreamRow = (
    node: { row: HTMLElement; bubble: HTMLElement; roleChip: HTMLElement; meta: HTMLElement; stopBtn: HTMLButtonElement; text: string; status: string },
    stream: RuntimeChatStream,
  ) => {
    const status = stream.status ?? (stream.text?.trim() ? "streaming" : "thinking");
    if (node.text !== stream.text || node.status !== status) {
      node.text = stream.text;
      node.status = status;
      node.row.dataset.streamStatus = status;
      node.roleChip.textContent = status === "interrupted" ? "Interrupted" : status === "thinking" ? "Thinking" : "Streaming";
      clearChildren(node.bubble);
      if (stream.text?.trim()) {
        renderRoomText(node.bubble, stream.text);
        if (status === "streaming") {
          const cursor = el("span", undefined, "chat-stream-cursor");
          cursor.setAttribute("aria-hidden", "true");
          node.bubble.append(cursor);
        }
      } else {
        node.bubble.append(el("span", "Thinking…", "muted"));
      }
      clearChildren(node.meta);
      node.meta.append(document.createTextNode(status === "interrupted" ? "Stopped" : status === "thinking" ? "Thinking…" : "Streaming…"));
      if (stream.interruptible !== false && status !== "interrupted") {
        node.meta.append(node.stopBtn);
      }
    }
  };

  /** Incremental in-place DOM update for live streaming bubbles (zero full-feed rebuild on token deltas). */
  const syncStreamNodes = () => {
    if (disposed) return;
    const streams = threadRoot ? [] : effectiveStreams();
    const visible = streams.filter(s => (s.text && s.text.trim()) || s.status === "thinking" || s.status === "interrupted");
    // If the feed currently shows the empty placeholder and streams appeared (or vice versa), do a full render once.
    const hasEmpty = Boolean(feed.querySelector(".chat-empty"));
    if ((hasEmpty && visible.length > 0) || (!hasEmpty && effectiveMessages().length === 0 && visible.length === 0)) {
      renderMessages();
      return;
    }
    const nearBottom = nearLatest();
    const keepIds = new Set(visible.map(s => s.id));
    for (const [id, node] of [...streamNodes.entries()]) {
      if (!keepIds.has(id)) {
        node.row.remove();
        streamNodes.delete(id);
      }
    }
    for (const stream of visible) {
      let node = streamNodes.get(stream.id);
      if (!node) {
        node = buildStreamRow(stream);
        streamNodes.set(stream.id, node);
        feed.append(node.row);
      } else {
        updateStreamRow(node, stream);
        if (!node.row.isConnected) feed.append(node.row);
      }
    }
    if (nearBottom) feed.scrollTop = feed.scrollHeight;
    updateRoomNav();
  };

  const renderMessages = () => {
    if (disposed) return;
    const group = roomGroup();
    const nearBottom = nearLatest();
    const scrollPosition = feed.scrollTop;
    const active = group ? (feed.getRootNode() as Document | ShadowRoot).activeElement as HTMLElement | null : null;
    const activeMessage = active && feed.contains(active) ? active.closest<HTMLElement>("[data-message-id]")?.dataset.messageId : undefined;
    const activeAction = active?.dataset.chatAction;
    const openReviews = new Set([...reviewing].filter(([, details]) => details.open).map(([key]) => key));
    reviewing.clear();
    roomRows.clear();
    streamNodes.clear();
    clearChildren(feed);
    const all = effectiveMessages();
    threads = roomThreads(all);
    if (!group || (threadRoot && !threads.roots.has(threadRoot))) {
      threadRoot = null;
      conversation = null;
      replyDraft = null;
    }
    const pings = chatSnap()?.pingIds ?? [];
    const rootMessage = all.find(m => m.id === threadRoot);
    roomBar.hidden = !group || (!threadRoot && !pings.length);
    backToRoom.hidden = !threadRoot;
    threadLabel.textContent = rootMessage ? "Thread · " + roomExcerpt(rootMessage.text) : "Mentions & replies";
    pingButton.hidden = !pings.length;
    pingButton.textContent = pings.length === 1 ? "1 ping ↗" : pings.length + " pings ↗";
    const msgs = threadRoot ? all.filter(m => threads.roots.get(m.id) === threadRoot || m.role === "system") : all;
    const streams = threadRoot ? [] : effectiveStreams();
    feed.setAttribute("aria-live", group ? "off" : "polite");
    if (group) {
      const next = new Set(msgs.map(msg => msg.id));
      const incoming = lastRoomMessages && msgs.filter(msg => !lastRoomMessages?.has(msg.id) && !msg.isSelf && msg.role !== "system");
      if (isOpen && incoming?.length) {
        if (!nearBottom) unreadInView += incoming.length;
        roomAnnounce.textContent = incoming.length === 1 ? `New message from ${messageHandle(incoming[0]!)}` : `${incoming.length} new messages`;
      }
      lastRoomMessages = next;
    } else lastRoomMessages = null;
    if (msgs.length === 0 && streams.length === 0) {
      const empty = el("div", undefined, "chat-empty");
      const customTitle = chatSnap()?.title ?? null;
      empty.append(
        iconEl(group ? "users" : "sparkles"),
        el("strong", customTitle && customTitle !== "Assistant" ? `Welcome to ${customTitle}` : "Start a conversation"),
        el("p", "Type a message, use @handle to mention an agent or person, or press and hold the mic button to talk.", "muted"),
      );
      feed.append(empty);
      updateRoomNav();
      return;
    }
    const byId = group ? new Map(msgs.map(msg => [msg.id, msg])) : null;
    let previous: RuntimeChatMessage | undefined;
    let day = "";
    for (const msg of msgs) {
      const isSelf = group ? msg.isSelf === true : msg.role === "user" && msg.isSelf !== false;
      const cls = msg.role === "system" ? "chat-msg system" : isSelf ? "chat-msg self" : "chat-msg other";
      const row = el("article", undefined, cls);
      if (group) {
        const date = roomDay(msg.at);
        if (date && date !== day) {
          feed.append(el("div", date, "room-day"));
          day = date;
          previous = undefined;
        }
        row.tabIndex = -1;
        row.dataset.messageId = msg.id;
        roomRows.set(msg.id, row);
        if (pings.includes(msg.id)) row.classList.add("room-ping");
      }
      if (msg.role !== "system") {
        const isUser = msg.role === "user";
        const displayHandle = group ? messageHandle(msg) : msg.senderHandle || (isUser ? currentUserHandle() : "agent");
        const tag = el("span", undefined, "handle-tag");
        tag.style.setProperty?.("--h-color", handleColor(displayHandle, isUser));
        tag.append(el("span", group ? roomAuthor(msg) : formatAuthor(displayHandle)));
        // Who said it, and on whose signature: an agent's own, or relayed by the person who asked
        const roleChip = isSelf ? "You" : msg.relay ? `${msg.relay.label} · relayed by @${msg.relay.by}` : msg.role === "agent" ? (msg.isPrimary ? "Agent · Primary" : "Agent") : "";
        if (roleChip) tag.append(el("span", roleChip, "handle-role"));
        if (group) {
          const contiguous = !msg.replyTo && previous?.role !== "system" && previous?.isSelf === msg.isSelf &&
            previous?.at !== undefined && msg.at !== undefined && msg.at >= previous.at && msg.at - previous.at < 180000 &&
            (previous.senderId || messageHandle(previous)) === (msg.senderId || displayHandle);
          if (contiguous) row.classList.add("room-contiguous");
          else {
            const avatar = el("span", Array.from(displayHandle).slice(0, 2).join("").toUpperCase(), "room-avatar");
            avatar.style.setProperty("--h-color", handleColor(displayHandle, isUser));
            avatar.setAttribute("aria-hidden", "true");
            row.append(avatar);
          }
        }
        row.append(tag);
      }
      const bubble = el("div", undefined, "chat-bubble");
      if (group && msg.replyTo) {
        const original = byId?.get(msg.replyTo);
        const quote = btn(original ? `${roomAuthor(original)} · ${roomExcerpt(original.text)}` : "Earlier message", "room-quote");
        quote.disabled = !original;
        if (original) quote.addEventListener("click", () => {
          const target = roomRows.get(original.id);
          target?.scrollIntoView({ block: "center" });
          target?.focus({ preventScroll: true });
        });
        bubble.append(quote);
      }
      renderRoomText(bubble, msg.text);
      if (msg.attachments?.length) {
        const attWrap = el("div", undefined, "chat-attachments");
        for (const att of msg.attachments) {
          const isImg = isSafeRasterImageMime(att.mime);
          const url = isImg ? resolveAttachmentUrl(att) : null;
          if (isImg && url) {
            const link = el("a", undefined, "chat-img-link");
            link.href = url;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.title = att.name;
            const img = el("img");
            img.src = url;
            img.alt = att.name;
            link.append(img);
            attWrap.append(link);
          } else {
            const chip = el("span", undefined, "chat-att-chip");
            chip.append(iconEl("image"), el("span", att.name || "Image"));
            attWrap.append(chip);
          }
        }
        bubble.append(attWrap);
      }
      row.append(bubble);
      drawAsk(row, msg);
      drawFile(row, msg, openReviews);
      const metaParts: string[] = [];
      if (msg.toHandles?.length) metaParts.push(`to ${msg.toHandles.map(h => h === "*" ? "@all" : `@${h}`).join(", ")}`);
      if (msg.at) metaParts.push(new Date(msg.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
      if (msg.status && STATUS_LABELS[msg.status]) metaParts.push(STATUS_LABELS[msg.status]);
      if (metaParts.length || (msg.role === "agent" && msg.text.trim())) {
        const metaRow = el("span", metaParts.join(" · "), "chat-meta");
        if (msg.role === "agent" && msg.text.trim()) {
          const playBtn = btn("", "chat-play-btn");
          playBtn.setAttribute("aria-label", "Read reply aloud");
          playBtn.title = "Read aloud";
          playBtn.append(iconEl("speakerOn"));
          playBtn.addEventListener("click", () => speakNow(msg.text));
          metaRow.append(playBtn);
        }
        row.append(metaRow);
      }
      if (group) drawRoomActions(row, msg);
      feed.append(row);
      previous = msg;
    }
    for (const stream of streams) {
      if (!stream.text?.trim() && stream.status !== "thinking" && stream.status !== "interrupted") continue;
      const node = buildStreamRow(stream);
      streamNodes.set(stream.id, node);
      feed.append(node.row);
    }
    feed.scrollTop = nearBottom ? feed.scrollHeight : scrollPosition;
    const activeRow = activeMessage && roomRows.get(activeMessage);
    if (activeRow) {
      const restored = Array.from(activeRow.querySelectorAll<HTMLElement>("[data-chat-action]"))
        .find(node => node.dataset.chatAction === activeAction && !node.matches(":disabled") && !node.closest("[hidden]"));
      (restored ?? activeRow).focus({ preventScroll: true });
    }
    updateRoomNav();
  };

  const renderActivity = () => {
    const items = effectiveActivity();
    activityDetails.hidden = items.length === 0;
    activitySummary.textContent = `Agent activity (${items.length})`;
    clearChildren(activityList);
    for (const item of items.slice(-30)) {
      const li = el("li");
      const toStr = item.toHandles?.length ? ` → ${item.toHandles.map(h => h === "*" ? "@all" : `@${h}`).join(", ")}` : "";
      li.append(el("strong", `@${item.senderHandle}${toStr}`), el("div", item.text));
      activityList.append(li);
    }
  };

  let lastVoiceFinishMode: "" | "send" | "draft" = "";
  const renderAudience = () => {
    audienceActionRun = null;
    audienceAction.hidden = true;
    audienceLine.dataset.tone = "";
    if (!routeNotice.hidden || !api.application?.available) { audienceLine.hidden = true; return; }
    const roster = rosterSnap();
    const isPublic = openToRead(api.transport);
    const peopleCount = Math.max(1, currentPeople().length);
    const room = chatRoom();
    const where = room === "main" ? "" : ` in #${room}`;
    const seenBy = isPublic ? `Public${where}: anyone with the link can read this`
      : `Seen by ${peopleCount === 1 ? "you" : `${peopleCount} people`}${roster.agents.length ? ` and ${roster.agents.length === 1 ? "1 agent" : `${roster.agents.length} agents`}` : ""}${where}`;
    const parts = [seenBy];
    const recipients = draftRecipients();
    if (hushed) parts.push("agents are hushed");
    else if (recipients.length === 1) parts.push(`reaches @${recipients[0]!.handle}: ${deliveryOf(recipients[0]!).label.toLowerCase()}`);
    else if (recipients.length > 1) parts.push(`reaches ${recipients.length} agents`);
    audienceText.textContent = parts.join(" · ");
    audienceLine.hidden = false;
    // The reached agent is away while another listens: offer to send there instead
    const reached = recipients.length === 1 ? recipients[0]! : null;
    if (!hushed && reached && deliveryOf(reached).mode === "offline") {
      const backup = roster.agents.find(a => a.id !== reached.id && ["live", "turn"].includes(deliveryOf(a).mode));
      audienceLine.dataset.tone = "warn";
      if (backup) {
        audienceText.textContent = `@${reached.handle} is away; @${backup.handle} is listening · ${seenBy}`;
        audienceAction.hidden = false;
        audienceAction.textContent = roster.can_manage ? `Make @${backup.handle} primary` : `Message @${backup.handle}`;
        audienceActionRun = roster.can_manage ? async () => { await api.agents?.setPrimary?.(backup.id); setTarget(null); } : () => setTarget(backup.id);
      }
      return;
    }
    // My last message is stored but nothing listening has confirmed it after a grace period
    const mine = [...effectiveMessages()].reverse().find(m => m.isSelf && m.role === "user");
    if (mine?.status === "delivered" && mine.at !== undefined && Date.now() - mine.at > 10_000 && recipients.length
        && !recipients.some(a => ["live", "turn"].includes(deliveryOf(a).mode))) {
      audienceLine.dataset.tone = "warn";
      audienceText.textContent = `Your message is saved. No agent has confirmed it yet; it waits until one checks · ${seenBy}`;
    }
  };

  const renderControls = () => {
    if (disposed) return;
    const group = roomGroup();
    setData(body, "room", String(Boolean(group)));
    roomTools.hidden = !group;
    // A page without an application backend has no device key here (reading `backend` there throws)
    const viewerKey = api.application?.available ? normalizeKeyHex(api.application.backend.identity?.publicKey) : null;
    const viewerIsAgent = viewerKey !== null && rosterSnap().agents.some(a => normalizeKeyHex(a.public_key) === viewerKey);
    hushBtn.hidden = viewerIsAgent || rosterSnap().agents.length === 0;
    clearChildren(hushBtn);
    hushBtn.append(el("span", hushed ? "Let agents answer" : "Hush agents"));
    hushBtn.setAttribute("aria-pressed", String(hushed));
    hushBanner.hidden = !hushed;
    hushBanner.textContent = hushed ? "Agents are hushed in this room: they read along but do not answer." : "";
    cloudBtn.hidden = !group?.cloud;
    localBtn.hidden = !group?.local;
    if (conversation && !group?.[conversation]) conversation = null;
    for (const [target, button] of [["cloud",cloudBtn],["local",localBtn]] as const) {
      button.setAttribute("aria-pressed", String(conversation === target));
      button.textContent = conversation === target ? "End @" + target + " chat ×" : "Talk to @" + target;
    }
    if (group) textarea.placeholder = conversation ? "Message @" + conversation + "…" : threadRoot ? "Reply in thread…" : "Message the room…";
    const draftAgent = group ? roomAgentTarget(textarea.value) ?? conversation : undefined;
    routeNotice.hidden = !draftAgent;
    routeNotice.textContent = draftAgent === "cloud"
      ? "Only this message goes to Workers AI. Everyone in the room sees the answer."
      : draftAgent === "local" ? "@local sends this message to your paired agent. Replies are shared." : "";
    if (conversation) routeNotice.textContent = "Every send addresses @" + draftAgent + ". Shared with the room. Only the current message is sent to the agent.";
    renderAudience();
    if (!routeNotice.hidden) textarea.setAttribute("aria-describedby", routeNotice.id);
    else textarea.removeAttribute?.("aria-describedby");
    const context = chatView(api.chat)?.options.context ?? null;
    contextTray.hidden = !context;
    if (context) contextLabel.textContent = `About: ${context.label}`;
    replyTray.hidden = !group?.replies || !replyDraft;
    if (!replyTray.hidden && replyDraft) {
      replyLabel.textContent = `Replying to ${roomAuthor(replyDraft)}`;
      replyExcerpt.textContent = roomExcerpt(replyDraft.text);
    }
    roomActionNotice.hidden = !group || !roomActionNotice.textContent;
    stopSpeakBtn.hidden = !speaking && !chatStreams.hasActiveStreams;
    stopSpeakBtn.textContent = speaking ? "Stop" : "Stop stream";
    speakToggleBtn.setAttribute("aria-pressed", String(autoSpeak));
    setData(speakToggleBtn, "state", outputState === "error" ? "error" : autoSpeak ? "on" : "off");
    clearChildren(speakToggleBtn);
    const speakLabel = !autoSpeak
      ? "Voice"
      : outputState === "loading"
        ? "Loading…"
        : voiceOutputEngine === "neural"
          ? "Neural"
          : voiceOutputEngine === "fast"
            ? "Fast"
            : "Voice on";
    speakToggleBtn.append(iconEl(autoSpeak ? "speakerOn" : "speakerOff"), el("span", speakLabel));

    const wakeActive = !["off", "paused", "error"].includes(wakeState);
    const upgraded = Boolean(autoSpeak && (keepWakeAfterSpeech || pendingWakeArm || wakeActive));
    const showVoiceOutBar = autoSpeak || outputState === "loading" || outputState === "error" || wakeActive;
    voiceOutBar.hidden = !showVoiceOutBar;
    if (showVoiceOutBar) {
      setData(voiceOutBar, "state", outputState === "error" ? "error" : outputState === "loading" ? "loading" : "ready");
      engineBrowserBtn.setAttribute("aria-pressed", String(voiceOutputEngine === "browser"));
      engineFastBtn.setAttribute("aria-pressed", String(voiceOutputEngine === "fast"));
      engineNeuralBtn.setAttribute("aria-pressed", String(voiceOutputEngine === "neural"));
      voiceOutWakeBtn.setAttribute("aria-pressed", String(wakeActive || pendingWakeArm || keepWakeAfterSpeech));
      voiceOutWakeBtn.textContent = wakeActive
        ? `Wake: “${wakePhrase}”`
        : pendingWakeArm
          ? "Wake queued"
          : "Wake word";
      if (outputState === "error") {
        voiceOutMsg.textContent = outputDetail || (voiceOutputEngine === "fast" ? "Fast voice failed to load; using browser voice." : "Neural voice failed to load; using browser voice.");
      } else if (outputState === "loading") {
        voiceOutMsg.textContent = outputDetail || (voiceOutputEngine === "fast" ? "Loading fast voice (~9.5 MB)…" : "Loading neural voice (~65 MB)…");
      } else if (speaking) {
        voiceOutMsg.textContent = outputDucked
          ? "Listening for interruption…"
          : voiceOutputEngine === "neural"
            ? (bargeInEnabled ? "Streaming neural voice · speak to interrupt" : "Speaking with neural voice…")
            : voiceOutputEngine === "fast"
              ? (bargeInEnabled ? "Streaming fast voice · speak to interrupt" : "Speaking with fast voice…")
              : (bargeInEnabled ? "Streaming reply · speak to interrupt" : "Speaking reply…");
      } else if (wakeActive) {
        voiceOutMsg.textContent = `Listening for “${wakePhrase}” · replies spoken`;
      } else {
        voiceOutMsg.textContent = voiceOutputEngine === "neural"
          ? "Agent replies spoken (neural)"
          : voiceOutputEngine === "fast"
            ? "Agent replies spoken (fast CPU)"
            : "Agent replies spoken aloud";
      }
      voiceOutRetryBtn.hidden = outputState !== "error";
    }

    configBtn.setAttribute("aria-pressed", String(configOpen));
    configPanel.hidden = !configOpen;

    modeSendBtn.setAttribute("aria-checked", String(autoSendVoice));
    modeSendBtn.setAttribute("aria-selected", String(autoSendVoice));
    modeDraftBtn.setAttribute("aria-checked", String(!autoSendVoice));
    modeDraftBtn.setAttribute("aria-selected", String(!autoSendVoice));

    const hasText = Boolean((textarea.value ?? "").trim());
    const imageEnabled = acceptsImages();
    const hasContent = hasText || (imageEnabled && pendingImages.length > 0);
    attachBtn.hidden = !imageEnabled;
    pendingAttTray.hidden = !imageEnabled || pendingImages.length === 0;
    const voiceBusy = captureState === "recording" || captureState === "working";
    const sendBlockInfo = pageSendBlockInfo();
    const sendBlock = sendBlockInfo?.message ?? null;
    const willInstantSend = canAutoSendVoice();

    composerRow.hidden = voiceBusy;
    voiceBar.hidden = !voiceBusy;

    const activeProviderNotice = chatSnap()?.composerNotice;
    const providerDisabled = Boolean(activeProviderNotice?.disableComposer);
    cloudBtn.disabled = providerDisabled;
    localBtn.disabled = providerDisabled;
    if (!voiceBusy) {
      const blocked = assistantBlocked() || providerDisabled;
      attachBtn.disabled = sending || blocked;
      textarea.disabled = blocked;
      if (providerDisabled && activeProviderNotice?.message) textarea.placeholder = activeProviderNotice.message;
      else if (assistantBlocked()) textarea.placeholder = "Assistant unavailable on this page";
      micBtn.disabled = blocked;
      micBtn.className = hasContent ? "mic-btn" : "mic-btn primary-mic";
      micBtn.setAttribute("aria-label", hasText ? "Dictate more" : "Tap or hold to speak");
      micBtn.title = hasText ? "Dictate into draft" : (willInstantSend ? "Tap or hold to speak (sends immediately)" : "Tap or hold to dictate into box");
      // An empty composer offers the mic; Send appears once there is something to send
      sendBtn.hidden = !hasContent;
      sendBtn.setAttribute("aria-busy", String(sending));
      sendBtn.disabled = sending || !hasContent || blocked || Boolean(sendBlock);
    } else {
      setData(voiceBar, "state", captureState);
      voiceMeter.hidden = captureState !== "recording";
      voiceDot.hidden = captureState !== "recording";
      voiceFinishBtn.hidden = captureState !== "recording";
      voiceUpgradeBtn.setAttribute("aria-pressed", String(upgraded));
      voiceUpgradeBtn.textContent = upgraded ? "Talk back + wake on" : "+ Talk back & wake";
      if (captureState === "recording") {
        const mode: "send" | "draft" = willInstantSend ? "send" : "draft";
        if (mode !== lastVoiceFinishMode) {
          lastVoiceFinishMode = mode;
          clearChildren(voiceFinishBtn);
          if (mode === "send") {
            voiceFinishBtn.className = "voice-finish-btn send-mode";
            voiceFinishBtn.setAttribute("aria-label", "Stop and send voice message");
            voiceFinishBtn.title = "Stop recording and send";
            voiceFinishBtn.append(iconEl("send"), el("span", "Send"));
          } else {
            voiceFinishBtn.className = "voice-finish-btn draft-mode";
            voiceFinishBtn.setAttribute("aria-label", "Stop dictating to draft");
            voiceFinishBtn.title = "Stop recording and review in box";
            voiceFinishBtn.append(iconEl("check"), el("span", "Done"));
          }
        }
        voiceBarLabel.textContent = (micHolding || holdRecordingActive)
          ? (willInstantSend ? "Release to send" : "Release to review")
          : (willInstantSend ? "Listening…" : "Dictating to box…");
      } else {
        voiceBarLabel.textContent = voiceDetail || "Transcribing locally…";
      }
    }

    wakeStatusPill.textContent = wakeActive ? (wakeState === "detected" ? "Detected!" : "Listening") : wakeState === "error" ? "Error" : "Off";
    wakeStatusPill.className = wakeActive ? "pill ok" : wakeState === "error" ? "pill danger" : "pill";
    wakeToggleBtn.textContent = wakeActive ? "Stop wake word" : "Start wake word";

    assistantNotice.hidden = !assistantBlocked();
    assistantNoticeText.textContent = assistantHint();
    pageSendNotice.hidden = !sendBlock;
    if (pageSendNoticeText.textContent !== (sendBlock ?? "")) pageSendNoticeText.textContent = sendBlock ?? "";
    const safePageSignIn = sendBlockInfo?.signInUrl ?? "";
    pageSendNoticeLink.hidden = !safePageSignIn;
    if (safePageSignIn) {
      pageSendNoticeLink.textContent = "Sign in";
      pageSendNoticeLink.href = safePageSignIn;
    } else if (pageSendNoticeLink.textContent) {
      pageSendNoticeLink.textContent = "";
    }
    providerNotice.hidden = !activeProviderNotice;
    if (activeProviderNotice) {
      providerNoticeText.textContent = activeProviderNotice.message;
      const safeHref = activeProviderNotice.actionUrl && /^(?:https?:\/\/|\/)/i.test(activeProviderNotice.actionUrl)
        ? activeProviderNotice.actionUrl : "";
      const hasConnectAction = activeProviderNotice.actionKind === "connect-agent" && Boolean(activeProviderNotice.actionLabel);
      providerNoticeLink.hidden = hasConnectAction || !(safeHref && activeProviderNotice.actionLabel);
      if (!providerNoticeLink.hidden && safeHref && activeProviderNotice.actionLabel) {
        providerNoticeLink.textContent = activeProviderNotice.actionLabel;
        providerNoticeLink.href = safeHref;
      }
      providerNoticeBtn.hidden = !hasConnectAction;
      if (hasConnectAction && activeProviderNotice.actionLabel) {
        providerNoticeBtn.textContent = activeProviderNotice.actionLabel;
      }
    }

    if (voiceError) {
      statusStrip.hidden = false;
      statusStrip.className = "chat-status error";
      statusStrip.setAttribute("role", "alert");
      statusText.textContent = voiceError;
      statusRetry.hidden = captureState !== "error";
      statusCancel.hidden = true;
      statusDismiss.hidden = false;
    } else if (handsFreeTimer !== null) {
      statusStrip.hidden = false;
      statusStrip.className = "chat-status";
      statusStrip.setAttribute("role", "status");
      statusText.textContent = "Listening for follow-up…";
      statusRetry.hidden = true;
      statusCancel.hidden = false;
      statusDismiss.hidden = true;
    } else {
      statusStrip.hidden = true;
    }
  };

  // ── Event Wiring ──────────────────────────────────────────────────────
  routeNotice.id = `${mentionMenu.id}-route`;
  audienceAction.addEventListener("click", async () => {
    const run = audienceActionRun;
    if (!run) return;
    audienceAction.disabled = true;
    try { await run(); }
    catch (err) { setChatError(err instanceof Error ? err.message : "Could not change who receives messages."); }
    finally { audienceAction.disabled = false; renderControls(); renderRoster(); }
  });
  hushBtn.addEventListener("click", async () => {
    hushBtn.disabled = true;
    showRoomAction("");
    try {
      await feedFor().act("agentRoom", { room: chatRoom(), hushed: !hushed });
      await refreshSessionFeed();
      if (!disposed) showRoomAction(hushed ? "Agents are hushed here. They read but do not answer until you unhush." : "Agents may answer again.");
    } catch (err) {
      const code = String((err as { code?: string })?.code ?? "");
      if (!disposed) showRoomAction(code === "AGENT_ROOM_PEOPLE_ONLY" ? "Only a person can hush agents." : "Could not change the room. Try again.", true);
    } finally { hushBtn.disabled = false; renderControls(); }
  });
  const toggleConversation = (target: "local" | "cloud") => {
    conversation = conversation === target ? null : target;
    renderControls();
    textarea.focus();
  };
  cloudBtn.addEventListener("click", () => toggleConversation("cloud"));
  localBtn.addEventListener("click", () => toggleConversation("local"));
  connectAgentBtn.addEventListener("click", async () => {
    const connect = chatView(api.chat)?.options.connectAgent;
    if (!connect) { callbacks.onOpenAgentsModal(); return; }
    connectAgentBtn.disabled = true;
    showRoomAction("");
    try { await connect(); }
    catch (err) { if (!disposed) showRoomAction(err instanceof Error ? err.message : "Could not connect your agent.", true); }
    finally { connectAgentBtn.disabled = false; }
  });
  cancelReply.addEventListener("click", () => { replyDraft = null; renderControls(); textarea.focus(); });
  feed.addEventListener("scroll", updateRoomNav, { passive: true });
  jumpLatest.addEventListener("click", () => {
    feed.scrollTop = feed.scrollHeight;
    unreadInView = 0;
    updateRoomNav();
    textarea.focus();
  });
  presenceBtn.addEventListener("click", () => {
    rosterOpen = !rosterOpen;
    if (rosterOpen) configOpen = false;
    renderRoster();
    renderControls();
  });
  configBtn.addEventListener("click", () => {
    configOpen = !configOpen;
    if (configOpen) rosterOpen = false;
    renderRoster();
    renderControls();
  });
  handleSaveBtn.addEventListener("click", () => {
    const cleaned = handleInput.value.trim().replace(/^@+/, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[^a-z]+/, "").slice(0, 32);
    if (cleaned.length < 2) {
      setChatError("Handle must be at least 2 characters (a-z, 0-9, _, -).");
      renderControls();
      return;
    }
    voiceError = "";
    errorKind = "voice";
    localUserHandle = cleaned;
    api.chat?.setUserHandle?.(cleaned);
    renderRoster();
    renderMessages();
    renderControls();
  });
  const setVoiceMode = (instant: boolean) => {
    autoSendVoice = instant;
    saveVoicePrefs();
    renderControls();
    emitDockState();
  };
  modeSendBtn.addEventListener("click", () => setVoiceMode(true));
  modeDraftBtn.addEventListener("click", () => setVoiceMode(false));
  handsFreeCheck.addEventListener("change", () => {
    handsFreeLoop = handsFreeCheck.checked;
    if (!handsFreeLoop) clearHandsFree();
    else if (!autoSpeak) {
      autoSpeak = true;
      void ensureVoice().then(v => v.enableOutput(voiceOutputEngine)).catch(() => {});
    }
    saveVoicePrefs();
    renderControls();
  });
  bargeInCheck.addEventListener("change", () => {
    bargeInEnabled = bargeInCheck.checked;
    voice?.setBargeIn(bargeInEnabled ? "auto" : "off");
    saveVoicePrefs();
    renderControls();
  });
  langSelect.addEventListener("change", () => {
    speechLang = langSelect.value;
    voice?.language(speechLang);
    saveVoicePrefs();
  });
  asrSelect.addEventListener("change", () => {
    asrEngine = asrSelect.value === "whistle" ? "whistle" : "auto";
    voice?.setAsrEngine(asrEngine);
    saveVoicePrefs();
  });
  wakePresetSelect.addEventListener("change", () => {
    if (wakePresetSelect.value === CUSTOM_WAKE_VALUE) {
      wakePhraseField.hidden = false;
      if (wakeMode === "wakeword") { wakeMode = "model"; wakeModeSelect.value = "model"; }
      wakePhraseInput.value = wakePhrase === "Hey Jarvis" || wakePhrase === "Hey LiveKit" ? "Listen computer" : wakePhrase;
    } else {
      wakeModelId = wakePresetSelect.value;
      wakeMode = "wakeword";
      wakeModeSelect.value = "wakeword";
      wakePhraseField.hidden = true;
      const pageCfg = view?.options?.voice;
      const custom = pageCfg?.wake?.customModels?.find(m => m.id === wakeModelId);
      const builtin = BUILTIN_WAKE_MODELS.find(m => m.id === wakeModelId);
      wakePhrase = custom?.phrase ?? builtin?.phrase ?? wakeModelId;
      wakePhraseInput.value = wakePhrase;
    }
    saveVoicePrefs();
    renderControls();
  });
  wakeModeSelect.addEventListener("change", () => {
    const val = wakeModeSelect.value;
    wakeMode = (val === "wakeword" || val === "model" || val === "local" || val === "browser") ? val : "wakeword";
    if (wakeMode === "wakeword" && wakePresetSelect.value === CUSTOM_WAKE_VALUE) {
      wakePresetSelect.value = wakeModelId || BUILTIN_WAKE_MODELS[0].id;
    }
    wakePhraseField.hidden = wakeMode === "wakeword" && wakePresetSelect.value !== CUSTOM_WAKE_VALUE;
    saveVoicePrefs();
  });
  const setOutputEngine = async (engine: "browser" | "fast" | "neural") => {
    voiceOutputEngine = engine;
    ttsSelect.value = engine;
    saveVoicePrefs();
    if (engine === "browser") primeBrowserSpeech();
    if (autoSpeak) {
      outputState = engine !== "browser" ? "loading" : "ready";
      outputDetail = engine === "fast" ? "Loading fast voice (~9.5 MB)…" : engine === "neural" ? "Loading neural voice (~65 MB)…" : "";
      renderControls();
      try {
        const v = await ensureVoice();
        const ok = await v.enableOutput(engine);
        if (!ok && !disposed) voiceError = "Spoken replies were not enabled.";
      } catch (err) {
        if (!disposed) {
          outputState = "error";
          outputDetail = err instanceof Error ? err.message : "Could not switch voice engine.";
          voiceError = outputDetail;
        }
      }
    }
    renderControls();
    emitDockState();
  };
  ttsSelect.addEventListener("change", () => {
    const val = ttsSelect.value;
    void setOutputEngine(val === "neural" || val === "fast" ? val : "browser");
  });
  engineBrowserBtn.addEventListener("click", () => { void setOutputEngine("browser"); });
  engineFastBtn.addEventListener("click", () => { void setOutputEngine("fast"); });
  engineNeuralBtn.addEventListener("click", () => { void setOutputEngine("neural"); });
  voiceOutWakeBtn.addEventListener("click", () => upgradeToTalkBackAndWake());
  voiceOutRetryBtn.addEventListener("click", () => { void setOutputEngine(voiceOutputEngine); });
  voiceUpgradeBtn.addEventListener("click", () => upgradeToTalkBackAndWake());

  // Image attachment picker, paste, and drag-and-drop
  attachBtn.addEventListener("click", () => { imageInput.click(); });
  imageInput.addEventListener("change", () => {
    stageImageFiles(imageInput.files);
    imageInput.value = "";
  });
  textarea.addEventListener("paste", (e: ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file" && isSafeRasterImageMime(item.type)) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      stageImageFiles(files);
    }
  });
  let dragDepth = 0;
  body.addEventListener("dragenter", (e: DragEvent) => {
    if (e.dataTransfer?.types && !Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    if (!acceptsImages()) return;
    dragDepth++;
    body.classList?.add("drag-over");
  });
  body.addEventListener("dragover", (e: DragEvent) => {
    if (e.dataTransfer?.types && !Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
  });
  body.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) body.classList?.remove("drag-over");
  });
  body.addEventListener("drop", (e: DragEvent) => {
    e.preventDefault();
    dragDepth = 0;
    body.classList?.remove("drag-over");
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) stageImageFiles(files);
  });
  speakToggleBtn.addEventListener("click", async () => {
    if (autoSpeak) {
      autoSpeak = false;
      handsFreeLoop = false;
      handsFreeCheck.checked = false;
      keepWakeAfterSpeech = false;
      pendingWakeArm = false;
      chatStreams.clearSpeechQueue();
      clearHandsFree();
      clearWakeRearm();
      voice?.mute();
      speaking = false;
      outputState = "idle";
      outputDetail = "";
    } else {
      // Unlock Web Speech synchronously in the click gesture before async dynamic import
      primeBrowserSpeech();
      // Mark already-displayed replies as seen so toggling on only speaks new replies
      for (const m of effectiveMessages()) {
        if (m.role === "agent") spokenIds.add(m.id);
      }
      voiceError = "";
    errorKind = "voice";
      outputState = voiceOutputEngine !== "browser" ? "loading" : "ready";
      outputDetail = voiceOutputEngine === "fast" ? "Loading fast voice (~9.5 MB)…" : voiceOutputEngine === "neural" ? "Loading neural voice (~65 MB)…" : "";
      renderControls();
      try {
        const v = await ensureVoice();
        autoSpeak = await v.enableOutput(voiceOutputEngine);
        if (!autoSpeak) voiceError = "Spoken replies were not enabled.";
      } catch (err) {
        outputState = "error";
        outputDetail = err instanceof Error ? err.message : "Could not enable spoken replies.";
        voiceError = outputDetail;
      }
    }
    saveVoicePrefs();
    renderControls();
    emitDockState();
  });
  stopSpeakBtn.addEventListener("click", () => {
    clearHandsFree();
    interruptReplies("user_stop");
    speaking = false;
    renderControls();
    emitDockState();
  });
  wakeToggleBtn.addEventListener("click", async () => {
    const active = !["off", "paused", "error"].includes(wakeState);
    if (active) {
      voice?.stopWake();
      wakeState = "off";
      renderControls();
      emitDockState();
      return;
    }
    const modeVal = wakeModeSelect.value;
    wakeMode = (modeVal === "wakeword" || modeVal === "model" || modeVal === "local" || modeVal === "browser") ? modeVal : "wakeword";
    if (wakeMode === "wakeword" && wakePresetSelect.value !== CUSTOM_WAKE_VALUE) {
      wakeModelId = wakePresetSelect.value;
      const pageCfg = view?.options?.voice;
      const custom = pageCfg?.wake?.customModels?.find(m => m.id === wakeModelId);
      const builtin = BUILTIN_WAKE_MODELS.find(m => m.id === wakeModelId);
      wakePhrase = custom?.phrase ?? builtin?.phrase ?? wakeModelId;
    } else {
      if (wakeMode === "wakeword") wakeMode = "model";
      const phrase = wakePhraseInput.value.trim().replace(/\s+/g, " ");
      if (phrase.length < 3 || phrase.split(" ").length < 2) {
        voiceError = "Choose a wake phrase with at least two words (e.g. Listen computer).";
        renderControls();
        return;
      }
      wakePhrase = phrase;
    }
    saveVoicePrefs();
    voiceError = "";
    errorKind = "voice";
    try {
      const v = await ensureVoice();
      v.language(speechLang);
      await startWakeVoice(v, wakeMode);
    } catch (err) {
      voiceError = err instanceof Error ? err.message : "Could not start wake word.";
    }
    renderControls();
    emitDockState();
  });
  fullVoiceBtn.addEventListener("click", () => callbacks.onOpenVoiceModal());
  statusRetry.addEventListener("click", () => toggleMic());
  statusCancel.addEventListener("click", cancelHoldVoice);
  statusDismiss.addEventListener("click", dismissVoiceError);

  // Composer Mic tap-or-hold + unified live Voice Bar actions
  let micHoldTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressMicClick = false;
  const toggleMic = () => {
    clearHandsFree();
    voiceError = "";
    errorKind = "voice";
    if (voice?.speaking || chatStreams.hasActiveStreams) {
      interruptReplies("user_speech");
    }
    if (captureState === "recording") { finishVoiceCapture(); return; }
    if (captureState === "working") { cancelHoldVoice(); return; }
    captureState = "working";
    voiceDetail = "Preparing microphone…";
    renderControls();
    emitDockState();
    void ensureVoice().then(v => {
      if (disposed || captureState !== "working") return;
      return startVoiceCapture(v);
    }).catch(err => {
      captureState = "error";
      voiceError = err instanceof Error ? err.message : "Voice input could not start.";
      renderControls();
      emitDockState();
    });
  };
  const detachMicPtr = () => {
    window.removeEventListener("pointerup", endMicPtr);
    window.removeEventListener("pointercancel", endMicPtr);
  };
  const endMicPtr = (e: PointerEvent) => {
    detachMicPtr();
    if (micHoldTimer !== null) { clearTimeout(micHoldTimer); micHoldTimer = null; }
    if (micHolding) {
      micHolding = false;
      if (captureState === "error") {
        renderControls();
        return;
      }
      if (e.type === "pointercancel") cancelHoldVoice();
      else if (captureState === "recording") finishVoiceCapture();
      else cancelHoldVoice();
      renderControls();
    }
  };
  micBtn.addEventListener("pointerdown", (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    micHolding = false;
    suppressMicClick = false;
    if (captureState === "idle" || captureState === "error") {
      window.addEventListener("pointerup", endMicPtr);
      window.addEventListener("pointercancel", endMicPtr);
      micHoldTimer = setTimeout(() => {
        micHoldTimer = null;
        micHolding = true;
        suppressMicClick = true;
        toggleMic();
      }, 300);
    }
  });
  micBtn.addEventListener("click", (e: MouseEvent) => {
    if (suppressMicClick && e.detail !== 0) { suppressMicClick = false; return; }
    suppressMicClick = false;
    toggleMic();
  });
  voiceCancelBtn.addEventListener("click", () => cancelHoldVoice());
  voiceFinishBtn.addEventListener("click", () => {
    micHolding = false;
    holdRecordingActive = false;
    if (captureState === "recording") finishVoiceCapture();
  });

  // Composer typing & mention navigation
  textarea.addEventListener("input", () => {
    autoResize();
    updateMentionMenu();
    const retainedSend = chatFeed?.pending;
    if (retainedSend && textarea.value.trim() !== String(retainedSend.payload.text ?? "")) chatFeed!.discard();
    try {
      if (textarea.value) sessionStorage.setItem(draftKey, textarea.value);
      else sessionStorage.removeItem(draftKey);
    } catch { /* ignore */ }
    renderControls();
  });
  textarea.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (!mentionMenu.hidden && mentionMatches.length > 0) {
      if (e.key === "ArrowDown") { e.preventDefault(); mentionIndex = (mentionIndex + 1) % mentionMatches.length; updateMentionMenu(); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); mentionIndex = (mentionIndex - 1 + mentionMatches.length) % mentionMatches.length; updateMentionMenu(); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); applyMention(mentionMatches[mentionIndex]!.handle); return; }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMentionMenu(); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void sendMessage(textarea.value, "text");
    } else if (e.key === "Escape" && replyDraft && roomGroup()) {
      e.preventDefault();
      e.stopPropagation();
      replyDraft = null;
      renderControls();
    }
  });
  sendBtn.addEventListener("click", () => { void sendMessage(textarea.value, "text"); });

  // Reactive subscriptions (zero network work!)
  const offAgents = api.agents?.onChange?.(() => {
    if (disposed) return;
    if (sessionFeedStarted) void refreshSessionFeed();
    renderRoster();
    renderMessages();
    emitDockState();
  }) ?? (() => {});
  let lastChatRoom = chatRoom();
  let lastChatMessagesRef: readonly RuntimeChatMessage[] | null = null;
  const offChat = api.chat?.onChange?.(() => {
    if (disposed) return;
    populateWakePresets();
    const snap = api.chat?.snapshot?.();
    renderControls();
    if (isOpen && (snap?.unreadCount ?? 0) > 0) {
      api.chat?.clearUnread?.();
      return;
    }
    const nextRoom = snap?.room ?? "main";
    const roomChanged = nextRoom !== lastChatRoom;
    lastChatRoom = nextRoom;
    if (roomChanged) {
      chatStreams.notifyRoomChanged();
      lastChatMessagesRef = null;
    }
    const messagesUnchanged = !roomChanged && snap != null && lastChatMessagesRef === snap.messages;
    lastChatMessagesRef = snap?.messages ?? null;
    renderRoster();
    if (messagesUnchanged) syncStreamNodes();
    else renderMessages();
    renderActivity();
    emitDockState();
  }) ?? (() => {});
  const offInterrupt = api.chat?.onInterruptRequest?.(req => {
    if (disposed) return;
    clearHandsFree();
    if (req.streamId) chatStreams.interrupt(req.streamId, req.reason);
    else { interruptReplies(req.reason); speaking = false; }
    renderControls();
    emitDockState();
  }) ?? (() => {});
  const offAppReady = api.on?.("application_ready", () => { attachAutoSession(); void checkAssistant(); }) ?? (() => {});
  if (api.application?.available) attachAutoSession();

  renderRoster();
  renderMessages();
  renderActivity();
  renderControls();

  return {
    headerExtra,
    headerTitle,
    headerSub,
    body,
    onOpen() {
      isOpen = true;
      view?.setModalVisible(true);
      markAttentionSeen();
      api.chat?.clearUnread?.();
      // Name people by the page's signed admission: one local read when the chat opens
      void api.transport?.refresh?.().then(() => refreshSessionFeed()).catch(() => {});
      if (!agentsFetched && api.identity?.base && api.agents?.refresh) {
        agentsFetched = true;
        void api.agents.refresh().catch(() => { agentsFetched = false; });
      }
      renderRoster();
      renderMessages();
      renderActivity();
      renderControls();
      emitDockState();
      feed.scrollTop = feed.scrollHeight;
      updateRoomNav();
      void checkAssistant();
    },
    onClose() {
      conversation = null;
      isOpen = false;
      view?.setModalVisible(false);
      attentionSeen = false;
      rosterOpen = false;
      configOpen = false;
      closeMentionMenu();
      clearHandsFree();
      renderRoster();
      renderControls();
      emitDockState();
    },
    closeSubpanel() {
      if (!mentionMenu.hidden) { closeMentionMenu(); return true; }
      if (reactionPicker) { reactionPicker = null; renderMessages(); return true; }
      if (replyDraft && roomGroup()) { replyDraft = null; renderControls(); return true; }
      if (conversation) { conversation = null; renderControls(); return true; }
      if (threadRoot) { selectThread(null, threadRoot); return true; }
      if (rosterOpen || configOpen) {
        rosterOpen = false;
        configOpen = false;
        renderRoster();
        renderControls();
        return true;
      }
      return false;
    },
    startHoldVoice,
    finishHoldVoice,
    cancelHoldVoice,
    toggleDockVoice,
    dismissVoiceError,
    upgradeToTalkBackAndWake,
    focusInput() { textarea.focus(); },
    scrollToBottom() { feed.scrollTop = feed.scrollHeight; },
    getDockState,
    dispose() {
      disposed = true;
      clearHandsFree();
      clearWakeRearm();
      detachMicPtr();
      if (micHoldTimer !== null) clearTimeout(micHoldTimer);
      if (lateTimer !== null) clearTimeout(lateTimer);
      sessionAbort?.abort();
      offAgents();
      offChat();
      offInterrupt();
      offAppReady();
      offPageStatus();
      chatStreams.dispose();
      voice?.dispose();
      for (const url of [...ownedObjectUrls]) revokeManagedUrl(url);
      imageUrlCache.clear();
      pendingImages = [];
    },
  };
}
