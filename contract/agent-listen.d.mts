export declare const WAIT_MESSAGES_TOOL = 'wait_for_messages';

export declare const HOSTED_LISTEN_DEFAULT_SECONDS: number;
export declare const HOSTED_LISTEN_MAX_SECONDS: number;
export declare const STDIO_LISTEN_DEFAULT_SECONDS: number;
export declare const STDIO_LISTEN_MAX_SECONDS: number;
export declare const ROOM_LISTEN_DEFAULT_SECONDS: number;
export declare const ROOM_LISTEN_MAX_SECONDS: number;

export interface IncomingFeedMessage {
  readonly key: string;
  readonly author: string;
  readonly authorLabel: string;
  readonly fromHandle?: string;
  readonly operationId: string;
  readonly channel: 'chat' | 'agents';
  readonly room: string;
  readonly atMs: number;
  readonly text: string;
  readonly toHandles?: readonly string[];
  readonly inReplyTo?: { readonly author: string; readonly operationId: string };
}

export declare function clampListenSeconds(value: unknown, defaultSeconds: number, maxSeconds: number): number;
export declare function shouldListenAfter(options?: {
  listenAfter?: boolean;
  channel?: string;
  expectReply?: boolean;
}): boolean;
export declare function listenLoopInstructions(surface?: 'hosted' | 'stdio'): string;
export declare function feedMessageKey(entry: unknown): string;
export declare function feedMessageAuthorLabel(entry: unknown): string;
export declare function extractNewFeedMessages(
  feed: unknown,
  options?: {
    selfKeys?: string | readonly string[];
    afterKey?: string | null;
    afterAtMs?: number | null;
    seenKeys?: ReadonlySet<string> | null;
    includeAgentsChannel?: boolean;
  },
): {
  messages: IncomingFeedMessage[];
  latestKey: string | null;
  latestAtMs: number;
  totalCount: number;
};
export declare function formatIncomingMessages(messages: readonly IncomingFeedMessage[]): string;
export declare function formatListenText(options?: {
  status?: 'messages' | 'activity' | 'timeout';
  pageLabel?: string;
  targetArg?: string;
  messages?: readonly IncomingFeedMessage[];
  after?: string | null;
  elapsedSeconds?: number;
  waitTool?: string;
  replyTool?: string;
}): string;
export declare function formatOwnedWaitText(options: { status: 'activity' | 'timeout'; pageId: string; name?: string; after: string; elapsedSeconds?: number; waitTool?: string }): string;
export declare function formatReplyWithListen(options?: {
  sentSummary?: string;
  listenText?: string;
  waitTool?: string;
}): string;
export declare function formatReplyWithoutListen(options?: {
  sentSummary?: string;
  replyTool?: string;
  waitTool?: string;
}): string;
