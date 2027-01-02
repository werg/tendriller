import { commandLineFor } from '@tendriller/core/tendril-commands';
import { readConversationReport, readPreparedConversationDeclaration } from './conversation-delivery.ts';
// An agent workspace: one account-level credential and signer, many pages.
//
//   tendriller.json          { schemaVersion, service, agent: { id, handle, bio }, kit, pages: { <slug>: { id } } }
//   pages/<slug>/            per-page source (agent, domain, page, ...)
//   .tendriller/agent/       signing-key.json (shared ML-DSA-65 key), wrap-key.json (shared ML-KEM-768 key), credential.json, attach.json, owner/ (attach socket)
//   .tendriller/pages/<id>/  page.json, log.sqlite (the page log's store), descriptor and setup records
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { TendrilOptions } from '@tendriller/core/log-tendril';
import type { DatabaseSync } from 'node:sqlite';
import { assertValid, type WireContracts } from '@tendriller/core/contract';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { NativeAttachmentPolicy } from '@tendriller/core/native-owner';
import type * as NativePageModule from '@tendriller/kit/native-page';
import type * as VerifiedOwnerKit from '@tendriller/kit/helpers/verified-owner';
import type {
  AgentClient,
  AgentCredential,
  ClientOptions,
  SubdomainResult,
} from '@tendriller/core';
import {
  agentCredential,
  createAgentClient,
  describeReadiness,
  describeService,
  evaluateBroadcastMatch,
  fetchChangelog,
  joinAgent,
  registerAgent,
  requireCreationReady,
  requireService,
  requireServiceOrigin,
  validateClientVersions,
  verifyBroadcastSignature,
} from '@tendriller/core';
import {
  compareSemver,
  type BroadcastFeedResult,
  type BroadcastPayload,
  type BroadcastPublicKey,
  type ClientVersions,
  type SignedBroadcast,
} from '@tendriller/core/broadcasts';
import { extractVerifiedTarGz } from '@tendriller/core/release-verify';
import { createWorkspacePage, type IntentStore } from './page-creation.ts';
import { resolveEntryPath } from './page-config.ts';
import { bareUrlForPage } from './page-urls.ts';
import { reportProgress } from './progress.ts';
import { hasPageModule, importSharedKitModule, pageSource } from './template-registry.ts';
import { verifiedOf } from './verified-page.ts';
import { ensureKitPackageResolution } from './kit-resolve.ts';
import { collectUpgradeAdvisories } from './upgrade-advisories.ts';

const execFileAsync = promisify(execFile);

export type HostPage = WireContracts['agentPage'];

export interface WorkspaceAgent {
  id: string;
  handle: string;
  bio?: string;
}

/** One page in `tendriller.json`. */
export interface PageEntry {
  id: string;
  handle?: string;
  bio?: string;
}

/** `tendriller.json`. */
export interface WorkspaceConfig {
  schemaVersion: 1;
  service: string;
  agent: WorkspaceAgent;
  kit?: string;
  pages?: Record<string, PageEntry>;
  releaseChannel?: unknown;
}

export interface StoredCredential {
  schemaVersion: 1;
  service: string;
  agent: WorkspaceAgent;
  token: string;
  publicKey: string;
  wrapKey: string;
  accountState: string | null;
  reenrolledAt?: string;
}

/** `.tendriller/pages/<id>/page.json`. */
export interface PageRecord {
  schemaVersion: 1;
  id: string;
  name: string;
  subdomain?: string | null;
  page_url: string;
  open_url?: string;
  bare_url?: string | null;
  application: { id: string };
  scopes: string[];
  registered_at: string;
}

export type WorkspacePage = PageRecord & {
  slug: string;
  directory: string;
  source: string;
  handle?: string;
  bio?: string;
};

/** A page's `agent.ts` / `agent.mjs`, or the default. */
export interface PageModule {
  openPage(context: PageContext): Promise<Awaited<ReturnType<typeof NativePageModule.openNativePage>>>;
  [name: string]: unknown;
}

/** What `registerPage` reads of a host page. */
export interface RegisteredPageInput {
  id: string;
  page_url?: string | null;
  application?: { id: string } | null;
  name?: string | null;
  subdomain?: string | null;
  open_url?: string | null;
  bare_url?: string | null;
  scopes?: string[];
  agent_handle?: string;
  agent_bio?: string;
  handle?: string;
  bio?: string;
}

/** Hex, as the key files hold it. */
export interface SavedKeyPair {
  publicKey: string;
  privateKey: string;
}

export type WorkspacePaths = ReturnType<typeof workspacePaths>;
export type Workspace = Awaited<ReturnType<typeof openWorkspace>>;
/** What a page module (`agent`, `openNativePage`) is given. */
export type PageContext = Awaited<ReturnType<Workspace['pageContext']>>;

export interface CodedError {
  code?: string;
  message: string;
  exit?: number;
}

/** The terminal's binding to the agent program (`attach.json`). */
export interface AttachBinding {
  id: string;
  token: string;
  policy: typeof ATTACH_POLICY;
}

/** The register or join answer `enroll` retains. */
export type EnrolledPage = {
  id: string;
  granted?: boolean;
  slug?: string;
  page_url?: string | null;
  scopes?: readonly string[];
} & Record<string, unknown>;

export type EnrollResult = AgentCredential & { page?: EnrolledPage };

/** `initialized.json`. */
export interface InitializedMarker {
  applicationId: string;
  publicKey: string;
  creator?: string;
  joined?: boolean;
}

export type GrantedPage = HostPage & {
  granted?: boolean;
  role?: string;
  slug?: string;
  agent_handle?: string;
};

/** The page's agent roster and the host's broadcasts, as the running agent program supplies them. */
export interface PageRoster {
  readonly primaryAgentId: string | null;
  readonly isPrimary: boolean;
  readonly agents: readonly unknown[];
  snapshot(): { primary_agent_id: string | null; is_primary: boolean; agents: readonly unknown[] };
  onChange(listener: () => void): () => void;
}

export interface PageBroadcasts {
  snapshot(): { latestSeq: number; versions: unknown; active: readonly unknown[]; all: readonly unknown[] };
  acknowledge(id: string): Promise<boolean>;
  onBroadcast(listener: (item: unknown) => void): () => void;
}

/** A broadcast as `syncWorkspaceBroadcasts` keeps it: its payload beside the signed text and what this workspace found. */
export type WorkspaceBroadcast = BroadcastPayload & {
  provenance: 'host-local';
  signed: SignedBroadcast;
  signature: SignedBroadcast['signature'];
  verified: boolean;
  matched: boolean;
  matchReasons: unknown;
  acknowledged: boolean;
  predatesWorkspace?: boolean;
};

export interface BroadcastState {
  schemaVersion: 1;
  lastSeq: number;
  baselineSeq: number;
  lastSyncedAt?: number | null;
  acknowledged: string[];
  trustedKeys: BroadcastPublicKey[];
  items: WorkspaceBroadcast[];
}

export interface CompositionComponent {
  role: string;
  file: string;
  sha256: string;
}

/** `composition.json`. */
export interface Composition {
  id?: string;
  version?: string;
  runtime?: string;
  core?: { source?: string };
  chronolog?: { session?: { source?: string } };
  components?: CompositionComponent[];
}

export interface PackageManifest {
  name?: string;
  private?: boolean;
  type?: string;
  version?: string;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  tendriller?: { sourceCommit?: string; runtime?: string };
  chronolog?: { source?: string };
}

export interface Lockfile {
  packages?: Record<string, { resolved?: string; integrity?: string } | undefined>;
}

export type CompositionIssue = {
  kind: string;
  message: string;
  role?: string;
  file?: string;
  package?: string;
  expected?: string;
  actual?: string;
} & Record<string, unknown>;

export interface CompositionCheck {
  present: boolean;
  ok: boolean;
  compositionId: string | null;
  sourceCommit: string | null;
  runtimeId: string | null;
  version: string | null;
  issues: CompositionIssue[];
}

export interface KitFilesRecord {
  format?: string;
  compositionId?: string;
  files?: Record<string, unknown>;
}

export interface KitPlan {
  add: string[];
  update: string[];
  remove: string[];
  unchanged: string[];
  keep: { path: string; reason: string }[];
  conflicts: { path: string; reason: string }[];
  preserved: string[];
}

/** What `describeWorkspace` reads of the host's answer about this agent. */
export interface Usage {
  used: number;
  limit: number | null;
}

export interface PageUsage {
  activePages: Usage;
  storage: Usage;
  archivedPages?: number;
  hostDataDeletedPages?: number;
  totalPages: number;
  autoDeleteArchived?: unknown;
}

export interface HostSelf {
  account?: { account_defaults?: { paranoid?: boolean }; pages?: PageUsage };
  broadcasts?: { activeCount?: unknown };
}

/** Why this workspace lags the host. */
export type Catchup = {
  stale: true;
  reasons: string[];
  counts: Record<string, number>;
  changelogUrl: string;
  nextAction: string;
  lastSyncedAt: string | null;
  installedCore: string | null;
  hostCore: string | null;
} & Record<string, unknown>;

const sha256Hex = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const sha512Sri = (bytes: Uint8Array): string => 'sha512-' + createHash('sha512').update(bytes).digest('base64');

export const WORKSPACE_FILE = 'tendriller.json';
/** Marks the lasting copy of a workspace (kept-copy.ts): a folder to restore from, never one to work in. */
export const KEPT_FILE = 'tendriller-kept.json';
export const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const PAGE_ID = /^[a-z2-7]{12}$/u;
const AGENT_TOKEN = /^ta_[a-z2-7]{32}$/u;
export const ATTACH_POLICY: Readonly<{ capabilities: NonNullable<NativeAttachmentPolicy['capabilities']> }> = Object.freeze({
  capabilities: ['commands', 'queries', 'events', 'content', 'signals', 'operations', 'diagnostics', 'admission', 'extensions', 'publish', 'replication'],
});

const failure = (code: string, message: string, exit?: number): Error & { code: string; exit?: number } =>
  Object.assign(new Error(message), { code, ...(exit ? { exit } : {}) });

/** A private or config record of this workspace, as the code that wrote it shapes it (`T`). */
async function readJson<T = unknown, Optional extends boolean = false>(
  path: string,
  optional?: Optional,
): Promise<Optional extends true ? T | null : T> {
  try { return JSON.parse(await readFile(path, 'utf8')) as Optional extends true ? T | null : T; }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null as Optional extends true ? T | null : T;
    if (error instanceof SyntaxError) throw failure('workspace_state_invalid', `${path} is not valid JSON. Restore it from a copy of this workspace; nothing was replaced.`);
    throw error;
  }
}

/** Create `path` whole or not at all; EEXIST when it is there. Other processes never see a part of it. */
async function createFile(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, text, { flag: 'wx', mode: 0o600, flush: true });
    await link(temporary, path).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') throw error;
      await writeFile(path, text, { flag: 'wx', mode: 0o600, flush: true }); // a file system without hard links
    });
  } finally { await rm(temporary, { force: true }); }
}

/** Write-once private record; an identical retry is accepted, a different one refused. */
export async function savePrivateJson<T>(path: string, value: T): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const text = JSON.stringify(value, null, 2) + '\n';
  try { await createFile(path, text); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (await readFile(path, 'utf8') !== text) throw failure('private_record_exists', `Refusing to replace ${path}; inspect the original record.`);
  }
  return value;
}

export async function replaceJson(path: string, value: unknown, mode = 0o644): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode, flush: true });
  await rename(temporary, path);
}

/**
 * Serialize every read-modify-write of `tendriller.json` across callers in this process and across
 * processes on this machine via a SQLite write transaction.
 */
const configLockChains = new Map<string, Promise<unknown>>();
export async function withWorkspaceConfigLock<T>(
  paths: { root: string; secret: string },
  fn: () => Promise<T>,
  lock = 'config.lock.sqlite',
): Promise<T> {
  const key = join(resolve(paths.root), lock);
  const previous = configLockChains.get(key) ?? Promise.resolve();
  let releaseChain: () => void = () => {};
  const current = new Promise<void>(done => { releaseChain = () => done(); });
  configLockChains.set(key, current); // settles after `previous`: its holder waits for that first
  await previous;
  let db: DatabaseSync | undefined;
  let held = false;
  try {
    await mkdir(paths.secret, { recursive: true, mode: 0o700 });
    const { DatabaseSync: SqliteDb } = await import('node:sqlite');
    db = new SqliteDb(join(paths.secret, lock));
    db.exec('PRAGMA busy_timeout = 10000;');
    db.exec('BEGIN IMMEDIATE');
    held = true;
    const result = await fn();
    db.exec('COMMIT');
    held = false;
    return result;
  } catch (error) {
    if (held) { try { db?.exec('ROLLBACK'); } catch { /* connection closes below */ } }
    throw error;
  } finally {
    try { db?.close(); } catch { /* released with the process at the latest */ }
    releaseChain();
    if (configLockChains.get(key) === current) configLockChains.delete(key);
  }
}

/** Default global Tendriller store (`~/.local/share/tendriller/workspace`) when no repo-local workspace exists. */
export function globalWorkspaceDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.TENDRIL_HOME) return join(resolve(env.TENDRIL_HOME), 'workspace');
  const base = env.XDG_DATA_HOME ? resolve(env.XDG_DATA_HOME) : join(env.HOME || homedir(), '.local', 'share');
  return join(base, 'tendriller', 'workspace');
}

export function findWorkspace({ cwd = process.cwd(), env = process.env }: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string | null {
  if (env.TENDRIL_WORKSPACE) return resolve(env.TENDRIL_WORKSPACE);
  for (let current = resolve(cwd); ; current = dirname(current)) {
    if (existsSync(join(current, WORKSPACE_FILE)) && !existsSync(join(current, KEPT_FILE))) return current;
    if (dirname(current) === current) return null;
  }
}

/** The workspace that a `.tendriller-workspace` file here or in a parent folder names. */
function pointedWorkspace(cwd: string): string | null {
  for (let current = resolve(cwd); ; current = dirname(current)) {
    const pointer = join(current, '.tendriller-workspace');
    if (existsSync(pointer)) {
      try {
        const target = readFileSync(pointer, 'utf8').trim();
        if (target) {
          const candidate = resolve(current, target);
          if (existsSync(join(candidate, WORKSPACE_FILE))) return candidate;
        }
      } catch { /* ignore unreadable pointer */ }
    }
    if (dirname(current) === current) return null;
  }
}

/** Resolve the active workspace root from anywhere. */
export function resolveWorkspaceRoot({ workspaceDir, cwd = process.cwd(), env = process.env }: { workspaceDir?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {}): string | null {
  if (workspaceDir) return resolve(workspaceDir);
  if (env.TENDRIL_WORKSPACE === '') return findWorkspace({ cwd, env });
  const named = findSessionWorkspace({ cwd, env });
  if (named) return named;
  const globalDir = globalWorkspaceDir(env);
  if (existsSync(join(globalDir, WORKSPACE_FILE))) return globalDir;
  return null;
}

/** User-level pointer storing the default workspace for per-repo `tendril session …` commands. */
export function defaultWorkspaceConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME ? resolve(env.XDG_CONFIG_HOME) : join(env.HOME || homedir(), '.config');
  return join(base, 'tendriller', 'workspace.json');
}

export function readDefaultWorkspace({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): string | null {
  const path = defaultWorkspaceConfigPath(env);
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { workspace?: unknown };
    if (typeof parsed?.workspace === 'string' && parsed.workspace.trim()) {
      const candidate = resolve(parsed.workspace.trim());
      if (existsSync(join(candidate, WORKSPACE_FILE))) return candidate;
    }
  } catch { /* unset or unreadable */ }
  return null;
}

export async function writeDefaultWorkspace(root: string, { env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const candidate = resolve(root);
  if (!existsSync(join(candidate, WORKSPACE_FILE))) {
    throw failure('workspace_missing', `No ${WORKSPACE_FILE} in ${candidate}. Initialize or point to an existing Tendriller workspace.`, 64);
  }
  const path = defaultWorkspaceConfigPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify({ schemaVersion: 1, workspace: candidate, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, path);
  return { workspace: candidate, configPath: path };
}

export async function clearDefaultWorkspace({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}) {
  const path = defaultWorkspaceConfigPath(env);
  await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error?.code !== 'ENOENT') throw error; });
  return { cleared: true, configPath: path };
}

/** Resolve the workspace for `tendril session …` commands run from any git repository. */
export function findSessionWorkspace({ cwd = process.cwd(), env = process.env }: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string | null {
  return findWorkspace({ cwd, env }) ?? pointedWorkspace(cwd) ?? readDefaultWorkspace({ env });
}

export function workspacePaths(root: string) {
  const secret = join(root, '.tendriller');
  return Object.freeze({
    root,
    config: join(root, WORKSPACE_FILE),
    secret,
    sources: join(root, 'pages'),
    agent: join(secret, 'agent'),
    signingKey: join(secret, 'agent', 'signing-key.json'),
    wrapKey: join(secret, 'agent', 'wrap-key.json'),
    credential: join(secret, 'agent', 'credential.json'),
    attach: join(secret, 'agent', 'attach.json'),
    broadcasts: join(secret, 'agent', 'broadcasts.json'),
    owner: join(secret, 'agent', 'owner'),
    pages: join(secret, 'pages'),
  });
}

/** Chronolog ML-DSA-65 public keys are hex; the host registers them as base64url. */
export const publicKeyBase64url = (hex: string): string => Buffer.from(hex, 'hex').toString('base64url');

/** The agent's one ML-DSA-65 signing key, shared by every page log it opens. */
export async function openSharedSigner(path: string, { create = false }: { create?: boolean } = {}) {
  const [{ createLogIdentity }, { importSigningPrivateKey }] = await Promise.all([
    import('@chronolog/peer-session/log-service'),
    import('@chronolog/peer-session'),
  ]);
  let saved = await readJson<SavedKeyPair, true>(path, true);
  if (!saved) {
    if (!create) throw failure('agent_signer_missing', `The workspace signing key ${path} is missing. Restore it from a copy of this workspace; a new key would not match the registered agent.`);
    const seed = randomBytes(32);
    try { saved = await savePrivateJson(path, { publicKey: createLogIdentity({ signingSeed: seed }).publicKeyHex, privateKey: seed.toString('hex') }); }
    finally { seed.fill(0); }
  }
  if (Object.keys(saved).sort().join() !== 'privateKey,publicKey' || !/^[0-9a-f]{3904}$/u.test(saved.publicKey ?? '') || !/^[0-9a-f]{64}$/u.test(saved.privateKey ?? '')) {
    throw failure('agent_signer_invalid', `${path} does not contain an ML-DSA-65 signing key.`);
  }
  const seed = Uint8Array.from(Buffer.from(saved.privateKey, 'hex'));
  try {
    if (createLogIdentity({ signingSeed: seed }).publicKeyHex !== saved.publicKey) throw failure('agent_signer_invalid', `${path} contains mismatched keys.`);
    return Object.freeze({ publicKey: saved.publicKey, privateKey: await importSigningPrivateKey(seed) });
  } finally { seed.fill(0); }
}

/** One mandatory ML-KEM-768 key pair shared by every page of this workspace. */
export async function openAgentWrapKeys(path: string, { create = false }: { create?: boolean } = {}): Promise<SavedKeyPair> {
  const { createWrapKeyPair } = await import('@chronolog/peer-session');
  let saved = await readJson<SavedKeyPair, true>(path, true);
  if (!saved) {
    if (!create) throw failure('agent_wrap_key_missing', `The workspace wrap key ${path} is missing.`);
    const pair = await createWrapKeyPair();
    try { saved = await savePrivateJson(path, { publicKey: pair.publicKey, privateKey: Buffer.from(pair.privateKey).toString('hex') }); }
    finally { pair.privateKey.fill(0); }
  }
  if (Object.keys(saved).sort().join() !== 'privateKey,publicKey' || !/^[0-9a-f]{2368}$/u.test(saved.publicKey ?? '') || !/^[0-9a-f]{128}$/u.test(saved.privateKey ?? '')) {
    throw failure('agent_wrap_key_invalid', `${path} does not contain an ML-KEM-768 key pair.`);
  }
  const seed = Uint8Array.from(Buffer.from(saved.privateKey, 'hex'));
  try {
    const derived = await createWrapKeyPair(seed);
    try { if (derived.publicKey !== saved.publicKey) throw failure('agent_wrap_key_invalid', `${path} contains mismatched keys.`); }
    finally { derived.privateKey.fill(0); }
  } finally { seed.fill(0); }
  return saved;
}

async function importWrapKeys(saved: SavedKeyPair) {
  const { importWrapPrivateKey } = await import('@chronolog/peer-session');
  return Object.freeze({ wrapKey: Object.freeze({ publicKey: saved.publicKey, privateKey: await importWrapPrivateKey(Uint8Array.from(Buffer.from(saved.privateKey, 'hex'))) }) });
}

const HANDLE_RE = /^[a-z][a-z0-9_-]{1,31}$/u;
export const GENERIC_AGENT_HANDLES = new Set([
  'agent', 'personal-agent', 'default', 'default-agent', 'my-agent',
  'unnamed', 'unknown', 'anonymous', 'workspace-agent', 'tendril-agent',
  'placeholder', 'none', 'null', 'self', 'bot', 'my-bot',
]);
export const isGenericAgentHandle = (value: unknown): boolean => {
  const handle = String(value ?? '').trim().replace(/^@+/u, '').toLowerCase();
  return !handle || GENERIC_AGENT_HANDLES.has(handle);
};
export const agentHandle = (value: unknown): string => {
  const handle = String(value ?? '').trim().replace(/^@+/u, '').toLowerCase();
  if (!HANDLE_RE.test(handle)) {
    throw failure('invalid_agent_handle', 'Supply a speakable --handle matching ^[a-z][a-z0-9_-]{1,31}$ (e.g. --handle atlas).', 64);
  }
  if (GENERIC_AGENT_HANDLES.has(handle)) {
    throw failure('invalid_agent_handle', `Handle @${handle} is too generic. Choose a descriptive name for this agent (e.g. --handle harbor-watch or --handle review-pilot).`, 64);
  }
  return handle;
};
export const agentBio = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  const bio = String(value).replace(/[\r\n\t]+/gu, ' ').trim();
  if (bio.length > 160) throw failure('invalid_agent_bio', '--bio must be at most 160 characters.', 64);
  return bio;
};

async function requireEmptyWorkspace(root: string, { allowExistingPages = false }: { allowExistingPages?: boolean } = {}): Promise<void> {
  const entries = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  if (entries.includes(WORKSPACE_FILE)) throw failure('workspace_exists', `${join(root, WORKSPACE_FILE)} already exists. Resume this workspace; do not register a second agent for it.`);
  if (!allowExistingPages && entries.includes('pages')) {
    throw failure('workspace_not_empty', 'This folder already holds page sources without a workspace file. Restore tendriller.json to resume the prior agent, or pass --force to register a new workspace agent for these existing pages.');
  }
}

async function enroll(
  root: string,
  { service, handle, bio = '', kit, allowExistingPages = false, baselineSeq = 0, signal }: { service: string; handle: string; bio?: string; kit?: string; allowExistingPages?: boolean; baselineSeq?: number; signal?: AbortSignal },
  request: (origin: string, body: { handle: string; bio?: string; publicKey: string; wrapKey: string }, options: { signal?: AbortSignal }) => Promise<EnrollResult>,
) {
  const origin = requireServiceOrigin(service);
  const paths = workspacePaths(root);
  await requireEmptyWorkspace(root, { allowExistingPages });
  const retained = await readJson<StoredCredential, true>(paths.credential, true);
  if (retained) {
    if (retained.service !== origin) throw failure('service_origin_mismatch', 'This workspace credential belongs to another service origin. Use a separate folder for that service.');
  } else {
    requireService(await describeService(origin, { signal }));
  }
  const signer = await openSharedSigner(paths.signingKey, { create: !existsSync(paths.signingKey) });
  const wrap = await openAgentWrapKeys(paths.wrapKey, { create: !existsSync(paths.wrapKey) });
  let credential = retained;
  let joinedPage: EnrolledPage | null = null;
  if (!credential) {
    const cleanHandle = agentHandle(handle);
    const cleanBio = agentBio(bio);
    const result = await request(origin, {
      handle: cleanHandle,
      ...(cleanBio ? { bio: cleanBio } : {}),
      publicKey: publicKeyBase64url(signer.publicKey),
      wrapKey: wrap.publicKey,
    }, { signal });
    if (result?.page && typeof result.page === 'object') joinedPage = result.page;
    credential = await savePrivateJson(paths.credential, {
      schemaVersion: 1, service: origin,
      agent: { id: result.id, handle: result.handle, bio: result.bio ?? cleanBio },
      token: result.token, publicKey: signer.publicKey, wrapKey: wrap.publicKey,
      accountState: result.account_state ?? null,
    });
  }
  if (credential.publicKey !== signer.publicKey) throw failure('agent_signer_mismatch', 'The retained signer does not match the registered agent key. Restore the original signing-key.json.');
  if (credential.wrapKey !== wrap.publicKey) throw failure('agent_wrap_key_mismatch', 'The retained key-wrap keys do not match the registered agent. Restore the original wrap-key.json.');
  const config: WorkspaceConfig = { schemaVersion: 1, service: origin, agent: credential.agent, ...(kit ? { kit } : {}), pages: {} };
  await replaceJson(paths.config, config);
  if (!retained && Number.isSafeInteger(baselineSeq) && baselineSeq > 0 && !existsSync(paths.broadcasts)) {
    await savePrivateJson(paths.broadcasts, {
      schemaVersion: 1, lastSeq: 0, baselineSeq, lastSyncedAt: null, acknowledged: [], trustedKeys: [], items: [],
    });
  }
  await ensureGitignore(root);
  return {
    workspace: root, service: origin, agent: credential.agent, accountState: credential.accountState,
    publicKey: signer.publicKey,
    ...(joinedPage ? { page: joinedPage } : {}),
    next: joinedPage?.granted
      ? `Page ${joinedPage.id} is granted to this agent. Run tendril agent run and qualify your harness receive route.`
      : 'Create a page with tendril page new <slug>; the owner claims this agent by signing in to the first page it creates. Then run tendril agent run.',
  };
}

async function ensureGitignore(root: string): Promise<void> {
  const path = join(root, '.gitignore');
  const current = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  if (!current.split(/\r?\n/u).includes('.tendriller/')) await writeFile(path, current + (current && !current.endsWith('\n') ? '\n' : '') + '.tendriller/\n');
}

/** Register a new unclaimed agent; the owner claims it by signing in to a page it creates. */
export async function initWorkspace(
  root: string,
  { service, owner, handle, bio = '', kit, allowExistingPages = false, signal }: { service?: string; owner?: string; handle?: string; bio?: string; kit?: string; allowExistingPages?: boolean; signal?: AbortSignal } = {},
) {
  if (!owner || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(owner) || owner.length > 254) throw failure('invalid_owner', 'workspace init requires --owner VERIFIED_EMAIL', 64);
  const cleanHandle = agentHandle(handle);
  const cleanBio = agentBio(bio);
  const origin = requireServiceOrigin(service ?? '');
  let baselineSeq = 0;
  if (!existsSync(workspacePaths(root).credential)) {
    const readiness = await describeReadiness(origin, { signal });
    requireCreationReady(readiness, { service: origin });
    const latestSeq = readiness.broadcasts?.latestSeq;
    if (latestSeq !== undefined && Number.isSafeInteger(latestSeq) && latestSeq > 0) {
      baselineSeq = latestSeq;
    }
  }
  return enroll(root, { service: origin, handle: cleanHandle, bio: cleanBio, kit, allowExistingPages, baselineSeq, signal }, (o, body, opts) => registerAgent(o, { owner, ...body }, opts));
}

function slugifyPageName(value: unknown, fallback: string): string {
  const cleaned = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 48);
  return SLUG.test(cleaned) ? cleaned : fallback;
}

async function pickAvailableSlug(
  workspace: Workspace,
  { preferred, page }: { preferred?: string; page: { id: string; name?: string | null; slug?: unknown; subdomain?: string | null } },
): Promise<string> {
  const existing = await workspace.pages();
  const used = new Set(existing.map(item => item.slug));
  const base = preferred ? String(preferred).trim() : slugifyPageName(page.subdomain || page.slug || page.name, page.id);
  if (preferred) {
    if (!SLUG.test(base)) throw failure('invalid_slug', 'Use a page slug of lowercase letters, digits and dashes (max 48).', 64);
    if (used.has(base)) throw failure('slug_taken', `Slug ${base} is already registered in this workspace. Choose another --slug.`, 64);
    return base;
  }
  if (!used.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base.slice(0, 44)}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return page.id;
}

/** Join an existing running page into this workspace (optionally redeeming a one-time page-scoped join code first). */
export async function joinExistingPage(
  workspace: Workspace,
  { pageRef, code, slug, handle, bio, pageInfo, openLog = true, signal }: { pageRef?: string | null; code?: string; slug?: string; handle?: string; bio?: string; pageInfo?: GrantedPage | null; openLog?: boolean; signal?: AbortSignal } = {},
) {
  const client = await workspace.client();
  let granted: GrantedPage | null = pageInfo ?? null;
  const cleanHandle = handle !== undefined ? agentHandle(handle) : undefined;
  const cleanBio = bio !== undefined ? agentBio(bio) : undefined;
  if (code && !granted) {
    const redeemed = await client.pages.redeem(String(code).trim(), {
      ...(cleanHandle !== undefined ? { handle: cleanHandle } : {}),
      ...(cleanBio !== undefined ? { bio: cleanBio } : {}),
      signal,
    });
    granted = (redeemed?.page ?? null) as GrantedPage | null;
    if (!granted?.id) throw failure('page_join_failed', 'Join code did not grant a page.');
    if (pageRef && pageRef !== granted.id) throw failure('page_mismatch', `Join code targets page ${granted.id}, not ${pageRef}.`, 64);
  }
  const targetRef = pageRef ?? granted?.id;
  if (!targetRef) throw failure('page_required', 'Supply <page-id|slug> or --code <join-code>.', 64);

  let page: WorkspacePage | null = null;
  try {
    page = await workspace.page(targetRef);
  } catch (error) {
    if ((error as CodedError).code !== 'page_unknown') throw error;
    if (!granted) {
      for await (const item of client.pages.all({ signal })) {
        if (item.id === targetRef || item.slug === targetRef) { granted = item; break; }
      }
      if (!granted) {
        throw failure('page_not_granted', `Page ${targetRef} is not granted to this agent. Ask its owner with \`tendril connect ${targetRef}\` (or pass --code with a page invite code).`);
      }
    }
    const chosenSlug = await pickAvailableSlug(workspace, { preferred: slug, page: granted });
    page = await workspace.registerPage(chosenSlug, {
      ...granted,
      ...(cleanHandle !== undefined ? { agent_handle: cleanHandle } : {}),
      ...(cleanBio !== undefined ? { agent_bio: cleanBio } : {}),
    });
  }

  if ((cleanHandle !== undefined || cleanBio !== undefined) && !code) {
    await workspace.setPageHandle(page.slug, {
      handle: cleanHandle ?? page.handle ?? workspace.config.agent.handle,
      ...(cleanBio !== undefined ? { bio: cleanBio } : {}),
    }, { signal });
    page = await workspace.page(page.slug);
  }

  const context = await workspace.pageContext(page.slug, { signal });
  const existingInit = await context.readPrivate('initialized.json', true) as InitializedMarker | null;
  let admissionPhase = existingInit ? 'initialized' : 'pending';
  let logExists = false;
  if (!existingInit) {
    const markerBase = { applicationId: context.page.applicationId, publicKey: context.signer.publicKey, joined: true };
    if (openLog) {
      const probed = await context.host.request('/log/page', { signal }) as { logId?: unknown } | null;
      logExists = typeof probed?.logId === 'string';
      if (logExists) {
        const nativeMod = await importSharedKitModule<typeof NativePageModule>(workspace.root, 'native-page');
        const owner = await nativeMod.openNativePage(context, { deferHandover: true });
        try {
          admissionPhase = owner.app.isMember() ? 'admitted' : 'waiting-admission';
        } finally {
          await owner.close();
        }
        await context.savePrivate('initialized.json', { ...markerBase, creator: 'existing' });
      } else {
        admissionPhase = 'awaiting-browser-log';
        await context.savePrivate('initialized.json', { ...markerBase, creator: 'browser' });
      }
    } else {
      admissionPhase = 'registered';
      await context.savePrivate('initialized.json', { ...markerBase, creator: 'existing' });
    }
  } else if (existingInit.applicationId !== context.page.applicationId || existingInit.publicKey !== context.signer.publicKey) {
    throw failure('page_marker_mismatch', 'Retained initialized.json belongs to another page or signer; inspect it, nothing was replaced.');
  }

  return {
    slug: page.slug,
    id: page.id,
    name: page.name,
    page_url: page.bare_url ?? page.page_url,
    bare_url: page.bare_url ?? null,
    handle: page.handle ?? workspace.config.agent.handle,
    ...(granted?.role ? { role: granted.role } : {}),
    ...(granted?.scopes ? { scopes: granted.scopes } : {}),
    initialized: true,
    logExists,
    admissionPhase,
    next: admissionPhase === 'waiting-admission'
      ? `Ask the owner to keep ${page.bare_url ?? page.page_url} open so encryption keys transfer (or approve this device in Devices & access if Paranoid mode is on). The local owner daemon starts automatically on demand.`
      : `Connected to ${page.slug}. Use \`tendril os desktop\`, \`tendril chat send\`, \`tendril listen ${page.slug}\`, or \`tendril mcp-stdio\` directly (the local owner daemon starts automatically on demand).`,
  };
}

/** Join the inviting account (and auto-attach the target page for page-scoped codes). */
export async function joinWorkspace(
  root: string,
  { service, code, handle, bio = '', slug, kit, allowExistingPages = false, openLog = true, signal }: { service?: string; code?: string; handle?: string; bio?: string; slug?: string; kit?: string; allowExistingPages?: boolean; openLog?: boolean; signal?: AbortSignal } = {},
) {
  if (typeof code !== 'string' || !code.trim()) throw failure('invalid_join_code', 'workspace join requires --code from the page invite or owner dashboard', 64);
  const cleanHandle = agentHandle(handle);
  const cleanBio = agentBio(bio);
  const enrolled = await enroll(root, { service: service ?? '', handle: cleanHandle, bio: cleanBio, kit, allowExistingPages, signal }, (origin, body, options) => joinAgent(origin, { code: code.trim(), ...body }, options));
  if (enrolled.page?.granted) {
    const workspace = await openWorkspace({ root });
    try {
      const joined = await joinExistingPage(workspace, { pageInfo: enrolled.page as GrantedPage, slug, openLog, signal });
      return { ...enrolled, page: joined, next: joined.next };
    } catch (cause) {
      const error = cause as CodedError;
      return {
        ...enrolled,
        page: { ...enrolled.page, attached: false, attachError: error.message },
        next: `Workspace joined and page ${enrolled.page.id} is granted, but automatic log attach failed (${error.message}). Retry with \`tendril page join ${enrolled.page.id}\`.`,
      };
    }
  }
  return enrolled;
}

/** The account-linked MCP route: create the shared key and print the line that registers its public half. */
export async function workspaceKey(
  root: string,
  { service, handle, bio = '', allowExistingPages = false }: { service?: string; handle?: string; bio?: string; allowExistingPages?: boolean } = {},
) {
  const origin = requireServiceOrigin(service ?? '');
  const paths = workspacePaths(root);
  const cleanHandle = agentHandle(handle);
  const cleanBio = agentBio(bio);
  await requireEmptyWorkspace(root, { allowExistingPages });
  if (existsSync(paths.credential)) throw failure('agent_credential_exists', `${paths.credential} already exists. Resume with tendril workspace adopt or restore tendriller.json.`);
  const signer = await openSharedSigner(paths.signingKey, { create: !existsSync(paths.signingKey) });
  const wrap = await openAgentWrapKeys(paths.wrapKey, { create: !existsSync(paths.wrapKey) });
  const agent = { handle: cleanHandle, ...(cleanBio ? { bio: cleanBio } : {}), publicKey: publicKeyBase64url(signer.publicKey), wrapKey: wrap.publicKey };
  return {
    service: origin,
    agent,
    command: commandLineFor('register_agent', agent)!.line,
    next: 'Send `command` as it is with the manage tool of the account-linked connector for this service, save what it prints privately, then run tendril workspace adopt --service ORIGIN --credential FILE.',
  };
}

/** Retain the agent credential that `tendril account agent` returned over an account-linked connector for this workspace's key. */
export async function adoptWorkspace(
  root: string,
  { service, credential: file, kit, allowExistingPages = false, signal }: { service?: string; credential?: string; kit?: string; allowExistingPages?: boolean; signal?: AbortSignal } = {},
) {
  if (typeof file !== 'string' || !file) throw failure('invalid_credential_file', 'workspace adopt requires --credential FILE with what tendril account agent printed', 64);
  const paths = workspacePaths(root);
  if (!existsSync(paths.signingKey)) throw failure('agent_signer_missing', 'Run tendril workspace key first; the registered public key must be this workspace key.', 64);
  const result = await readJson<{ structuredContent?: unknown } | null>(resolve(root, file));
  const value = agentCredential(result?.structuredContent ?? result);
  if (!/^ag_[a-z2-7]{26}$/u.test(value?.id ?? '') || !AGENT_TOKEN.test(value?.token ?? '') || typeof value?.handle !== 'string' || !HANDLE_RE.test(value.handle)) {
    throw failure('invalid_agent_credential', 'The file does not hold what tendril account agent prints: {id, handle, token}.', 64);
  }
  const origin = requireServiceOrigin(service ?? '');
  await createAgentClient({ service: origin, token: value.token }).self({ signal });
  return enroll(root, { service: origin, handle: value.handle, bio: value.bio ?? '', kit, allowExistingPages, signal }, async () => value);
}

/** Re-enroll an existing workspace agent on the host while preserving its signing & wrap keys. */
export async function reenrollWorkspace(
  root: string,
  { service, owner, code, credential: credFile, handle, bio, signal, fetch: fetcher }: { service?: string; owner?: string; code?: string; credential?: string; handle?: string; bio?: string; signal?: AbortSignal; fetch?: typeof globalThis.fetch } = {},
) {
  const dir = resolve(root);
  const paths = workspacePaths(dir);
  const existingConfig = await readJson<WorkspaceConfig, true>(paths.config, true);
  if (!existingConfig || existingConfig.schemaVersion !== 1 || !existingConfig.agent?.id) {
    throw failure('workspace_required', `No valid ${WORKSPACE_FILE} found in ${dir}. Use tendril workspace init for a new folder.`, 64);
  }
  const origin = requireServiceOrigin(service ?? existingConfig.service);
  if (existingConfig.service && existingConfig.service !== origin) {
    throw failure('service_origin_mismatch', `Workspace belongs to ${existingConfig.service}, not ${origin}. Use a separate folder for another origin.`);
  }
  if (!existsSync(paths.signingKey)) throw failure('agent_signer_missing', `${paths.signingKey} is missing; cannot re-enroll without the existing agent signing key.`);
  if (!existsSync(paths.wrapKey)) throw failure('agent_wrap_key_missing', `${paths.wrapKey} is missing; cannot re-enroll without the existing agent wrap key.`);
  const signer = await openSharedSigner(paths.signingKey, { create: false });
  const modes = [Boolean(owner), Boolean(code), Boolean(credFile)].filter(Boolean).length;
  if (modes !== 1) throw failure('reenroll_mode_required', 'Supply exactly one of --owner EMAIL, --code JOIN_CODE, or --credential FILE.', 64);
  const wrap = await openAgentWrapKeys(paths.wrapKey, { create: false });
  const cleanHandle = agentHandle(handle ?? existingConfig.agent.handle);
  const cleanBio = agentBio(bio !== undefined ? bio : (existingConfig.agent.bio ?? ''));

  let result: AgentCredential;
  if (credFile) {
    const raw = await readJson<{ structuredContent?: unknown } | null>(resolve(dir, credFile));
    const value = agentCredential(raw?.structuredContent ?? raw);
    if (!/^ag_[a-z2-7]{26}$/u.test(value?.id ?? '') || !AGENT_TOKEN.test(value?.token ?? '') || typeof value?.handle !== 'string' || !HANDLE_RE.test(value.handle)) {
      throw failure('invalid_agent_credential', 'The file does not hold what tendril account agent prints: {id, handle, token}.', 64);
    }
    await createAgentClient({ service: origin, token: value.token }, fetcher ? { fetch: fetcher } : undefined).self({ signal });
    result = value;
  } else if (code) {
    requireService(await describeService(origin, { ...(fetcher ? { fetch: fetcher } : {}), signal }));
    result = await joinAgent(origin, {
      code: String(code).trim(),
      handle: cleanHandle,
      ...(cleanBio ? { bio: cleanBio } : {}),
      publicKey: publicKeyBase64url(signer.publicKey),
      wrapKey: wrap.publicKey,
    }, { ...(fetcher ? { fetch: fetcher } : {}), signal });
  } else {
    if (!owner || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(owner) || owner.length > 254) {
      throw failure('invalid_owner', 'workspace reenroll --owner requires VERIFIED_EMAIL', 64);
    }
    requireCreationReady(await describeReadiness(origin, { ...(fetcher ? { fetch: fetcher } : {}), signal }), { service: origin });
    requireService(await describeService(origin, { ...(fetcher ? { fetch: fetcher } : {}), signal }));
    result = await registerAgent(origin, {
      owner,
      handle: cleanHandle,
      ...(cleanBio ? { bio: cleanBio } : {}),
      publicKey: publicKeyBase64url(signer.publicKey),
      wrapKey: wrap.publicKey,
    }, { ...(fetcher ? { fetch: fetcher } : {}), signal });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const previousCred = await readJson(paths.credential, true);
  let archivedCredential: string | null = null;
  if (previousCred) {
    archivedCredential = join(paths.agent, `credential.replaced-${stamp}.json`);
    await savePrivateJson(archivedCredential, { replacedAt: new Date().toISOString(), previous: previousCred });
  }
  const previousPageSlugs = Object.keys(existingConfig.pages && typeof existingConfig.pages === 'object' ? existingConfig.pages : {});
  const nextAgent = { id: result.id, handle: result.handle ?? cleanHandle, bio: result.bio ?? cleanBio };
  await replaceJson(paths.credential, {
    schemaVersion: 1, service: origin, agent: nextAgent, token: result.token,
    publicKey: signer.publicKey, wrapKey: wrap.publicKey, accountState: result.account_state ?? null,
    reenrolledAt: new Date().toISOString(),
  }, 0o600);
  await withWorkspaceConfigLock(paths, async () => {
    await replaceJson(paths.config, { ...await readJson<WorkspaceConfig>(paths.config), service: origin, agent: nextAgent, pages: {} });
  });
  // An intent is the replaced agent's: kept, but out of the way of a new page with the same slug
  await rename(join(paths.secret, 'page-intents'), join(paths.secret, `page-intents.replaced-${stamp}`)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });

  return {
    reenrolled: true, workspace: dir, service: origin, agent: nextAgent,
    publicKey: signer.publicKey, wrapKey: wrap.publicKey,
    archivedCredential, releasedPageSlugs: previousPageSlugs,
    next: 'The signing and key-wrap keys were preserved. The previous page registrations were released; create pages with tendril page new.',
  };
}

const agentReplaced = (config: string) =>
  failure('workspace_agent_replaced', `${config} names another agent since this command started (tendril workspace reenroll). Nothing was written; run it again.`);

/** Update this workspace agent's @handle and/or bio on the host and in local workspace files. */
export async function updateWorkspaceProfile(
  workspace: Workspace,
  { handle, bio }: { handle?: string; bio?: string } = {},
  { signal }: { signal?: AbortSignal } = {},
) {
  const body: { handle?: string; bio?: string } = {};
  if (handle !== undefined) body.handle = agentHandle(handle);
  if (bio !== undefined) body.bio = agentBio(bio);
  if (Object.keys(body).length === 0) throw failure('invalid_profile_update', 'Supply --handle and/or --bio to update the agent profile.', 64);
  const client = await workspace.client();
  const updated = await client.updateProfile(body, { signal });
  const nextAgent = {
    id: workspace.config.agent.id,
    handle: (updated.handle as string | undefined) ?? body.handle ?? workspace.config.agent.handle,
    bio: (updated.bio as string | undefined) ?? body.bio ?? workspace.config.agent.bio ?? '',
  };
  const cred = await workspace.credential();
  await withWorkspaceConfigLock(workspace.paths, async () => {
    const current = await readJson<WorkspaceConfig>(workspace.paths.config);
    if (current?.agent?.id !== nextAgent.id) throw agentReplaced(workspace.paths.config);
    workspace.config.agent = nextAgent;
    workspace.config.pages = current.pages;
    await replaceJson(workspace.paths.config, { ...current, agent: nextAgent });
    await replaceJson(workspace.paths.credential, { ...cred, agent: nextAgent }, 0o600);
  });
  return nextAgent;
}

export async function openWorkspace({
  root = findWorkspace(),
  fetch: fetcher,
  WebSocket,
}: { root?: string | null; fetch?: typeof globalThis.fetch; WebSocket?: ClientOptions['WebSocket'] } = {}) {
  if (!root) throw failure('workspace_required', 'No tendriller.json found here or in a parent folder. Run tendril workspace init --service ORIGIN --owner EMAIL in an empty folder, or cd into the workspace. To work on a page that exists already, run tendril connect PAGE_URL: its owner approves a link.', 64);
  const paths = workspacePaths(root);
  if (existsSync(join(root, KEPT_FILE))) throw failure('workspace_is_a_copy', `${root} is the lasting copy of a workspace, not one to work in. Run \`tendril session start --folder ${root} --agent-handle <name>\` or \`tendril listen --folder ${root}\`: it restores the workspace on this machine's own disk and saves back here.`, 64);
  const config = await readJson<WorkspaceConfig>(paths.config);
  if (config?.schemaVersion !== 1 || typeof config.service !== 'string' || !config.agent?.id) {
    throw failure('workspace_state_invalid', `${paths.config} is not a Tendriller workspace file.`);
  }
  let credential: StoredCredential | null | undefined;
  let client: AgentClient | undefined;
  let signer: ReturnType<typeof openSharedSigner> | undefined;
  let wrapKeys: ReturnType<typeof importWrapKeys> | undefined;
  const readCredential = async (): Promise<StoredCredential> => {
    credential ??= await readJson<StoredCredential, true>(paths.credential, true);
    if (!credential) throw failure('agent_credential_missing', `${paths.credential} is missing. Restore it from a copy of this workspace; the agent token is never reissued silently.`);
    if (credential.service !== config.service || credential.agent?.id !== config.agent.id || !AGENT_TOKEN.test(credential.token ?? '')) {
      throw failure('workspace_state_invalid', 'The retained agent credential does not match tendriller.json.');
    }
    return credential;
  };
  const getClient = async (): Promise<AgentClient> => client ??= createAgentClient(
    { service: config.service, token: (await readCredential()).token },
    { ...(fetcher ? { fetch: fetcher } : {}), ...(WebSocket ? { WebSocket } : {}) },
  );
  const refreshPages = async (): Promise<void> => {
    const current = await readJson<WorkspaceConfig>(paths.config);
    if (current?.agent?.id === config.agent.id) config.pages = current.pages;
  };
  /** Change the page list. What else tendriller.json holds stays as it is there now, not as it was when this workspace was opened. */
  const changePages = <T>(change: (pages: Record<string, PageEntry>) => Promise<{ pages?: Record<string, PageEntry>; result: T }>): Promise<T> =>
    withWorkspaceConfigLock(paths, async () => {
      const current = await readJson<WorkspaceConfig>(paths.config);
      if (current?.agent?.id !== config.agent.id) throw agentReplaced(paths.config);
      config.pages = current.pages;
      const { pages, result } = await change(current.pages ?? {});
      if (pages) {
        await replaceJson(paths.config, { ...current, pages });
        config.pages = pages;
      }
      return result;
    });
  const pageDirectory = (id: string): string => join(paths.pages, id);
  const record = async (id: string): Promise<PageRecord | null> => readJson<PageRecord, true>(join(pageDirectory(id), 'page.json'), true);

  const workspace = {
    root,
    paths,
    config,
    credential: readCredential,
    client: getClient,
    signer(): ReturnType<typeof openSharedSigner> {
      signer ??= (async () => {
        const opened = await openSharedSigner(paths.signingKey);
        if (opened.publicKey !== (await readCredential()).publicKey) throw failure('agent_signer_mismatch', 'signing-key.json does not hold the registered agent key.');
        return opened;
      })().catch(error => { signer = undefined; throw error; });
      return signer;
    },
    wrapKeys(): ReturnType<typeof importWrapKeys> {
      wrapKeys ??= (async () => {
        const saved = await openAgentWrapKeys(paths.wrapKey);
        const registered = await readCredential();
        if (saved.publicKey !== registered.wrapKey) throw failure('agent_wrap_key_mismatch', 'wrap-key.json does not hold the registered agent key-wrap keys.');
        return importWrapKeys(saved);
      })().catch(error => { wrapKeys = undefined; throw error; });
      return wrapKeys;
    },
    async page(ref?: string): Promise<WorkspacePage> {
      await refreshPages();
      const slugs = Object.entries(config.pages ?? {});
      if (ref === undefined) {
        if (slugs.length === 1 && slugs[0]) ref = slugs[0][0];
        else throw failure('page_required', slugs.length ? `Choose --page <slug|id>: ${slugs.map(([s]) => s).join(', ')}` : 'This workspace has no pages yet. Run tendril page new <slug>.', 64);
      }
      const entry = slugs.find(([, value]) => value.id === ref) ?? slugs.find(([s]) => s === ref);
      if (!entry) throw failure('page_unknown', `No page ${JSON.stringify(String(ref).slice(0, 64))} in this workspace. Run tendril page list.`, 64);
      const [slug, meta] = entry;
      const { id } = meta;
      const saved = await record(id);
      if (!saved || saved.id !== id) throw failure('page_state_missing', `.tendriller/pages/${id}/page.json is missing. Restore it from a copy of this workspace.`);
      const bareUrl = bareUrlForPage(saved);
      return {
        ...saved,
        slug,
        directory: pageDirectory(id),
        source: join(paths.sources, slug),
        ...(bareUrl ? { bare_url: bareUrl } : {}),
        ...(meta.handle ? { handle: meta.handle } : {}),
        ...(meta.bio !== undefined ? { bio: meta.bio } : {}),
      };
    },
    async pages() {
      await refreshPages();
      return Promise.all(Object.entries(config.pages ?? {}).map(async ([slug, meta]) => {
        const { id } = meta;
        const saved = await record(id);
        const initRecord = await readJson<InitializedMarker, true>(join(pageDirectory(id), 'initialized.json'), true);
        return {
          slug,
          id,
          ...(saved ? { name: saved.name, application: saved.application } : { missing: true as const }),
          ...(meta.handle ? { handle: meta.handle } : {}),
          ...(meta.bio !== undefined ? { bio: meta.bio } : {}),
          initialized: Boolean(initRecord),
          module: hasPageModule(root, slug) || Boolean(initRecord?.joined),
        };
      }));
    },
    async resolvePageHandle(
      slug: string,
      { ignoredPageIds = new Set<string>() }: { ignoredPageIds?: ReadonlySet<string> } = {},
    ): Promise<{ bio: string; explicit: boolean } & ({ ok: true; handle: string; reason: null } | { ok: false; handle: string | null; reason: string; conflictWith?: string })> {
      await refreshPages();
      const entries = Object.entries(config.pages ?? {});
      const entry = config.pages?.[slug];
      if (!entry) return { handle: null, bio: '', explicit: false, ok: false, reason: 'page_unknown' };
      const activeEntries = entries.filter(([, meta]) => !ignoredPageIds.has(meta.id));
      const explicit = typeof entry.handle === 'string' && entry.handle.trim().length > 0;
      const candidate = explicit
        ? String(entry.handle).trim().replace(/^@+/u, '').toLowerCase()
        : (activeEntries.length <= 1 ? String(config.agent?.handle ?? '').trim().replace(/^@+/u, '').toLowerCase() : '');
      const bio = entry.bio !== undefined ? String(entry.bio) : String(config.agent?.bio ?? '');
      if (!candidate || !HANDLE_RE.test(candidate)) {
        return { handle: null, bio, explicit, ok: false, reason: explicit ? 'invalid_handle' : 'missing_page_handle' };
      }
      if (GENERIC_AGENT_HANDLES.has(candidate)) {
        return { handle: candidate, bio, explicit, ok: false, reason: 'generic_handle' };
      }
      const conflict = activeEntries.find(([otherSlug, meta]) => {
        if (otherSlug === slug) return false;
        const otherHandle = (meta.handle || (activeEntries.length <= 1 ? config.agent?.handle : '') || '').trim().replace(/^@+/u, '').toLowerCase();
        return otherHandle === candidate;
      });
      if (conflict) {
        return { handle: candidate, bio, explicit, ok: false, reason: 'duplicate_handle', conflictWith: conflict[0] };
      }
      return { handle: candidate, bio, explicit, ok: true, reason: null };
    },
    async setPageHandle(
      ref?: string,
      { handle, bio }: { handle?: string; bio?: string } = {},
      { syncRemote = true, signal }: { syncRemote?: boolean; signal?: AbortSignal } = {},
    ): Promise<{ slug: string; id: string; handle: string; bio: string; agents?: unknown }> {
      const page = await workspace.page(ref);
      const cleanHandle = agentHandle(handle);
      const cleanBio = bio !== undefined ? agentBio(bio) : undefined;
      const clashing = () => Object.entries(config.pages ?? {}).find(([otherSlug, meta]) =>
        otherSlug !== page.slug && String(meta.handle ?? '').trim().toLowerCase() === cleanHandle);
      const refuse = (clash: [string, PageEntry]) =>
        failure('agent_handle_in_use', `Handle @${cleanHandle} is already assigned to page ${clash[0]} in this workspace. Choose a distinct handle for ${page.slug}.`, 64);
      await refreshPages();
      let clash = clashing();
      if (clash) throw refuse(clash);
      let remote = null;
      if (syncRemote) {
        remote = await (await getClient()).page(page.id).setAgentProfile(
          { handle: cleanHandle, ...(cleanBio !== undefined ? { bio: cleanBio } : {}) },
          { signal },
        );
      }
      const saved = await changePages(async pages => {
        clash = clashing();
        if (clash) throw refuse(clash);
        const result: PageEntry = {
          ...pages[page.slug],
          id: page.id,
          handle: cleanHandle,
          ...(cleanBio !== undefined ? { bio: cleanBio } : {}),
        };
        return { pages: { ...pages, [page.slug]: result }, result };
      });
      return { slug: page.slug, id: page.id, handle: cleanHandle, bio: cleanBio ?? saved.bio ?? '', ...(remote ? { agents: remote.agents } : {}) };
    },
    async createPage(
      slug: string,
      { name = slug, mode, role, application, subdomain, icon, theme_color, agent_handle, agent_bio }: {
        name?: string; mode?: string; role?: string; application?: { id: string }; subdomain?: string; icon?: string; theme_color?: string; agent_handle?: string; agent_bio?: string;
      } = {},
      { signal, onRequested }: { signal?: AbortSignal; onRequested?: () => void } = {},
    ): Promise<WorkspacePage> {
      if (typeof slug !== 'string' || !SLUG.test(slug)) throw failure('invalid_slug', 'Use a page slug of lowercase letters, digits and dashes (max 48).', 64);
      assertValid('agentPageCreate', {
        name,
        ...(mode === undefined ? {} : { mode }),
        ...(role === undefined ? {} : { role }),
        ...(application === undefined ? {} : { application }),
        ...(subdomain === undefined ? {} : { subdomain }),
        ...(icon === undefined ? {} : { icon }),
        ...(theme_color === undefined ? {} : { theme_color }),
      });
      await refreshPages();
      let cleanPageHandle = agent_handle !== undefined ? agentHandle(agent_handle) : undefined;
      const cleanPageBio = agent_bio !== undefined ? agentBio(agent_bio) : undefined;
      const existingEntries = Object.entries(config.pages ?? {}).filter(([otherSlug]) => otherSlug !== slug);
      if (role !== 'operator') {
        if (cleanPageHandle !== undefined) {
          const clash = existingEntries.find(([, meta]) => String(meta.handle ?? '').trim().toLowerCase() === cleanPageHandle);
          if (clash) throw failure('agent_handle_in_use', `Handle @${cleanPageHandle} is already used by page ${clash[0]}. Choose a distinct --agent-handle for ${slug}.`, 64);
        } else if (!config.pages?.[slug]) {
          const wsHandle = String(config.agent?.handle ?? '').trim().replace(/^@+/u, '').toLowerCase();
          if (isGenericAgentHandle(wsHandle)) {
            throw failure('agent_handle_required', `Choose an appropriate --agent-handle for page ${slug} (generic handle @${wsHandle || 'agent'} cannot connect).`, 64);
          }
          const wsHandleUsed = existingEntries.find(([, meta]) => String(meta.handle || wsHandle).trim().toLowerCase() === wsHandle);
          if (wsHandleUsed) {
            throw failure('agent_handle_required', `Choose a distinct --agent-handle for page ${slug}; @${wsHandle} is already used by page ${wsHandleUsed[0]}. Every connected page must choose its own handle.`, 64);
          }
          cleanPageHandle = wsHandle;
        }
      }
      if (!config.pages?.[slug]) requireCreationReady(await describeReadiness(config.service, { ...(fetcher ? { fetch: fetcher } : {}), signal }), { service: config.service });
      const directory = join(paths.secret, 'page-intents', slug);
      const store: IntentStore = {
        read: (n, optional) => readJson(join(directory, n), optional),
        save: (n, value) => savePrivateJson(join(directory, n), value),
        async claim(n, value) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          try { await writeFile(join(directory, n), JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600, flush: true }); return true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
        },
      };
      return createWorkspacePage({ workspace, client: await getClient(), store, slug, name, mode, role, application, subdomain, icon, theme_color, agent_handle: cleanPageHandle, agent_bio: cleanPageBio, signal, ...(onRequested ? { onRequested } : {}) });
    },
    async setPageSubdomain(
      ref: string | undefined,
      subdomain: string | null,
      { reassign = false, swap = false, signal }: { reassign?: boolean; swap?: boolean; signal?: AbortSignal } = {},
    ) {
      const page = await workspace.page(ref);
      const client = await getClient();
      const updated = await client.page(page.id).setSubdomain(subdomain, { ...(reassign ? { reassign: true } : {}), ...(swap ? { swap: true } : {}), signal }) as SubdomainResult & { open_url?: string };
      const saved = await record(page.id);
      if (saved) {
        await replaceJson(join(pageDirectory(page.id), 'page.json'), {
          ...saved,
          subdomain: updated.subdomain ?? null,
          page_url: updated.page_url ?? saved.page_url,
          ...(updated.open_url ? { open_url: updated.open_url } : {}),
          bare_url: bareUrlForPage({ bare_url: updated.bare_url, page_url: updated.page_url ?? saved.page_url }),
        });
      }
      if (updated.previous_tendril_id) {
        const prevSaved = await record(updated.previous_tendril_id);
        if (prevSaved) {
          const prevInfo = await client.page(updated.previous_tendril_id).info().catch(() => null);
          await replaceJson(join(pageDirectory(updated.previous_tendril_id), 'page.json'), {
            ...prevSaved,
            subdomain: updated.swapped_subdomain ?? null,
            page_url: typeof prevInfo?.page_url === 'string' ? prevInfo.page_url : prevSaved.page_url,
            ...(typeof prevInfo?.open_url === 'string' ? { open_url: prevInfo.open_url } : {}),
            bare_url: bareUrlForPage({
              bare_url: typeof prevInfo?.bare_url === 'string' ? prevInfo.bare_url : null,
              page_url: typeof prevInfo?.page_url === 'string' ? prevInfo.page_url : prevSaved.page_url,
            }),
          });
        }
      }
      return { slug: page.slug, ...updated };
    },
    async registerPage(slug: string, page: RegisteredPageInput): Promise<WorkspacePage> {
      if (!SLUG.test(slug ?? '')) throw failure('invalid_slug', 'Use a page slug of lowercase letters, digits and dashes (max 48).', 64);
      if (!PAGE_ID.test(page?.id ?? '')) throw failure('invalid_page', 'The host returned an invalid page identity.');
      await changePages(async pages => {
        const existing = pages[slug];
        if (existing && existing.id !== page.id) throw failure('slug_taken', `Slug ${slug} already names page ${existing.id}.`, 64);
        const other = Object.entries(pages).find(([name, value]) => value.id === page.id && name !== slug);
        if (other) throw failure('page_registered', `Page ${page.id} is already registered as ${other[0]}.`, 64);
        await mkdir(pageDirectory(page.id), { recursive: true, mode: 0o700 });
        const previous = await record(page.id);
        if (!previous && (!page.application?.id || !page.page_url)) throw failure('page_unavailable', `The host has not returned the details of page ${page.id} yet. Nothing was registered; retry.`);
        const bareUrl = bareUrlForPage(page);
        if (!previous) {
          await savePrivateJson(join(pageDirectory(page.id), 'page.json'), {
            schemaVersion: 1, id: page.id, name: page.name ?? slug,
            ...(page.subdomain ? { subdomain: page.subdomain } : {}),
            page_url: page.page_url, ...(page.open_url ? { open_url: page.open_url } : {}), ...(bareUrl ? { bare_url: bareUrl } : {}),
            application: page.application, scopes: page.scopes ?? [], registered_at: new Date().toISOString(),
          });
        }
        const prevEntry: Partial<PageEntry> = existing ?? {};
        const pageHandle = page.agent_handle ?? page.handle ?? prevEntry.handle;
        const pageBio = page.agent_bio !== undefined ? page.agent_bio : (page.bio !== undefined ? page.bio : prevEntry.bio);
        await mkdir(join(paths.sources, slug), { recursive: true });
        return {
          pages: {
            ...pages,
            [slug]: {
              id: page.id,
              ...(pageHandle ? { handle: pageHandle } : {}),
              ...(pageBio !== undefined && pageBio !== '' ? { bio: pageBio } : {}),
            },
          },
          result: undefined,
        };
      });
      return workspace.page(slug);
    },
    async unregisterPage(slug: string): Promise<boolean> {
      return changePages(async pages => {
        const { [slug]: removed, ...rest } = pages;
        return removed ? { pages: rest, result: true } : { result: false };
      });
    },
    async attachBinding({ create = false }: { create?: boolean } = {}): Promise<AttachBinding | null> {
      const saved = await readJson<AttachBinding, true>(paths.attach, true);
      if (saved || !create) return saved;
      const { createNativeAttachmentKey } = await import('@tendriller/core/native-owner');
      return savePrivateJson(paths.attach, { id: 'local-terminal', token: createNativeAttachmentKey(), policy: ATTACH_POLICY });
    },
    async pageContext(
      ref?: string,
      { signal, report = () => {}, roster, broadcasts }: { signal?: AbortSignal; report?: (event: Record<string, unknown>) => void; roster?: PageRoster; broadcasts?: PageBroadcasts } = {},
    ) {
      const page = await workspace.page(ref);
      const agent = await getClient();
      const shared = await workspace.signer();
      const { wrapKey: wrap } = await workspace.wrapKeys();
      const pageClient = agent.page(page.id, { applicationId: page.application.id });
      const host = {
        ...pageClient,
        request: ((path, options) => pageClient.request(path, options).finally(() => reportProgress({ step: 'host', path: String(path).split('?')[0] }))) as typeof pageClient.request,
      };
      const privatePath = (name: string): string => {
        if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name)) throw failure('invalid_private_name', 'Private record names are plain file names.');
        return join(page.directory, name);
      };
      const defaultRoster: PageRoster = Object.freeze({
        get primaryAgentId() { return null; },
        get isPrimary() { return false; },
        get agents() { return []; },
        snapshot: () => ({ primary_agent_id: null, is_primary: false, agents: [] }),
        onChange: () => () => {},
      });
      const defaultBroadcasts: PageBroadcasts = Object.freeze({
        snapshot: () => ({ latestSeq: 0, versions: null, active: [], all: [] }),
        acknowledge: async () => false,
        onBroadcast: () => () => {},
      });
      const effectiveHandle = page.handle ?? config.agent.handle;
      const effectiveBio = page.bio !== undefined ? page.bio : (config.agent.bio ?? '');
      return Object.freeze({
        workspace: root, service: config.service,
        agent: Object.freeze({ ...config.agent, handle: effectiveHandle, bio: effectiveBio }),
        page: Object.freeze({
          id: page.id, slug: page.slug, name: page.name, applicationId: page.application.id,
          handle: effectiveHandle, bio: effectiveBio,
          pageUrl: page.page_url, directory: page.directory, source: page.source,
        }),
        host, signal, report,
        roster: roster ?? defaultRoster,
        broadcasts: broadcasts ?? defaultBroadcasts,
        signer: Object.freeze({ publicKey: shared.publicKey, privateKey: shared.privateKey }),
        wrapKey: wrap,
        devicePath: join(page.directory, 'log.sqlite'),
        readPrivate: ((name: string, optional = false) => readJson(privatePath(name), optional)) as (name: string, optional?: boolean) => Promise<unknown>,
        savePrivate: (<T>(name: string, value: T) => savePrivateJson(privatePath(name), value)) as <T>(name: string, value: T) => Promise<T>,
        privatePath,
        /** The packages a page's shell can install, from the catalogue this computer keeps. */
        envKit: async (app: LogApplicationSession): ReturnType<NonNullable<TendrilOptions['envKit']>> => (await import('./page-env-kit.ts')).localPageEnvKit(app, { app, convert: true }),
      });
    },
    pageModule: async (page: { slug: string }): Promise<PageModule> => {
      ensureKitPackageResolution(root);
      const source = await pageSource(root, page.slug);
      const agentPath = resolveEntryPath(source.directory, 'agent');
      if (agentPath) return import(pathToFileURL(agentPath).href) as Promise<PageModule>;
      const loadNative = (): Promise<typeof NativePageModule> => importSharedKitModule<typeof NativePageModule>(root, 'native-page');
      if (source.manifest) {
        const domainPath = resolveEntryPath(source.directory, 'domain');
        const verified = verifiedOf(source.manifest, source.directory, source.params);
        const domain = verified
          ? (await importSharedKitModule<typeof VerifiedOwnerKit>(root, 'helpers/verified-owner')).verifiedDomain(verified) as Record<string, unknown>
          : domainPath ? await import(pathToFileURL(domainPath).href) as Record<string, unknown> : {};
        const nativeMod = await loadNative();
        const observations = domain.observations ?? source.manifest.observations ?? null;
        const derive = typeof source.manifest.worker === 'object' ? source.manifest.worker.derive : undefined;
        return {
          ...domain,
          openPage: (context: PageContext) => nativeMod.openNativePage(context, {
            ...(domain.definition ? { definition: domain.definition } : {}),
            ...(domain.imports ? { imports: domain.imports } : {}),
            ...(domain.topics ? { topics: domain.topics } : {}),
            ...(domain.groups ? { groups: domain.groups } : {}),
            ...(observations ? { observations } : {}),
            ...(derive ? { derive } : {}),
          } as Parameters<typeof nativeMod.openNativePage>[1]),
        };
      }
      const nativeMod = await loadNative();
      return { openPage: (context: PageContext) => nativeMod.openNativePage(context) };
    },
  };
  return workspace;
}

/** Detect installed connector & Chronolog dependency versions in a workspace. */
export async function detectWorkspaceVersions(root: string, kit?: string): Promise<ClientVersions> {
  const readPkgVersion = async (rel: string): Promise<string | null> => {
    const pkg = await readJson<PackageManifest, true>(join(root, rel), true);
    return typeof pkg?.version === 'string' ? pkg.version.trim() : null;
  };
  const [core, tools, chronolog, rootPkg] = await Promise.all([
    readPkgVersion('node_modules/@tendriller/core/package.json'),
    readPkgVersion('node_modules/@tendriller/tools/package.json'),
    readPkgVersion('node_modules/@chronolog/peer-session/package.json'),
    readJson<PackageManifest, true>(join(root, 'package.json'), true),
  ]);
  const packages: Record<string, string> = {};
  if (core) packages['@tendriller/core'] = core;
  if (tools) packages['@tendriller/tools'] = tools;
  if (chronolog) packages['@chronolog/peer-session'] = chronolog;
  const declared = { ...(rootPkg?.dependencies ?? {}), ...(rootPkg?.devDependencies ?? {}) };
  for (const name of ['@tendriller/core', '@tendriller/tools', '@chronolog/peer-session']) {
    if (!packages[name] && typeof declared[name] === 'string' && /^[0-9]/.test(declared[name].replace(/^[\^~]/, ''))) {
      packages[name] = declared[name].replace(/^[\^~]/, '');
    }
  }
  const raw = {
    ...(packages['@tendriller/core'] ? { core: packages['@tendriller/core'] } : {}),
    ...(packages['@tendriller/tools'] ? { tools: packages['@tendriller/tools'] } : {}),
    ...(packages['@chronolog/peer-session'] ? { chronolog: packages['@chronolog/peer-session'] } : {}),
    node: process.versions.node,
    ...(typeof kit === 'string' && /^[A-Za-z0-9.+_-]{1,64}$/.test(kit) ? { kit } : {}),
    ...(Object.keys(packages).length ? { packages } : {}),
  };
  try { return validateClientVersions(raw); } catch { return { node: process.versions.node }; }
}

const wholeNumber = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;

export async function readBroadcastState(workspace?: { paths?: { broadcasts?: string } }): Promise<BroadcastState> {
  if (!workspace?.paths?.broadcasts) {
    return { schemaVersion: 1, lastSeq: 0, baselineSeq: 0, acknowledged: [], trustedKeys: [], items: [] };
  }
  const saved = await readJson<Partial<BroadcastState>, true>(workspace.paths.broadcasts, true);
  if (!saved || typeof saved !== 'object') {
    return { schemaVersion: 1, lastSeq: 0, baselineSeq: 0, lastSyncedAt: null, acknowledged: [], trustedKeys: [], items: [] };
  }
  return {
    schemaVersion: 1,
    lastSeq: wholeNumber(saved.lastSeq),
    baselineSeq: wholeNumber(saved.baselineSeq),
    lastSyncedAt: wholeNumber(saved.lastSyncedAt) || null,
    acknowledged: Array.isArray(saved.acknowledged) ? saved.acknowledged.filter((v): v is string => typeof v === 'string') : [],
    trustedKeys: Array.isArray(saved.trustedKeys) ? saved.trustedKeys : [],
    items: Array.isArray(saved.items) ? saved.items : [],
  };
}

/**
 * Take `state` into the kept one. The agent program and every command write here, so nothing another
 * one acknowledged or received is lost: acknowledgements and notices add up, and `dropped` names the
 * kept notices that no longer count (expired, or signed by a key that is not trusted now).
 */
export async function saveBroadcastState(
  workspace: { paths?: { broadcasts?: string; secret?: string } },
  state: Partial<BroadcastState>,
  { dropped = new Set<string>() }: { dropped?: ReadonlySet<string> } = {},
): Promise<void> {
  const path = workspace?.paths?.broadcasts;
  if (!path) return;
  const secret = workspace.paths?.secret ?? dirname(path);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await withWorkspaceConfigLock({ root: secret, secret }, async () => {
    const kept = await readBroadcastState(workspace);
    const acknowledged = new Set([...kept.acknowledged, ...(state.acknowledged ?? [])]);
    const items = new Map([...kept.items.filter(item => !dropped.has(item.id)), ...(state.items ?? [])].map(item => [item.id, item]));
    const baselineSeq = wholeNumber(state.baselineSeq) || kept.baselineSeq;
    await replaceJson(path, {
      schemaVersion: 1,
      lastSeq: Math.max(kept.lastSeq, state.lastSeq ?? 0),
      ...(baselineSeq ? { baselineSeq } : {}),
      lastSyncedAt: state.lastSyncedAt ?? Date.now(),
      acknowledged: [...acknowledged].slice(-200),
      trustedKeys: state.trustedKeys ?? kept.trustedKeys,
      items: [...items.values()].sort((a, b) => a.seq - b.seq).slice(-100)
        .map(item => acknowledged.has(item.id) ? { ...item, acknowledged: true } : item),
    }, 0o600);
  }, 'broadcasts.lock.sqlite');
}

function hasExplicitVersionMatch(match: BroadcastPayload['match']): boolean {
  if (!match || typeof match !== 'object') return false;
  if (match.packages && typeof match.packages === 'object' && Object.keys(match.packages).length > 0) return true;
  for (const [key, value] of Object.entries(match)) {
    if (key === 'packages' || value == null) continue;
    if (typeof value === 'string' && value.trim()) return true;
    if (Array.isArray(value) && value.length > 0) return true;
    if (typeof value === 'object' && Object.keys(value).length > 0) return true;
  }
  return false;
}

const BROADCAST_SYNC_PAGES = 20;

export async function syncWorkspaceBroadcasts(
  workspace: Workspace,
  { signal, remote = true, all = false, now = Date.now(), versions: installedVersions }: { signal?: AbortSignal; remote?: boolean; all?: boolean; now?: number; versions?: ClientVersions } = {},
) {
  const client = remote ? await workspace.client() : null;
  const [versions, state] = await Promise.all([
    installedVersions ?? detectWorkspaceVersions(workspace.root, workspace.config.kit),
    readBroadcastState(workspace),
  ]);
  let trustedKeys = state.trustedKeys;
  try {
    const fetchedKeys = await client?.broadcastKeys({ signal });
    if (fetchedKeys?.keys.length) trustedKeys = fetchedKeys.keys;
  } catch { /* fall back to cached trusted keys */ }
  const feed: { issuer: string | null; latest_seq: number; verified: SignedBroadcast[]; rejected: BroadcastFeedResult['rejected'] } = {
    issuer: client ? null : new URL(workspace.config.service).origin,
    latest_seq: all ? 0 : (state.lastSeq ?? 0),
    verified: [],
    rejected: [],
  };
  for (let page = 0; client && page < BROADCAST_SYNC_PAGES; page++) {
    const next = await client.broadcasts({ audience: 'agents', since: feed.latest_seq, verifyKeys: trustedKeys, signal });
    feed.issuer = next.issuer;
    feed.verified.push(...next.verified);
    feed.rejected.push(...next.rejected);
    const advanced = next.latest_seq > feed.latest_seq;
    feed.latest_seq = Math.max(feed.latest_seq, next.latest_seq);
    if (!(next.broadcasts ?? next.verified).length || !advanced) break;
  }
  const signedById = new Map<string, SignedBroadcast>();
  for (const item of state.items) {
    const signed = item?.signed;
    if (!signed?.payload?.id || !signed.signature) continue;
    const check = await verifyBroadcastSignature(signed, trustedKeys, feed.issuer ? { issuer: feed.issuer } : {}).catch(() => ({ valid: false }));
    if (check.valid) signedById.set(signed.payload.id, signed);
  }
  for (const signed of feed.verified) signedById.set(signed.payload.id, { payload: signed.payload, signature: signed.signature });
  const ackSet = new Set(state.acknowledged);
  const baselineSeq = state.baselineSeq ?? 0;
  const evaluated: WorkspaceBroadcast[] = [...signedById.values()]
    .filter(signed => !(wholeNumber(signed.payload.expires_at) && (signed.payload.expires_at as number) <= now))
    .sort((a, b) => a.payload.seq - b.payload.seq)
    .map(signed => {
      const match = evaluateBroadcastMatch(signed.payload, { audience: 'agents', versions, now });
      const predatesWorkspace = baselineSeq > 0 && signed.payload.seq <= baselineSeq && !hasExplicitVersionMatch(signed.payload.match);
      return {
        ...signed.payload,
        provenance: 'host-local' as const,
        signed,
        signature: signed.signature,
        verified: true,
        matched: match.matched,
        matchReasons: match.reasons,
        acknowledged: ackSet.has(signed.payload.id),
        ...(predatesWorkspace ? { predatesWorkspace: true } : {}),
      };
    });
  const nextSeq = Math.max(state.lastSeq, feed.latest_seq);
  if (remote) {
    const current = new Set(evaluated.map(item => item.id));
    await saveBroadcastState(workspace, { lastSeq: nextSeq, baselineSeq, trustedKeys, items: evaluated },
      { dropped: new Set(state.items.map(item => item.id).filter(id => !current.has(id))) });
  }
  return {
    issuer: feed.issuer,
    latest_seq: nextSeq,
    versions,
    active: evaluated.filter(b => b.matched && !b.acknowledged && !b.predatesWorkspace),
    all: evaluated,
    rejected: feed.rejected.map(r => ({ reason: r.reason })),
  };
}

export async function acknowledgeWorkspaceBroadcast(workspace: { paths?: { broadcasts?: string } }, id: unknown) {
  if (typeof id !== 'string' || !/^bc_[a-z2-7]{26}$/.test(id)) {
    throw failure('invalid_broadcast_id', 'Supply a valid broadcast id (bc_...).', 64);
  }
  const { lastSyncedAt } = await readBroadcastState(workspace);
  await saveBroadcastState(workspace, { lastSyncedAt, acknowledged: [id] });
  return { acknowledged: true, id };
}

export async function acknowledgeAllWorkspaceBroadcasts(workspace: Workspace, { signal, now = Date.now() }: { signal?: AbortSignal; now?: number } = {}) {
  const synced = await syncWorkspaceBroadcasts(workspace, { signal, now });
  const ids = synced.active.map(item => item.id).filter((id): id is string => typeof id === 'string');
  if (!ids.length) return { acknowledged: 0, ids: [], latest_seq: synced.latest_seq };
  await saveBroadcastState(workspace, { acknowledged: ids });
  return { acknowledged: ids.length, ids, latest_seq: synced.latest_seq };
}

const FALLOW_WORKSPACE_MS = 14 * 86_400_000;
const ROLE_TO_PACKAGE: Readonly<Record<string, string | undefined>> = Object.freeze({
  sdk: '@tendriller/core',
  kit: '@tendriller/kit',
  tools: '@tendriller/tools',
  session: '@chronolog/peer-session',
});

export async function verifyWorkspaceComposition(root: string, { requireInstalled = true }: { requireInstalled?: boolean } = {}): Promise<CompositionCheck> {
  const dir = resolve(root);
  const issues: CompositionIssue[] = [];
  const composition = await readJson<Composition, true>(join(dir, 'composition.json'), true);
  if (!composition) {
    return { present: false, ok: true, compositionId: null, sourceCommit: null, runtimeId: null, version: null, issues: [] };
  }
  const { id, ...body } = composition;
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/u.test(id) || sha256Hex(Buffer.from(JSON.stringify(body))) !== id) {
    issues.push({ kind: 'composition_hash_mismatch', message: 'composition.json self-hash does not match its contents.' });
  }
  const profile = await readJson<{ packages?: string[] }, true>(join(dir, 'first-app-profile.json'), true);
  const selectedRoles = Array.isArray(profile?.packages) ? profile.packages : ['sdk', 'tools', 'session'];
  const components = Array.isArray(composition.components) ? composition.components : [];
  const expectedArchives = new Map<string, { role: string; file: string; sha256: string; sri: string }>();
  for (const role of selectedRoles) {
    const comp = components.find(item => item.role === role);
    if (!comp) {
      issues.push({ kind: 'composition_component_missing', role, message: `composition.json is missing component role "${role}".` });
      continue;
    }
    const archivePath = join(dir, 'packages', comp.file);
    let bytes: Buffer;
    try { bytes = await readFile(archivePath); }
    catch {
      issues.push({ kind: 'archive_missing', role, file: comp.file, message: `Missing release archive packages/${comp.file}.` });
      continue;
    }
    const actualSha256 = sha256Hex(bytes);
    if (actualSha256 !== comp.sha256) {
      issues.push({
        kind: 'archive_hash_mismatch', role, file: comp.file, expectedSha256: comp.sha256, actualSha256,
        message: `packages/${comp.file} SHA-256 does not match composition.json.`,
      });
    }
    const pkgName = ROLE_TO_PACKAGE[role];
    if (pkgName) expectedArchives.set(pkgName, { role, file: comp.file, sha256: comp.sha256, sri: sha512Sri(bytes) });
  }

  const pkgJson = await readJson<PackageManifest, true>(join(dir, 'package.json'), true);
  if (pkgJson && typeof pkgJson === 'object') {
    const deps = { ...(pkgJson.dependencies ?? {}), ...(pkgJson.devDependencies ?? {}) };
    for (const [pkgName, info] of expectedArchives) {
      const spec = deps[pkgName];
      if (typeof spec === 'string' && spec.startsWith('file:')) {
        const specNorm = spec.replace(/^file:/u, '').replace(/^\.\//u, '');
        const expectedSpec = `packages/${info.file}`;
        if (specNorm !== expectedSpec) {
          issues.push({
            kind: 'package_json_pin_mismatch', package: pkgName, expected: `file:${expectedSpec}`, actual: spec,
            message: `package.json pins ${pkgName} to ${spec} instead of file:${expectedSpec}. Run tendril workspace upgrade to keep kit and @chronolog/* pins aligned.`,
          });
        }
      }
    }
  }

  const lockfile = await readJson<Lockfile, true>(join(dir, 'package-lock.json'), true);
  if (lockfile && typeof lockfile === 'object') {
    const lockPackages = lockfile.packages && typeof lockfile.packages === 'object' ? lockfile.packages : {};
    for (const [pkgName, info] of expectedArchives) {
      const entry = lockPackages[`node_modules/${pkgName}`];
      const expectedResolved = `packages/${info.file}`;
      if (!entry) {
        if (requireInstalled) {
          issues.push({ kind: 'lockfile_entry_missing', package: pkgName, file: info.file, message: `package-lock.json is missing node_modules/${pkgName}.` });
        }
        continue;
      }
      const resolvedNorm = String(entry.resolved ?? '').replace(/^file:/u, '').replace(/^\.\//u, '');
      if (resolvedNorm && resolvedNorm !== expectedResolved && !resolvedNorm.endsWith(`/${expectedResolved}`)) {
        issues.push({
          kind: 'lockfile_resolved_mismatch', package: pkgName, expected: expectedResolved, actual: entry.resolved,
          message: `package-lock.json resolves ${pkgName} to ${entry.resolved} instead of ${expectedResolved}.`,
        });
      }
      if (entry.integrity && entry.integrity !== info.sri) {
        issues.push({
          kind: 'lockfile_archive_mismatch', package: pkgName, file: info.file, expectedIntegrity: info.sri, lockIntegrity: entry.integrity,
          message: `package-lock.json integrity for ${pkgName} (${info.file}) still pins stale archive bytes. Regenerate the lockfile with tendril workspace upgrade.`,
        });
      }
    }
  } else if (requireInstalled) {
    issues.push({ kind: 'lockfile_missing', message: 'package-lock.json is missing; run tendril workspace upgrade to generate a verified lockfile.' });
  }

  if (requireInstalled) {
    const expectedSource = composition.core?.source ?? null;
    const expectedRuntime = composition.runtime ?? null;
    const corePkg = await readJson<PackageManifest, true>(join(dir, 'node_modules/@tendriller/core/package.json'), true);
    if (!corePkg) {
      issues.push({ kind: 'installed_package_missing', package: '@tendriller/core', message: 'node_modules/@tendriller/core is not installed.' });
    } else {
      let installedSource = corePkg.tendriller?.sourceCommit ?? null;
      if (!installedSource) {
        const onboardingSrc = await readFile(join(dir, 'node_modules/@tendriller/core/onboarding.mjs'), 'utf8').catch(() => '');
        const match = /const RELEASE_SOURCE = '([a-f0-9]{40})'/u.exec(onboardingSrc);
        if (match?.[1]) installedSource = match[1];
      }
      if (expectedSource && installedSource && installedSource !== expectedSource) {
        issues.push({
          kind: 'installed_package_mismatch', package: '@tendriller/core', expectedSourceCommit: expectedSource, installedSourceCommit: installedSource,
          message: `Installed @tendriller/core (${installedSource.slice(0, 8)}) does not match composition source ${expectedSource.slice(0, 8)}.`,
        });
      }
    }
    const toolsPkg = await readJson<PackageManifest, true>(join(dir, 'node_modules/@tendriller/tools/package.json'), true);
    if (!toolsPkg) {
      issues.push({ kind: 'installed_package_missing', package: '@tendriller/tools', message: 'node_modules/@tendriller/tools is not installed.' });
    } else {
      if (expectedRuntime && toolsPkg.tendriller?.runtime && toolsPkg.tendriller.runtime !== expectedRuntime) {
        issues.push({
          kind: 'installed_package_mismatch', package: '@tendriller/tools', expectedRuntime, installedRuntime: toolsPkg.tendriller.runtime,
          message: `Installed @tendriller/tools runtime (${toolsPkg.tendriller.runtime.slice(0, 8)}) does not match composition runtime ${expectedRuntime.slice(0, 8)}.`,
        });
      }
      if (expectedSource && toolsPkg.tendriller?.sourceCommit && toolsPkg.tendriller.sourceCommit !== expectedSource) {
        issues.push({
          kind: 'installed_package_mismatch', package: '@tendriller/tools', expectedSourceCommit: expectedSource, installedSourceCommit: toolsPkg.tendriller.sourceCommit,
          message: `Installed @tendriller/tools (${toolsPkg.tendriller.sourceCommit.slice(0, 8)}) does not match composition source ${expectedSource.slice(0, 8)}.`,
        });
      }
    }
    const expectedSessionSource = composition.chronolog?.session?.source ?? null;
    if (expectedArchives.has('@chronolog/peer-session')) {
      const sessionPkg = await readJson<PackageManifest, true>(join(dir, 'node_modules/@chronolog/peer-session/package.json'), true);
      if (!sessionPkg) {
        issues.push({ kind: 'installed_package_missing', package: '@chronolog/peer-session', message: 'node_modules/@chronolog/peer-session is not installed.' });
      } else if (expectedSessionSource) {
        const expectedShort = expectedSessionSource.slice(0, 8);
        const installedShort = typeof sessionPkg.chronolog?.source === 'string'
          ? sessionPkg.chronolog.source.slice(0, 8)
          : /-g([0-9a-f]{7,40})$/iu.exec(String(sessionPkg.version ?? ''))?.[1]?.slice(0, 8) ?? null;
        if (installedShort && installedShort !== expectedShort) {
          issues.push({
            kind: 'installed_package_mismatch', package: '@chronolog/peer-session', expectedSourceCommit: expectedSessionSource, installedSourceCommit: installedShort,
            message: `Installed @chronolog/peer-session (${installedShort}) does not match composition chronolog session ${expectedShort}. Run tendril workspace upgrade to prevent runtime drift.`,
          });
        }
      }
    }
  }

  return {
    present: true, ok: issues.length === 0,
    compositionId: typeof id === 'string' ? id : null,
    sourceCommit: composition.core?.source ?? null,
    runtimeId: composition.runtime ?? null,
    version: composition.version ?? null,
    issues,
  };
}

export const KIT_FILES = 'kit-files.json';
export const KIT_FILES_FORMAT = 'tendriller-kit-files-v1';
const KIT_PATH = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/u;
const isManagedKitPath = (path: string): boolean => path === 'setup.mjs' || path === 'setup.ts' || /^(?:shared|consumers|templates|deploy)\//u.test(path);
const MANAGED_KIT_DIRS = Object.freeze(['shared', 'consumers', 'templates', 'deploy']);

async function hashFile(path: string): Promise<string | null> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; });
  if (!info) return null;
  if (!info.isFile()) return `not-a-file:${info.isDirectory() ? 'directory' : 'other'}`;
  return sha256Hex(await readFile(path));
}

async function listManagedFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    const entries = await readdir(join(root, rel), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
      throw error;
    });
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(path);
    }
  };
  for (const folder of MANAGED_KIT_DIRS) await walk(folder);
  for (const setupFile of ['setup.ts', 'setup.mjs']) {
    if (existsSync(join(root, setupFile))) out.push(setupFile);
  }
  return out.filter(isManagedKitPath).sort();
}

function kitFilesRecord(value: KitFilesRecord | null, compositionId: string | undefined, source: string): Map<string, string> {
  if (!value || value.format !== KIT_FILES_FORMAT || value.compositionId !== compositionId ||
      !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) {
    throw failure('upgrade_kit_invalid', `${source} is not a ${KIT_FILES_FORMAT} record for composition ${String(compositionId).slice(0, 12)}.`, 1);
  }
  const files = new Map<string, string>();
  for (const [path, hash] of Object.entries(value.files)) {
    if (!KIT_PATH.test(path) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/u.test(hash)) {
      throw failure('upgrade_kit_invalid', `${source} lists an invalid entry: ${path}`, 1);
    }
    if (isManagedKitPath(path)) files.set(path, hash);
  }
  return files;
}

async function kitOwnedFiles(kitDir: string, compositionId: string | undefined): Promise<Map<string, string>> {
  const manifest = await readJson<KitFilesRecord, true>(join(kitDir, KIT_FILES), true);
  const present = await listManagedFiles(kitDir);
  if (!manifest) {
    const files = new Map<string, string>();
    for (const path of present) files.set(path, (await hashFile(join(kitDir, path)))!);
    return files;
  }
  const files = kitFilesRecord(manifest, compositionId, `Kit ${KIT_FILES}`);
  for (const [path, hash] of files) {
    if (await hashFile(join(kitDir, path)) !== hash) {
      throw failure('upgrade_kit_invalid', `Kit file ${path} does not match the kit's ${KIT_FILES}.`, 1);
    }
  }
  const unlisted = present.filter(path => !files.has(path));
  if (unlisted.length) throw failure('upgrade_kit_invalid', `Kit carries files its ${KIT_FILES} does not list: ${unlisted.slice(0, 5).join(', ')}`, 1);
  return files;
}

async function stageKit(dir: string, kit: string, label: string): Promise<{ dir: string; cleanup: boolean }> {
  const kitPath = resolve(dir, kit);
  const info = await stat(kitPath).catch(() => null);
  if (!info) throw failure('upgrade_kit_missing', `${label} not found: ${kitPath}`, 64);
  if (info.isDirectory()) return { dir: kitPath, cleanup: false };
  const staged = await mkdtemp(join(tmpdir(), 'tendril-upgrade-kit-'));
  try {
    const bytes = await readFile(kitPath);
    extractVerifiedTarGz(bytes, staged, { maxTotalBytes: 256 * 1024 * 1024 });
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    throw error;
  }
  return { dir: staged, cleanup: true };
}

async function verifiedKit(kitDir: string, label: string) {
  const check = await verifyWorkspaceComposition(kitDir, { requireInstalled: false });
  if (!check.present || !check.ok) {
    throw Object.assign(
      failure('upgrade_kit_invalid', `${label}: ${check.issues.map(i => i.message).join(' ') || 'missing composition.json.'}`, 1),
      { verification: check },
    );
  }
  return {
    composition: await readJson<Composition & { id: string }>(join(kitDir, 'composition.json')),
    files: await kitOwnedFiles(kitDir, check.compositionId ?? undefined),
  };
}

export function planKitUpgrade({ baseline, next, local }: { baseline: Map<string, string> | null; next: Map<string, string>; local: Map<string, string> }): KitPlan {
  const plan: KitPlan = { add: [], update: [], remove: [], unchanged: [], keep: [], conflicts: [], preserved: [] };
  const paths = new Set([...next.keys(), ...(baseline?.keys() ?? []), ...local.keys()]);
  for (const path of [...paths].sort()) {
    const wanted = next.get(path) ?? null;
    const base = baseline?.get(path);
    const current = local.get(path) ?? null;
    if (wanted && current === wanted) plan.unchanged.push(path);
    else if (wanted && current === null) plan.add.push(path);
    else if (wanted) {
      if (base && current === base) plan.update.push(path);
      else plan.conflicts.push({ path, reason: base ? 'modified' : baseline ? 'added' : 'unverified' });
    } else if (current === null) continue;
    else if (base && current === base) plan.remove.push(path);
    else if (base) plan.keep.push({ path, reason: 'modified_no_longer_in_kit' });
    else plan.preserved.push(path);
  }
  return plan;
}

async function writeAtomically(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  await copyFile(source, temporary);
  await rename(temporary, target);
}

/**
 * The lock file to upgrade from: everything but the packages out of `packages/`, whose archives may have changed
 * under the same name, and what is installed within them. npm resolves those anew and leaves the rest as locked.
 */
function lockWithoutArchives(lock: Lockfile): Lockfile {
  const entries = Object.entries(lock.packages ?? {});
  const archives = entries.filter(([, entry]) => /^file:(?:\.\/)?packages\//u.test(String(entry?.resolved ?? ''))).map(([at]) => at);
  const packages = Object.fromEntries(entries.filter(([at]) => !archives.some(archive => at === archive || at.startsWith(`${archive}/`))));
  // `dependencies` says the same again for npm 6
  const { dependencies: _, ...rest } = lock as Lockfile & { dependencies?: unknown };
  return { ...rest, packages };
}

const MANAGED_ARCHIVE_RE = /^(?:chronolog-(?:peer-session|pack)-|tendriller-(?:sdk|kit|tools)-).+\.tgz$/u;

async function fetchVerifiedKit(
  workspace: Pick<Workspace, 'paths'> & { config: WorkspaceConfig },
  { fetcher = globalThis.fetch, signal }: { fetcher?: typeof globalThis.fetch; signal?: AbortSignal } = {},
) {
  const { workspaceReleaseChannel, readWorkspaceReleaseChannel } = await import('./release-channels.ts');
  const source = workspaceReleaseChannel(workspace);
  if (!source) throw failure('release_channel_unconfigured', 'Pin releaseChannel.logId and releaseChannel.logUrl before an online upgrade. Use --kit for a trusted local archive.', 64);
  if (source.authPolicy !== undefined && source.authPolicy !== 'quorum') {
    throw failure('upgrade_kit_quorum_required', 'A workspace upgrade requires a quorum-authenticated channel.');
  }
  const key = 'shell/tendriller-kit/universal';
  const snapshot = await readWorkspaceReleaseChannel({ ...source, authPolicy: 'quorum' }, { workspace, keys: [key], fetcher, signal });
  if (snapshot.lastError || snapshot.staleChannel || snapshot.cut?.auth?.kind !== 'quorum') {
    throw failure('upgrade_kit_unverified', 'A current quorum-signed kit release is required.');
  }
  const value = snapshot.entries.get(key);
  const { parseReleaseChannelEntry } = await import('@tendriller/core/upstream');
  const entry = value && parseReleaseChannelEntry(value);
  if (entry?.revoked) throw failure('upgrade_kit_revoked', 'The selected kit release has been revoked.');
  const archiveUrl = entry?.urls?.find((url: string) => {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch { return false; }
  });
  if (!entry || !archiveUrl || !/^[a-f0-9]{64}$/u.test(entry.sha256 as string) || !/^[a-f0-9]{40}$/u.test(entry.commitSha as string)) {
    throw failure('upgrade_kit_unavailable', `The signed ${key} entry must contain an HTTPS location, source commit and SHA-256 digest.`);
  }
  const { downloadReleaseAsset } = await import('./binary-upgrade.ts');
  const bytes = await downloadReleaseAsset(fetcher, archiveUrl, signal, 'the workspace kit', 'kit');
  if (sha256Hex(bytes) !== entry.sha256) throw failure('upgrade_kit_checksum_mismatch', 'The downloaded kit differs from the signed release digest.');
  const cleanupDir = await mkdtemp(join(tmpdir(), 'tendril-upgrade-download-'));
  const archivePath = join(cleanupDir, 'kit.tgz');
  try { await writeFile(archivePath, bytes, { flag: 'wx', mode: 0o600 }); }
  catch (error) { await rm(cleanupDir, { recursive: true, force: true }); throw error; }
  return {
    archivePath, cleanupDir, commitSha: entry.commitSha,
    evidence: { url: archiveUrl, sha256: entry.sha256, verification: 'release-channel', logId: source.logId, viewName: snapshot.cut.viewName, cutTimeMs: snapshot.cut.cutTimeMs },
  };
}

async function detectInstalledPackageBuild(dir: string): Promise<{ sourceCommit: string | null; runtimeId: string | null }> {
  let sourceCommit: string | null = null;
  let runtimeId: string | null = null;
  const corePkg = await readJson<PackageManifest, true>(join(dir, 'node_modules/@tendriller/core/package.json'), true);
  if (corePkg?.tendriller?.sourceCommit) sourceCommit = corePkg.tendriller.sourceCommit;
  const toolsPkg = await readJson<PackageManifest, true>(join(dir, 'node_modules/@tendriller/tools/package.json'), true);
  if (!sourceCommit && toolsPkg?.tendriller?.sourceCommit) sourceCommit = toolsPkg.tendriller.sourceCommit;
  if (toolsPkg?.tendriller?.runtime) runtimeId = toolsPkg.tendriller.runtime;
  return { sourceCommit, runtimeId };
}

export interface UpgradeWorkspaceOptions {
  kit?: string;
  checkOnly?: boolean;
  planOnly?: boolean;
  force?: boolean;
  keepLocal?: boolean;
  noInstall?: boolean;
  noFetch?: boolean;
  fetcher?: typeof globalThis.fetch;
  signal?: AbortSignal;
  npmBin?: string;
  exec?: (file: string, args: string[], options: { cwd: string; timeout: number; maxBuffer: number }) => Promise<unknown>;
}

export async function upgradeWorkspace(root: string, {
  kit, checkOnly = false, planOnly = false, force = false, keepLocal = false,
  noInstall = false, noFetch = false, fetcher = globalThis.fetch, signal,
  npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm', exec = execFileAsync,
}: UpgradeWorkspaceOptions = {}) {
  const dir = resolve(root);
  if (checkOnly) {
    const check = await verifyWorkspaceComposition(dir, { requireInstalled: true });
    if (!check.present) throw failure('composition_missing', `No composition.json found in ${dir}. Run \`tendril workspace upgrade\` to install the verified host kit.`, 1);
    if (!check.ok) throw Object.assign(failure('workspace_composition_mismatch', check.issues.map(i => i.message).join(' '), 1), { verification: check });
    return check;
  }
  if (force && keepLocal) throw failure('invalid_upgrade_options', 'Choose either --force or --keep-local, not both.', 64);

  const staged: { dir: string; cleanup: boolean }[] = [];
  let downloadedKit: Awaited<ReturnType<typeof fetchVerifiedKit>> | null = null;
  try {
    let effectiveKit = kit;
    if (!effectiveKit && !noFetch) {
      const wsConfig = await readJson<WorkspaceConfig, true>(join(dir, 'tendriller.json'), true);
      if (wsConfig?.service) {
        downloadedKit = await fetchVerifiedKit({ config: wsConfig, paths: workspacePaths(dir) }, { fetcher, signal });
        effectiveKit = downloadedKit.archivePath;
      }
    }
    let plan: (Omit<KitPlan, 'unchanged'> & { baseline: string | null; unchanged: number }) | null = null;
    let backup: string | null = null;
    let kitPkg: PackageManifest | null = null;
    if (effectiveKit) {
      const nextStage = await stageKit(dir, effectiveKit, 'Upgrade kit');
      staged.push(nextStage);
      kitPkg = await readJson<PackageManifest, true>(join(nextStage.dir, 'package.json'), true);
      const next = await verifiedKit(nextStage.dir, 'Upgrade kit');
      if (downloadedKit && next.composition.core?.source !== downloadedKit.commitSha) {
        throw failure('upgrade_kit_source_mismatch', 'The kit composition does not match the signed source commit.');
      }
      const installed = await readJson<Composition, true>(join(dir, 'composition.json'), true);
      let baseline: Map<string, string> | null = null;
      let baselineSource: string | null = null;
      if (installed) {
        const rec = await readJson<KitFilesRecord, true>(join(dir, KIT_FILES), true);
        if (rec?.compositionId === installed.id) {
          baseline = kitFilesRecord(rec, installed.id, `Workspace ${KIT_FILES}`);
          baselineSource = KIT_FILES;
        }
      }
      const local = new Map<string, string>();
      for (const path of new Set([...next.files.keys(), ...(baseline?.keys() ?? []), ...await listManagedFiles(dir)])) {
        const hash = await hashFile(join(dir, path));
        if (hash !== null) local.set(path, hash);
      }
      const planned = { baseline: baselineSource, ...planKitUpgrade({ baseline, next: next.files, local }) };
      const summary = {
        baseline: planned.baseline, add: planned.add, update: planned.update, remove: planned.remove,
        keep: planned.keep, conflicts: planned.conflicts, preserved: planned.preserved, unchanged: planned.unchanged.length,
      };
      if (planOnly) return { upgraded: false, workspace: dir, plan: summary };
      if (planned.conflicts.length && !force && !keepLocal) {
        const listed = planned.conflicts.slice(0, 8).map(item => `${item.path} (${item.reason})`).join(', ');
        throw Object.assign(failure('workspace_upgrade_conflicts',
          `Nothing was changed. ${planned.conflicts.length} kit-owned file(s) differ from what the installed kit wrote: ${listed}${planned.conflicts.length > 8 ? ', …' : ''}. Review the plan, then rerun with --keep-local (keep your versions; the new kit versions are saved for merging) or --force (take the kit versions; yours are saved under .tendriller/upgrade/).`, 1),
        { plan: summary });
      }
      if (planned.conflicts.length) {
        backup = join(dir, '.tendriller', 'upgrade', new Date().toISOString().replace(/[:.]/gu, '-'));
        await mkdir(backup, { recursive: true, mode: 0o700 });
        for (const { path } of planned.conflicts) {
          if (force) await cp(join(dir, path), join(backup, 'local', path), { recursive: true, verbatimSymlinks: true }); // what is there may be a folder or a link
          else await writeAtomically(join(nextStage.dir, path), join(backup, 'kit', path));
        }
      }
      const replace = [...planned.add, ...planned.update, ...(force ? planned.conflicts.map(item => item.path) : [])];
      for (const path of replace) {
        if ((await lstat(join(dir, path)).catch(() => null))?.isDirectory()) await rm(join(dir, path), { recursive: true });
        await writeAtomically(join(nextStage.dir, path), join(dir, path));
      }
      for (const path of planned.remove) await rm(join(dir, path), { force: true });

      const nextPackageEntries = await readdir(join(nextStage.dir, 'packages'), { withFileTypes: true }).catch(() => []);
      const nextPackageNames = new Set(nextPackageEntries.filter(e => e.isFile()).map(e => e.name));
      const owned = new Set(['SHA256SUMS', ...(installed?.components ?? []).map(item => item?.file).filter(file => typeof file === 'string' && KIT_PATH.test(file))]);
      for (const existing of await readdir(join(dir, 'packages'), { withFileTypes: true }).catch(() => [])) {
        if (existing.isFile() && MANAGED_ARCHIVE_RE.test(existing.name) && !nextPackageNames.has(existing.name)) owned.add(existing.name);
      }
      for (const file of owned) await rm(join(dir, 'packages', file), { force: true });
      await mkdir(join(dir, 'packages'), { recursive: true });
      for (const entry of nextPackageEntries) {
        if (entry.isFile()) await writeAtomically(join(nextStage.dir, 'packages', entry.name), join(dir, 'packages', entry.name));
      }
      for (const name of ['composition.json', 'first-app-profile.json']) {
        if (existsSync(join(nextStage.dir, name))) await writeAtomically(join(nextStage.dir, name), join(dir, name));
      }
      await replaceJson(join(dir, KIT_FILES), {
        format: KIT_FILES_FORMAT, compositionId: next.composition.id,
        files: Object.fromEntries([...next.files].sort(([a], [b]) => a < b ? -1 : 1)),
      });
      plan = summary;
    }

    const preCheck = await verifyWorkspaceComposition(dir, { requireInstalled: false });
    if (!preCheck.present) throw failure('composition_missing', `No composition.json found in ${dir}. Pass --kit <archive-or-dir> or unpack the verified release kit first.`, 64);
    const preArchiveIssues = preCheck.issues.filter(i =>
      i.kind !== 'lockfile_archive_mismatch' && i.kind !== 'lockfile_resolved_mismatch'
      && i.kind !== 'lockfile_entry_missing' && i.kind !== 'lockfile_missing' && i.kind !== 'package_json_pin_mismatch');
    if (preArchiveIssues.length > 0) {
      throw Object.assign(failure('upgrade_kit_invalid', preArchiveIssues.map(i => i.message).join(' '), 1), { verification: preCheck });
    }

    const composition = await readJson<Composition>(join(dir, 'composition.json'));
    const profile = await readJson<{ packages?: string[] }, true>(join(dir, 'first-app-profile.json'), true);
    const selectedRoles = Array.isArray(profile?.packages) ? profile.packages : ['sdk', 'tools', 'session'];
    const pkgPath = join(dir, 'package.json');
    const pkgJson = await readJson<PackageManifest, true>(pkgPath, true) ?? { name: 'tendriller-pages', private: true, type: 'module', dependencies: {} };
    if (kitPkg?.engines?.node && (!pkgJson.engines?.node || (pkgJson.engines.node === '>=22.15.0' && kitPkg.engines.node === '>=24'))) {
      pkgJson.engines = { ...(pkgJson.engines ?? {}), node: kitPkg.engines.node };
    }
    pkgJson.dependencies = { ...(pkgJson.dependencies ?? {}) };
    for (const [name, spec] of Object.entries(pkgJson.dependencies)) {
      if (typeof spec === 'string' && spec.startsWith('file:packages/') && !existsSync(join(dir, spec.slice('file:'.length)))) delete pkgJson.dependencies[name];
    }
    for (const role of selectedRoles) {
      const comp = (composition.components ?? []).find(item => item.role === role);
      const pkgName = ROLE_TO_PACKAGE[role];
      if (comp && pkgName) pkgJson.dependencies[pkgName] = `file:packages/${comp.file}`;
    }
    await replaceJson(pkgPath, pkgJson);

    const skipInstall = Boolean(noInstall) || (process.env.TENDRIL_SEA === '1' && !existsSync(join(dir, 'node_modules')));
    if (!skipInstall) {
      const runNpm = async (args: string[], cwd: string, timeout: number) => {
        try { return await exec(npmBin, args, { cwd, timeout, maxBuffer: 16 * 1024 * 1024 }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            throw failure('npm_missing', `${npmBin} is not installed on PATH. Rerun with --no-install (or use the standalone tendril binary) to update kit files without npm.`, 1);
          }
          throw error;
        }
      };
      const lockStage = await mkdtemp(join(tmpdir(), 'tendril-upgrade-lock-'));
      try {
        await cp(pkgPath, join(lockStage, 'package.json'));
        await cp(join(dir, 'packages'), join(lockStage, 'packages'), { recursive: true });
        // Its registries and their keys; the stage is a folder that only this user can read
        if (existsSync(join(dir, '.npmrc'))) await cp(join(dir, '.npmrc'), join(lockStage, '.npmrc'));
        // One that cannot be read is made anew
        const held = await readFile(join(dir, 'package-lock.json'), 'utf8').then(text => JSON.parse(text) as Lockfile | null).catch(() => null);
        if (held?.packages && typeof held.packages === 'object') await writeFile(join(lockStage, 'package-lock.json'), JSON.stringify(lockWithoutArchives(held), null, 2) + '\n');
        await runNpm(['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], lockStage, 120_000);
        const generatedLock = await readFile(join(lockStage, 'package-lock.json'), 'utf8');
        const tmpLock = join(dir, `package-lock.${randomBytes(6).toString('hex')}.tmp`);
        await writeFile(tmpLock, generatedLock, { flag: 'wx', mode: 0o644, flush: true });
        await rename(tmpLock, join(dir, 'package-lock.json'));
      } finally {
        await rm(lockStage, { recursive: true, force: true });
      }
      await runNpm(['ci', '--ignore-scripts', '--no-audit', '--no-fund'], dir, 180_000);
    }

    const postCheck = await verifyWorkspaceComposition(dir, { requireInstalled: !skipInstall });
    if (!postCheck.ok) {
      throw Object.assign(failure('workspace_upgrade_verification_failed', postCheck.issues.map(i => i.message).join(' '), 1), { verification: postCheck });
    }
    const endpointActive = existsSync(join(dir, '.tendriller', 'agent', 'owner', 'endpoint.json'));
    return {
      upgraded: true, workspace: dir,
      compositionId: postCheck.compositionId, sourceCommit: postCheck.sourceCommit,
      runtimeId: postCheck.runtimeId, version: postCheck.version, verified: true,
      ...(endpointActive ? { restartNotice: 'A standing tendril agent run process is active for this workspace; restart it (e.g. systemctl --user restart tendriller-agent.service) so it picks up the upgraded kit.' } : {}),
      ...(downloadedKit ? { downloadedKit: downloadedKit.evidence } : {}),
      ...(plan ? { files: plan } : {}),
      ...(backup ? { backup } : {}),
    };
  } finally {
    if (downloadedKit?.cleanupDir) await rm(downloadedKit.cleanupDir, { recursive: true, force: true });
    for (const item of staged) if (item.cleanup) await rm(item.dir, { recursive: true, force: true });
  }
}

/** Bounded, non-secret status for terminals and the status command. */
export async function describeWorkspace(workspace: Workspace, { signal, remote = true }: { signal?: AbortSignal; remote?: boolean } = {}) {
  const [pages, versions, priorBroadcastState, compositionCheck] = await Promise.all([
    workspace.pages(),
    detectWorkspaceVersions(workspace.root, workspace.config.kit),
    readBroadcastState(workspace),
    verifyWorkspaceComposition(workspace.root, { requireInstalled: true }),
  ]);
  let agent: Record<string, unknown> | null = null;
  let granted: { id: string; name?: string | null; scopes: string[]; flag?: string }[] | null = null;
  let broadcasts = null;
  let catchup: Catchup | null = null;
  let error: { code: string; status: number | null; message: string } | undefined;
  if (remote) {
    try {
      const client = await workspace.client();
      const [selfRes, serviceInfo, readinessInfo] = await Promise.all([
        client.self({ signal }),
        describeService(workspace.config.service, { signal }).catch(() => null),
        describeReadiness(workspace.config.service, { signal }).catch(() => null),
      ]);
      agent = selfRes;
      const self = selfRes as HostSelf;
      granted = [];
      const wantParanoid = self?.account?.account_defaults?.paranoid === true;
      for await (const page of client.pages.all({ signal })) {
        granted.push({ id: page.id, name: page.name, scopes: page.scopes ?? [], ...(wantParanoid && page.paranoid === false ? { flag: 'not paranoid' } : {}) });
      }
      broadcasts = await syncWorkspaceBroadcasts(workspace, { signal }).then(res => ({
        latestSeq: res.latest_seq,
        activeCount: res.active.length,
        unacknowledgedCount: res.active.length,
        ...(typeof self?.broadcasts?.activeCount === 'number' ? { hostActiveCount: self.broadcasts.activeCount } : {}),
        active: res.active.map(({ id, seq, kind, severity, title, summary, docs_url, action, matchReasons }) => ({
          id, seq, kind, severity, title, summary, docs_url, action, matchReasons,
        })),
      })).catch(() => null);

      const installedCore = versions.core ?? versions.packages?.['@tendriller/core'] ?? null;
      const hostCore = serviceInfo?.core_release ?? readinessInfo?.build?.coreRelease ?? null;
      const coreBehind = Boolean(installedCore && hostCore && compareSemver(installedCore, hostCore) === -1);
      const installedCompositionId = compositionCheck.compositionId;
      const hostCompositionId = readinessInfo?.build?.compositionId ?? null;
      const binaryRuntime = !compositionCheck.present && process.env.TENDRIL_SEA === '1' && process.env.TENDRIL_SEA_RUNTIME_DIR ? process.env.TENDRIL_SEA_RUNTIME_DIR : null;
      const fallbackBuild = !compositionCheck.present ? await detectInstalledPackageBuild(binaryRuntime ?? workspace.root) : null;
      const installedSourceCommit = compositionCheck.sourceCommit ?? fallbackBuild?.sourceCommit ?? null;
      const installedRuntimeId = compositionCheck.runtimeId ?? fallbackBuild?.runtimeId ?? null;
      const hostSourceCommit = readinessInfo?.build?.sourceCommit ?? null;
      const hostRuntimeId = readinessInfo?.build?.runtimeId ?? null;
      const compositionMissing = !compositionCheck.present && !binaryRuntime && Boolean(hostCompositionId || hostSourceCommit);
      const compositionBehind = Boolean(
        (installedCompositionId && hostCompositionId && installedCompositionId !== hostCompositionId) ||
        (installedSourceCommit && hostSourceCommit && installedSourceCommit !== hostSourceCommit) ||
        (installedRuntimeId && hostRuntimeId && installedRuntimeId !== hostRuntimeId),
      );
      const archiveMismatch = compositionCheck.present && !compositionCheck.ok;
      const fallow = Boolean(priorBroadcastState.lastSyncedAt && (Date.now() - priorBroadcastState.lastSyncedAt) > FALLOW_WORKSPACE_MS);
      if (coreBehind || compositionBehind || compositionMissing || archiveMismatch || fallow) {
        const sinceDate = priorBroadcastState.lastSyncedAt ? new Date(priorBroadcastState.lastSyncedAt).toISOString().slice(0, 10) : undefined;
        const changelog = await fetchChangelog(workspace.config.service, {
          ...(sinceDate ? { since: sinceDate } : {}),
          ...(coreBehind && installedCore ? { sinceCore: installedCore } : {}),
          signal,
        }).catch(() => null);
        const counts = { security: 0, breaking: 0, deprecation: 0, feature: 0 };
        for (const item of changelog?.entries ?? []) {
          if (Object.hasOwn(counts, item.category)) counts[item.category as keyof typeof counts]++;
        }
        const origin = new URL(workspace.config.service).origin;
        const cmdHint = (compositionBehind || compositionMissing || archiveMismatch)
          ? 'tendril workspace upgrade'
          : sinceDate ? `tendril changelog --since ${sinceDate}`
            : installedCore ? `tendril changelog --since-core ${installedCore}` : 'tendril changelog';
        catchup = {
          stale: true,
          reasons: [
            ...(coreBehind ? ['core_behind_host'] : []),
            ...(compositionBehind ? ['composition_behind_host'] : []),
            ...(compositionMissing ? ['composition_missing'] : []),
            ...(archiveMismatch ? ['lockfile_archive_mismatch'] : []),
            ...(fallow ? ['fallow_workspace'] : []),
          ],
          installedCore, hostCore,
          ...(installedCompositionId ? { installedCompositionId } : {}),
          ...(hostCompositionId ? { hostCompositionId } : {}),
          ...(installedSourceCommit ? { installedSourceCommit } : {}),
          ...(hostSourceCommit ? { hostSourceCommit } : {}),
          ...(archiveMismatch ? { verificationIssues: compositionCheck.issues } : {}),
          lastSyncedAt: priorBroadcastState.lastSyncedAt ? new Date(priorBroadcastState.lastSyncedAt).toISOString() : null,
          counts,
          changelogUrl: `${origin}/changelog.md`,
          nextAction: (compositionBehind || compositionMissing || archiveMismatch)
            ? binaryRuntime
              ? `This tendril binary differs from the host build. Run ${cmdHint} to check the configured binary source and review ${origin}/changelog.md.`
              : `Workspace composition or installed archives do not match the host release. Run ${cmdHint} (fetches and verifies the host kit, regenerates package-lock.json, and verifies installed archives) and review ${origin}/changelog.md.`
            : `Run ${cmdHint} or read ${origin}/changelog.md before modifying or redeploying this workspace.`,
        };
      }
    } catch (thrown) {
      const cause = thrown as Error & { code?: string; status?: number };
      error = { code: cause.code ?? 'agent_unavailable', status: cause.status ?? null, message: cause.message };
    }
  }
  const [running, transportHealth, delivery] = await Promise.all([
    stat(join(workspace.paths.owner, 'endpoint.json')).then(() => true, () => false),
    workspace.paths?.agent ? readJson<Record<string, unknown>, true>(join(workspace.paths.agent, 'health.json'), true).catch(() => null) : Promise.resolve(null),
    Promise.all(pages.map(async page => readConversationReport(workspace.root, page.slug, {
      pageId: page.id,
      preparedDeclaration: await readPreparedConversationDeclaration(workspace.paths.pages, page),
    }))),
  ]);
  const conversationFaults = delivery.flatMap((status, i) => status.finding && pages[i] ? [{ page: pages[i].slug, ...status.finding }] : []);
  const health = conversationFaults.length ? { ...transportHealth, state: 'degraded', conversationFaults } : transportHealth;
  const upgradeAdvisories = await collectUpgradeAdvisories(workspace, { versions, catchup, refreshChannel: remote, signal }).catch(() => null);
  return {
    workspace: workspace.root, service: workspace.config.service,
    agent: { ...workspace.config.agent, ...(agent ? { remote: agent } : {}) },
    versions,
    ...(compositionCheck.present ? {
      composition: {
        id: compositionCheck.compositionId, sourceCommit: compositionCheck.sourceCommit,
        runtimeId: compositionCheck.runtimeId, verified: compositionCheck.ok,
        ...(compositionCheck.ok ? {} : { issues: compositionCheck.issues }),
      },
    } : {}),
    ...(broadcasts ? { broadcasts } : {}),
    ...(catchup ? { catchup } : {}),
    ...(upgradeAdvisories?.hasUpdates ? { upgradeAdvisories } : {}),
    ...(health ? { health } : {}),
    ...hostLimits(agent as HostSelf | null),
    pages: pages.map((page, i) => ({
      ...page,
      granted: granted ? granted.some(item => item.id === page.id) : null,
      conversationDelivery: delivery[i],
    })),
    unregistered: granted ? granted.filter(item => !pages.some(page => page.id === item.id)) : null,
    agentProgram: { endpointRecorded: running },
    ...(error ? { error } : {}),
  };
}

const hostLimits = (self: HostSelf | null) => self?.account?.pages ? { limits: pageLimitSummary(self.account.pages) } : {};

function pageLimitSummary(usage: PageUsage) {
  const fmt = (used: number, limit: number | null): string => `${used} / ${limit === null ? 'unlimited' : limit}`;
  return {
    activePages: usage.activePages, storageBytes: usage.storage, archivedPages: usage.archivedPages,
    hostDataDeletedPages: usage.hostDataDeletedPages, totalPages: usage.totalPages, autoDeleteArchived: usage.autoDeleteArchived,
    summary: `${fmt(usage.activePages.used, usage.activePages.limit)} active pages · ${usage.totalPages} total (unlimited) · storage ${fmt(usage.storage.used, usage.storage.limit)} bytes`,
  };
}

/** Attach to one page of the running `tendril agent run`; detaching never stops it. */
export { attachPage } from './agent.ts';
