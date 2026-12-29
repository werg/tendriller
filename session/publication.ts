// The one definition of a code publication's files, shared by every publisher (the kit's
// publishPage, the pinned page build) and checked by the host (server/src/peer-publications.ts):
//
// - `files[].hash` is the SHA-256 of the file's bytes. The host stores and serves the file under
//   it, and every reader (the service worker, the immutable cache, peers recovering a pruned
//   release) verifies the bytes against it with a plain digest.
// - `treeRoot` is the chronolog-tree/v1 of the same bytes as Chronolog CAS blobs (`chronolog-blob`
//   DAG refs): the release as content-addressed data, which the CAS mirror serves and a
//   derivation names as its output.

import type { AuthorityAssertion, BranchPolicy as LogBranchPolicy } from '@chronolog/peer-session/log-service';
import { canonicalRouteKey } from '../contract/principal.ts';
import { RESOURCE_LIMITS } from '../contract/limits.ts';
import type { Tracer } from '../contract/index-types.d.mts';
import type { PreparedPublication } from '../contract/sandbox-tools-types.d.mts';
import type { LogApplicationSession, OwnerAccess } from './log-primitives.ts';

export interface PublicationFile {
  readonly path: string;
  readonly hash: string;
  readonly size: number;
  readonly type: string;
}

/** A file's bytes (base64) under their SHA-256, for the host upload. */
export interface PublicationAsset {
  readonly hash: string;
  readonly bytes: string;
}

export interface PublicationEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly type?: string;
}

export type ReleaseFile = PublicationFile;

/** A release's files as the page log keeps them. */
export type ReleaseFileRecord = Record<string, { readonly hash: string; readonly size: number; readonly type: string }>;

/** The page's host route: `'/log/assets'`, `'/log/page'`, `'/log/bootstrap-release'` with `{ method, body }`, answering parsed JSON. */
export type PageHostRequest = (path: string, init?: { readonly method?: string; readonly body?: unknown }) => Promise<unknown>;

/** What publishing needs of the page's log session; without a `logId` the host is asked for the page's log. */
export interface PublishingSession {
  logId?: string | null;
  publishRelease?: (release: { branch: string; treeRoot: string; entry: string; files: ReleaseFileRecord }) => unknown;
  /** The log's public releases by branch; an attached session asks the program that holds the page. */
  releases?: () => unknown;
}

export interface PublishedPageRelease {
  branch: string;
  treeRoot: string;
  uploaded: number;
  version?: number;
  bootstrap?: true;
  /** The log had this release already (`unlessCurrent`). */
  unchanged?: true;
}

/** A release a page log branch held: `revision` counts its releases, oldest first. */
export interface LogReleaseHistoryEntry {
  readonly revision: number;
  readonly treeRoot: string;
  readonly entry: string;
  readonly files: Readonly<ReleaseFileRecord>;
  readonly author: string;
}

/** A built file as a page or an agent passes it. */
export interface ReleaseEntryInput {
  readonly path: string;
  readonly bytes?: Uint8Array | ArrayBuffer;
  readonly text?: string;
}

/** A prepared publication whose `treeRoot` is guaranteed present. */
export type PreparedRelease = Omit<PreparedPublication, 'treeRoot'> & { treeRoot: string };

export type BranchPolicyInput = Omit<LogBranchPolicy, 'read'> & {
  readonly read?: LogBranchPolicy['read'];
  readonly write?: { readonly mode?: string };
};

export interface LogBranchesState {
  defaultBranch: string;
  branches: { name: string; treeRoot?: string; policy: LogBranchPolicy }[];
  routes: Record<string, string>;
}

const TYPES: Readonly<Record<string, string>> = Object.freeze({
  html: 'text/html; charset=utf-8',
  mjs: 'text/javascript',
  js: 'text/javascript',
  json: 'application/json',
  wasm: 'application/wasm',
  css: 'text/css',
  png: 'image/png',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
});

/**
 * The media type a publication serves `path` with.
 */
export const publicationType = (path: string): string => TYPES[path.split('.').at(-1) ?? ''] ?? 'application/octet-stream';

/** SHA-256 of `bytes` as lowercase hex: a publication file's `hash`. */
export async function publicationFileHash(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

const base64 = (bytes: Uint8Array): string => {
  if (typeof Buffer === 'function') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
};

/**
 * A release's files from `entries` (`[{ path, bytes, type? }]`): `files` (sorted by path, for the
 * `release` fact), `assets` (unique `{ hash, bytes: base64 }` for the host upload), `treeRoot`
 * and its encoded `tree` node, and `blobs` (each file's bytes, to store as CAS blobs).
 */
export async function preparePublication(entries: readonly PublicationEntry[]): Promise<PreparedRelease> {
  const { computeBlobDagHash, computeCasHash, encodeTreeNode } = await import('@chronolog/peer-session/kernel');
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const files: PublicationFile[] = [];
  const assets = new Map<string, PublicationAsset>();
  const tree: Record<string, string> = {};
  for (const { path, bytes, type } of sorted) {
    const hash = await publicationFileHash(bytes);
    files.push({ path, hash, size: bytes.byteLength, type: type ?? publicationType(path) });
    if (!assets.has(hash)) assets.set(hash, { hash, bytes: base64(bytes) });
    tree[path] = `cas:sha256-${computeBlobDagHash(bytes)}`;
  }
  const node = encodeTreeNode({ format: 'chronolog-tree/v1', entries: tree });
  return {
    files,
    assets: [...assets.values()],
    tree: node,
    blobs: sorted.map((entry) => entry.bytes),
    treeRoot: `cas:sha256-${computeCasHash(node.bytes, node.links)}`,
  };
}

/** Raw bytes per release-file upload request (base64 in JSON stays under the host's 8 MiB). */
export const RELEASE_UPLOAD_BYTES = 5 * 1024 * 1024;
/** Maximum files per release-file upload request so each DO/R2 round-trip completes well below edge timeouts. */
export const RELEASE_UPLOAD_MAX_FILES = 20;

// A phase of a publication, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it
// is when no tracer is installed (every normal run), else timed and nested by the tracer.
const traceSpan = <T>(name: string, run: () => T): T => {
  const tracer = (globalThis as unknown as Record<symbol, Tracer | undefined>)[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

/**
 * A release's files as the page log keeps them: keyed by path.
 */
export const releaseFileRecord = (
  files: readonly PublicationFile[] | ReleaseFileRecord | null | undefined,
): ReleaseFileRecord =>
  Array.isArray(files)
    ? Object.fromEntries(files.map(({ path, hash, size, type }) => [path, { hash, size, type }]))
    : ((files ?? {}) as ReleaseFileRecord);

/**
 * Store the release files the page's host does not hold yet (`log/assets`). `request(path, init)`
 * is the page's host route (an agent's page API, or the page origin's `_tendril/` routes) taking
 * `'/log/assets'` and `{ method, body }` and answering parsed JSON; `files` and `assets` are
 * `preparePublication`'s. Returns how many files were uploaded.
 */
export async function uploadReleaseAssets(
  request: PageHostRequest,
  files: readonly PublicationFile[],
  assets: readonly PublicationAsset[],
): Promise<number> {
  const types = new Map(files.map((f) => [f.hash, f.type]));
  const { missing = [] } = (await traceSpan('publish:assets-probe', () =>
    request('/log/assets', { method: 'POST', body: { have: assets.map((a) => a.hash) } }),
  )) as { readonly missing?: readonly string[] };
  const wanted = new Set(missing);
  // The host takes no larger file, and resets a request that carries one: say which it is
  const large = files.find((f) => wanted.has(f.hash) && f.size > RESOURCE_LIMITS.file_bytes);
  if (large) {
    throw Object.assign(new Error(`${large.path} is ${large.size} bytes; a published file holds at most ${RESOURCE_LIMITS.file_bytes}. Split it.`), { code: 'release_assets_too_large' });
  }
  let batch: { hash: string; bytes: string; type: string }[] = [];
  let bytes = 0;
  let uploaded = 0;
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    await traceSpan('publish:assets-upload', () =>
      request('/log/assets', { method: 'POST', body: { assets: batch } }),
    );
    uploaded += batch.length;
    batch = [];
    bytes = 0;
  };
  for (const asset of assets) {
    if (!wanted.has(asset.hash)) continue;
    const size = Math.floor((asset.bytes.length * 3) / 4);
    if (batch.length >= RELEASE_UPLOAD_MAX_FILES || (batch.length > 0 && bytes + size > RELEASE_UPLOAD_BYTES)) {
      await flush();
    }
    batch.push({ hash: asset.hash, bytes: asset.bytes, type: types.get(asset.hash) ?? 'application/octet-stream' });
    bytes += size;
  }
  await flush();
  return uploaded;
}

/**
 * Publish a prepared release (`preparePublication`'s `{ files, assets, treeRoot }`) on a page:
 * the host stores the files it does not hold yet, then the release is a `release` fact on the
 * page's log through `session` (the page's log session; needs `bind`), which the host serves once
 * it settles. Before the page has a log, a granted agent's release is the page's bootstrap release
 * (`log/bootstrap-release`), served until the log names one. `request` is as for
 * `uploadReleaseAssets`; `uploaded` is its answer when the caller stored the files already. Returns `{ branch, treeRoot, uploaded, version?, bootstrap? }`.
 */
export async function publishPageRelease({
  request,
  session,
  files,
  assets,
  treeRoot,
  entry = 'index.html',
  branch,
  uploaded: stored,
  unlessCurrent = false,
}: {
  readonly request: PageHostRequest;
  readonly session?: PublishingSession | null;
  readonly files: readonly PublicationFile[];
  readonly assets: readonly PublicationAsset[];
  readonly treeRoot: string;
  readonly entry?: string;
  readonly branch?: string;
  readonly uploaded?: number;
  /** State nothing where the branch's release is this one already: a private page's shell, which an update of the app leaves as it was. */
  readonly unlessCurrent?: boolean;
}): Promise<PublishedPageRelease> {
  const uploaded = stored ?? await uploadReleaseAssets(request, files, assets);
  const logId = typeof session?.logId === 'string'
    ? session.logId
    : ((await traceSpan('publish:log-probe', () => request('/log/page'))) as { readonly logId?: string | null } | null | undefined)?.logId;
  if (logId === null || logId === undefined) {
    const { version } = (await request('/log/bootstrap-release', {
      method: 'POST',
      body: {
        ...(branch ? { branch } : {}),
        entry,
        files: files.map(({ path, hash, size, type }) => ({ path, hash, size, type })),
        treeRoot,
      },
    })) as { readonly version?: number };
    return { branch: branch ?? 'main', treeRoot, uploaded, version, bootstrap: true };
  }
  if (!session || typeof session.publishRelease !== 'function') {
    throw Object.assign(
      Error('This page has a log: publish through its session (start tendril agent run, or publish from the attached CLI).'),
      { code: 'OWNER_UNREACHABLE' },
    );
  }
  if (unlessCurrent) {
    // Where the releases can't be read, it is stated again: that only takes longer
    const releases = await Promise.resolve().then(() => session.releases?.()).catch(() => null) as Readonly<Record<string, { readonly treeRoot?: string; readonly entry?: string } | null | undefined>> | null | undefined;
    const current = releases?.[branch ?? 'main'];
    if (current?.treeRoot === treeRoot && current.entry === entry) return { branch: branch ?? 'main', treeRoot, uploaded, unchanged: true };
  }
  const { publishRelease } = session;
  await traceSpan('publish:release', () =>
    publishRelease.call(session, { branch: branch ?? 'main', treeRoot, entry, files: releaseFileRecord(files) }),
  );
  return { branch: branch ?? 'main', treeRoot, uploaded };
}

const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u;
// An account may be named as Chronolog's authority names it (`account:<id>`), and a device by its key: the register has one form of each
const normalizeRouteKey = (key: string): string | null => canonicalRouteKey(key, { acceptLegacy: true });
const branchFailure = (code: string, message = code): Error & { code: string } => Object.assign(Error(message), { code });

/**
 * A branch read policy as the page log keeps it (`branch_policy`): `kind`, `owner` and `read`.
 * Who may publish a branch is the log's `bind` capability, so a write policy other than the
 * default is refused (`branch_write_policy_unported`); labels and descriptions are not kept.
 */
export function logBranchPolicy(policy: BranchPolicyInput | null): LogBranchPolicy | null {
  if (policy === null) return null;
  if (!policy || typeof policy !== 'object') {
    throw branchFailure('branch_policy_invalid', 'A branch policy is an object with a read rule.');
  }
  const write = policy.write?.mode;
  if (write !== undefined && write !== 'publishers' && !(policy.kind === 'personal' && write === 'restricted')) {
    throw branchFailure(
      'branch_write_policy_unported',
      'On the page log, whoever holds the bind capability publishes every branch; branch write rules are not available.',
    );
  }
  const read = (policy.read ?? { mode: 'all' }) as LogBranchPolicy['read'];
  return {
    ...(policy.kind === 'personal' ? { kind: 'personal' } : {}),
    ...(policy.owner ? { owner: policy.owner } : {}),
    read: Object.fromEntries(
      (['mode', 'accounts', 'keys', 'links', 'groups', 'hidden'] as const)
        .filter((k) => read[k] !== undefined)
        .map((k) => [k, read[k]]),
    ) as LogBranchPolicy['read'],
  };
}

/**
 * The page log's branches: released branches, read policies, participant routes and the default branch.
 */
export function readLogBranches(
  app: Pick<LogApplicationSession, 'routes' | 'releases' | 'branchPolicies'>,
): LogBranchesState {
  const routes = app.routes();
  const releases = app.releases();
  const policies = app.branchPolicies?.() ?? {};
  const names = [...new Set([...Object.keys(releases), ...Object.keys(policies)])].sort();
  return {
    defaultBranch: routes.default ?? 'main',
    branches: names.map((name) => ({
      name,
      ...(releases[name] ? { treeRoot: releases[name].treeRoot } : {}),
      policy: policies[name] ?? { read: { mode: 'all' } },
    })),
    routes: Object.fromEntries(Object.entries(routes).filter(([key]) => key !== 'default')),
  };
}

/**
 * The releases `branch` held on the page log, oldest first, as this device folded the log's
 * authority: `{ revision, treeRoot, entry, files, author }` each time its release register changed
 * (`revision` counts them; a withdrawal is not one). The last is the current release, unless it
 * was withdrawn since.
 */
export function logReleaseHistory(app: LogApplicationSession, branch = 'main'): LogReleaseHistoryEntry[] {
  const view = app.session?.authority;
  if (!view) return [];
  const out: LogReleaseHistoryEntry[] = [];
  let last: ReturnType<LogApplicationSession['releases']>[string] | null = null;
  // Walk distinct verified register snapshots, not the milliseconds between receipts.
  const snapshots = [];
  for (let end = view.latestTimeMs; end >= 0;) {
    const current = view.atTime(end).registers;
    snapshots.push(current);
    let lo = 0;
    let hi = end;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (view.atTime(mid).registers === current) hi = mid;
      else lo = mid + 1;
    }
    end = lo - 1;
  }
  for (const registers of snapshots.reverse()) {
    const release = registers.releases?.get(branch) ?? null;
    if (release !== null && (last === null || release.treeRoot !== last.treeRoot || release.entry !== last.entry || release.author !== last.author)) {
      out.push({
        revision: out.length + 1,
        treeRoot: release.treeRoot,
        entry: release.entry,
        files: Object.fromEntries(Object.entries(release.files).map(([path, f]) => [path, { hash: f.hash, size: f.size, type: f.type }])),
        author: release.author,
      });
    }
    last = release;
  }
  return out;
}

// What the log asks of each branch fact (Chronolog's datalog authority): a read policy needs `bind`,
// which a page administrator holds (`administrator`: admins and up); a route needs `admin`, the
// owner's governing action. Checked here first so the refusal names the page's words.
async function submitBranchFacts(app: LogApplicationSession, assertions: AuthorityAssertion[]) {
  if (assertions.some((a) => a.relation === 'route') && !app.can('admin')) {
    throw branchFailure('branch_admin_required', "Only the page's owner sets where participants land.");
  }
  if (!app.can('bind')) {
    throw branchFailure('branch_admin_required', 'Only a page administrator sets who reads a branch.');
  }
  const res = await app.session.submitAuthority(assertions);
  if (res.ok !== true) throw branchFailure(res.code ?? 'branch_rejected', `${res.code}: ${res.reason ?? ''}`);
  return res;
}

function createPageRequest(base: string | URL): PageHostRequest {
  return async (path: string, init: { readonly method?: string; readonly body?: unknown; readonly headers?: Record<string, string> } = {}) => {
    const clean = String(path || '').replace(/^\/+/u, '');
    const url = new URL(`_tendril/${clean}`, base);
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    let body = init.body;
    if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)) {
      headers['content-type'] ??= 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      body: body as string | Uint8Array<ArrayBuffer> | undefined,
      credentials: 'include',
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!res.ok) {
      const err = (parsed as { readonly error?: { readonly code?: string; readonly message?: string } } | null)?.error;
      throw branchFailure(err?.code ?? `http_${res.status}`, err?.message ?? `HTTP ${res.status}`);
    }
    return parsed;
  };
}

function normalizeReleaseEntries(files: readonly (ReleaseEntryInput | null | undefined)[] | null | undefined): PublicationEntry[] {
  const entries: PublicationEntry[] = [];
  const enc = new TextEncoder();
  for (const item of Array.isArray(files) ? files : []) {
    if (!item || typeof item.path !== 'string') continue;
    const cleanPath = item.path.replace(/^\/+/u, '');
    if (!cleanPath || cleanPath.split('/').includes('..')) {
      throw branchFailure('publication_path_invalid', `Invalid release path: ${item.path}`);
    }
    const bytes = item.bytes instanceof Uint8Array
      ? item.bytes
      : item.bytes instanceof ArrayBuffer
        ? new Uint8Array(item.bytes)
        : typeof item.text === 'string'
          ? enc.encode(item.text)
          : null;
    if (bytes) entries.push({ path: cleanPath, bytes });
  }
  if (!entries.length) throw branchFailure('publication_empty', 'No built files to publish.');
  return entries;
}

/**
 * Owner extensions for a page log's branches (`branches.*`), served by the page Worker and the
 * agent program: list them and a branch's release history, set a read policy, route a participant or the default, and restrict a
 * branch to one invite while routing it there in the same authority fact.
 */
export function branchExtensions(
  app: LogApplicationSession,
  { base = null, request = null }: { readonly base?: string | URL | null; readonly request?: PageHostRequest | null } = {},
) {
  const name = (branch: string | null | undefined): string => {
    if (typeof branch !== 'string' || !BRANCH_NAME.test(branch)) throw branchFailure('branch_name_invalid');
    return branch;
  };
  const pageRequest = request ?? (base ? createPageRequest(base) : null);
  const methods = {
    'branches.list': async () => readLogBranches(app),
    'branches.history': async (branch?: string | null) => logReleaseHistory(app, name(branch ?? 'main')),
    'branches.setPolicy': async (branch: string, policy: BranchPolicyInput | null) => {
      const value = logBranchPolicy(policy);
      await submitBranchFacts(app, [{ relation: 'branch_policy', branch: name(branch), policy: value }]);
      return { branch, policy: value };
    },
    'branches.route': async (key: string, branch: string | null) => {
      const normalized = key === 'default' ? key : normalizeRouteKey(key);
      if (normalized === null) {
        throw branchFailure('route_key_invalid', 'Route acct:<id>, pid:<id>, invite:<id>, link:<id> or default.');
      }
      await submitBranchFacts(app, [{ relation: 'route', key: normalized, branch: branch === null ? null : name(branch) }]);
      return { key: normalized, branch };
    },
    /** `{ branch, inviteId, restricted?, hidden? }`: route the invite to the branch, and restrict the branch's reads to it. */
    'branches.inviteRoute': async ({
      branch,
      inviteId,
      restricted = false,
      hidden = false,
    }: { branch?: string; inviteId?: string; restricted?: boolean; hidden?: boolean } = {}) => {
      if (typeof inviteId !== 'string' || !/^[0-9a-f]{32,64}$/u.test(inviteId)) throw branchFailure('invite_id_invalid');
      const token = `invite:${inviteId}`;
      const routed = name(branch);
      const assertions: AuthorityAssertion[] = [{ relation: 'route', key: token, branch: routed }];
      if (restricted || hidden) {
        const current = ((app.branchPolicies?.() ?? {})[routed]?.read ?? { mode: 'all' }) as LogBranchPolicy['read'];
        const read: LogBranchPolicy['read'] = {
          ...current,
          mode: 'restricted',
          links: [...new Set([...(current.links ?? []), token])],
          ...(hidden ? { hidden: true } : {}),
        };
        const prior = (app.branchPolicies?.() ?? {})[routed] ?? {};
        assertions.unshift({ relation: 'branch_policy', branch: routed, policy: { ...prior, read } });
      }
      await submitBranchFacts(app, assertions);
      return { branch, readLinkToken: token, ...(restricted || hidden ? { restricted: true, hidden: Boolean(hidden) } : {}) };
    },
    /**
     * Publish an in-browser compiled tree (e.g. `/src` built with Oxc Wasm) to a named branch
     * (`preview` or `main`). Verifies `bind` capability and optional `expectedTreeRoot` before
     * uploading assets and recording the signed release fact on the page log.
     */
    'branches.publish': async ({
      branch = 'preview',
      files = [],
      entry = 'index.html',
      expectedTreeRoot = null,
    }: { branch?: string; files?: readonly ReleaseEntryInput[]; entry?: string; expectedTreeRoot?: string | null } = {}) => {
      if (!app.can('bind')) throw branchFailure('branch_admin_required', 'Only a page administrator can publish a release branch.');
      if (!pageRequest) throw branchFailure('publication_host_unavailable', 'No host base URL configured for release uploads.');
      const targetBranch = name(branch);
      const prepared = await preparePublication(normalizeReleaseEntries(files));
      if (expectedTreeRoot && prepared.treeRoot !== expectedTreeRoot) {
        throw branchFailure('publication_tree_mismatch', `Built tree ${prepared.treeRoot} does not match reviewed ${expectedTreeRoot}.`);
      }
      const res = await publishPageRelease({
        request: pageRequest,
        session: app,
        files: prepared.files,
        assets: prepared.assets,
        treeRoot: prepared.treeRoot,
        entry,
        branch: targetBranch,
      });
      return {
        branch: res.branch,
        treeRoot: res.treeRoot,
        uploaded: res.uploaded,
        fileCount: prepared.files.length,
        previewPath: targetBranch === 'main' ? './' : `~${encodeURIComponent(targetBranch)}/`,
      };
    },
  };
  const access: OwnerAccess = {
    'branches.list': 'read',
    'branches.history': 'read',
    'branches.setPolicy': 'write',
    'branches.route': 'write',
    'branches.inviteRoute': 'write',
    'branches.publish': 'write',
  };
  return { methods, access };
}
