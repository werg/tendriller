import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { OwnerExtensions } from './log-admission.mjs';
import type { ContentBatchItem } from '../contract/content-batch.mjs';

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
/** Store a repository's trees and files as the page's content and put them on the host together (`source.put`); the references, in order. */
export declare function putSourceObjects(app: LogApplicationSession, topic: string | undefined, items: readonly ContentBatchItem[]): Promise<unknown[]>;
export declare function sourceExtensions(app: LogApplicationSession): OwnerExtensions;
