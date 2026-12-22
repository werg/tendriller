/** Host handle identity is independent from the application's data and publication grants. */
export interface ApplicationSelection { readonly id: string }
export interface ApplicationSubmitOptions { readonly operationId?: string; readonly authorTimestampMs?: bigint }
/** A state of the page log: `digest` changes whenever any topic state does. */
export interface ApplicationRevisionState {
  readonly digest: string;
  /** Canonical SHA-256 state root across the log's topics at this revision. */
  readonly stateRoot?: string;
  /**
   * A digest of what every domain's state at this revision rests on (Chronolog's `LogRevision.evidence`): it changes when a
   * fact turns final or is refused, or a cut moves, even at an unchanged `digest`. Whether this device's own writes still wait
   * for the log service is `ApplicationStatus.pendingOperations`.
   */
  readonly evidence: string;
}
export interface MaterializedApplicationOperation {
  readonly opId: string;
  readonly revision: ApplicationRevisionState;
  readonly outcome: 'accepted' | 'rejected';
  readonly rejectionCode: string | null;
  readonly rejectionDetail?: string;
  readonly conflictRecorded?: boolean;
}
export interface ApplicationOperationInspection {
  readonly applicationId: string;
  readonly author: string;
  readonly authorTimestampMs: string | null;
  readonly opId: string;
  readonly operationId: string;
  readonly stored: boolean;
  readonly pending: 'dependency' | 'key' | null;
  readonly materialized: MaterializedApplicationOperation | null;
  readonly retained: readonly unknown[];
  readonly finalized: boolean;
  readonly excluded: boolean;
}
export interface ApplicationWaitOptions { readonly signal?: AbortSignal; readonly timeoutMs?: number }
export interface ApplicationOperation {
  readonly id: string;
  readonly operationId: string;
  readonly stored: boolean;
  inspect(): ApplicationOperationInspection | Promise<ApplicationOperationInspection>;
  materialized(options?: ApplicationWaitOptions): Promise<MaterializedApplicationOperation>;
  retained(options?: ApplicationWaitOptions): Promise<readonly unknown[]>;
  finalized(options?: ApplicationWaitOptions): Promise<MaterializedApplicationOperation>;
}
export interface ApplicationOperations {
  get(operationId: string): ApplicationOperation | null | Promise<ApplicationOperation | null>;
  /** Retry this original signer's retained signed proposal without minting or retimestamping work. */
  retry(operationId: string): Promise<ApplicationOperation>;
  subscribe(options: { readonly operationId: string; readonly signal?: AbortSignal }): AsyncIterable<ApplicationOperationInspection>;
}
export interface ApplicationEvent {
  readonly id: string;
  readonly opId: string;
  readonly operationId: string;
  readonly author: string;
  readonly authorTimestampMs: string;
  readonly topic: string;
  readonly payload: unknown;
}
/** A page of a retained feed (`tendriller/retained-feed`); cursors are bound to the feed's order. */
export interface ApplicationEventBatch { readonly revision: ApplicationRevisionState; readonly events: readonly ApplicationEvent[]; readonly cursor: string; readonly hasMore: boolean }
export interface ApplicationEventReadOptions { readonly cursor?: string; readonly topics?: readonly string[]; readonly limit?: number; readonly signal?: AbortSignal }
export interface ApplicationEvents {
  publish(topic: string, payload: unknown, options?: ApplicationSubmitOptions): Promise<ApplicationOperation>;
  /** Absent on a page log: a topic keeps its events in a retained feed, read with its `feed` query. */
  read?(options?: ApplicationEventReadOptions): Promise<ApplicationEventBatch>;
}
export type ApplicationView = 'local' | 'final';
/** One coherent read of the page log at a revision. */
export interface ApplicationReadView<QueryResult = unknown, Parameter = unknown> {
  readonly revision: ApplicationRevisionState;
  /** The log's active topics. */
  readonly topics: readonly string[];
  query(topic: string, input?: unknown): QueryResult | Promise<QueryResult>;
  release(): void | Promise<void>;
}
export interface ApplicationChange {
  readonly kind: 'materialized';
  readonly changedTopics: readonly string[];
  /** `store`: taken from the device store another session (a sibling tab) wrote. */
  readonly source?: string;
  readonly revision: ApplicationRevisionState;
}
export interface ApplicationChangeOptions { readonly view?: ApplicationView; readonly signal?: AbortSignal }
export interface ApplicationStatus {
  readonly canAuthor: boolean;
  readonly phase: 'ready' | 'awaiting-keys' | 'closed';
  readonly database: 'idle' | 'opening' | 'ready' | 'failed' | 'closed';
  /** Devices this session is linked to directly (peer mesh), one per device; the log service is not counted. */
  readonly connectedPeers: number;
  /** Whether the session reaches the page's log service. */
  readonly online?: boolean;
  /** Writes this device authored that the log service has not taken yet. */
  readonly pendingOperations: number;
  readonly materializationError: string | null;
}
export interface ApplicationTopicUpdate {
  readonly topic: string;
  readonly input: unknown;
}
/** Submission resolves only after the exact signed intent is durable locally, independent of network/finality. */
export interface ApplicationBackend<Program = unknown, QueryResult = unknown, Parameter = unknown> {
  readonly applicationId: string;
  readonly identity?: { readonly publicKey: string };
  readonly definition?: { readonly commands: Readonly<Record<string, { readonly topic: string }>>; readonly queries: Readonly<Record<string, { readonly topic: string }>> };
  readonly status: ApplicationStatus;
  readonly signal?: AbortSignal;
  onStatus(listener: (status: ApplicationStatus) => void): () => void;
  submit(input: ApplicationSubmitOptions & ({ readonly updates: readonly ApplicationTopicUpdate[] } | { readonly program: Program })): Promise<ApplicationOperation>;
  command?(name: string, input?: unknown, options?: ApplicationSubmitOptions): Promise<ApplicationOperation>;
  query?(name: string, input?: unknown): Promise<QueryResult> | QueryResult;
  describe?(): { readonly commands?: unknown; readonly queries?: unknown } | Promise<{ readonly commands?: unknown; readonly queries?: unknown }>;
  readonly events?: ApplicationEvents;
  readonly content?: {
    put?(bytes: Uint8Array, options?: { readonly visibility?: 'public' | 'private'; readonly deduplicate?: boolean; readonly mediaType?: string; readonly signal?: AbortSignal }): Promise<unknown>;
    get?(target: unknown, options?: { readonly cache?: boolean; readonly expectedBytes?: number; readonly maxBytes?: number; readonly signal?: AbortSignal }): Promise<Uint8Array | null>;
  };
  readonly genesis?: { readonly privateLog?: boolean } | null;
  changes(options?: ApplicationChangeOptions): AsyncIterable<ApplicationChange>;
  readView(options?: { readonly view?: ApplicationView; readonly provisional?: boolean }): ApplicationReadView<QueryResult, Parameter> | Promise<ApplicationReadView<QueryResult, Parameter>>;
  readonly operations: ApplicationOperations;
}
export interface ApplicationBinding {
  readonly selection: ApplicationSelection;
  readonly backend: ApplicationBackend;
  readonly available: boolean;
  ready(): Promise<ApplicationBackend>;
  install(backend: ApplicationBackend): void;
}
export declare class ApplicationError extends Error { readonly code: string; constructor(code: string, message: string) }
export declare function applicationSelection(value: unknown): ApplicationSelection;
export declare function createApplicationBinding(selection: ApplicationSelection, backend?: ApplicationBackend): ApplicationBinding;
export declare function assertApplicationTopic(topic: unknown): string;
export declare function assertApplicationOperationId(id: unknown): string;
export declare function applicationFilter(topics?: readonly string[]): readonly string[] | null;
export declare function publishConversation(events: ApplicationEvents, message: { readonly messageId: string; readonly text: string; readonly inReplyTo?: string }, options?: ApplicationSubmitOptions): Promise<ApplicationOperation>;
