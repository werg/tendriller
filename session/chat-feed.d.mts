import type { ApplicationBackend, ApplicationOperation } from '../contract/application.mjs';

export declare const CHAT_COMMAND: 'agentMessage';
export declare const CHAT_RECEIPT_COMMAND: 'agentReceipt';
export declare const CHAT_FEED_QUERY: 'agentFeed';
export declare const CHAT_TOPICS: readonly ['agent/message'];

/** Why a page cannot take a chat message: the command or feed query is not declared, or a topic has no `$reducers` binding. */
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
  readonly senderHandle?: string;
}
export interface ChatFeedSnapshot {
  readonly messages: readonly ChatFeedEntry[];
  readonly activity: readonly ChatFeedEntry[];
  readonly receipts: Readonly<Record<string, readonly { readonly author?: string; readonly state?: string }[]>>;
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
  declared(): Promise<{ readonly send: boolean; readonly feed: boolean; readonly standardPipe: boolean; readonly requiredTopics: readonly string[] }>;
  /** Whether the page can take a chat message at all, checked before anyone types. */
  readiness(): Promise<ChatReadiness>;
  read(): Promise<ChatFeedSnapshot | null>;
  watch(listener: (snapshot: ChatFeedSnapshot) => void, options?: { readonly signal?: AbortSignal }): { refresh(): Promise<void>; stop(): void };
  send(payload: Readonly<Record<string, unknown>>, options?: { readonly operationId?: string }): Promise<ChatSendResult>;
  reconcile(): Promise<ChatPendingSend | null>;
  putAttachment(bytes: Uint8Array, options?: { readonly mediaType?: string }): Promise<{ readonly contentId: string; readonly ref: unknown }>;
  getAttachment(refOrId: unknown): Promise<Uint8Array | null>;
  readonly pending: ChatPendingSend | null;
  discard(): void;
}

export declare function createChatFeed(
  backend: ApplicationBackend,
  options?: { readonly storage?: ChatFeedStorage | null; readonly key?: string | null },
): ChatFeed;
