import type {
  PagePersonEntry,
  RuntimeChat,
  RuntimeChatActivity,
  RuntimeChatEmbed,
  RuntimeChatInterruptReason,
  RuntimeChatInterruptRequest,
  RuntimeChatMountOptions,
  RuntimeChatGroup,
  RuntimeChatMessage,
  RuntimeChatOptions,
  RuntimeChatSnapshot,
  RuntimeChatStream,
} from "../../contract/index.ts";
import type { TendrilConfig } from "./types";

const HANDLE_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const ROOM_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/** How a mention writes a shown name: "Fern Otter" is `fern-otter`. Empty for a name without letters or digits. */
export function mentionName(name: string): string {
  return name.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
}

function sanitizeHandle(raw: string): string {
  const cleaned = String(raw ?? "").trim().replace(/^@+/, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[^a-z]+/, "").slice(0, 32);
  return HANDLE_RE.test(cleaned) ? cleaned : "you";
}

/**
 * What the chat surface (the modal or an embedded chat) writes: the page's one conversation
 * (the agent pipe) as it reads it. Never part of the public contract: a page configures the
 * chat; it cannot inject messages beside the conversation.
 */
export interface ChatView {
  /** `selfNames`: the names other people see this reader under, each of which a mention may use. */
  setMessages(messages: readonly RuntimeChatMessage[], selfNames?: readonly string[]): void;
  setStreams(streams: readonly RuntimeChatStream[]): void;
  setActivity(items: readonly RuntimeChatActivity[]): void;
  setPeople(people: readonly PagePersonEntry[]): void;
  setModalVisible(open: boolean): void;
  /** The runtime's page UI registers how to embed the chat in a page element. */
  setMounter(mounter: ((container: HTMLElement) => RuntimeChatEmbed) | null): void;
  readonly options: Readonly<RuntimeChatOptions>;
}

const views = new WeakMap<RuntimeChat, ChatView>();
/** The view writer of a runtime chat, for the runtime's own chat surfaces. */
export const chatView = (api: RuntimeChat | null | undefined): ChatView | null => (api && views.get(api)) ?? null;

export interface ChatStore {
  readonly api: RuntimeChat;
  readonly view: ChatView;
}

/**
 * Inert, zero-network chat state shared between the page and the runtime's chat surfaces. The
 * messages are always the page's conversation (the agent pipe); the page only configures how the
 * chat presents it (title, room) and what it can do beyond messages (@cloud/@local relays, saving a
 * shared file, connecting an agent).
 */
export function createChatStore(cfg: TendrilConfig): ChatStore {
  const handleKey = `tendril:user-handle:${cfg.id}`;
  let storedHandle: string | null = null;
  try {
    const saved = localStorage.getItem(handleKey);
    if (saved && HANDLE_RE.test(saved)) storedHandle = saved;
  } catch { /* blocked storage */ }

  let options: RuntimeChatOptions = {};
  let messages: RuntimeChatMessage[] = [];
  let streams: RuntimeChatStream[] = [];
  let activity: RuntimeChatActivity[] = [];
  let people: PagePersonEntry[] = [];
  let userHandle = storedHandle ?? "you";
  let unreadCount = 0;
  let lastIncomingAt = 0;
  let targetId: string | null | "*" = null;
  let modalVisible = false;
  let mounter: ((container: HTMLElement) => RuntimeChatEmbed) | null = null;
  const pings = new Set<string>();
  const seenIds = new Set<string>();
  let seeded = false;

  const listeners = new Set<(snap: RuntimeChatSnapshot) => void>();
  const openListeners = new Set<(open: boolean) => void>();
  const interruptListeners = new Set<(req: RuntimeChatInterruptRequest) => void>();

  const group = (): RuntimeChatGroup => Object.freeze({
    replies: true,
    reactions: true,
    attachments: true,
    cloud: Boolean(options.relays?.cloud),
    local: Boolean(options.relays?.local),
    files: typeof options.saveFile === "function",
    connectAgent: typeof options.connectAgent === "function",
  });

  const snapshot = (): RuntimeChatSnapshot => Object.freeze({
    title: options.title ?? "Assistant",
    room: options.room ?? "main",
    messages: Object.freeze(messages.slice()),
    streams: Object.freeze(streams.slice()),
    activity: Object.freeze(activity.slice()),
    people: Object.freeze(people.slice()),
    userHandle,
    unreadCount,
    pingIds: Object.freeze([...pings]),
    lastIncomingAt,
    targetId,
    group: group(),
    ...(options.notice ? { composerNotice: Object.freeze({ ...options.notice }) } : {}),
  });

  const emit = () => {
    const snap = snapshot();
    for (const listener of listeners) {
      try { listener(snap); } catch { /* Listener errors cannot break chat updates. */ }
    }
  };

  const cleanNotice = (next: RuntimeChatOptions["notice"]) => next && typeof next.message === "string" && next.message.trim()
    ? Object.freeze({
        message: next.message.trim(),
        ...(typeof next.actionLabel === "string" && next.actionLabel.trim() ? { actionLabel: next.actionLabel.trim() } : {}),
        ...(typeof next.actionUrl === "string" && /^(?:https?:\/\/|\/)/i.test(next.actionUrl.trim()) ? { actionUrl: next.actionUrl.trim() } : {}),
        ...(next.actionKind === "connect-agent" ? { actionKind: "connect-agent" as const } : {}),
        ...(next.disableComposer === true ? { disableComposer: true } : {}),
      })
    : null;

  const view: ChatView = {
    get options() { return options; },
    setMessages(next, selfNames = []) {
      const byId = new Map(next.map(m => [m.id, m]));
      for (const id of pings) if (!byId.has(id)) pings.delete(id);
      const mine = new Set([people.find(p => p.is_self)?.handle ?? (userHandle === "you" ? "" : userHandle), ...selfNames]
        .map(mentionName).filter(Boolean));
      let incoming = 0;
      for (const msg of next) {
        if (seenIds.has(msg.id)) continue;
        seenIds.add(msg.id);
        if (!seeded || msg.isSelf || msg.role === "system") continue;
        const parent = msg.replyTo && byId.get(msg.replyTo);
        const prose = msg.text.replace(/`{3}[\s\S]*?(?:`{3}|$)|`[^`\n]*`/g, "");
        const mentioned = Array.from(prose.normalize("NFC").matchAll(/(?:^|[^\p{L}\p{M}\p{N}_@.+-])@([\p{L}\p{M}\p{N}_-]+)/gu))
          .some(match => mine.has(match[1]!.toLowerCase()));
        // A mention, a reply to me, or an open ask waits for me until I look at it
        if (mentioned || (parent && parent.isSelf) || (msg.ask && !msg.ask.decision && msg.ask.forMe)) pings.add(msg.id);
        if (!modalVisible) incoming++;
      }
      seeded = true;
      messages = next.map(m => Object.freeze({ ...m }));
      if (incoming > 0) {
        unreadCount += incoming;
        lastIncomingAt = Date.now();
      }
      emit();
    },
    setStreams(next) {
      streams = next
        .filter(s => (s.text && s.text.trim()) || s.status === "thinking" || s.status === "interrupted")
        .map(s => Object.freeze({ ...s }));
      emit();
    },
    setActivity(items) {
      activity = items.map(a => Object.freeze({ ...a }));
      emit();
    },
    setPeople(next) {
      people = next.map(p => Object.freeze({ ...p }));
      if (!storedHandle) {
        const self = people.find(p => p.is_self);
        if (self?.handle) userHandle = sanitizeHandle(self.handle);
      }
      emit();
    },
    setMounter(next) { mounter = next; },
    setModalVisible(open) {
      modalVisible = open;
      if (open && unreadCount > 0) {
        unreadCount = 0;
        emit();
      }
    },
  };

  const api: RuntimeChat = Object.freeze({
    snapshot,
    onChange(listener: (snap: RuntimeChatSnapshot) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    configure(patch: RuntimeChatOptions) {
      if (!patch || typeof patch !== "object") throw new TypeError("Configure the chat with an options object.");
      if (patch.room !== undefined && (typeof patch.room !== "string" || !ROOM_RE.test(patch.room))) throw new TypeError("A chat room is a lowercase name of up to 64 characters.");
      if (patch.context != null && (typeof patch.context.label !== "string" || !patch.context.label.trim() || patch.context.label.length > 120)) throw new TypeError("Chat context needs a label of up to 120 characters.");
      const before = options;
      options = Object.freeze({
        ...options,
        ...patch,
        ...(patch.relays ? { relays: Object.freeze({ ...options.relays, ...patch.relays }) } : {}),
        ...("notice" in patch ? { notice: cleanNotice(patch.notice) } : {}),
      });
      if (before.room !== options.room) { pings.clear(); seenIds.clear(); seeded = false; }
      emit();
      // Undo exactly what this call set, unless a later call replaced it
      return () => {
        const next: Record<string, unknown> = { ...options };
        for (const key of Object.keys(patch) as (keyof RuntimeChatOptions)[]) {
          if (key === "relays") {
            const relays: Record<string, unknown> = { ...options.relays };
            for (const [name, relay] of Object.entries(patch.relays ?? {})) if (relays[name] === relay) delete relays[name];
            next.relays = Object.freeze(relays);
          } else if (next[key] === (patch as Record<string, unknown>)[key] || key === "notice") delete next[key];
        }
        options = Object.freeze(next) as RuntimeChatOptions;
        emit();
      };
    },
    mount(container: HTMLElement, { title, room }: RuntimeChatMountOptions = {}) {
      if (!mounter) throw new Error("The page's chat UI is not loaded here.");
      if (!(container instanceof HTMLElement)) throw new TypeError("Mount the chat in a page element.");
      const undo = title !== undefined || room !== undefined ? api.configure({ ...(title !== undefined ? { title } : {}), ...(room !== undefined ? { room } : {}) }) : null;
      const embed = mounter(container);
      return Object.freeze({ focus: () => embed.focus(), close: () => { embed.close(); undo?.(); } });
    },
    acknowledgePing(id: string) {
      if (pings.delete(id)) emit();
    },
    setTarget(next: string | null | "*") {
      targetId = next;
      emit();
    },
    setUserHandle(raw: string) {
      const next = sanitizeHandle(raw);
      storedHandle = next;
      userHandle = next;
      try { localStorage.setItem(handleKey, next); } catch { /* ignore */ }
      emit();
    },
    clearUnread() {
      if (unreadCount === 0) return;
      unreadCount = 0;
      emit();
    },
    onOpenRequest(listener: (open: boolean) => void) {
      openListeners.add(listener);
      return () => { openListeners.delete(listener); };
    },
    open() {
      for (const l of openListeners) { try { l(true); } catch { /* ignore */ } }
    },
    close() {
      for (const l of openListeners) { try { l(false); } catch { /* ignore */ } }
    },
    onInterruptRequest(listener: (req: RuntimeChatInterruptRequest) => void) {
      interruptListeners.add(listener);
      return () => { interruptListeners.delete(listener); };
    },
    interrupt(streamId?: string, reason: RuntimeChatInterruptReason = "user_stop") {
      const req: RuntimeChatInterruptRequest = Object.freeze({ ...(streamId ? { streamId } : {}), reason });
      for (const l of interruptListeners) { try { l(req); } catch { /* ignore */ } }
    },
  });
  views.set(api, view);
  return { api, view };
}
