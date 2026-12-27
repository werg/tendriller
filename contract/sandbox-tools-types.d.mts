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
  submit(submission: Pick<LogSubmission, 'operationId' | 'authorTimeMs' | 'updates' | 'content'>): Promise<Pick<SandboxBranchResult, 'accepted' | 'outcomes' | 'states'>>;
  simulate?(submission: Pick<LogSubmission, 'updates'>): Promise<LogSimulation>;
  exportCas?: PeerBranch['exportCas'];
  close(): Promise<void>;
}
/** A page session, as the tools that only read and write its log use it. */
export interface SandboxWriter extends SandboxReader {
  submit(submission: LogSubmission & { readonly domain?: string }): Promise<{
    materialized(): Promise<{ readonly outcome: string; readonly rejectionCode?: string | null }>;
  }>;
  simulate?(submission: Pick<LogSubmission, 'updates' | 'content'>): Promise<LogSimulation>;
  scopeOperationId?(operationId: string): string;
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
  /** The output's blob, where it is large or not text: `stdout` / `stderr` are read from it. */
  readonly stdoutRef?: string;
  readonly stderrRef?: string;
  /** Output that is not text, by stream: `stdout` / `stderr` say so in a line instead. */
  readonly binary?: { readonly stdout?: BinaryOutput; readonly stderr?: BinaryOutput };
}
/** Output that is not text: its content and size. */
export interface BinaryOutput { readonly ref: string; readonly size: number }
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
/** What one accepted command answers in its outcome (`outcomes[i].result`); `opId` names its write. */
export interface OsRunOutcome { readonly opId?: string; /** What it installed, by name; null: removed. */ readonly packages?: Readonly<Record<string, string | null>>; readonly result?: SandboxCommandResult | null; readonly unsaved?: readonly DriveCommand[] }
/** Commands one topic sent to another with its fold answer (`outcomes[i].applies`). */
export interface SentTopicCommands { readonly topic: string; readonly commands: readonly DriveCommand[] }
/** The state of an `os/<name>` topic, as the tools read it after a run. */
export interface OsTopicState {
  readonly drive?: string;
}
/** A package an OS has installed (`/pkg/<name>`). */
export interface OsPackage {
  readonly ref: string; readonly description?: string | null; readonly schema?: unknown;
  /** The packages that need it, with `*` when somebody asked for it as well. Absent: asked for. */
  readonly requiredBy?: readonly string[];
}
/** An OS's own settings: `env` reaches every run, and names the installed Python and JavaScript libraries. */
export interface OsPolicy { readonly env?: Readonly<Record<string, string>>; readonly [field: string]: unknown }
/** An OS topic's `environment`. */
export interface OsEnvironment {
  readonly packages?: Readonly<Record<string, OsPackage>>;
  readonly policy?: OsPolicy;
  readonly envRevision?: number;
}
/** A resolved package. `catalogue` names the nixpkgs catalogue it is in, which the page's host may hold. */
export interface EnvPackage extends OsPackage {
  readonly source?: string;
  readonly version?: string;
  readonly catalogue?: string;
}
/** What else a manifest or its lock sets up, beside packages. */
export interface EnvSettings {
  readonly seeds?: Readonly<Record<string, string>>;
  readonly sql?: readonly string[];
  readonly daemons?: Readonly<Record<string, { readonly descriptorRef: string }>>;
  readonly policy?: OsPolicy;
  /** The policy adds to the page's; otherwise it replaces it. */
  readonly mergePolicy?: boolean;
}
/** A lock: `format` is `chronolog-env-lock/v1`. */
export interface EnvLock extends EnvSettings {
  readonly format: string;
  readonly packages: Readonly<Record<string, EnvPackage>>;
}
/** A `chronolog.env.json`: `format` is `chronolog-env/v1`. */
export interface EnvManifest extends EnvSettings {
  readonly format: string;
  readonly runtime?: string;
  readonly packages?: Readonly<Record<string, string>>;
  /** Why a package is listed, as `requiredBy` of a package. */
  readonly requiredBy?: Readonly<Record<string, readonly string[]>>;
}
/** What a removal takes (`planRemoval` of `@chronolog/wasm-os/converge`). */
export interface PackageRemoval { readonly remove: string[]; readonly along: string[]; readonly needed: Record<string, string[]> }
export interface EnvSearchResult { readonly spec: string; readonly version: string | null; readonly description: string; readonly commands: readonly string[];
  /** Why it cannot run here yet. */
  readonly unavailable?: string }
/** The nixpkgs catalogue's list, as far as naming what is installed needs it. */
export interface EnvCatalogue {
  readonly packages: readonly { readonly attr: string; readonly version: string; readonly imports?: readonly string[]; readonly commands: readonly { readonly name: string; readonly ref: string }[] }[];
}
/** What a change of an OS's environment writes (`diffEnv` of `@chronolog/wasm-os/converge`). */
export interface EnvDiff {
  readonly changed: boolean;
  readonly packages: Readonly<Record<string, { readonly ref: string }>>;
  readonly remove: readonly string[];
  readonly updates: readonly SandboxUpdate[];
}
/** Chronolog OS as the caller has it: the Worker bundles the portable part, the CLI loads the installed package. */
export interface PageEnvKit {
  diffEnv(app: { query(topic: string, input?: unknown): Promise<unknown>; readonly applicationId?: string },
    options: { lock: EnvLock; osName: string; prune: boolean }): Promise<EnvDiff>;
  catalogue(): Promise<EnvCatalogue>;
  search(query: string): Promise<readonly EnvSearchResult[]>;
  /** What a list says of a package whose `imports` this version cannot provide. */
  unavailable(imports: readonly string[] | undefined): { unavailable?: string };
  joinRequiredBy(a: readonly string[] | undefined, b: readonly string[] | undefined): string[] | undefined;
  planRemoval(packages: Readonly<Record<string, { readonly requiredBy?: readonly string[] }>>, names: Iterable<string>): PackageRemoval;
  /** One line on what went along, or null. */
  removalNote(removal: PackageRemoval): string | null;
  /** Why the removal would break a package that stays, or null. */
  removalRefusal(removal: PackageRemoval): string | null;
  /** Resolve `nixpkgs:`, `pypi:`, … specs. `installed` is what the page has; `requiredBy` of the lock names what they need of that. */
  lockSpecs(specs: readonly string[], installed: OsEnvironment): Promise<EnvLock & Pick<EnvManifest, 'requiredBy'>>;
  /** A program built on this machine (`./tool.wasm`, a project's folder, a flake); null when `spec` names none. */
  program?(spec: string, name: string | null): Promise<{ readonly name: string; readonly bytes: Uint8Array } | null>;
  lockManifest(manifest: EnvManifest): Promise<EnvLock>;
  /** Bring these packages into the page's content, as far as this kit resolved them. Absent where it only names what the host holds. */
  provide?(refs: readonly string[]): Promise<void>;
  /** Run a request the page's members approved, as root (`@chronolog/wasm-os/root-run`). */
  runApproved?(request: { readonly id: string; readonly name: string; readonly domain: string }): Promise<{ readonly outcome: string; readonly code: string | null }>;
}
export interface PageEnvRequest {
  /** What to install: `nixpkgs:figlet`, `pypi:rich`, `page:/shared/tool.wasm` (a program on the page's drive), each optionally `name=…`. */
  readonly add?: readonly string[];
  /** Installed names, or the specs they came from. */
  readonly remove?: readonly string[];
  /** A `chronolog.env.json` or a lock. */
  readonly manifest?: EnvManifest | EnvLock | null;
  /** With a manifest: remove what it does not list. */
  readonly prune?: boolean;
  /** Find packages; changes nothing. */
  readonly search?: string | null;
  readonly preview?: boolean;
  readonly topic?: string | null;
  readonly domain?: string | null;
  readonly operationId?: string | null;
}
export interface InstalledPackage { readonly name: string; readonly ref: string; readonly spec?: string; readonly version?: string; readonly description?: string;
  /** The packages it came with, unless somebody asked for it too. */
  readonly requiredBy?: readonly string[];
  /** Why it cannot run here yet. */
  readonly unavailable?: string }
/** What `pageEnv` answers: what was found, what is installed, or what it changed. */
export type PageEnvResult =
  | { readonly found: readonly EnvSearchResult[]; readonly next?: string }
  | { readonly topic: string; readonly revision: number; readonly packages: readonly InstalledPackage[]; readonly policy: OsPolicy }
  | {
    readonly topic: string; readonly changed: boolean; readonly preview: boolean;
    readonly installed: readonly InstalledPackage[]; readonly removed: readonly string[];
    /** One line on what else changed: what went with a removed package, or what now stays on its own. */
    readonly note?: string;
    /** The topics written, and the settings among them (seed files, SQL, daemons, policy). */
    readonly writes: readonly string[];
    readonly operationId?: string;
    /** The approved request (`pkg add` in the terminal) it ran. */
    readonly approvedBy?: string;
  };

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
  preview?: boolean;
  /** `auto` and `smart` run a command that looks read-only without writing it to the log. */
  ephemeral?: string;
  attest?: boolean;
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
/** What `desktopInstallApp` would install (`preview`), installed or removed. */
export interface DesktopAppInstall {
  readonly name: string;
  readonly title: string;
  /** The SHA-256 of the app's bytes, null when removing. */
  readonly build: string | null;
  readonly bytes: number;
  readonly remove: boolean;
  readonly preview: boolean;
  /** The drive file it was read from. */
  readonly vfsPath?: string;
  readonly operationId?: string;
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
