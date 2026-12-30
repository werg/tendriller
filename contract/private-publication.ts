// Private releases of a private page, on its log.
//
// A private page's public release (the log's `release` register for `main`) is only the generic
// Tendriller boot shell, Worker and shared runtime chunks. The page's own app (its HTML, modules,
// CSS, private params and assets) is a private release of a key group:
//
// - every file is the group's private content (as `app.content.put(bytes, { visibility: 'private',
//   group })` stores it, all of them in one upload): sealed under the group's epoch key, its
//   ciphertext published to the log service as public CAS nodes no one without the key can read.
//   `files[].content` names it.
// - the release record (paths, hashes, the content references, entry, CSS and params) is the
//   state of the domain's encrypted topic `tendriller.releases` (`<group>/tendriller.releases` for
//   a declared group's domain), bound to the releases program below: only members of the group
//   read it, so paths and branch names never reach the host.
// - `treeRoot` names the release: `tree:sha256-<hex>`, the hash of the `chronolog-tree/v1` of
//   path -> `cas:sha256-<content id>`. It is an identity, never stored as content: the node would
//   put the paths in clear on the host, and readers rebuild it from the files to check them. The
//   loader mounts the decrypted files at `/_tendril/private/<hex>/*`.
//
// A public page served by the same generic Worker (a public copy of a private page,
// session/log-forks.mjs) keeps its app the same way, unencrypted: each file is public content
// (`visibility: 'public'`, readable by anyone from the log service) and the release record is the
// state of `tendriller.releases` in the page's public domain. The loader opens either alike.
//
// The page Worker (and the agent program) serve `privatePub.*` (privateReleaseExtensions): the
// loader lists and opens releases through them, and `tendril page publish` publishes through them.
// Group keys never leave the session that holds them.
import type { DomainRecord, LogApplicationSession } from '@chronolog/peer-session';
import { bytesToHex, concatBytes, encodeCanonicalCbor, hexToBytes, sha256Sync, utf8 } from '@chronolog/peer-session/canonical';
import type { ContentAddressedStore } from '@chronolog/peer-session/kernel';
import { PUBLISH } from './assistant-publishing.ts';
import { gathersWrites, storeContentBatch, type ContentRef } from './content-batch.ts';

/**
 * One file of a private release: `content` names its bytes (private content, or on a public page a public blob).
 */
export interface PrivateReleaseFile {
  readonly path: string;
  readonly hash: string;
  readonly size: number;
  readonly type: string;
  readonly content: ContentRef;
}

export interface PrivateRelease {
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Record<string, unknown>;
  readonly treeRoot: string;
  readonly timestampMs: number;
  readonly files: readonly PrivateReleaseFile[];
  readonly buildAttestation?: object;
}

/**
 * A releases topic's state (`RELEASES_SOURCE`).
 */
export interface PrivateReleasesState {
  readonly branches: Readonly<Record<string, { readonly current: PrivateRelease; readonly revision: number }>>;
  /** The revision that a branch without a release had last. */
  readonly withdrawn?: Readonly<Record<string, number>>;
  readonly routes?: Readonly<Record<string, string>>;
  readonly defaultBranch?: string;
}

export interface OpenedFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly type: string;
}

/**
 * `group`: `default` (the page's own key group), a declared group's id, or its label.
 */
export interface PublishPrivateReleaseOptions {
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array | ArrayBuffer; readonly type?: string }[];
  readonly entry: string;
  readonly css?: readonly string[];
  readonly params?: Record<string, unknown>;
  readonly group?: string;
  readonly branch?: string;
  readonly timestampMs?: number;
  readonly buildAttestation?: unknown;
  readonly signal?: AbortSignal;
}

export interface OpenedPrivateRelease {
  readonly treeRoot: string;
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Record<string, unknown>;
  readonly files: readonly OpenedFile[];
  readonly lazy: readonly { readonly path: string; readonly size: number; readonly type: string }[];
  readFile(path: string): Promise<OpenedFile | null>;
}

/**
 * A release opened for a copy of the page (`capturePrivateReleases`), sealed again by `copyPrivateRelease`.
 */
export interface CapturedRelease {
  readonly domain: string;
  readonly branch: string;
  readonly entry: string;
  readonly css: readonly string[];
  readonly params: Record<string, unknown>;
  readonly timestampMs: number;
  readonly buildAttestation?: object;
  readonly files: readonly OpenedFile[];
}

/**
 * What publishing resolves to.
 */
export interface PublishedPrivateRelease {
  readonly branch: string;
  readonly group: string;
  readonly treeRoot: string;
  readonly revision: number;
  readonly unchanged?: true;
  readonly opId?: string | null;
  readonly final?: false;
}

/** A releases topic's binding (`bindTopic`). */
export interface ReleasesBinding {
  readonly topic: string;
  readonly module: string;
  readonly exportName: 'default';
  readonly imports: Record<string, string>;
}

/** A domain that keeps app releases (`releaseDomains`): `group` is null for a public one. */
interface ReleaseDomain {
  readonly domain: string;
  readonly key: string;
  readonly group: string | null;
  readonly public?: true;
}

interface ReleaseCandidate {
  readonly group: string;
  readonly branch: string;
  readonly isDefaultGroup: boolean;
  readonly isDefaultBranch: boolean;
  readonly record: PrivateRelease;
  readonly routes: Readonly<Record<string, string>>;
}

/** A command of a releases topic, as the log's history keeps it. */
interface ReleaseCommand {
  readonly command?: string;
  readonly branch?: string;
  readonly release: PrivateRelease;
}

interface OwnInvite {
  readonly inviteId: string;
  readonly exp: number;
}

const domainLabel = (record: DomainRecord | undefined): string | undefined =>
  record === undefined ? undefined : record.privacy?.content === 'public' ? 'public' : record.privacy?.content?.group;

let kernelModPromise: Promise<typeof import('@chronolog/peer-session/kernel')> | null = null;
const loadKernelMod = (): Promise<typeof import('@chronolog/peer-session/kernel')> =>
  (kernelModPromise ??= import('@chronolog/peer-session/kernel'));

async function contentImports(cas: ContentAddressedStore, imports: Readonly<Record<string, string>>): Promise<Record<string, string>> {
  const { seedStandardModules } = await loadKernelMod();
  const map: Record<string, string> = { ...(await seedStandardModules(cas)) };
  const enc = new TextEncoder();
  for (const [specifier, source] of Object.entries(imports ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    map[specifier] = source.startsWith('cas:sha256-') ? source : `cas:sha256-${await cas.put(enc.encode(source), [], 'public')}`;
  }
  return map;
}

export const RELEASES_MODULE = 'tendriller/releases';
/** Files at most this big are opened with the release; larger ones on demand (`privatePub.readFile`). */
export const EAGER_FILE_BYTES = 512 * 1024;
/**
 * Most bytes of small files opened with the release, beside the entry, `app.html` and the CSS: an
 * app with many small files opens with the first of them and reads the rest when it asks.
 */
export const EAGER_TOTAL_BYTES = 2 * 1024 * 1024;
/** Most files in one private release. */
export const PRIVATE_RELEASE_MAX_FILES = 4096;
/** Most bytes of a release's files that go with the entry that names them. */
const INLINE_RELEASE_BYTES = 256 * 1024;

const HEX32 = /^[0-9a-f]{64}$/u;
const BRANCH = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const ROUTE_KEY = /^(?:account:.{1,256}|pk:[0-9a-f]{64,4096}|invite:[0-9a-f]{32,64}|link:.{1,256})$/u;
const fail = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });

/**
 * The releases program: an administrator publishes (or unpublishes) a branch's private release,
 * sets encrypted participant/invite routes, or updates the group's default branch.
 * Its state is `{ branches: { [branch]: { current, revision } }, withdrawn?: { [branch]: revision }, routes?: { [target]: branch }, defaultBranch?: string }`.
 * A branch's revisions go on over an unpublish: each release keeps a number of its own.
 */
export const RELEASES_SOURCE = `const BRANCH = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HEX = /^[0-9a-f]{64}$/;
const ROUTE_KEY = /^(?:account:.{1,256}|pk:[0-9a-f]{64,4096}|invite:[0-9a-f]{32,64}|link:.{1,256})$/;
const validRelease = r => r && typeof r === 'object' && typeof r.entry === 'string' && /^tree:sha256-[0-9a-f]{64}$/.test(r.treeRoot)
  && Array.isArray(r.files) && r.files.length > 0 && r.files.length <= 4096
  && r.files.every(f => f && typeof f.path === 'string' && HEX.test(f.hash) && Number.isSafeInteger(f.size) && f.content
    && (HEX.test(f.content.id) || (f.content.visibility === 'public' && HEX.test(f.content.hash))));
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator')) return { ok: false, code: 'private_release_administrator' };
    const input = tx.payload;
    if (!input || typeof input !== 'object') return { ok: false, code: 'private_release_command_unknown' };
    const current = state && typeof state === 'object' && state.branches ? state : { branches: {} };
    if (input.command === 'route') {
      if (typeof input.target !== 'string' || !ROUTE_KEY.test(input.target)) return { ok: false, code: 'private_release_route_invalid' };
      const routes = { ...(current.routes && typeof current.routes === 'object' ? current.routes : {}) };
      if (input.branch === null) {
        delete routes[input.target];
      } else {
        if (typeof input.branch !== 'string' || !BRANCH.test(input.branch)) return { ok: false, code: 'private_release_branch_invalid' };
        routes[input.target] = input.branch;
      }
      return { ok: true, state: { ...current, routes } };
    }
    if (input.command === 'setDefaultBranch') {
      if (typeof input.branch !== 'string' || !BRANCH.test(input.branch)) return { ok: false, code: 'private_release_branch_invalid' };
      return { ok: true, state: { ...current, defaultBranch: input.branch } };
    }
    if (typeof input.branch !== 'string' || !BRANCH.test(input.branch)) return { ok: false, code: 'private_release_branch_invalid' };
    const previous = current.branches[input.branch];
    if (input.command === 'publish') {
      if (!validRelease(input.release)) return { ok: false, code: 'private_release_invalid' };
      const revision = (previous?.revision ?? current.withdrawn?.[input.branch] ?? 0) + 1;
      const { withdrawn: had, ...rest } = current;
      const withdrawn = had ? Object.fromEntries(Object.entries(had).filter(([name]) => name !== input.branch)) : {};
      return { ok: true, state: { ...rest, ...(Object.keys(withdrawn).length > 0 ? { withdrawn } : {}), branches: { ...current.branches, [input.branch]: { current: input.release, revision } } } };
    }
    if (input.command === 'unpublish') {
      if (!previous) return { ok: false, code: 'private_release_branch_unknown' };
      const branches = { ...current.branches };
      delete branches[input.branch];
      return { ok: true, state: { ...current, branches, withdrawn: { ...current.withdrawn, [input.branch]: previous.revision } } };
    }
    return { ok: false, code: 'private_release_command_unknown' };
  },
  query(state) { return state; },
};
`;

/**
 * The same program for a page whose log declares `PUBLISH`: whoever holds that publishes and takes
 * back too. A program may ask only for a capability its log declares, so other pages keep the one above.
 */
export const PUBLISHERS_RELEASES_SOURCE = RELEASES_SOURCE.replace("if (!ctx.can('administrator')) return", () => `const says = tx.payload?.command;
    if (!ctx.can('administrator') && !((says === 'publish' || says === 'unpublish') && ctx.can('${PUBLISH}'))) return`);

const RELEASES = 'tendriller.releases';
/** The topic with the app's releases, or in a declared group (`domain` is its label) with the group's, which its key encrypts. */
export const releasesTopic = (domain: string): string =>
  domain === '/' ? RELEASES : `${domain}/${RELEASES}`;

export async function sha256Hex(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', view as Uint8Array<ArrayBuffer>));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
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
};

function typeOf(path: string): string {
  const ext = path.split('.').at(-1);
  return MIME_BY_EXT[ext ?? ''] ?? 'application/octet-stream';
}

/** The content id a release file names: its private content's id, or its public blob's hash. */
const contentIdOf = (
  content: { readonly id?: string; readonly visibility?: string; readonly hash?: string } | null | undefined,
): string | undefined =>
  content?.id && HEX32.test(content.id) ? content.id
    : content?.visibility === 'public' && HEX32.test(content.hash ?? '') ? content.hash : undefined;

/** The prefix of a private release's identity (`tree:sha256-<hex>`): not a content reference, as no node is stored. */
export const PRIVATE_TREE_PREFIX = 'tree:sha256-';

function compareCodePoints(left: string, right: string): number {
  const len = Math.min(left.length, right.length);
  for (let i = 0; i < len;) {
    const lc = left.codePointAt(i) as number;
    const rc = right.codePointAt(i) as number;
    if (lc !== rc) return lc < rc ? -1 : 1;
    i += lc > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

const CAS_DOMAIN_NAME = utf8('chronolog/cas/v1');
const CAS_DOMAIN_PREFIX = (() => {
  const prefix = new Uint8Array(4 + CAS_DOMAIN_NAME.length + 1);
  new DataView(prefix.buffer).setUint32(0, CAS_DOMAIN_NAME.length, false);
  prefix.set(CAS_DOMAIN_NAME, 4);
  prefix[4 + CAS_DOMAIN_NAME.length] = 0;
  return prefix;
})();

function computeCasHash(bytes: Uint8Array, links: readonly string[] = []): string {
  const unique = links.length <= 1 ? links : [...new Set(links)].sort();
  return bytesToHex(sha256Sync(concatBytes(CAS_DOMAIN_PREFIX, encodeCanonicalCbor([bytes, unique.map(hexToBytes)]))));
}

function normalizeTreePath(input: string): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > 512) {
    throw new Error(`CAS_PATH_INVALID:${String(input)}`);
  }
  const normalized = input.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (normalized.startsWith('/') || normalized.endsWith('/') || normalized.includes('\0')) {
    throw new Error(`CAS_PATH_INVALID:${input}`);
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part.length === 0 || part === '.' || part === '..') {
      throw new Error(`CAS_PATH_INVALID:${input}`);
    }
  }
  return parts.join('/');
}

/**
 * A private release's identity: the hash of the `chronolog-tree/v1` of its files (path -> its
 * content manifest), as `tree:sha256-<hex>`. The node is never stored or published (its entries
 * are the private paths); a `cas:` spelling would make the sealed record name content that exists
 * nowhere (`content:undeclared`).
 */
export async function privateReleaseTreeRoot(files: readonly PrivateReleaseFile[]): Promise<string> {
  const rawEntries: [string, string][] = [];
  for (const file of files) {
    const id = contentIdOf(file?.content);
    if (!id) throw fail('private_release_invalid', `File ${file?.path} names no content.`);
    rawEntries.push([file.path, id]);
  }
  rawEntries.sort((a, b) => compareCodePoints(a[0], b[0]));
  const entriesMap = new Map<string, string>();
  const linkSet = new Set<string>();
  for (const [rawPath, id] of rawEntries) {
    entriesMap.set(normalizeTreePath(rawPath), `cas:sha256-${id}`);
    linkSet.add(id);
  }
  const bytes = encodeCanonicalCbor(new Map<string, string | Map<string, string>>([
    ['entries', entriesMap],
    ['format', 'chronolog-tree/v1'],
  ]));
  return `${PRIVATE_TREE_PREFIX}${computeCasHash(bytes, [...linkSet].sort())}`;
}

/**
 * The private domains of a page log: `key` is `default` for the page's own domain, else the
 * declared group's id; `group` is the domain's key group.
 */
function privateDomains(app: LogApplicationSession): { domain: string; group: string; key: string }[] {
  return (app.session.domains ?? []).flatMap(spec => {
    const group = domainLabel(spec);
    return group && HEX32.test(group) ? [{ domain: spec.domain, group, key: spec.domain === '/' ? 'default' : group }] : [];
  });
}

/**
 * The domains a page keeps app releases in: its private domains, or on a public page its own
 * public domain (`public: true`, no key group), whose release anyone reads.
 */
function releaseDomains(app: LogApplicationSession): ReleaseDomain[] {
  const domains: ReleaseDomain[] = privateDomains(app);
  if (domains.some(d => d.key === 'default')) return domains;
  const own = (app.session.domains ?? []).find(spec => spec.domain === '/' && domainLabel(spec) === 'public');
  return own ? [...domains, { domain: own.domain, group: null, key: 'default', public: true }] : domains;
}

/** Whether this device reads a release domain's files: any device a public one, a key group's holders a private one. */
const readsDomain = (app: LogApplicationSession, target: ReleaseDomain): boolean =>
  target.group === null || app.holdsGroup(target.group);

function domainFor(app: LogApplicationSession, group = 'default'): ReleaseDomain {
  const domains = releaseDomains(app);
  const found = group === 'default' ? domains.find(d => d.key === 'default')
    : domains.find(d => d.group === group || d.domain === group);
  if (!found) {
    if (!domains.length) throw fail('encrypted_publication_unsupported', 'Encrypted publication needs a private page.');
    throw fail('group_unknown', `Key group "${group}" is not one of this page's groups.`);
  }
  return found;
}

/**
 * Synchronous admission identity of this device on the page log, used to match encrypted
 * participant/invite routes (`account:<id>`, `pk:<hex>`, `invite:<id>`) without querying the host.
 */
export function selfAdmissionContext(app: LogApplicationSession): {
  readonly selfPublicKey?: string;
  readonly selfAccountId?: string;
  readonly selfInviteId?: string;
  readonly selfInviteIds?: readonly string[];
} {
  const selfPublicKey = typeof app?.id === 'string' && app.id ? app.id : null;
  const registers = app?.session?.authority?.latest?.()?.registers ?? null;
  // The account the log binds this device's key to, if any
  const selfAccountId = (selfPublicKey ? registers?.accounts?.get?.(selfPublicKey) : null) ?? null;
  const directActive: OwnInvite[] = [];
  const directRevoked: OwnInvite[] = [];
  const accountActive: OwnInvite[] = [];
  const accountRevoked: OwnInvite[] = [];
  if (registers?.invites && typeof registers.invites.entries === 'function') {
    for (const [inviteId, inv] of registers.invites.entries()) {
      const redeemers = Array.isArray(inv?.redeemers) ? inv.redeemers : [];
      if (redeemers.length === 0) continue;
      const exp = Number(inv?.expiresAtMs ?? 0);
      const selfPid = selfPublicKey ? `pid:${selfPublicKey}` : null;
      const selfAcct = selfAccountId ? `acct:${selfAccountId}` : null;
      if (selfPublicKey && (redeemers.includes(selfPublicKey) || (selfPid && redeemers.includes(selfPid)))) {
        (inv?.revoked ? directRevoked : directActive).push({ inviteId, exp });
      } else if (selfAccountId && ((selfAcct && redeemers.includes(selfAcct)) || redeemers.some(pk => registers.accounts?.get?.(pk.replace(/^pid:/u, '')) === selfAccountId))) {
        (inv?.revoked ? accountRevoked : accountActive).push({ inviteId, exp });
      }
    }
  }
  const byNewest = (a: OwnInvite, b: OwnInvite): number =>
    b.exp - a.exp || (a.inviteId < b.inviteId ? -1 : a.inviteId > b.inviteId ? 1 : 0);
  const selfInviteIds = [...new Set([
    ...directActive.sort(byNewest),
    ...directRevoked.sort(byNewest),
    ...accountActive.sort(byNewest),
    ...accountRevoked.sort(byNewest),
  ].map(x => x.inviteId))];
  return {
    ...(selfPublicKey ? { selfPublicKey } : {}),
    ...(selfAccountId ? { selfAccountId } : {}),
    ...(selfInviteIds.length > 0 ? { selfInviteId: selfInviteIds[0], selfInviteIds } : {}),
  };
}

/**
 * Pick the private release this participant sees, from every group's decrypted releases state
 * (`{ [group]: state }`):
 * 1. an explicit `#~<branch>` fragment;
 * 2. an encrypted route match (`account:<id>` → `pk:<hex>` → `invite:<id>` → `link:<id>`,
 *    preferring non-default confidential groups before the default group);
 * 3. the non-default group with the newest release (members of a confidential group land on it): the
 *    default branch it was given, or that release;
 * 4. the default group's default branch.
 */
export function resolveEncryptedBranch({
  publicationsByGroup,
  selfPublicKey,
  selfAccountId,
  selfInviteId,
  selfInviteIds,
  selfLinkId,
  fragmentBranch,
}: {
  readonly publicationsByGroup?: Readonly<Record<string, PrivateReleasesState>> | null;
  readonly selfPublicKey?: string | null;
  readonly selfAccountId?: string | null;
  readonly selfInviteId?: string | null;
  readonly selfInviteIds?: readonly string[] | null;
  readonly selfLinkId?: string | null;
  readonly fragmentBranch?: string | null;
}): (ReleaseCandidate & { readonly available: readonly { readonly group: string; readonly branch: string }[] }) | null {
  const candidates: ReleaseCandidate[] = [];
  const groupRoutes: { readonly group: string; readonly isDefaultGroup: boolean; readonly routes: Readonly<Record<string, string>> }[] = [];
  for (const [group, state] of Object.entries(publicationsByGroup ?? {})) {
    if (!state || typeof state !== 'object') continue;
    const branches = state.branches && typeof state.branches === 'object' ? state.branches : {};
    const routes = state.routes && typeof state.routes === 'object' ? state.routes : {};
    const defaultBranch = typeof state.defaultBranch === 'string' ? state.defaultBranch : 'main';
    groupRoutes.push({ group, isDefaultGroup: group === 'default', routes });
    for (const [name, entry] of Object.entries(branches)) {
      if (entry?.current && Array.isArray(entry.current.files)) {
        candidates.push({ group, branch: name, isDefaultGroup: group === 'default', isDefaultBranch: name === defaultBranch, record: entry.current, routes });
      }
    }
  }
  if (candidates.length === 0) return null;
  const available = candidates.map(c => ({ group: c.group, branch: c.branch }));
  if (fragmentBranch) {
    const exact = candidates.find(c => !c.isDefaultGroup && c.branch === fragmentBranch)
      ?? candidates.find(c => c.branch === fragmentBranch);
    if (exact) return { ...exact, available };
  }
  const routeKeys: string[] = [];
  if (selfAccountId) routeKeys.push(`account:${selfAccountId}`, `acct:${selfAccountId}`);
  if (selfPublicKey) routeKeys.push(`pid:${selfPublicKey}`, `pk:${selfPublicKey}`);
  const inviteIds = [...new Set([
    ...(Array.isArray(selfInviteIds) ? selfInviteIds : []),
    ...(selfInviteId ? [selfInviteId] : []),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0))];
  for (const id of inviteIds) routeKeys.push(`invite:${id}`);
  if (selfLinkId) routeKeys.push(`link:${selfLinkId}`);

  const orderedGroups = [
    ...groupRoutes.filter(g => !g.isDefaultGroup),
    ...groupRoutes.filter(g => g.isDefaultGroup),
  ];
  for (const routeKey of routeKeys) {
    const sameGroup = candidates.find(c => !c.isDefaultGroup && c.routes[routeKey] === c.branch)
      ?? candidates.find(c => c.routes[routeKey] === c.branch);
    if (sameGroup) return { ...sameGroup, available };
    for (const g of orderedGroups) {
      const targetBranch = g.routes[routeKey];
      if (typeof targetBranch !== 'string') continue;
      const crossGroup = candidates.find(c => !c.isDefaultGroup && c.branch === targetBranch)
        ?? candidates.find(c => c.branch === targetBranch);
      if (crossGroup) return { ...crossGroup, available };
    }
  }
  const newest = candidates.filter(c => !c.isDefaultGroup).sort((a, b) => (b.record.timestampMs ?? 0) - (a.record.timestampMs ?? 0))[0];
  const given = newest && publicationsByGroup?.[newest.group]?.defaultBranch;
  const subgroup = candidates.find(c => c.group === newest?.group && c.branch === given) ?? newest;
  const def = candidates.find(c => c.isDefaultGroup && c.isDefaultBranch) ?? candidates[0];
  const chosen = subgroup ?? def;
  if (!chosen) return null;
  return { ...chosen, available };
}

/** The state of a releases topic here. */
const releasesState = (app: LogApplicationSession, topic: string): PrivateReleasesState | null | undefined =>
  app.topic(topic) as PrivateReleasesState | null | undefined;

const givesPublish = (app: LogApplicationSession): boolean => app.session.authority?.latest().registers.capabilities.has(PUBLISH) === true;
/** Whether this device publishes private releases (`publishPrivateRelease`): an administrator, or one that was given that right alone. */
export const mayPublishPrivately = (app: LogApplicationSession): boolean => app.can('bind') || (givesPublish(app) && app.can(PUBLISH));

/** The binding of a domain's releases topic, or null when the log has it. */
async function releasesBinding(app: LogApplicationSession, { domain }: { readonly domain: string }): Promise<ReleasesBinding | null> {
  const topic = releasesTopic(domain);
  const map = await contentImports(app.cas, { [RELEASES_MODULE]: givesPublish(app) ? PUBLISHERS_RELEASES_SOURCE : RELEASES_SOURCE });
  const module = map[RELEASES_MODULE];
  if (module === undefined) throw fail('private_release_module_missing', 'Private releases module import is missing.');
  const bound = app.session.authority?.latest().registers.bindings.get(topic);
  return bound?.module === module ? null : { topic, module, exportName: 'default', imports: map };
}

async function ensureReleasesBound(app: LogApplicationSession, target: { readonly domain: string }): Promise<string> {
  const binding = await releasesBinding(app, target);
  if (binding) {
    if (!app.can('bind')) throw fail('private_release_unprepared', 'An administrator opens this page once first: it has yet to take releases from others.');
    const result = await app.session.bindTopic(binding);
    if (result.ok === false) throw fail(result.code ?? 'private_release_bind_refused', `Binding the private releases of ${target.domain} was refused: ${result.code}`);
  }
  return releasesTopic(target.domain);
}

/**
 * What a new private page binds for its app's releases, for a setup that binds its other topics at
 * the same time: the first publication then finds the topic bound and has no authority write of its
 * own to wait for. Empty on a public page, and where the topic is bound.
 */
export async function initialReleaseBindings(app: LogApplicationSession): Promise<ReleasesBinding[]> {
  const own = privateDomains(app).find(d => d.key === 'default');
  const binding = own ? await releasesBinding(app, own) : null;
  return binding ? [binding] : [];
}

/**
 * Let whoever holds `PUBLISH` publish the page's own app (its log declares it): the releases topic of a
 * private page, or one the log has already, runs the program that asks for it. Needs `bind`.
 */
export async function bindReleasesForPublishers(app: LogApplicationSession): Promise<void> {
  const own = releaseDomains(app).find(d => d.key === 'default');
  if (own === undefined || !givesPublish(app)) return;
  if (own.public && app.session.authority?.latest().registers.bindings.has(releasesTopic(own.domain)) !== true) return;
  await ensureReleasesBound(app, own);
}

/**
 * Publish `files` (`[{ path, bytes, type? }]`) as `group`'s private release on `branch`: seal each
 * file as the group's private content (published to the log service as ciphertext), then write
 * the release record to the group's encrypted releases topic. Needs `bind` and the group's key.
 */
export async function publishPrivateRelease(
  app: LogApplicationSession,
  options: PublishPrivateReleaseOptions = {} as PublishPrivateReleaseOptions,
): Promise<PublishedPrivateRelease> {
  if (!mayPublishPrivately(app)) throw fail('private_release_bind_required', 'Publish from the page owner’s device or its agent: publishing needs the bind right.');
  return sealPrivateRelease(app, domainFor(app, options.group ?? 'default'), options);
}

/**
 * Seal a release copied from another page (`copy`: a domain, branch, entry, CSS, params, author
 * time and files with their bytes, from `capturePrivateReleases`) as this page's release of the
 * same domain, under this page's key group for it. A public copy publishes it as public content
 * in its own public domain instead. Needs `bind` and, on a private page, the group's key.
 */
export async function copyPrivateRelease(app: LogApplicationSession, copy: CapturedRelease): Promise<PublishedPrivateRelease> {
  if (!app.can('bind')) throw fail('private_release_bind_required', 'Only the copy’s owner can seal its app.');
  const target = releaseDomains(app).find(d => d.domain === copy?.domain);
  if (!target) throw fail('private_release_group_missing', `This page has no group ${copy?.domain} for the copied app.`);
  return sealPrivateRelease(app, target, copy);
}

async function sealPrivateRelease(
  app: LogApplicationSession,
  target: ReleaseDomain,
  { files, entry, css = [], params = {}, branch = 'main', timestampMs = Date.now(), buildAttestation = null, signal }: Omit<PublishPrivateReleaseOptions, 'group'>,
): Promise<PublishedPrivateRelease> {
  if (typeof branch !== 'string' || !BRANCH.test(branch)) throw fail('publication_branch_invalid', 'Use a publication branch of 1–48 lowercase letters, digits, underscores or dashes.');
  if (!Array.isArray(files) || files.length === 0) throw fail('private_release_invalid', 'A private release needs files.');
  if (files.length > PRIVATE_RELEASE_MAX_FILES) throw fail('private_release_too_large', `A private release has at most ${PRIVATE_RELEASE_MAX_FILES} files.`);
  if (typeof entry !== 'string' || !files.some(f => f.path === entry)) throw fail('private_release_invalid', `The release's entry ${entry} is not one of its files.`);
  // The owner may have let this device in a moment ago
  if (!readsDomain(app, target)) await app.sync().catch(() => {});
  if (!readsDomain(app, target)) throw fail('private_release_group_not_held', 'This device does not hold the group’s key, so it cannot publish its private release.');
  signal?.throwIfAborted?.();
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map(file => ({
    path: file.path,
    bytes: file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes),
    mediaType: file.type ?? typeOf(file.path),
  }));
  // One upload carries them all: a request per file, one after another, took most of a publication
  // over a slow line. A public page's app is public content: what it serves, anyone may read
  const { refs: contents, send } = await storeContentBatch(app, sorted, target.public
    ? { visibility: 'public' }
    : { visibility: 'private', deduplicate: true, ...(target.key === 'default' || target.group === null ? {} : { group: target.group }) });
  signal?.throwIfAborted?.();
  const out: PrivateReleaseFile[] = await Promise.all(sorted.map(async ({ path, bytes, mediaType }, i) => ({
    path, hash: await sha256Hex(bytes), size: bytes.byteLength, type: mediaType, content: JSON.parse(JSON.stringify(contents[i])) as ContentRef,
  })));
  const release: PrivateRelease = {
    entry,
    css: css.filter(c => typeof c === 'string'),
    params: params ?? {},
    treeRoot: await privateReleaseTreeRoot(out),
    timestampMs,
    files: out,
    ...(buildAttestation && typeof buildAttestation === 'object' ? { buildAttestation } : {}),
  };
  const topic = releasesTopic(target.domain);
  const state = releasesState(app, topic);
  const previous = state?.branches?.[branch];
  // The log took a release only with its files, so those of the current one are there
  if (previous?.current?.treeRoot === release.treeRoot && previous.current.entry === release.entry
      && JSON.stringify([previous.current.css, previous.current.params, previous.current.buildAttestation ?? null])
        === JSON.stringify([release.css, release.params, release.buildAttestation ?? null])) {
    return { branch, group: target.key, treeRoot: release.treeRoot, revision: previous.revision, unchanged: true };
  }
  // A small release's files go in the request that writes it (Chronolog puts what an entry declares there first)
  if (sorted.reduce((sum, { bytes }) => sum + bytes.byteLength, 0) > INLINE_RELEASE_BYTES) await send();
  // Readers fetch the ciphertext from the log service: it must be there before the release names it
  // (gathered writes go with it)
  if (app.content.unpublished > 0) await app.sync().catch(() => {});
  if (app.content.unpublished > 0) throw fail('private_release_upload_incomplete', 'The encrypted files did not reach the page host yet. Retry when it is reachable.');
  await ensureReleasesBound(app, target);
  // Readers see it as soon as it reaches them; it is final once the log's signers anchor it
  const op = await app.write(topic, 'publish', { command: 'publish', branch, release });
  const result = await op.materialized();
  if (result.outcome !== 'accepted') throw fail(result.rejectionCode ?? 'private_publication_rejected', `Private release rejected (${result.rejectionCode ?? result.outcome})`);
  // What is written goes out before the shell's release does. Nothing here needs what others wrote meanwhile
  if (!gathersWrites(app)) await app.session.publishPending().catch(() => {});
  return { branch, group: target.key, treeRoot: release.treeRoot, revision: releasesState(app, topic)?.branches?.[branch]?.revision ?? (previous?.revision ?? state?.withdrawn?.[branch] ?? 0) + 1, opId: op.id ?? null, final: false };
}

/** Every private release this device can read: `{ [group]: state }` (`default` for the page's own). */
export function readPrivateReleases(app: LogApplicationSession): Record<string, PrivateReleasesState> {
  const out: Record<string, PrivateReleasesState> = {};
  for (const target of releaseDomains(app)) {
    if (!readsDomain(app, target)) continue;
    const state = releasesState(app, releasesTopic(target.domain));
    if (state && typeof state === 'object' && state.branches && Object.keys(state.branches).length > 0) out[target.key] = state;
  }
  return out;
}

/** Whether `topic` holds a domain's private releases. */
export const isReleasesTopic = (topic: unknown): boolean =>
  topic === RELEASES || (typeof topic === 'string' && topic.endsWith(`/${RELEASES}`));

/**
 * Every private release this device can read, opened for a copy of the page: per domain and
 * branch, its record with each file's bytes (checked against its hash and the release's
 * `treeRoot`). The copy's owner seals them again under the copy's key groups (`copyPrivateRelease`);
 * the bytes travel only inside the copy's seed, sealed to the copy's device.
 * `unreadable`: the releases topics of key groups this device does not hold. With `pageOnly` (a
 * public copy) only the page's own releases come along: a declared key group's stay encrypted,
 * even for a member, and are listed in `withheld`.
 */
export async function capturePrivateReleases(
  app: LogApplicationSession,
  { maxBytes = Infinity, pageOnly = false }: { readonly maxBytes?: number; readonly pageOnly?: boolean } = {},
): Promise<{
  readonly releases: CapturedRelease[];
  readonly unreadable: string[];
  readonly withheld: string[];
  readonly bytes: number;
}> {
  const releases: CapturedRelease[] = [];
  const unreadable: string[] = [];
  const withheld: string[] = [];
  const bindings = app.session.authority?.latest().registers.bindings ?? new Map();
  const domains = privateDomains(app);
  const pageGroup = domains.find(d => d.key === 'default')?.group;
  let bytes = 0;
  for (const target of domains) {
    const topic = releasesTopic(target.domain);
    if (!bindings.has(topic)) continue;
    if (pageOnly && target.group !== pageGroup) { withheld.push(topic); continue; }
    if (!app.holdsGroup(target.group)) { unreadable.push(topic); continue; }
    const branches = releasesState(app, topic)?.branches ?? {};
    for (const branch of Object.keys(branches).sort()) {
      const record = branches[branch]?.current;
      if (!record || !Array.isArray(record.files)) continue;
      const read = await privateReleaseReader(app, record);
      const files: OpenedFile[] = [];
      for (const file of record.files) {
        bytes += file.size;
        if (bytes > maxBytes) throw fail('PAGE_FORK_TOO_LARGE', 'This page’s app is too large to copy.');
        const opened = (await read(file.path)) as OpenedFile; // `read` answers every path of `record.files`
        files.push({ path: file.path, type: file.type, bytes: opened.bytes });
      }
      releases.push({
        domain: target.domain, branch, entry: record.entry, css: record.css ?? [], params: record.params ?? {},
        timestampMs: Number(record.timestampMs) || 0,
        ...(record.buildAttestation ? { buildAttestation: record.buildAttestation } : {}),
        files,
      });
    }
  }
  return { releases, unreadable, withheld, bytes };
}

/**
 * The release `record` names: a current one as the log keeps it, or an earlier one a caller kept
 * (a rollback). An earlier record only names content: opening it still rebuilds its `treeRoot`
 * from its files and checks each file's hash, and reads only content this device can decrypt.
 */
function knownRelease(app: LogApplicationSession, record: PrivateRelease | null | undefined): PrivateRelease {
  for (const state of Object.values(readPrivateReleases(app))) {
    for (const entry of Object.values(state.branches)) if (entry?.current?.treeRoot === record?.treeRoot) return entry.current;
  }
  const file = (f: PrivateReleaseFile): boolean => Boolean(
    f && typeof f.path === 'string' && /^[0-9a-f]{64}$/u.test(f.hash ?? '') && Number.isSafeInteger(f.size) && f.size >= 0 &&
    typeof f.type === 'string' && contentIdOf(f.content) !== undefined,
  );
  if (!record || typeof record.treeRoot !== 'string' || typeof record.entry !== 'string' || !Array.isArray(record.files) ||
      record.files.length === 0 || record.files.length > PRIVATE_RELEASE_MAX_FILES || !record.files.every(file) ||
      !record.files.some(f => f.path === record.entry))
    throw fail('private_release_unknown', 'That private release is not one this device can read.');
  return { entry: record.entry, css: Array.isArray(record.css) ? record.css.filter(c => typeof c === 'string') : [],
    params: record.params && typeof record.params === 'object' ? record.params : {}, treeRoot: record.treeRoot,
    timestampMs: Number(record.timestampMs) || 0, files: record.files };
}

/** Bounded in-memory cache of opened/in-flight private releases per session (deduplicates prewarm + open). */
const OPENED_RELEASE_CACHE = new WeakMap<LogApplicationSession, Map<string, Promise<OpenedPrivateRelease>>>();
const OPENED_RELEASE_CACHE_MAX = 2;

function getOpenedCache(app: LogApplicationSession): Map<string, Promise<OpenedPrivateRelease>> {
  let cache = OPENED_RELEASE_CACHE.get(app);
  if (!cache) OPENED_RELEASE_CACHE.set(app, cache = new Map());
  return cache;
}

// Chronolog 0.7.2 caps `fetchContent` roots at 16 (`CONTENT_FETCH_LIMIT_EXCEEDED:roots`).
const PACK_MAX_ROOTS = 16;

/**
 * Batch-prefetch all missing CAS roots (manifests + linked ciphertext chunks) for `files` in
 * closure-enabled `fetchContent` RPCs instead of 2 × N serial round trips per file.
 */
async function prefetchReleaseContent(app: LogApplicationSession, files: readonly PrivateReleaseFile[]): Promise<void> {
  if (typeof app?.session?.fetchContent !== 'function' || !app?.cas?.getMany) return;
  const ids = [...new Set(files.map(f => contentIdOf(f?.content)).filter((id): id is string => id !== undefined))];
  if (ids.length === 0) return;
  // A file is here once its manifest and all that names are: a device often holds the manifests alone
  // (whatever read the release's record brought them), and would then fetch the files one after another
  const held = async (hashes: readonly string[]) => app.cas.getMany(hashes, 'public', { view: true }).catch(() => hashes.map(() => null));
  const missing: string[] = [];
  const named: string[] = [];
  for (const [i, node] of (await held(ids)).entries()) {
    if (node === null) missing.push(ids[i]!);
    else named.push(...node.links);
  }
  const parts = [...new Set(named)];
  for (const [i, node] of (await held(parts)).entries()) if (node === null) missing.push(parts[i]!);
  if (missing.length === 0) return;
  // Pass `isPublic: true` so checkpoint-booted private pages don't fail Chronolog's `askable()`
  // filter (encrypted release manifests live in public ciphertext CAS). Batch in groups of <= 4
  // roots so Chronolog's `packEligible` path streams manifests + ciphertext chunks in bulk packs.
  const batches: string[][] = [];
  for (let i = 0; i < missing.length; i += PACK_MAX_ROOTS) batches.push(missing.slice(i, i + PACK_MAX_ROOTS));
  await Promise.all(
    batches.map(batch =>
      (app.session.fetchContent as (hashes: string[], signal?: AbortSignal, opts?: { isPublic?: boolean }) => Promise<unknown>)(
        batch,
        undefined,
        { isPublic: true },
      ).catch((error: { readonly code?: unknown; readonly message?: unknown }) => {
        // Each file is then asked for when it is read, which says so if it cannot be had
        globalThis.performance?.mark?.('tendril:private-release:prefetch-failed', { detail: { code: String(error?.code ?? error?.message ?? error).split(':')[0]!.slice(0, 80) } });
      }),
    ),
  );
}

const CODE_FILE_RE = /\.(?:m?js|css|html?)$/iu;

/**
 * Open `release` (a record from `readPrivateReleases`): checks its `treeRoot` against its files,
 * reads the entry, `app.html` and the CSS, then code/markup files before other assets up to
 * `eagerBytes` each until they total `eagerTotalBytes`, each verified by its SHA-256. Every other
 * file is read on demand (`readFile`).
 */
export async function openPrivateRelease(
  app: LogApplicationSession,
  release: PrivateRelease,
  { eagerBytes = EAGER_FILE_BYTES, eagerTotalBytes = EAGER_TOTAL_BYTES }: { readonly eagerBytes?: number; readonly eagerTotalBytes?: number } = {},
): Promise<OpenedPrivateRelease> {
  const cacheable = eagerBytes === EAGER_FILE_BYTES && eagerTotalBytes === EAGER_TOTAL_BYTES && typeof release?.treeRoot === 'string';
  const cache = cacheable && app && typeof app === 'object' ? getOpenedCache(app) : null;
  const opening = cache?.get(release.treeRoot);
  if (opening) return opening;
  const run = (async (): Promise<OpenedPrivateRelease> => {
    const needed = (f: PrivateReleaseFile): boolean => f.path === release.entry || f.path === 'app.html' || (release.css ?? []).includes(f.path);
    // Prioritize code/markup/styles before large binary/data assets so JS modules aren't evicted to `lazy`.
    const optional = release.files.filter(f => !needed(f));
    const prioritized = [
      ...optional.filter(f => CODE_FILE_RE.test(f.path)),
      ...optional.filter(f => !CODE_FILE_RE.test(f.path)),
    ];
    let budget = eagerTotalBytes;
    const chosen = new Set<string>(release.files.filter(needed).map(f => f.path));
    for (const f of prioritized) {
      if (f.size > eagerBytes || f.size > budget) continue;
      budget -= f.size;
      chosen.add(f.path);
    }
    const eager = release.files.filter(f => chosen.has(f.path));
    // Overlap treeRoot verification with the batched content closure fetch for all eager files.
    const [readFile] = await Promise.all([
      privateReleaseReader(app, release),
      prefetchReleaseContent(app, eager),
    ]);
    // Decrypt and SHA-256 verify eager files sequentially once blobs are prefetched into CAS:
    // each `app.content.get` updates the local CAS retention catalogue, so firing N reads in
    // parallel collides on the single retention revision (`CONTENT_CACHE_CONTENTION` 25-100ms sleeps).
    const files: OpenedFile[] = [];
    for (const f of eager) files.push((await readFile(f.path)) as OpenedFile);
    const opened = new Set(files.map(f => f.path));
    return {
      treeRoot: release.treeRoot, entry: release.entry, css: release.css ?? [], params: release.params ?? {},
      files, lazy: release.files.filter(f => !opened.has(f.path)).map(f => ({ path: f.path, size: f.size, type: f.type })),
      readFile,
    };
  })();
  if (cache) {
    cache.set(release.treeRoot, run);
    if (cache.size > OPENED_RELEASE_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    run.catch(() => { if (cache.get(release.treeRoot) === run) cache.delete(release.treeRoot); });
  }
  return run;
}

/**
 * Speculatively pre-fetch and decrypt the default resolved private release in the Worker right
 * after `openLogPage` finishes so `privatePub.open` from the tab resolves from Worker RAM.
 */
export function prewarmPrivateRelease(app: LogApplicationSession): Promise<OpenedPrivateRelease> | null {
  try {
    const publicationsByGroup = readPrivateReleases(app);
    const resolved = resolveEncryptedBranch({ publicationsByGroup, ...selfAdmissionContext(app) });
    if (!resolved?.record) return null;
    const p = openPrivateRelease(app, resolved.record);
    p.catch(() => {});
    return p;
  } catch {
    return null;
  }
}

const READER_CACHE = new WeakMap<LogApplicationSession, Map<string, Promise<(path: string) => Promise<OpenedFile | null>>>>();

/**
 * Read one file of `release` by path (null if it has none), verified by its SHA-256.
 * Cached per `(app, treeRoot)` so lazy `privatePub.readFile` calls do not re-hash the full tree.
 */
async function privateReleaseReader(
  app: LogApplicationSession,
  release: PrivateRelease,
): Promise<(path: string) => Promise<OpenedFile | null>> {
  const key = typeof release?.treeRoot === 'string' && app && typeof app === 'object' ? release.treeRoot : null;
  let map = key ? READER_CACHE.get(app) : undefined;
  const cached = key ? map?.get(key) : undefined;
  if (cached) return cached;
  const buildReader = (async (): Promise<(path: string) => Promise<OpenedFile | null>> => {
    if (release.treeRoot !== await privateReleaseTreeRoot(release.files)) throw fail('private_release_tree_mismatch', 'The release files do not rebuild its treeRoot.');
    const byPath = new Map(release.files.map(f => [f.path, f]));
    return async path => {
      const file = byPath.get(path);
      if (!file) return null;
      // Tabs reopening together can exhaust the local cache's immediate
      // revision retries. Yield before retrying only this immutable read.
      let bytes: Uint8Array | null;
      for (let attempt = 0; ; attempt++) {
        try {
          bytes = await app.content.get(file.content, { expectedBytes: file.size });
          break;
        } catch (error) {
          if ((error as { readonly message?: string } | null | undefined)?.message !== 'CONTENT_CACHE_CONTENTION' || attempt >= 2) throw error;
          await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 25 : 100));
          app.signal?.throwIfAborted?.();
        }
      }
      if (!(bytes instanceof Uint8Array)) throw fail('private_content_missing', `Private file ${path} is not available yet.`);
      if (bytes.byteLength !== file.size || await sha256Hex(bytes) !== file.hash) throw fail('private_content_mismatch', `Private file ${path} failed its integrity check.`);
      return { path, bytes, type: file.type };
    };
  })();
  if (key) {
    if (!map) { map = new Map(); READER_CACHE.set(app, map); }
    map.set(key, buildReader);
    if (map.size > 4) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    buildReader.catch(() => { if (map?.get(key) === buildReader) map.delete(key); });
  }
  return buildReader;
}

/** Default number of recent releases returned by `privateReleaseHistory`. */
export const DEFAULT_PRIVATE_RELEASE_HISTORY_LIMIT = 64;
/** Maximum number of recent releases returned by `privateReleaseHistory`. */
export const MAX_PRIVATE_RELEASE_HISTORY_LIMIT = 256;
/** Maximum commands of the release domain scanned when walking back from the tip (`privateReleaseHistory`). */
const MAX_RELEASE_HISTORY_SCAN = 4096;

/**
 * `group`'s recent private releases of `branch` this device can read, oldest first, walking back
 * from the tip of its encrypted releases domain (bounded by `limit` and a fixed scan cap): each
 * accepted publish, with the revision the releases program gave it and its author time as
 * `publishedAtMs`.
 */
export async function privateReleaseHistory(
  app: LogApplicationSession,
  { group = 'default', branch = 'main', limit = DEFAULT_PRIVATE_RELEASE_HISTORY_LIMIT }: { readonly group?: string; readonly branch?: string; readonly limit?: number } = {},
): Promise<(PrivateRelease & { readonly revision: number; readonly publishedAtMs: number | null })[]> {
  const target = domainFor(app, group);
  if (!readsDomain(app, target)) return [];
  const topic = releasesTopic(target.domain);
  const state = releasesState(app, topic);
  if (!state || typeof state !== 'object') return [];
  const max = Math.max(1, Math.min(MAX_PRIVATE_RELEASE_HISTORY_LIMIT, Math.floor(Number.isFinite(limit) ? limit : DEFAULT_PRIVATE_RELEASE_HISTORY_LIMIT)));
  const currentEntry = state.branches?.[branch];
  const latestRevision = currentEntry?.revision ?? state.withdrawn?.[branch] ?? 0;
  const matched: { readonly release: PrivateRelease; readonly publishedAtMs: number | null }[] = [];
  const seenFacts = new Set<string>();
  let scanned = 0;

  type HistoryCommandLike = {
    readonly factId?: string;
    readonly authorTimeMs: number | null;
    readonly parts: readonly { readonly topic: string; readonly outcome?: string; readonly input?: unknown }[];
  };

  const take = (command: HistoryCommandLike): boolean => {
    if (typeof command.factId === 'string') {
      if (seenFacts.has(command.factId)) return false;
      seenFacts.add(command.factId);
    }
    scanned += 1;
    // Parts within one command execute in order; walk them in reverse so newest comes first
    for (let p = command.parts.length - 1; p >= 0; p--) {
      const part = command.parts[p]!;
      const input = part.input as ReleaseCommand | undefined; // The releases program accepted it
      if (part.topic !== topic || part.outcome !== 'accepted' || input?.branch !== branch) continue;
      if (input.command === 'publish') {
        matched.push({ release: input.release, publishedAtMs: command.authorTimeMs });
        if (matched.length >= max || (latestRevision > 0 && matched.length >= latestRevision)) return true;
      }
    }
    return scanned >= MAX_RELEASE_HISTORY_SCAN;
  };

  if (typeof app.session?.finalCommands === 'function') {
    const provisional = typeof app.session.provisionalCommands === 'function' ? app.session.provisionalCommands(target.domain) : [];
    let done = false;
    for (let i = provisional.length - 1; i >= 0 && !done; i--) done = take(provisional[i]!);
    let before: { readonly authorTimeMs: number; readonly factId: string } | undefined;
    let loadedEarlier = false;
    while (!done) {
      const page = app.session.finalCommands(target.domain, { ...(before !== undefined ? { before } : {}), limit: 256, last: true });
      if (page.length === 0) {
        if (!loadedEarlier && typeof app.session.lacksEarlier === 'function' && app.session.lacksEarlier(target.domain) && scanned < MAX_RELEASE_HISTORY_SCAN) {
          loadedEarlier = true;
          await app.session.holdEarlier(target.domain);
          continue;
        }
        break;
      }
      for (let i = page.length - 1; i >= 0 && !done; i--) done = take(page[i]!);
      const first = page[0]!;
      before = { authorTimeMs: first.authorTimeMs ?? 0, factId: first.factId };
    }
  } else {
    const page = await app.history({ topics: [topic], limit: Math.min(256, max), tail: true });
    for (let i = page.commands.length - 1; i >= 0; i--) if (take(page.commands[i]!)) break;
  }

  if (matched.length === 0) {
    return currentEntry?.current
      ? [{ ...currentEntry.current, revision: currentEntry.revision, publishedAtMs: currentEntry.current.timestampMs ?? null }]
      : [];
  }

  const out: (PrivateRelease & { readonly revision: number; readonly publishedAtMs: number | null })[] = [];
  for (let i = matched.length - 1; i >= 0; i--) {
    const item = matched[i]!;
    const revision = latestRevision > 0 ? latestRevision - i : matched.length - i;
    out.push({ ...item.release, revision, publishedAtMs: item.publishedAtMs });
  }
  return out;
}

/** Make an earlier release of `branch` (`privateReleaseHistory`) its current one again, as a new revision. Needs the right to publish. */
export async function restorePrivateRelease(
  app: LogApplicationSession,
  release: PrivateRelease,
  { group = 'default', branch = 'main' }: { readonly group?: string; readonly branch?: string } = {},
): Promise<PublishedPrivateRelease> {
  if (!mayPublishPrivately(app)) throw fail('private_release_bind_required', 'Publish from the page owner’s device or its agent: publishing needs the bind right.');
  const target = domainFor(app, group), topic = releasesTopic(target.domain), { entry, css, params, treeRoot, timestampMs, files, buildAttestation } = release;
  // Its files have to be there still, and be what it says
  await (await privateReleaseReader(app, release))(entry);
  await ensureReleasesBound(app, target);
  const op = await app.write(topic, 'publish', { command: 'publish', branch, release: { entry, css, params, treeRoot, timestampMs, files, ...(buildAttestation ? { buildAttestation } : {}) } });
  const result = await op.materialized();
  if (result.outcome !== 'accepted') throw fail(result.rejectionCode ?? 'private_publication_rejected', `Private release rejected (${result.rejectionCode ?? result.outcome})`);
  return { branch, group: target.key, treeRoot, revision: releasesState(app, topic)?.branches?.[branch]?.revision ?? 0, opId: op.id ?? null, final: false };
}

/** Withdraw `group`'s private release of `branch` (needs `bind`); false when it has none. */
export async function unpublishPrivateRelease(
  app: LogApplicationSession,
  { group = 'default', branch }: { readonly group?: string; readonly branch?: string } = {},
): Promise<{ readonly unpublished: boolean; readonly branch: string }> {
  if (!mayPublishPrivately(app)) throw fail('private_release_bind_required', 'Withdraw from the page owner’s device or its agent: it needs the bind right.');
  if (typeof branch !== 'string' || !BRANCH.test(branch)) throw fail('publication_branch_invalid', 'Use a publication branch of 1–48 lowercase letters, digits, underscores or dashes.');
  const target = domainFor(app, group);
  const topic = releasesTopic(target.domain);
  if (!releasesState(app, topic)?.branches?.[branch]) return { unpublished: false, branch };
  await ensureReleasesBound(app, target);
  const result = await (await app.write(topic, 'unpublish', { command: 'unpublish', branch })).materialized();
  await app.sync().catch(() => {});
  if (result.outcome !== 'accepted') throw fail(result.rejectionCode ?? 'private_publication_rejected', `Withdrawing the private release was refused (${result.rejectionCode ?? result.outcome})`);
  return { unpublished: true, branch };
}

/**
 * Set or clear an encrypted participant/invite branch route inside `group`'s releases topic
 * (`account:<id>`, `pk:<hex>`, `invite:<id>`, `link:<id>` -> `branch` or `null` to clear).
 * Branch names stay encrypted under the group's epoch key and never reach the host.
 */
export async function setPrivateReleaseRoute(
  app: LogApplicationSession,
  { target, branch = null, group = 'default' }: { readonly target?: string; readonly branch?: string | null; readonly group?: string } = {},
): Promise<{ readonly target: string; readonly branch: string | null; readonly group: string; readonly opId: string | null }> {
  if (!app.can('bind')) throw fail('private_release_bind_required', 'Routing private branches requires an administrator device or agent (bind right).');
  if (typeof target !== 'string' || !ROUTE_KEY.test(target)) throw fail('route_key_invalid', 'Route account:<id>, pk:<key>, invite:<id>, or link:<id>.');
  if (branch !== null && (typeof branch !== 'string' || !BRANCH.test(branch))) {
    throw fail('publication_branch_invalid', 'Use a publication branch of 1–48 lowercase letters, digits, underscores or dashes.');
  }
  const targetDomain = domainFor(app, group);
  if (!readsDomain(app, targetDomain)) throw fail('private_release_group_not_held', 'This device does not hold the group’s key.');
  const topic = await ensureReleasesBound(app, targetDomain);
  const op = await app.write(topic, 'route', { command: 'route', target, branch });
  const result = await op.materialized();
  if (result.outcome !== 'accepted') throw fail(result.rejectionCode ?? 'private_publication_rejected', `Private branch route rejected (${result.rejectionCode ?? result.outcome})`);
  await app.sync().catch(() => {});
  return { target, branch, group: targetDomain.key, opId: op.id ?? null };
}

/**
 * Set the default branch inside `group`'s encrypted releases topic (`tendriller.releases`).
 */
export async function setPrivateDefaultBranch(
  app: LogApplicationSession,
  { branch, group = 'default' }: { readonly branch?: string; readonly group?: string } = {},
): Promise<{ readonly defaultBranch: string; readonly group: string; readonly opId: string | null }> {
  if (!app.can('bind')) throw fail('private_release_bind_required', 'Setting the default private branch requires an administrator device or agent (bind right).');
  if (typeof branch !== 'string' || !BRANCH.test(branch)) {
    throw fail('publication_branch_invalid', 'Use a publication branch of 1–48 lowercase letters, digits, underscores or dashes.');
  }
  const targetDomain = domainFor(app, group);
  if (!readsDomain(app, targetDomain)) throw fail('private_release_group_not_held', 'This device does not hold the group’s key.');
  const topic = await ensureReleasesBound(app, targetDomain);
  const op = await app.write(topic, 'setDefaultBranch', { command: 'setDefaultBranch', branch });
  const result = await op.materialized();
  if (result.outcome !== 'accepted') throw fail(result.rejectionCode ?? 'private_publication_rejected', `Private default branch update rejected (${result.rejectionCode ?? result.outcome})`);
  await app.sync().catch(() => {});
  return { defaultBranch: branch, group: targetDomain.key, opId: op.id ?? null };
}

/** Whether the page's own domain is private (encrypted). */
export const isPrivatePage = (app: LogApplicationSession): boolean =>
  privateDomains(app).some(d => d.key === 'default');

/**
 * Seal `release` (a record of `group`'s releases) for this device to open later, when its log no
 * longer names it (a device started from a checkpoint holds no older command, and the releases
 * program keeps only each branch's current release). The record is sealed like the release's files,
 * under the group's key, and kept in this device's local content store only (pinned, never sent to
 * the log service). Returns its reference; the page keeps the references (`rememberRelease`).
 */
export async function sealRememberedRelease(
  app: LogApplicationSession,
  { release, group = 'default' }: { readonly release?: PrivateRelease; readonly group?: string } = {},
): Promise<ContentRef> {
  const target = domainFor(app, group);
  if (target.public || !readsDomain(app, target)) throw fail('private_release_group_not_held', 'This device does not hold the group’s key.');
  const record = knownRelease(app, release);
  const bytes = new TextEncoder().encode(JSON.stringify(record));
  const store = await app.content.store();
  const ref = await store.put(bytes, { visibility: 'private', deduplicate: true, durability: 'peer-only', mediaType: 'application/json',
    ...(target.key === 'default' || target.group === null ? {} : { group: target.group }) });
  await store.pin(ref);
  return JSON.parse(JSON.stringify(ref)) as ContentRef;
}

/** The release `ref` seals on this device (`sealRememberedRelease`), or null when it is not here or this device cannot open it. */
export async function openRememberedRelease(
  app: LogApplicationSession,
  { ref }: { readonly ref?: ContentRef } = {},
): Promise<PrivateRelease | null> {
  try {
    const store = await app.content.store();
    const bytes = await store.get(ref as ContentRef, { localOnly: true });
    return bytes instanceof Uint8Array ? knownRelease(app, JSON.parse(new TextDecoder().decode(bytes)) as PrivateRelease) : null;
  } catch { return null; }
}

/** Stop keeping a remembered release on this device. */
export async function forgetRememberedRelease(
  app: LogApplicationSession,
  { ref }: { readonly ref?: ContentRef } = {},
): Promise<boolean> {
  try { await (await app.content.store()).unpin(ref as ContentRef); } catch { /* Not held. */ }
  return true;
}

/**
 * The private release methods a page's owner serves (the page Worker, the agent program):
 * `privatePub.meta|publish|list|history|unpublish|open|readFile`.
 */
export function privateReleaseExtensions(app: LogApplicationSession) {
  return {
    /** Each checks its options. */
    methods: {
      'privatePub.meta': () => ({
        privateLog: isPrivatePage(app),
        paranoid: app.admissionMode === 'approval',
        hasPublicShell: (() => {
          const files = app.releases()?.main?.files;
          return Boolean(files && Object.hasOwn(files, 'shell.mjs'));
        })(),
      }),
      'privatePub.publish': (options: PublishPrivateReleaseOptions) => publishPrivateRelease(app, options ?? undefined),
      'privatePub.list': () => ({ publicationsByGroup: readPrivateReleases(app), ...selfAdmissionContext(app) }),
      'privatePub.route': (options: Parameters<typeof setPrivateReleaseRoute>[1]) => setPrivateReleaseRoute(app, options ?? {}),
      'privatePub.defaultBranch': (options: Parameters<typeof setPrivateDefaultBranch>[1]) => setPrivateDefaultBranch(app, options ?? {}),
      'privatePub.history': (options: Parameters<typeof privateReleaseHistory>[1]) => privateReleaseHistory(app, options ?? {}),
      'privatePub.unpublish': (options: Parameters<typeof unpublishPrivateRelease>[1]) => unpublishPrivateRelease(app, options ?? {}),
      'privatePub.open': async ({ release }: { readonly release?: PrivateRelease } = {}) => {
        const { readFile: _read, ...opened } = await openPrivateRelease(app, knownRelease(app, release));
        return opened;
      },
      'privatePub.readFile': async ({ release, path }: { readonly release?: PrivateRelease; readonly path?: string } = {}) =>
        (await privateReleaseReader(app, knownRelease(app, release)))(path ?? ''),
      'privatePub.remember': (options: Parameters<typeof sealRememberedRelease>[1]) => sealRememberedRelease(app, options ?? {}),
      'privatePub.recall': (options: Parameters<typeof openRememberedRelease>[1]) => openRememberedRelease(app, options ?? {}),
      'privatePub.forget': (options: Parameters<typeof forgetRememberedRelease>[1]) => forgetRememberedRelease(app, options ?? {}),
    },
    access: {
      'privatePub.meta': 'read',
      'privatePub.publish': 'write',
      'privatePub.list': 'read',
      'privatePub.route': 'write',
      'privatePub.defaultBranch': 'write',
      'privatePub.history': 'read',
      'privatePub.unpublish': 'write',
      'privatePub.open': 'read',
      'privatePub.remember': 'read',
      'privatePub.recall': 'read',
      'privatePub.forget': 'read',
      'privatePub.readFile': 'read',
    } as Record<string, 'read' | 'write'>,
  };
}
