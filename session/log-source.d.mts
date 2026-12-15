import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { OwnerExtensions } from './log-admission.mjs';

export interface SourceState {
  readonly log: true;
  readonly topic: string;
  readonly repositories: readonly string[];
  readonly logId: string;
  readonly available: boolean;
  readonly bound: boolean;
  readonly sealed: boolean;
  readonly privateLog: boolean;
  readonly paranoid: boolean;
  readonly canPush: boolean;
}
export declare function sourceState(app: LogApplicationSession, topic?: string): SourceState;
export declare function initSource(app: LogApplicationSession, topic?: string): Promise<{ readonly topic: string; readonly bound: true; readonly created: boolean }>;
export declare function sourceExtensions(app: LogApplicationSession): OwnerExtensions;
