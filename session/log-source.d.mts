import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { OwnerExtensions } from './log-admission.mjs';

export interface SourceState {
  readonly log: true;
  readonly logId: string;
  readonly available: boolean;
  readonly bound: boolean;
  readonly privateLog: boolean;
  readonly paranoid: boolean;
  readonly canPush: boolean;
}
export declare function sourceState(app: LogApplicationSession): SourceState;
export declare function initSource(app: LogApplicationSession): Promise<{ readonly topic: string; readonly bound: true; readonly created: boolean }>;
export declare function sourceExtensions(app: LogApplicationSession): OwnerExtensions;
