// Page chat over an application backend: one declared command (`agentMessage`), one declared
// feed query (`agentFeed`) re-read on every materialized change, and one content path.
// It consumes only the public application contract and imports no Chronolog code, so the
// browser runtime renders the chat without carrying application logic of its own.
//
// Sends are exactly-once by operation ID. The intent (operation ID + exact payload) is kept
// before the command is attempted, so an uncertain reply or a reload resubmits the original
// work. `operations.retry(operationId)` answers whether the signed operation is already stored
// (and re-announces it); only when it is not does the same command run again under the same ID.

import type { ApplicationBackend } from '../contract/application.ts';
import type { Caught } from './log-primitives.ts';
import { missingReducerBindings } from './reducer-bindings.ts';
import type { ApplicationOperation } from '../contract/application.ts';

export type ChatAction = 'agentReaction' | 'agentDecide' | 'agentRoom';
export type ChatInterruptReason = 'user_speech' | 'wake' | 'user_stop';

export interface ChatStreamFrame {
  readonly authorId: string;
  readonly room: string;
  readonly handle?: string;
  readonly messageAuthor?: string;
  readonly messageOperationId?: string;
  readonly text: string;
  readonly delta?: string;
  readonly seq?: number;
  readonly status?: 'streaming' | 'thinking' | 'interrupted';
  readonly done: boolean;
  readonly interrupted: boolean;
  readonly atMs: number;
}

export interface ChatFeedSignals {
  readonly available?: boolean;
  subscribe(options: { readonly topics?: readonly string[]; readonly mode?: 'all' | 'latest'; readonly signal?: AbortSignal }): AsyncIterable<{ readonly authorId: string; readonly topic: string; readonly payload: unknown }>;
  send(topic: string, payload: unknown, options?: { readonly ttlMs?: number; readonly signal?: AbortSignal }): Promise<unknown>;
}

/** Why a page cannot take a chat message: the command or feed query is not declared, or the page log lacks a chat topic. */
export type ChatUnavailableReason = 'command_undeclared' | 'feed_undeclared' | 'topic_unbound';
export interface ChatReadiness {
  readonly ready: boolean;
  readonly reason: ChatUnavailableReason | null;
  /** The command, query or topics that are missing. */
  readonly missing: readonly string[];
}

export interface ChatFeedRef { readonly author?: string; readonly operationId?: string }
export interface ChatFeedEntry {
  readonly author: string;
  readonly operationId: string;
  readonly eventId?: string;
  readonly atMs?: number | null;
  readonly channel?: string;
  readonly to?: readonly string[];
  readonly text?: string;
  readonly data?: unknown;
  readonly attachments?: unknown;
  readonly inReplyTo?: ChatFeedRef;
  readonly replyToUser?: boolean;
  readonly room?: string;
  readonly fromHandle?: string;
  readonly toHandles?: readonly string[];
  readonly reactions?: readonly { readonly emoji: string; readonly count: number; readonly authors: readonly string[] }[];
  readonly ask?: { readonly kind: 'approval' | 'question'; readonly id?: string; readonly title?: string; readonly options: readonly string[] };
  readonly decision?: { readonly decision: string; readonly note?: string; readonly author: string; readonly atMs?: number | null };
  readonly relay?: { readonly handle: string; readonly label: string };
  readonly file?: { readonly name: string; readonly content: string; readonly language?: string };
}
export interface ChatRoomControl { readonly hushed: boolean; readonly author: string; readonly atMs?: number | null; readonly note?: string }
export interface ChatFeedSnapshot {
  readonly messages: readonly ChatFeedEntry[];
  readonly activity: readonly ChatFeedEntry[];
  readonly receipts: Readonly<Record<string, readonly { readonly author?: string; readonly state?: string }[]>>;
  /** Room controls by room (`*`: every room): whether agents are hushed there. */
  readonly controls: Readonly<Record<string, ChatRoomControl>>;
}
export interface ChatPendingSend {
  readonly operationId: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}
export interface ChatSendResult {
  readonly operationId: string;
  readonly operation: ApplicationOperation;
  /** True when an already stored operation was confirmed instead of submitted again. */
  readonly resumed: boolean;
}
export interface ChatFeedStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export interface ChatFeed {
  declared(): Promise<{ readonly send: boolean; readonly feed: boolean; readonly standardPipe: boolean; readonly actions: readonly ChatAction[]; readonly requiredTopics: readonly string[] }>;
  /** Whether the page can take a chat message at all, checked before anyone types. */
  readiness(): Promise<ChatReadiness>;
  read(): Promise<ChatFeedSnapshot | null>;
  watch(listener: (snapshot: ChatFeedSnapshot) => void, options?: { readonly signal?: AbortSignal }): { refresh(): Promise<void>; stop(): void };
  /** Subscribe to live ephemeral `agent/stream` frames on this conversation (no-op when signals are absent). */
  watchStreams(listener: (frame: ChatStreamFrame) => void, options?: { readonly signal?: AbortSignal }): { stop(): void };
  /** Broadcast an ephemeral `agent/interrupt` signal so streaming agents halt generation (no-op when signals are absent). */
  interruptStream(options?: {
    readonly streamId?: string;
    readonly messageAuthor?: string;
    readonly messageOperationId?: string;
    readonly room?: string;
    readonly reason?: ChatInterruptReason;
    readonly spokenChars?: number;
  }): Promise<void>;
  send(payload: Readonly<Record<string, unknown>>, options?: { readonly operationId?: string }): Promise<ChatSendResult>;
  /** Run a reaction, a decision on an ask, or a room hush, and wait for its outcome. */
  act(name: ChatAction, input: Readonly<Record<string, unknown>>): Promise<ApplicationOperation>;
  reconcile(): Promise<ChatPendingSend | null>;
  putAttachment(bytes: Uint8Array, options?: { readonly mediaType?: string }): Promise<{ readonly contentId: string; readonly ref: unknown }>;
  getAttachment(refOrId: unknown): Promise<Uint8Array | null>;
  readonly pending: ChatPendingSend | null;
  discard(): void;
}

export type { ApplicationBackend };

export const CHAT_COMMAND = 'agentMessage';
export const CHAT_RECEIPT_COMMAND = 'agentReceipt';
export const CHAT_FEED_QUERY = 'agentFeed';
export const CHAT_STREAM_TOPIC = 'agent/stream';
export const CHAT_INTERRUPT_TOPIC = 'agent/interrupt';
/** The conversation's other commands: reactions, a person's decision on an ask, a room's hush. */
export const CHAT_ACTIONS: readonly ['agentReaction', 'agentDecide', 'agentRoom'] = Object.freeze(['agentReaction', 'agentDecide', 'agentRoom'] as const);
/** The topics the chat command writes and the feed reads; each needs an effective reducer binding. */
export const CHAT_TOPICS: readonly ['agent/message'] = Object.freeze(['agent/message'] as const);

const codeOf = (error: Caught): string => String(error?.code ?? error?.message ?? '');
const randomId = (): string => (typeof crypto?.randomUUID === 'function'
  ? crypto.randomUUID()
  : `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

function declaredNames(value: unknown): string[] | null {
  if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : String((item as { name?: unknown } | null)?.name ?? '')).filter(Boolean);
  if (value && typeof value === 'object') return Object.keys(value);
  return null;
}

function readPending(storage: ChatFeedStorage | null, key: string | null): ChatPendingSend | null {
  if (!storage || !key) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { operationId?: unknown; payload?: unknown; createdAt?: unknown } | null;
    if (typeof parsed?.operationId !== 'string' || !parsed.operationId || !parsed.payload || typeof parsed.payload !== 'object') return null;
    return Object.freeze({
      operationId: parsed.operationId,
      payload: parsed.payload as Readonly<Record<string, unknown>>,
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
    });
  } catch { return null; }
}

/**
 * Bind the page chat to an application backend.
 * `storage`/`key` (e.g. `sessionStorage`) keep the one unconfirmed send across a reload.
 */
export function createChatFeed(
  backend: ApplicationBackend,
  { storage = null, key = null, signals = null }: {
    readonly storage?: ChatFeedStorage | null;
    readonly key?: string | null;
    readonly signals?: ChatFeedSignals | null;
  } = {},
): ChatFeed {
  let pending = readPending(storage, key);
  let declaredPromise: ReturnType<ChatFeed['declared']> | null = null;

  const persist = (next: ChatPendingSend | null): void => {
    pending = next ? Object.freeze(next) : null;
    if (!storage || !key) return;
    try {
      if (pending) storage.setItem(key, JSON.stringify(pending));
      else storage.removeItem(key);
    } catch { /* storage unavailable: the intent stays in memory for this document */ }
  };

  const declared = (): ReturnType<ChatFeed['declared']> => declaredPromise ??= (async () => {
    let commands: string[] | null = null;
    let queries: string[] | null = null;
    try {
      const description = typeof backend?.describe === 'function' ? await backend.describe() : null;
      commands = declaredNames(description?.commands);
      queries = declaredNames(description?.queries);
    } catch { /* an undescribed backend is judged by its methods alone */ }
    return Object.freeze({
      send: typeof backend?.command === 'function' && (commands === null || commands.includes(CHAT_COMMAND)),
      feed: typeof backend?.query === 'function' && (queries === null || queries.includes(CHAT_FEED_QUERY)),
      // The standard pipe declares message and receipt commands; composition can target one application owner.
      standardPipe: commands !== null && commands.includes(CHAT_COMMAND) && commands.includes(CHAT_RECEIPT_COMMAND),
      actions: Object.freeze(CHAT_ACTIONS.filter(name => typeof backend?.command === 'function' && (commands === null || commands.includes(name)))),
      requiredTopics: Object.freeze([...new Set([
        backend?.definition?.commands?.[CHAT_COMMAND]?.topic,
        backend?.definition?.commands?.[CHAT_RECEIPT_COMMAND]?.topic,
        backend?.definition?.queries?.[CHAT_FEED_QUERY]?.topic,
      ].filter((topic): topic is string => typeof topic === 'string'))]),
    });
  })();

  /**
   * Whether this page can take a chat message at all, judged before anyone types: the definition
   * declares the `agentMessage` command and the `agentFeed` query, and the page's log has the
   * declared state owners for the standard pipe (read fresh from a view's topics). A backend that
   * cannot show its topics is judged by its definition alone; the application session still
   * authorizes and executes commands.
   */
  async function readiness(): Promise<ChatReadiness> {
    const { send, feed, standardPipe, requiredTopics } = await declared();
    if (!send) return Object.freeze({ ready: false, reason: 'command_undeclared', missing: Object.freeze([CHAT_COMMAND]) });
    if (!feed) return Object.freeze({ ready: false, reason: 'feed_undeclared', missing: Object.freeze([CHAT_FEED_QUERY]) });
    const topics = requiredTopics.length ? requiredTopics : standardPipe ? CHAT_TOPICS : [];
    const unbound = topics.length ? await missingReducerBindings(backend, topics) : [];
    return unbound.length
      ? Object.freeze({ ready: false, reason: 'topic_unbound', missing: Object.freeze(unbound) })
      : Object.freeze({ ready: true, reason: null, missing: Object.freeze([]) });
  }

  /** The stored operation for `operationId`, re-announced to peers, or null when none is stored. */
  const stored = async (operationId: string) => {
    if (typeof backend?.operations?.retry !== 'function') return null;
    try { return (await backend.operations.retry(operationId)) ?? null; }
    catch { return null; }
  };

  async function read(): Promise<ChatFeedSnapshot | null> {
    if (!(await declared()).feed) return null;
    // `declared().feed` says it has a query method
    const result = await (backend as Required<Pick<ApplicationBackend, 'query'>>).query(CHAT_FEED_QUERY, null);
    const value = (result && typeof result === 'object' && 'value' in result ? (result as { value: unknown }).value : result) as Partial<ChatFeedSnapshot> | null | undefined;
    if (!value || typeof value !== 'object' || !Array.isArray(value.messages) || !Array.isArray(value.activity)) return null;
    return Object.freeze({
      messages: value.messages,
      activity: value.activity,
      receipts: value.receipts && typeof value.receipts === 'object' ? value.receipts : {},
      controls: value.controls && typeof value.controls === 'object' ? value.controls : {},
    });
  }

  /**
   * Re-derive the feed after every materialized change (one read in flight; a change during
   * a read schedules exactly one more). Late earlier operations simply produce a new snapshot.
   */
  function watch(listener: (snapshot: ChatFeedSnapshot) => void, { signal }: { readonly signal?: AbortSignal } = {}) {
    let running = false;
    let dirty = false;
    let stopped = false;
    const ended = new AbortController(); // Also ends the change stream, which otherwise waits for the next change
    const refresh = async (): Promise<void> => {
      if (stopped) return;
      if (running) { dirty = true; return; }
      running = true;
      try {
        do {
          dirty = false;
          let snapshot: ChatFeedSnapshot | null = null;
          try { snapshot = await read(); } catch { snapshot = null; }
          if (!stopped && snapshot) listener(snapshot);
        } while (dirty && !stopped);
      } finally { running = false; }
    };
    void refresh();
    void (async () => {
      try {
        for await (const _change of backend.changes({ signal: ended.signal })) {
          if (stopped) break;
          await refresh();
        }
      } catch { /* the session closed */ }
    })();
    const stop = (): void => {
      stopped = true;
      ended.abort();
      signal?.removeEventListener('abort', stop);
    };
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    return Object.freeze({ refresh, stop });
  }

  /** Subscribe to live ephemeral `agent/stream` frames on this conversation. */
  function watchStreams(listener: (frame: ChatStreamFrame) => void, { signal }: { readonly signal?: AbortSignal } = {}) {
    if (!signals || signals.available === false) {
      return Object.freeze({ stop(): void {} });
    }
    const localAbort = new AbortController();
    const combined = signal ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal;
    void (async () => {
      try {
        for await (const raw of signals.subscribe({ topics: [CHAT_STREAM_TOPIC], mode: 'all', signal: combined })) {
          if (combined.aborted) break;
          if (!raw.payload || typeof raw.payload !== 'object' || Array.isArray(raw.payload)) continue;
          const val = raw.payload as Record<string, unknown>;
          const room = typeof val.room === 'string' && val.room.trim() ? val.room.trim() : 'main';
          const status = val.status === 'thinking' || val.status === 'interrupted' || val.status === 'streaming'
            ? val.status
            : undefined;
          listener(Object.freeze({
            authorId: raw.authorId,
            room,
            ...(typeof val.handle === 'string' && val.handle ? { handle: val.handle } : {}),
            ...(typeof val.messageAuthor === 'string' && val.messageAuthor ? { messageAuthor: val.messageAuthor } : {}),
            ...(typeof val.messageOperationId === 'string' && val.messageOperationId ? { messageOperationId: val.messageOperationId } : {}),
            text: typeof val.text === 'string' ? val.text : '',
            ...(typeof val.delta === 'string' && val.delta ? { delta: val.delta } : {}),
            ...(typeof val.seq === 'number' && Number.isFinite(val.seq) ? { seq: val.seq } : {}),
            ...(status ? { status } : {}),
            done: val.done === true,
            interrupted: val.interrupted === true,
            atMs: typeof val.atMs === 'number' && Number.isFinite(val.atMs) ? val.atMs : Date.now(),
          }));
        }
      } catch { /* signal stream closed */ }
    })();
    return Object.freeze({ stop(): void { localAbort.abort(); } });
  }

  /** Broadcast an ephemeral `agent/interrupt` signal so streaming agents halt generation. */
  async function interruptStream(options: {
    readonly streamId?: string;
    readonly messageAuthor?: string;
    readonly messageOperationId?: string;
    readonly room?: string;
    readonly reason?: ChatInterruptReason;
    readonly spokenChars?: number;
  } = {}): Promise<void> {
    if (!signals || signals.available === false) return;
    await signals.send(CHAT_INTERRUPT_TOPIC, {
      ...(options.streamId ? { streamId: options.streamId } : {}),
      ...(options.messageAuthor ? { messageAuthor: options.messageAuthor } : {}),
      ...(options.messageOperationId ? { messageOperationId: options.messageOperationId } : {}),
      room: options.room?.trim() || 'main',
      reason: options.reason ?? 'user_stop',
      ...(typeof options.spokenChars === 'number' ? { spokenChars: options.spokenChars } : {}),
      atMs: Date.now(),
    }, { ttlMs: 10_000 }).catch(() => {});
  }

  /** Store an attachment through the one content path; returns its id and opaque reference. */
  async function putAttachment(bytes: Uint8Array, { mediaType }: { readonly mediaType?: string } = {}) {
    if (typeof backend?.content?.put !== 'function') {
      throw Object.assign(new Error('This page session does not support attachments.'), { code: 'CHAT_CONTENT_UNSUPPORTED' });
    }
    const ref = (await backend.content.put(bytes, { deduplicate: true, ...(mediaType ? { mediaType } : {}) })) as { readonly id?: unknown; readonly hash?: unknown } | null | undefined;
    const contentId = typeof ref?.id === 'string' && ref.id ? ref.id : typeof ref?.hash === 'string' ? ref.hash : null;
    if (!contentId) throw Object.assign(new Error('The stored attachment has no content id.'), { code: 'CHAT_CONTENT_INVALID' });
    return Object.freeze({ contentId, ref });
  }

  /** Read attachment bytes by reference (or content id). */
  async function getAttachment(refOrId: unknown): Promise<Uint8Array | null> {
    if (typeof backend?.content?.get !== 'function') return null;
    return backend.content.get(refOrId);
  }

  /**
   * Send one chat message under `operationId` (generated when omitted). Passing the retained
   * pending operation ID resubmits its exact original payload; an already stored operation is
   * confirmed instead of written twice.
   */
  async function send(payload: ChatPendingSend['payload'], { operationId }: { readonly operationId?: string } = {}): Promise<ChatSendResult> {
    if (!(await declared()).send) {
      throw Object.assign(new Error(`This page does not declare the ${CHAT_COMMAND} chat command.`), { code: 'CHAT_COMMAND_UNDECLARED' });
    }
    const id = operationId ?? randomId();
    const retained = pending?.operationId === id ? pending : null;
    const resuming = retained !== null;
    const intent = retained ?? { operationId: id, payload, createdAt: Date.now() };
    persist(intent);
    if (resuming) {
      const existing = await stored(id);
      if (existing) { persist(null); return Object.freeze({ operationId: id, operation: existing, resumed: true }); }
    }
    try {
      const operation = await (backend as Required<Pick<ApplicationBackend, 'command'>>).command(CHAT_COMMAND, intent.payload, { operationId: id });
      persist(null);
      return Object.freeze({ operationId: id, operation, resumed: false });
    } catch (error) {
      // The reply was uncertain: the operation may be stored although the call failed.
      const existing = await stored(id);
      if (existing) { persist(null); return Object.freeze({ operationId: id, operation: existing, resumed: true }); }
      throw Object.assign(error instanceof Error ? error : new Error(codeOf(error as Caught) || 'CHAT_SEND_FAILED'), { operationId: id });
    }
  }

  /**
   * Run one of the conversation's other commands (`agentReaction`, `agentDecide`, `agentRoom`) and
   * wait for its outcome: a rejection (a decided ask, a hushed room) is an error with its code.
   */
  async function act(name: ChatAction, input: Readonly<Record<string, unknown>>) {
    if (!CHAT_ACTIONS.includes(name)) throw Object.assign(new Error(`${name} is not a conversation command.`), { code: 'CHAT_ACTION_UNKNOWN' });
    if (!(await declared()).actions.includes(name)) {
      throw Object.assign(new Error(`This page does not declare ${name}.`), { code: 'CHAT_COMMAND_UNDECLARED' });
    }
    const operation = await (backend as Required<Pick<ApplicationBackend, 'command'>>).command(name, input, { operationId: `${name}-${randomId()}` });
    const done = typeof operation?.materialized === 'function' ? await operation.materialized() : null;
    if (done && done.outcome !== 'accepted') {
      throw Object.assign(new Error(done.rejectionCode ?? 'CHAT_ACTION_REJECTED'), { code: done.rejectionCode ?? 'CHAT_ACTION_REJECTED' });
    }
    return operation;
  }

  /** After a reload: confirm a retained send that was stored meanwhile. Returns what is still unsent. */
  async function reconcile(): Promise<ChatPendingSend | null> {
    if (!pending) return null;
    if (await stored(pending.operationId)) { persist(null); return null; }
    return pending;
  }

  return Object.freeze({
    declared,
    readiness,
    read,
    watch,
    watchStreams,
    interruptStream,
    send,
    act,
    reconcile,
    putAttachment,
    getAttachment,
    get pending() { return pending; },
    discard() { persist(null); },
  });
}
