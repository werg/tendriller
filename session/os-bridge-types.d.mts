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
/** What a process write came to, as this device folded it: Chronolog OS's `Written`, named without the OS. */
export interface OsWritten extends OsWriteOutcome {
  readonly operationId: string;
  /** The id its programs saw, where the log holds it. */
  readonly opId: string | null;
  readonly stored: boolean;
  readonly accepted: boolean;
  readonly outcome: 'accepted' | 'rejected';
  readonly reason: string | null;
  readonly rejectionCode: string | null;
}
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
  readonly extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
  readView(): Promise<OsReadView>;
  query(topic: string, input?: unknown): Promise<unknown>;
  submit(submission: LogSubmission): Promise<OsOperation>;
  write(topic: string, command: string, input: unknown, options?: { readonly operationId?: string }): Promise<OsOperation>;
  simulate(submission: LogSubmission): Promise<OsPreview>;
  /** The writes this device sent, by id. */
  readonly operations?: { get(operationId: string): Promise<OsOperation | null | undefined> };
  branch(options?: { readonly follow?: boolean }): Promise<OsBranch>;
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
  /** Does what the programs of a line ask of the outside (`tendril` does), once each; `line` is the line as it was typed. */
  readonly outside?: ((request: { readonly method: string; readonly url: string; readonly body: Uint8Array }, line: string) => Promise<{ readonly status: number; readonly body?: Uint8Array } | { readonly error: 'offline' }>) | null;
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

export interface OsRunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>> | null;
  /** Only say what it would do: nothing is written or installed. */
  readonly preview?: boolean;
  /** Run it on this branch, and not on the page. */
  readonly branch?: Pick<OsBranch, 'query' | 'submit'> | null;
  /** Parse the output as JSON (`json` of the result). */
  readonly json?: boolean;
  readonly operationId?: string;
  /** Topics besides the OS's own that the command may write. */
  readonly writes?: readonly string[];
  /** Commands of other topics in the same write, after the run: a record of it, or what takes its output. Refused with it, or it with them. */
  readonly also?: LogSubmission['updates'];
  /**
   * Aborts the run while this device prepares it: a one-shot run on the session's run lane stops at
   * once, and nothing is recorded (an abort after the write is stored has no effect).
   */
  readonly signal?: AbortSignal | null;
  /** The command by its words, started in a terminal: refused as `os:needs_terminal` once it asks for input. */
  readonly terminal?: readonly string[] | null;
  /** Optional persisted `/tmp` snapshot (`chronolog-proc-tmp/v4`) from an earlier run. */
  readonly tmpRoot?: string | null;
  /** Persist `/tmp` across one-shot runs (returns `result.tmpRoot` when `/tmp` is non-empty). */
  readonly persistTmp?: boolean;
}
/** A program's result as the OS keeps it. */
export interface OsCommandResult extends SandboxCommandResult {
  readonly cwd?: string;
  readonly tmpRoot?: string;
  readonly reads?: OsRunResult['reads'];
  readonly readsOver?: number | true;
  readonly usage?: unknown;
}
export interface OsRunResult {
  /** Accepted, with exit code 0. */
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly cwd: string;
  readonly tmpRoot?: string;
  /**
   * What the run read: each drive path it looked up (`/mnt/…`) by content, null where nothing was;
   * `readsOver` instead when it read more than the OS keeps: how many, or true when not even that is known.
   */
  readonly reads?: Readonly<Record<string, { readonly kind?: string; readonly contentRef?: string | null; readonly size?: number } | null>>;
  readonly readsOver?: number | true;
  /** Output that is not text: `stdout` / `stderr` say so in a line, and this has its size and content. */
  readonly binary?: OsCommandResult['binary'];
  readonly reason: string | null;
  /** False for a run that changed nothing, or was only a preview: nobody was sent anything. */
  readonly stored: boolean;
  /** The parsed output (`json: true`), or null when it is not JSON. */
  readonly json: unknown;
  readonly view: ChronologView | null;
  /** A recorded run's write, and what it used. One that installed packages has an ID made from the given one. */
  readonly operationId?: string;
  readonly usage?: unknown;
}

export interface ProcSubmitOptions {
  readonly expects?: readonly { readonly topic: string; readonly entry: string | null }[];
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
}
