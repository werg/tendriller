import type { LogApplicationSession, LogSimulation, LogSubmission } from '@chronolog/peer-session/log-service';
import type { ContentAddressedStore } from '@chronolog/peer-session/kernel';

type PeerBranch = Awaited<ReturnType<LogApplicationSession['branch']>>;
/** What a branch answers to a write: which topics accepted it, and their states after it. */
export type SandboxBranchResult = Awaited<ReturnType<PeerBranch['submit']>>;
/** One update of a submission. */
export type SandboxUpdate = LogSubmission['updates'][number];
export type SandboxOutcome = LogSimulation['outcomes'][number];

/** A domain of the page's log, as the tools pick one. */
export interface SandboxDomain {
  readonly domain: string;
  readonly topics?: readonly string[];
  readonly isDefaultDomain?: boolean;
  readonly privacy?: { readonly content?: unknown };
}
/** Content of the page, by reference. */
export interface SandboxContent {
  get(target: string | object, options?: { readonly cache?: boolean }): Promise<Uint8Array | null>;
  put(bytes: Uint8Array, options?: {
    readonly domain?: string;
    readonly visibility?: 'public' | 'private';
    readonly deduplicate?: boolean;
    readonly mediaType?: string;
  }): Promise<string | { readonly hash?: string; readonly id?: string; readonly ref?: string }>;
  has?(target: string): Promise<boolean>;
}
/** The authority's topic bindings, by topic. */
interface SandboxAuthority {
  latest(): { readonly registers?: { readonly bindings?: ReadonlyMap<string, { readonly domain?: string }> } | null } | null;
}
/** What reads a page: its session, or an isolated branch of it. */
export interface SandboxReader {
  query(topic: string, input?: unknown): Promise<unknown>;
  readonly content?: SandboxContent;
  readonly cas?: ContentAddressedStore;
  readonly genesis?: { readonly domains?: readonly SandboxDomain[] };
}
/** An isolated branch of the page's log: writes stay on it. */
export interface SandboxBranch extends SandboxReader {
  submit(submission: Pick<LogSubmission, 'operationId' | 'updates' | 'content'>): Promise<Pick<SandboxBranchResult, 'accepted' | 'outcomes' | 'states'>>;
  simulate?(submission: Pick<LogSubmission, 'updates'>): Promise<LogSimulation>;
  exportCas?: PeerBranch['exportCas'];
  close(): Promise<void>;
}
/** A page session, as the tools that only read and write its log use it. */
export interface SandboxWriter extends SandboxReader {
  submit(submission: LogSubmission & { readonly domain?: string }): Promise<{
    materialized(): Promise<{ readonly outcome: string; readonly rejectionCode?: string | null }>;
  }>;
  simulate?(submission: Pick<LogSubmission, 'updates'>): Promise<LogSimulation>;
  sync?(): Promise<void>;
  readView?(): Promise<{
    queryMany?(requests: readonly { readonly topic: string; readonly input?: unknown }[]): Promise<readonly ({ readonly ok: true; readonly value: unknown } | { readonly ok: false })[]>;
    release?(): void;
  }>;
  domainOfTopic?(topic: string): string | undefined;
  readonly authority?: SandboxAuthority | null;
  readonly publicKeyHex?: string;
  /** The log session under an application session. */
  readonly session?: { readonly authority?: SandboxAuthority | null; domainOfTopic?(topic: string): string | undefined; readonly genesis?: SandboxReader['genesis'] };
}
/** The page session the tools run on: `LogApplicationSession`, or the browser's client of its owner. */
export interface SandboxSession extends SandboxWriter {
  branch(options?: { readonly domain?: string }): Promise<SandboxBranch>;
}

/** What names a page's topics and domains. */
export type SandboxTopics = Partial<Pick<SandboxSession, 'genesis' | 'domainOfTopic' | 'authority' | 'session'>>;

/** A path of a `chronolog/vfs` drive (its `stat`). */
export interface DriveStat {
  readonly kind: 'file' | 'dir' | 'symlink';
  readonly path: string;
  readonly size?: number;
  readonly version?: number;
  readonly pageRoot?: string | null;
  /** A file stored by reference: read by its ref when it has no `pageRoot`. */
  readonly ref?: string | null;
}
/** Bytes of a drive's file (`readRange`): base64, or the ref of a file stored by reference. */
export interface DriveChunk {
  readonly size: number;
  readonly offset: number;
  readonly length: number;
  readonly pageRoot?: string | null;
  readonly ref?: string | null;
  readonly base64?: string;
  readonly text?: string;
  readonly eof?: boolean;
}
/** What a program answered: its exit code and output. */
export interface SandboxCommandResult {
  readonly cwd?: string;
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
}
/** A drive write a program staged (`driveOutput.commands`). */
export interface DriveCommand {
  readonly command: string;
  readonly arguments?: {
    readonly path?: string;
    readonly from?: string;
    readonly to?: string;
    readonly base64?: string;
    readonly text?: string;
    readonly ref?: string;
    readonly casRef?: string;
    readonly tree?: string;
    readonly size?: number;
  };
}
/** The state of an `os/<name>` topic, as the tools read it after a run. */
/** What one accepted command answers in its outcome (`outcomes[i].result`). */
export interface OsRunOutcome { readonly result?: SandboxCommandResult | null }
export interface OsTopicState {
  readonly driveOutput?: { readonly commands?: DriveCommand[] } | null;
  readonly staged?: { readonly topics?: Readonly<Record<string, unknown>> } | null;
}
/** A package of an OS or of a lock: its ref, or an object holding it. */
export type EnvPackage = string | { readonly ref?: string; readonly root?: string; readonly description?: string } | null;
/** An OS topic's `environment`. */
export interface OsEnvironment {
  readonly packages?: Readonly<Record<string, EnvPackage>>;
  readonly envRevision?: number;
}
/** A `chronolog-env/v1` manifest or lock. */
export interface EnvLock {
  readonly packages?: Readonly<Record<string, EnvPackage>>;
  readonly seeds?: Readonly<Record<string, unknown>>;
  readonly sql?: unknown[];
  readonly policy?: unknown;
}

/** A topic that describes itself as a tool (`chronolog-tool/v1`), with the rest of its description. */
export interface LogTool {
  readonly topic: string;
  readonly domain: string;
  readonly format: 'chronolog-tool/v1';
  readonly [field: string]: unknown;
}
export interface InvokeLogToolOptions {
  topic: string;
  domain?: string | null;
  command?: string;
  cmd?: string;
  argv?: readonly unknown[];
  cwd?: string;
  stdin?: string;
  /** The topic's own input, in place of `cmd` or `argv`. */
  input?: Readonly<Record<string, unknown>>;
  writes?: readonly string[];
  drive?: string;
  preview?: boolean;
  /** `auto` and `smart` run a command that looks read-only without writing it to the log. */
  ephemeral?: string;
  attest?: boolean | 'deferred';
  operationId?: string;
}
/** What `invokeLogTool` did. `result` is the program's for an OS or VM topic's `run`. */
export interface LogToolRun {
  preview: boolean;
  ephemeral: boolean;
  modified?: boolean;
  accepted: boolean;
  rejectionCode?: string | null;
  topic: string;
  operationId: string;
  result: SandboxCommandResult | null;
  /** The topic after a previewed command (not for OS and VM topics). */
  state?: unknown;
  outcomes?: readonly SandboxOutcome[];
}
/** What a command run for a build did, and the drive writes it staged. */
export interface OsCommandRun {
  accepted: boolean;
  rejectionCode: string | null;
  result: SandboxCommandResult | null;
  driveCommands: readonly DriveCommand[];
}

/** A file to publish or build. */
export interface SandboxFile { path: string; bytes: Uint8Array; type: string }
/** The files a build reads in place of the drive's, by path under the page folder. */
export type SandboxSourceFiles = Readonly<Record<string, string | Uint8Array>>;
/** A publication prepared from built files: their hashes, the tree over them and its blobs. */
export interface PreparedPublication {
  files: { path: string; hash: string; size: number; type: string }[];
  assets: { hash: string; bytes: string }[];
  /** Null for a build only checked, not published. */
  treeRoot: string | null;
  tree: { readonly bytes: Uint8Array; readonly links: readonly string[] };
  blobs: Uint8Array[];
}
export type PrepareEntries = (entries: SandboxFile[]) => PreparedPublication | Promise<PreparedPublication>;
export interface SandboxPageBuildOptions {
  topic?: string | null;
  domain?: string | null;
  drive?: string;
  /** The page's folder; `auto` finds it. */
  pageDir?: string;
  outDir?: string;
  importmapPath?: string | null;
  minify?: boolean;
  lint?: boolean;
  lintOnly?: boolean;
  incremental?: boolean;
  preview?: boolean;
  sourceFiles?: SandboxSourceFiles | null;
}
export interface SandboxPageBuildHooks {
  prepareEntries: PrepareEntries;
  /** Store a persistent build's blobs and tree. */
  persistCas?: ((publication: PreparedPublication) => Promise<void>) | null;
  /** Read the blobs and file lists a branch holds; `null` as branch reads the page. */
  readBranchRefs?: ((branch: SandboxBranch | null, wanted: { blobHashes: string[]; treeRefs: { prefix: string; hash: string }[] }) => Promise<{
    readonly blobs: ReadonlyMap<string, Uint8Array>;
    readonly files: ReadonlyMap<string, Uint8Array>;
  } | null>) | null;
}
/** `tendril-build lint`'s report, with the files' builtins and violations gathered. */
export interface SandboxLintReport {
  ok?: boolean;
  files?: SandboxLintFile[];
  builtins?: string[];
  diagnostics?: Record<string, unknown>[];
  stderr?: string;
  skipped?: string;
}
export interface SandboxLintFile {
  readonly path: string;
  readonly builtins?: string[];
  readonly violations?: Readonly<Record<string, unknown>>[];
}
/** `tendril-build page`'s report. */
export interface SandboxBuildReport {
  readonly ok?: boolean;
  readonly stage?: string;
  readonly files?: Readonly<Record<string, unknown>>;
  readonly totalBytes?: number;
  readonly entry?: string;
  readonly html?: string;
  readonly lint?: SandboxLintReport;
}
/**
 * What a page build reports: with `ok` the built `files` and their `treeRoot`, otherwise the
 * `stage` that failed with its output.
 */
export interface SandboxBuildResult {
  ok: boolean;
  protocol: string;
  stage?: 'lint' | 'build';
  topic: string;
  pageDir: string;
  outDir?: string;
  preview: boolean;
  buildMs: number;
  rejectionCode?: string | null;
  exitCode?: number;
  stderr?: string;
  stdout?: string;
  lint?: SandboxLintReport | null;
  totalBytes?: number;
  entry?: string;
  html?: string;
  treeRoot?: string | null;
  files?: PreparedPublication['files'];
  assets?: PreparedPublication['assets'];
  entries?: SandboxFile[];
  report?: SandboxBuildReport;
}

/** One change of `forkAndTestSandbox`: the whole `content`, or `oldText` replaced by `newText`. */
export interface SandboxEdit {
  readonly path: string;
  readonly content?: string;
  readonly oldText?: string;
  readonly newText?: string;
  readonly replaceAll?: boolean;
}
export interface CodeSymbol { name: string; kind: string; line: number; signature: string }
export type PageFsOptions = {
  op?: string;
  path?: string;
  content?: string;
  oldText?: string;
  newText?: string;
  replaceAll?: boolean;
  recursive?: boolean;
  pattern?: string;
  glob?: string;
  ignoreCase?: boolean;
  drive?: string;
  topic?: string | null;
  domain?: string | null;
  operationId?: string;
  /** Write only if the file is still the version a read returned. */
  expectedVersion?: string | number | null;
};
/** What `pageFsOp` read or wrote; which fields it has follows the operation. */
export interface PageFsResult {
  op?: string;
  ok?: boolean;
  path: string;
  version?: string | number | null;
  bytes?: number;
  content?: string;
  entries?: readonly { readonly name?: string; readonly path: string; readonly kind: string; readonly size?: number }[];
  operationId?: string;
  replacements?: number;
  mode?: 'symbols' | 'search';
  symbols?: CodeSymbol[];
  pattern?: string;
  stdout?: string;
  stderr?: string;
  matches?: { path: string; line: number; text: string }[];
  count?: number;
}

/** A process record of a `procs` or `proc-tree/<pid>` topic, as the tools read it. */
export interface ProcRecord {
  readonly pid?: string;
  readonly status?: string;
  readonly waitReason?: string | null;
  readonly step?: number;
  readonly checkpointRoot?: string | null;
  readonly incarnation?: unknown;
  readonly ownerKey?: string | null;
  readonly stdout?: string;
  readonly stdoutDelta?: string;
  readonly stderr?: string;
  readonly stderrDelta?: string;
  readonly exitCode?: number | null;
  readonly lastInput?: unknown;
  readonly [field: string]: unknown;
}
/** A frame a notebook kernel prints. */
export interface KernelFrame {
  readonly type: string;
  readonly id?: string;
  readonly event?: string;
  readonly url?: string;
  readonly cell?: string;
  readonly execution_count?: number | null;
  readonly status?: string;
  readonly outputs?: unknown;
}

/** A saved point of a desktop window. */
export interface DesktopPoint { readonly id: string; readonly content?: string | object; readonly gzip?: boolean }
export interface DesktopWindow {
  readonly id: string;
  readonly kind: string;
  readonly title?: string;
  readonly appName?: string;
  readonly pid?: string;
  readonly procTopic?: string;
  readonly build?: string;
  readonly points?: DesktopPoint[];
}
/** One terminal's journal: the commands run in it and their results. */
export interface TerminalJournal {
  readonly id: string;
  readonly rows?: readonly { readonly command?: { readonly cmd?: string; readonly cwd?: string }; readonly result?: SandboxCommandResult; readonly at?: number }[];
}
export interface DesktopPackage { readonly name: string; readonly title?: string; readonly build?: string; readonly bytes?: number }
/** What the desktop's `wm` topic answers: its snapshot, or its whole state (`list`, `packages`, `apps`, `forks`). */
export interface DesktopState {
  readonly openWindows?: unknown[];
  readonly list?: DesktopWindow[];
  readonly windows?: Readonly<Record<string, DesktopWindow>>;
  readonly installedPackages?: unknown[];
  readonly packages?: Readonly<Record<string, DesktopPackage>>;
  readonly registeredApps?: string[];
  readonly apps?: Readonly<Record<string, unknown>>;
  readonly forkCount?: number;
  readonly forks?: Readonly<Record<string, unknown>>;
  readonly desktopMeta?: DesktopMeta | null;
  readonly previewStatus?: DesktopPreviewStatus | null;
}
/** The Desktop's own name and look (`setDesktopMeta`). */
export interface DesktopMeta {
  readonly name?: string;
  readonly description?: string;
  readonly style?: Readonly<Record<string, unknown>>;
}
/** How the Live Preview last ran (`reportPreviewStatus`). */
export interface DesktopPreviewStatus {
  readonly appDir: string;
  readonly status: 'ok' | 'build_error' | 'runtime_error' | 'missing';
  readonly handlerPath?: string;
  readonly buildError?: string;
  readonly consoleErrors: readonly { readonly level: 'warn' | 'error'; readonly message: string; readonly at?: number }[];
  readonly updatedAt?: number;
  readonly by?: string;
}
/** What `pagePackageInstall` would install (`preview`) or installed. */
export interface PackageInstall {
  kind: 'gui' | 'cli';
  name: string;
  /** Bytes to install; 0 when removing. */
  bytes: number;
  remove: boolean;
  preview: boolean;
  /** The drive file it was read from. */
  vfsPath?: string;
  installed?: true;
  operationId?: string;
  /** A GUI package's title and the SHA-256 of its bytes. */
  title?: string;
  build?: string | null;
  /** A CLI binary: its OS topic, path there, digest, and what its imports ask for. */
  topic?: string;
  targetPath?: string;
  sha256?: string | null;
  ref?: string | null;
  /** Before custom sections were stripped, and what that saved. */
  rawBytes?: number;
  savedBytes?: number;
  abi?: { format: 'wasi-proc-v3'; posixExt: boolean; importCount: number; exportCount: number };
}
/** A shape to draw; what it leaves out has a default. */
export interface ExcalidrawShape {
  readonly type?: string;
  readonly id?: string;
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
  readonly text?: string;
  readonly fontSize?: number;
  readonly strokeColor?: string;
  readonly backgroundColor?: string;
  readonly fillStyle?: string;
  readonly strokeWidth?: number;
  readonly points?: readonly (readonly [number, number])[];
}
export interface ExcalidrawElement { readonly id: string; readonly index?: unknown; readonly [field: string]: unknown }
