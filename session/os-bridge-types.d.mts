// The types of session/os-bridge.ts, which exports each of them under the same name.
import type { ContentAddressedStore } from '@chronolog/peer-session/kernel';
import type { LogSubmission } from '@chronolog/peer-session/log-service';
import type { DriveChunk, DriveStat, OsTopicState, SandboxCommandResult, SandboxReader } from '../contract/sandbox-tools-types.d.mts';
import type { VfsWriteEntry } from '../contract/vfs-write-tree.ts';
import type { ChronologView } from '../contract/view-protocol.ts';

/** How a write folded; `outcomes` says it for each of its updates. */
export interface OsWriteOutcome {
  readonly outcome: string;
  readonly rejectionCode?: string | null;
  readonly outcomes?: readonly { readonly outcome: string; readonly reason?: string | null }[];
}
export interface OsOperation { materialized(options?: { readonly signal?: AbortSignal }): Promise<OsWriteOutcome> }
/** One pinned revision of the page's topics. */
export interface OsReadView {
  readonly revision?: { readonly stateRoot?: string };
  query(topic: string, input?: unknown): Promise<unknown>;
  /** Absent on an older attachment, which takes one query at a time. */
  queryMany?(requests: readonly { readonly topic: string; readonly input?: unknown }[]): Promise<readonly OsQueryResult[]>;
  release?(): void;
}
export type OsQueryResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly code?: string; readonly message?: string };
/** What a run would do: a branch says `accepted`, a simulation only its outcomes. */
export interface OsPreview {
  readonly accepted?: boolean;
  readonly outcomes?: readonly { readonly outcome: string; readonly reason?: string | null; readonly result?: unknown }[];
  readonly states?: Readonly<Record<string, unknown>>;
}
export interface OsBranch {
  query(topic: string, input?: unknown): Promise<unknown>;
  submit(submission: Pick<LogSubmission, 'updates' | 'authorTimeMs' | 'content' | 'operationId' | 'signal'>): Promise<OsPreview>;
  close(): Promise<void>;
}
/**
 * What the bridge uses of a page session (`LogApplicationSession`, or a client of its owner).
 * Each use needs only its own methods: `createOsBridge` takes a session with any of them.
 */
export interface OsSession {
  readonly applicationId?: string;
  readonly cas?: ContentAddressedStore;
  readonly content?: SandboxReader['content'];
  readonly genesis?: SandboxReader['genesis'];
  readonly revision?: { readonly stateRoot?: string };
  /** The application's named queries: one named as a topic hides it from `query`. */
  readonly definition?: { readonly queries?: Readonly<Record<string, unknown>> } | null;
  /** The log session under an application session. */
  readonly session?: { domainOfTopic?(topic: string): string | undefined };
  readonly extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
  readView(): Promise<OsReadView>;
  query(topic: string, input?: unknown): Promise<unknown>;
  submit(submission: LogSubmission & { readonly domain?: string }): Promise<OsOperation>;
  write(topic: string, command: string, input: unknown, options?: { readonly operationId?: string }): Promise<OsOperation>;
  simulate(submission: LogSubmission & { readonly domain?: string }): Promise<OsPreview>;
  /** The writes this device sent, by id. */
  readonly operations?: { get(operationId: string): Promise<OsOperation | null | undefined> };
  branch(options?: { readonly domain?: string; readonly follow?: boolean }): Promise<OsBranch>;
  sync?(): Promise<unknown>;
  onChange?(listener: () => void): () => void;
  /** A native owner scopes write ids by attachment: the id its receipts carry. */
  scopeOperationId?(operationId: string): string;
}
export interface OsBridgeOptions {
  /** The `os/<name>` topic. */
  readonly topic?: string;
  readonly procTopic?: string;
  /** The process topic of a pid (default: `procTopic` for all). */
  readonly procTopicFor?: (pid?: string) => string;
  readonly vfsTopic?: string;
  /** Topics a command may write beside the drive. */
  readonly writeTopics?: readonly string[];
  readonly domain?: string;
}

/** A path of the drive: its `stat`. */
export type VfsStat = DriveStat & {
  readonly opId?: string | null;
  readonly hash?: string | null;
  readonly blobRef?: string | null;
  readonly mtimeMs?: number;
  readonly mediaType?: string;
};
/** A file's content (`readRange`), as text or as base64. */
export type VfsContent = Partial<DriveChunk> & { readonly version?: number; readonly opId?: string | null; readonly mediaType?: string };
export interface VfsEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: string;
  readonly size: number;
  readonly hash: string | null;
}
/** The version of a file a write was made from: a file changed since refuses it. */
export interface VfsRevision {
  readonly expectedVersion?: number;
  readonly expectedPageRoot?: string | null;
  readonly expectedOpId?: string | null;
}
/** A checked revision, as a write carries it. */
export type VfsGuard = VfsRevision & { readonly expectedVersion: number; readonly onConflict: 'reject' };
/** Without `expectedVersion` the write is made over the file as it is now. */
export type VfsWriteOptions = VfsRevision & { readonly mediaType?: string; readonly operationId?: string };
export type OsFileEntry = VfsWriteEntry & { readonly mediaType?: string };

/** `auto` records a run only when it changes something; `ephemeral` never records; `commit` always does. */
export type OsRunMode = 'auto' | 'ephemeral' | 'commit';
export interface OsRunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>> | null;
  readonly mode?: OsRunMode;
  /** The branch to preview on, kept open. */
  readonly branch?: Pick<OsBranch, 'query' | 'submit'> | null;
  /** Parse the output as JSON (`json` of the result). */
  readonly json?: boolean;
  readonly attest?: LogSubmission['attest'];
  readonly authorTimeMs?: number;
  readonly operationId?: string;
  /** A command in the same write that takes the run's output; `mode: 'commit'` with `attest` only. */
  readonly consume?: { readonly topic: string; readonly command: string; readonly args?: unknown } | null;
  /** A journal stream the run is recorded in; `mode: 'commit'` only. */
  readonly journal?: { readonly topic: string; readonly stream: string } | null;
  /**
   * Aborts the run while this device prepares it: a one-shot run on the session's run lane stops at
   * once, and nothing is recorded (an abort after the write is stored has no effect).
   */
  readonly signal?: AbortSignal | null;
  /** The command by its words, started in a terminal: refused as `os:needs_terminal` once it asks for input. */
  readonly terminal?: readonly string[] | null;
}
/** A program's result as the OS keeps it. */
export interface OsCommandResult extends SandboxCommandResult {
  readonly cwd?: string;
  readonly reads?: OsRunResult['reads'];
  readonly readsOver?: number | true;
  readonly usage?: unknown;
}
/** An `os/<name>` topic's state after a run. */
export type OsRunState = OsTopicState & {
  readonly accounts?: Readonly<Record<string, unknown>>;
};
/** What one accepted command answers in its outcome (`outcomes[i].result`). */
export interface OsRunOutcome { readonly result?: OsCommandResult | null }
export interface OsRunResult {
  /** Accepted, with exit code 0. */
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cwd: string;
  /**
   * What the run read: each drive path it looked up (`/mnt/…`) by content, null where nothing was;
   * `readsOver` instead when it read more than the OS keeps: how many, or true when not even that is known.
   */
  readonly reads?: Readonly<Record<string, { readonly kind?: string; readonly contentRef?: string | null; readonly size?: number } | null>>;
  readonly readsOver?: number | true;
  /** Output that is not text: `stdout` / `stderr` say so in a line, and this has its size and content. */
  readonly binary?: OsCommandResult['binary'];
  readonly reason: string | null;
  /** Whether nothing was recorded. */
  readonly ephemeral: boolean;
  /** The parsed output (`json: true`), or null when it is not JSON. */
  readonly json: unknown;
  readonly view: ChronologView | null;
  /** A recorded run's write, and what it used. One that installed packages has an ID made from the given one. */
  readonly operationId?: string;
  readonly usage?: unknown;
}

export interface ProcSubmitOptions extends Pick<LogSubmission, 'attest'> {
  readonly expects?: readonly { readonly topic: string; readonly entry: string | null }[];
  readonly from?: unknown;
  readonly operationId?: string | null;
  /** Aborts the write while this device prepares it. */
  readonly signal?: AbortSignal;
}
export type ProcUpdate = Pick<LogSubmission['updates'][number], 'topic' | 'command'> & { readonly input?: unknown };
/** An input for a process; `data` other than text is sent as JSON. */
export interface ProcMessage { readonly kind?: string; readonly data?: unknown; readonly step?: boolean }
export interface ProcSpawn {
  readonly pid: string;
  readonly descriptorRef: string;
  readonly tty?: object | null;
  readonly maxFuel?: number;
  readonly quantumFuel?: number;
  readonly args?: readonly string[];
  readonly argv?: readonly string[] | null;
  readonly env?: Readonly<Record<string, string>>;
  readonly attest?: LogSubmission['attest'];
}
