import type { ApplicationCommand, ApplicationQuery } from '@chronolog/peer-session/browser';

export interface AgentPipeOptions {
  readonly module?: string;
  readonly topic?: string;
}
export interface AgentPipe {
  readonly imports: Readonly<Record<string, string>>;
  readonly topics: Readonly<Record<string, { readonly module: string; readonly config: { readonly agentTopic: string } }>>;
  readonly commands: Readonly<Record<'agentMessage' | 'agentReceipt', ApplicationCommand<unknown>>>;
  readonly queries: Readonly<Record<'agentFeed' | 'forkResources', ApplicationQuery<unknown>>>;
}
/** One pinned owner for messages, receipts and the complete agent feed. */
export function agentPipe(options?: AgentPipeOptions): AgentPipe;
