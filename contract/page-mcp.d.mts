import type { IncomingFeedMessage } from './agent-listen.mjs';

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export interface ParsedPresenceArgs {
  label: string;
  phase: string;
  path?: string;
  summary: string;
}

export interface BuiltAgentMessageInput {
  channel: 'chat' | 'agents';
  text: string;
  operationId: string;
  input: Record<string, unknown>;
  listen: boolean;
}

export declare const ANNOUNCE_PRESENCE_PROPERTIES: Readonly<Record<string, unknown>>;
export declare const DESKTOP_SNAPSHOT_TOOL: McpToolSchema;
export declare const PUBLIC_SANDBOX_TOOLS: readonly McpToolSchema[];
export declare const CHAT_PRESENCE_TOOLS: Set<string>;

export declare function mcpToolSchema(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required?: string[],
  readOnlyHint?: boolean,
): McpToolSchema;

export declare function waitMessagesProperties(options?: {
  defaultSeconds?: number;
  maxSeconds?: number;
}): Record<string, unknown>;

export declare function agentMessageProperties(options?: {
  defaultSeconds?: number;
  maxSeconds?: number;
  includeFromHandle?: boolean;
}): Record<string, unknown>;

export declare function buildPublicMcpTools(options?: {
  scope?: 'sandbox' | 'chat';
}): McpToolSchema[];

export declare function parsePresenceArgs(
  args: Record<string, unknown> | undefined,
  defaultLabel?: string,
): ParsedPresenceArgs;

export declare function buildAgentMessageInput(
  args: Record<string, unknown> | undefined,
  options?: { defaultHandle?: string | null; requireText?: boolean },
): BuiltAgentMessageInput;

export interface ListenWords {
  pageLabel: string;
  targetArg?: string;
  waitTool?: string;
  replyTool?: string;
}

export interface WaitedPage {
  pageId: string;
  ownerWrote: boolean;
  timedOut?: boolean;
  after: string;
  next?: string;
  elapsedSeconds: number;
}

export interface ListenOutcome {
  messages: IncomingFeedMessage[];
  nextAfter: string;
  status: 'timeout' | 'messages' | 'activity';
  listenText: string;
  listen: {
    status: 'timeout' | 'messages' | 'activity';
    pageId: string;
    ownerWrote: boolean;
    timedOut?: boolean;
    after: string;
    elapsedSeconds: number;
    messages: IncomingFeedMessage[];
  };
}

export declare function listenOutcome(options: ListenWords & { waited: WaitedPage; messages: IncomingFeedMessage[] }): ListenOutcome;

export declare function finalizeListenResult(options: ListenWords & {
  waited: WaitedPage;
  readFeed: () => Promise<unknown | null>;
  baselineKey: string | null;
  selfKeys?: string[];
  onLatestKey?: (key: string) => void;
}): Promise<ListenOutcome>;

export declare function formatAgentMessageOutcome(options: {
  operationId: string;
  channel: 'chat' | 'agents';
  materialized: unknown;
  listened: boolean;
  listenResult?: ListenOutcome;
  sentSummary?: string;
}): {
  structured: Record<string, unknown>;
  text: string;
};
