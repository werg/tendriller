import type { ApplicationBackend, ApplicationOperation } from '../contract/application.ts';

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

