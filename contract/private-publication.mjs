// Private releases of a private page, on its log.
//
// A private page's public release (the log's `release` register for `main`) is only the generic
// Tendriller boot shell, Worker and shared runtime chunks. The page's own app (its HTML, modules,
// CSS, private params and assets) is a private release of a key group:
//
// - every file is the group's private content (`app.content.put(bytes, { visibility: 'private',
//   group })`): sealed under the group's epoch key, its ciphertext published to the log service as
//   public CAS nodes no one without the key can read. `files[].content` names it.
// - the release record (paths, hashes, the content references, entry, CSS and params) is the
//   state of the domain's encrypted topic `tendriller.releases` (`tendriller.releases.<domain>` for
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
/** @import { DomainRecord, LogApplicationSession } from '@chronolog/peer-session' */
/** @import { ContentAddressedStore } from '@chronolog/peer-session/kernel' */
/** @typedef {import('./content-batch.mjs').ContentRef} ContentRef */

/**
 * One file of a private release: `content` names its bytes (private content, or on a public page a public blob).
 * @typedef {{ readonly path: string, readonly hash: string, readonly size: number, readonly type: string, readonly content: ContentRef }} PrivateReleaseFile
 */
/**
 * @typedef {{
 *   readonly entry: string,
 *   readonly css: readonly string[],
 *   readonly params: Record<string, unknown>,
 *   readonly treeRoot: string,
 *   readonly timestampMs: number,
 *   readonly files: readonly PrivateReleaseFile[],
 *   readonly buildAttestation?: object,
 * }} PrivateRelease
 */
/**
 * A releases topic's state (`RELEASES_SOURCE`).
 * @typedef {{
 *   readonly branches: Readonly<Record<string, { readonly current: PrivateRelease, readonly revision: number }>>,
 *   readonly routes?: Readonly<Record<string, string>>,
 *   readonly defaultBranch?: string,
 * }} PrivateReleasesState
 */
/** @typedef {{ readonly path: string, readonly bytes: Uint8Array, readonly type: string }} OpenedFile */
/**
 * `group`: `default` (the page's own key group), a declared group's id, or its label.
 * @typedef {{
 *   readonly files: readonly { readonly path: string, readonly bytes: Uint8Array | ArrayBuffer, readonly type?: string }[],
 *   readonly entry: string,
 *   readonly css?: readonly string[],
 *   readonly params?: Record<string, unknown>,
 *   readonly group?: string,
 *   readonly branch?: string,
 *   readonly timestampMs?: number,
 *   readonly buildAttestation?: unknown,
 *   readonly signal?: AbortSignal,
 * }} PublishPrivateReleaseOptions
 */
/**
 * @typedef {{
 *   readonly treeRoot: string,
 *   readonly entry: string,
 *   readonly css: readonly string[],
 *   readonly params: Record<string, unknown>,
 *   readonly files: readonly OpenedFile[],
 *   readonly lazy: readonly { readonly path: string, readonly size: number, readonly type: string }[],
 *   readFile(path: string): Promise<OpenedFile | null>,
 * }} OpenedPrivateRelease
 */
/**
 * A release opened for a copy of the page (`capturePrivateReleases`), sealed again by `copyPrivateRelease`.
 * @typedef {{
 *   readonly domain: string,
 *   readonly branch: string,
 *   readonly entry: string,
 *   readonly css: readonly string[],
 *   readonly params: Record<string, unknown>,
 *   readonly timestampMs: number,
 *   readonly buildAttestation?: object,
 *   readonly files: readonly OpenedFile[],
 * }} CapturedRelease
 */
/**
 * What publishing resolves to.
 * @typedef {{ readonly branch: string, readonly group: string, readonly treeRoot: string, readonly revision: number, readonly unchanged?: true, readonly opId?: string | null, readonly final?: false }} PublishedPrivateRelease
 */
/** A domain that keeps app releases (`releaseDomains`): `group` is null for a public one. @typedef {{ readonly domain: string, readonly key: string, readonly group: string | null, readonly public?: true }} ReleaseDomain */
/** @typedef {{ readonly group: string, readonly branch: string, readonly isDefaultGroup: boolean, readonly isDefaultBranch: boolean, readonly record: PrivateRelease, readonly routes: Readonly<Record<string, string>> }} ReleaseCandidate */
/** A command of a releases topic, as the log's history keeps it. @typedef {{ readonly command?: string, readonly branch?: string, readonly release: PrivateRelease }} ReleaseCommand */

/** @param {DomainRecord | undefined} record */
const domainLabel = record => (record === undefined ? undefined : record.privacy?.content === 'public' ? 'public' : record.privacy?.content?.group);
/** @type {Promise<typeof import('@chronolog/peer-session/kernel')> | null} */
let kernelModPromise = null;
const loadKernelMod = () => (kernelModPromise ??= import('@chronolog/peer-session/kernel'));
/** @param {ContentAddressedStore} cas @param {Readonly<Record<string, string>>} imports */
async function contentImports(cas, imports) {
  const { seedStandardModules } = await loadKernelMod();
  /** @type {Record<string, string>} */
  const map = { ...(await seedStandardModules(cas)) };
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

const HEX32 = /^[0-9a-f]{64}$/u;
const BRANCH = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const ROUTE_KEY = /^(?:account:.{1,256}|pk:[0-9a-f]{64,4096}|invite:[0-9a-f]{32,64}|link:.{1,256})$/u;
/** @param {string} code @param {string} message */
const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * The releases program: an administrator publishes (or unpublishes) a branch's private release,
 * sets encrypted participant/invite routes, or updates the group's default branch.
 * Its state is `{ branches: { [branch]: { current, revision } }, routes?: { [target]: branch }, defaultBranch?: string }`.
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
      const revision = (previous?.revision ?? 0) + 1;
      return { ok: true, state: { ...current, branches: { ...current.branches, [input.branch]: { current: input.release, revision } } } };
    }
    if (input.command === 'unpublish') {
      if (!previous) return { ok: false, code: 'private_release_branch_unknown' };
      const branches = { ...current.branches };
      delete branches[input.branch];
      return { ok: true, state: { ...current, branches } };
    }
    return { ok: false, code: 'private_release_command_unknown' };
  },
  query(state) { return state; },
};
`;

/** The encrypted topic holding a domain's private releases. @param {string} domain */
export const releasesTopic = domain => (domain === 'app' ? 'tendriller.releases' : `tendriller.releases.${domain}`);

/** @param {Uint8Array | ArrayBuffer} bytes */
export async function sha256Hex(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (view)));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/** @param {string} path @returns {string} */
function typeOf(path) {
  const ext = path.split('.').at(-1);
  return (/** @type {Record<string, string>} */ ({ html: 'text/html; charset=utf-8', mjs: 'text/javascript', js: 'text/javascript', json: 'application/json', wasm: 'application/wasm',
    css: 'text/css', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8' }))[ext ?? ''] ?? 'application/octet-stream';
}

/** The content id a release file names: its private content's id, or its public blob's hash. @param {{ readonly id?: string, readonly visibility?: string, readonly hash?: string } | null | undefined} content */
const contentIdOf = content => (content?.id && HEX32.test(content.id) ? content.id
  : content?.visibility === 'public' && HEX32.test(content.hash ?? '') ? content.hash : undefined);

/** The prefix of a private release's identity (`tree:sha256-<hex>`): not a content reference, as no node is stored. */
export const PRIVATE_TREE_PREFIX = 'tree:sha256-';

/**
 * A private release's identity: the hash of the `chronolog-tree/v1` of its files (path -> its
 * content manifest), as `tree:sha256-<hex>`. The node is never stored or published (its entries
 * are the private paths); a `cas:` spelling would make the sealed record name content that exists
 * nowhere (`content:undeclared`).
 * @param {readonly PrivateReleaseFile[]} files
 */
export async function privateReleaseTreeRoot(files) {
  const { computeCasHash, encodeTreeNode } = await loadKernelMod();
  /** @type {Record<string, string>} */
  const entries = {};
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const id = contentIdOf(file?.content);
    if (!id) throw fail('private_release_invalid', `File ${file?.path} names no content.`);
    entries[file.path] = `cas:sha256-${id}`;
  }
  const node = encodeTreeNode({ format: 'chronolog-tree/v1', entries });
  return `${PRIVATE_TREE_PREFIX}${computeCasHash(node.bytes, node.links)}`;
}

/**
 * The private domains of a page log: `key` is `default` for the page's own domain, else the
 * declared group's id; `group` is the domain's key group.
 * @param {LogApplicationSession} app
 */
function privateDomains(app) {
  return (app.session.domains ?? []).flatMap(spec => {
    const group = domainLabel(spec);
    return group && HEX32.test(group) ? [{ domain: spec.domain, group, key: spec.isDefaultDomain ? 'default' : group }] : [];
  });
}

/**
 * The domains a page keeps app releases in: its private domains, or on a public page its own
 * public domain (`public: true`, no key group), whose release anyone reads.
 * @param {LogApplicationSession} app
 * @returns {ReleaseDomain[]}
 */
function releaseDomains(app) {
  const domains = privateDomains(app);
  if (domains.some(d => d.key === 'default')) return domains;
  const own = (app.session.domains ?? []).find(spec => spec.isDefaultDomain && domainLabel(spec) === 'public');
  return own ? [...domains, { domain: own.domain, group: null, key: 'default', public: true }] : domains;
}

/** Whether this device reads a release domain's files: any device a public one, a key group's holders a private one. @param {LogApplicationSession} app @param {ReleaseDomain} target */
const readsDomain = (app, target) => target.group === null || app.holdsGroup(target.group);

/** @param {LogApplicationSession} app @param {string} [group] */
function domainFor(app, group = 'default') {
  const domains = releaseDomains(app);
  const found = group === 'default' ? domains.find(d => d.key === 'default')
    : domains.find(d => d.group === group || d.domain === `g-${group}`);
  if (!found) {
    if (!domains.length) throw fail('encrypted_publication_unsupported', 'Encrypted publication needs a private page.');
    throw fail('group_unknown', `Key group "${group}" is not one of this page's groups.`);
  }
  return found;
}

/**
 * Synchronous admission identity of this device on the page log, used to match encrypted
 * participant/invite routes (`account:<id>`, `pk:<hex>`, `invite:<id>`) without querying the host.
 * @param {LogApplicationSession} app
 * @returns {{ readonly selfPublicKey?: string, readonly selfAccountId?: string, readonly selfInviteId?: string, readonly selfInviteIds?: readonly string[] }}
 */
export function selfAdmissionContext(app) {
  const selfPublicKey = typeof app?.id === 'string' && app.id
    ? app.id
    : null;
  const registers = app?.session?.authority?.latest?.()?.registers ?? null;
  // The account the log binds this device's key to, if any
  const selfAccountId = (selfPublicKey ? registers?.accounts?.get?.(selfPublicKey) : null) ?? null;
  /** @typedef {{ readonly inviteId: string, readonly exp: number }} OwnInvite */
  /** @type {OwnInvite[]} */
  const directActive = [], /** @type {OwnInvite[]} */ directRevoked = [], /** @type {OwnInvite[]} */ accountActive = [], /** @type {OwnInvite[]} */ accountRevoked = [];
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
  /** @param {OwnInvite} a @param {OwnInvite} b */
  const byNewest = (a, b) => b.exp - a.exp || (a.inviteId < b.inviteId ? -1 : a.inviteId > b.inviteId ? 1 : 0);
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
 * 3. the newest release of a non-default group (members of a confidential group land on it);
 * 4. the default group's default branch.
 * @param {{
 *   readonly publicationsByGroup?: Readonly<Record<string, PrivateReleasesState>> | null,
 *   readonly selfPublicKey?: string | null,
 *   readonly selfAccountId?: string | null,
 *   readonly selfInviteId?: string | null,
 *   readonly selfInviteIds?: readonly string[] | null,
 *   readonly selfLinkId?: string | null,
 *   readonly fragmentBranch?: string | null,
 * }} input
 * @returns {(ReleaseCandidate & { readonly available: readonly { readonly group: string, readonly branch: string }[] }) | null}
 */
export function resolveEncryptedBranch({
  publicationsByGroup,
  selfPublicKey,
  selfAccountId,
  selfInviteId,
  selfInviteIds,
  selfLinkId,
  fragmentBranch,
}) {
  /** @type {ReleaseCandidate[]} */
  const candidates = [];
  /** @type {{ readonly group: string, readonly isDefaultGroup: boolean, readonly routes: Readonly<Record<string, string>> }[]} */
  const groupRoutes = [];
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
  /** @type {string[]} */
  const routeKeys = [];
  if (selfAccountId) routeKeys.push(`account:${selfAccountId}`);
  if (selfPublicKey) routeKeys.push(`pk:${selfPublicKey}`);
  const inviteIds = [...new Set([
    ...(Array.isArray(selfInviteIds) ? selfInviteIds : []),
    ...(selfInviteId ? [selfInviteId] : []),
  ].filter(id => typeof id === 'string' && id.length > 0))];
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
  const subgroup = candidates.filter(c => !c.isDefaultGroup).sort((a, b) => (b.record.timestampMs ?? 0) - (a.record.timestampMs ?? 0))[0];
  const def = candidates.find(c => c.isDefaultGroup && c.isDefaultBranch) ?? candidates[0];
  return { ...(subgroup ?? def), available };
}

/** The state of a releases topic here. @param {LogApplicationSession} app @param {string} topic @returns {PrivateReleasesState | null | undefined} */
const releasesState = (app, topic) => app.topic(topic);

/** @param {LogApplicationSession} app @param {{ readonly domain: string }} target */
async function ensureReleasesBound(app, { domain }) {
  const topic = releasesTopic(domain);
  const map = await contentImports(app.cas, { [RELEASES_MODULE]: RELEASES_SOURCE });
  const module = map[RELEASES_MODULE];
  const bound = app.session.authority?.latest().registers.bindings.get(topic);
  if (bound?.module === module && bound.domain === domain) return topic;
  const result = await app.session.bindTopic({ domain, topic, module, exportName: 'default', imports: map });
  if (result.ok === false) throw fail(result.code ?? 'private_release_bind_refused', `Binding the private releases of ${domain} was refused: ${result.code}`);
  return topic;
}

/**
 * Publish `files` (`[{ path, bytes, type? }]`) as `group`'s private release on `branch`: seal each
 * file as the group's private content (published to the log service as ciphertext), then write
 * the release record to the group's encrypted releases topic. Needs `bind` and the group's key.
 * @param {LogApplicationSession} app @param {PublishPrivateReleaseOptions} [options]
 */
export async function publishPrivateRelease(app, options = /** @type {PublishPrivateReleaseOptions} */ ({})) {
  if (!app.can('bind')) throw fail('private_release_bind_required', 'Publish from the page owner’s device or its agent: publishing needs the bind right.');
  return sealPrivateRelease(app, domainFor(app, options.group ?? 'default'), options);
}

/**
 * Seal a release copied from another page (`copy`: a domain, branch, entry, CSS, params, author
 * time and files with their bytes, from `capturePrivateReleases`) as this page's release of the
 * same domain, under this page's key group for it. A public copy publishes it as public content
 * in its own public domain instead. Needs `bind` and, on a private page, the group's key.
 * @param {LogApplicationSession} app @param {CapturedRelease} copy
 */
export async function copyPrivateRelease(app, copy) {
  if (!app.can('bind')) throw fail('private_release_bind_required', 'Only the copy’s owner can seal its app.');
  const target = releaseDomains(app).find(d => d.domain === copy?.domain);
  if (!target) throw fail('private_release_domain_missing', `This page has no domain ${copy?.domain} for the copied app.`);
  return sealPrivateRelease(app, target, copy);
}

/**
 * @param {LogApplicationSession} app @param {ReleaseDomain} target @param {Omit<PublishPrivateReleaseOptions, 'group'>} options
 * @returns {Promise<PublishedPrivateRelease>}
 */
async function sealPrivateRelease(app, target, { files, entry, css = [], params = {}, branch = 'main', timestampMs = Date.now(), buildAttestation = null, signal }) {
  if (typeof branch !== 'string' || !BRANCH.test(branch)) throw fail('publication_branch_invalid', 'Use a publication branch of 1–48 lowercase letters, digits, underscores or dashes.');
  if (!Array.isArray(files) || files.length === 0) throw fail('private_release_invalid', 'A private release needs files.');
  if (files.length > PRIVATE_RELEASE_MAX_FILES) throw fail('private_release_too_large', `A private release has at most ${PRIVATE_RELEASE_MAX_FILES} files.`);
  if (typeof entry !== 'string' || !files.some(f => f.path === entry)) throw fail('private_release_invalid', `The release's entry ${entry} is not one of its files.`);
  // The owner may have let this device in a moment ago
  if (!readsDomain(app, target)) await app.sync().catch(() => {});
  if (!readsDomain(app, target)) throw fail('private_release_group_not_held', 'This device does not hold the group’s key, so it cannot publish its private release.');
  /** @type {PrivateReleaseFile[]} */
  const out = [];
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    signal?.throwIfAborted?.();
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes);
    const type = file.type ?? typeOf(file.path);
    // A public page's app is public content: what it serves, anyone may read
    const content = target.public
      ? await app.content.put(bytes, { visibility: 'public', mediaType: type, ...(signal ? { signal } : {}) })
      : await app.content.put(bytes, { visibility: 'private', deduplicate: true, mediaType: type,
        ...(target.key === 'default' || target.group === null ? {} : { group: target.group }), ...(signal ? { signal } : {}) });
    out.push({ path: file.path, hash: await sha256Hex(bytes), size: bytes.byteLength, type, content: JSON.parse(JSON.stringify(content)) });
  }
  // Readers fetch the ciphertext from the log service: it must be there before the release names it
  if (app.content.unpublished > 0) await app.sync().catch(() => {});
  if (app.content.unpublished > 0) throw fail('private_release_upload_incomplete', 'The encrypted files did not reach the page host yet. Retry when it is reachable.');
  /** @type {PrivateRelease} */
  const release = {
    entry,
    css: css.filter(c => typeof c === 'string'),
    params: params ?? {},
    treeRoot: await privateReleaseTreeRoot(out),
    timestampMs,
    files: out,
    ...(buildAttestation && typeof buildAttestation === 'object' ? { buildAttestation } : {}),
  };
  const topic = await ensureReleasesBound(app, target);
  const previous = releasesState(app, topic)?.branches?.[branch];
  if (previous?.current?.treeRoot === release.treeRoot && previous.current.entry === release.entry
      && JSON.stringify([previous.current.css, previous.current.params, previous.current.buildAttestation ?? null])
        === JSON.stringify([release.css, release.params, release.buildAttestation ?? null])) {
    return { branch, group: target.key, treeRoot: release.treeRoot, revision: previous.revision, unchanged: true };
  }
  // Readers see it as soon as it reaches them; it is final once the log's signers anchor it
  const op = await app.write(topic, 'publish', { command: 'publish', branch, release });
  const result = await op.materialized();
  if (result.outcome !== 'accepted') throw fail(result.rejectionCode ?? 'private_publication_rejected', `Private release rejected (${result.rejectionCode ?? result.outcome})`);
  await app.sync().catch(() => {});
  return { branch, group: target.key, treeRoot: release.treeRoot, revision: releasesState(app, topic)?.branches?.[branch]?.revision ?? (previous?.revision ?? 0) + 1, opId: op.id ?? null, final: false };
}

/** Every private release this device can read: `{ [group]: state }` (`default` for the page's own). @param {LogApplicationSession} app */
export function readPrivateReleases(app) {
  /** @type {Record<string, PrivateReleasesState>} */
  const out = {};
  for (const target of releaseDomains(app)) {
    if (!readsDomain(app, target)) continue;
    const state = releasesState(app, releasesTopic(target.domain));
    if (state && typeof state === 'object' && state.branches && Object.keys(state.branches).length > 0) out[target.key] = state;
  }
  return out;
}

/** Whether `topic` holds a domain's private releases. @param {unknown} topic */
export const isReleasesTopic = topic => topic === 'tendriller.releases' || (typeof topic === 'string' && topic.startsWith('tendriller.releases.'));

/**
 * Every private release this device can read, opened for a copy of the page: per domain and
 * branch, its record with each file's bytes (checked against its hash and the release's
 * `treeRoot`). The copy's owner seals them again under the copy's key groups (`copyPrivateRelease`);
 * the bytes travel only inside the copy's seed, sealed to the copy's device.
 * `unreadable`: the releases topics of key groups this device does not hold. With `pageOnly` (a
 * public copy) only the page's own releases come along: a declared key group's stay encrypted,
 * even for a member, and are listed in `withheld`.
 * @param {LogApplicationSession} app @param {{ readonly maxBytes?: number, readonly pageOnly?: boolean }} [options]
 */
export async function capturePrivateReleases(app, { maxBytes = Infinity, pageOnly = false } = {}) {
  /** @type {CapturedRelease[]} */
  const releases = [];
  /** @type {string[]} */
  const unreadable = [];
  /** @type {string[]} */
  const withheld = [];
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
      /** @type {OpenedFile[]} */
      const files = [];
      for (const file of record.files) {
        bytes += file.size;
        if (bytes > maxBytes) throw fail('PAGE_FORK_TOO_LARGE', 'This page’s app is too large to copy.');
        const opened = /** @type {OpenedFile} */ (await read(file.path)); // `read` answers every path of `record.files`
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
 * @param {LogApplicationSession} app @param {PrivateRelease | null | undefined} record
 * @returns {PrivateRelease}
 */
function knownRelease(app, record) {
  for (const state of Object.values(readPrivateReleases(app))) {
    for (const entry of Object.values(state.branches)) if (entry?.current?.treeRoot === record?.treeRoot) return entry.current;
  }
  /** @param {PrivateReleaseFile} f */
  const file = f => f && typeof f.path === 'string' && /^[0-9a-f]{64}$/u.test(f.hash ?? '') && Number.isSafeInteger(f.size) && f.size >= 0 &&
    typeof f.type === 'string' && contentIdOf(f.content) !== undefined;
  if (!record || typeof record.treeRoot !== 'string' || typeof record.entry !== 'string' || !Array.isArray(record.files) ||
      record.files.length === 0 || record.files.length > PRIVATE_RELEASE_MAX_FILES || !record.files.every(file) ||
      !record.files.some(f => f.path === record.entry))
    throw fail('private_release_unknown', 'That private release is not one this device can read.');
  return { entry: record.entry, css: Array.isArray(record.css) ? record.css.filter(c => typeof c === 'string') : [],
    params: record.params && typeof record.params === 'object' ? record.params : {}, treeRoot: record.treeRoot,
    timestampMs: Number(record.timestampMs) || 0, files: record.files };
}

/** Bounded in-memory cache of opened/in-flight private releases per session (deduplicates prewarm + open). */
/** @type {WeakMap<LogApplicationSession, Map<string, Promise<OpenedPrivateRelease>>>} */
const OPENED_RELEASE_CACHE = new WeakMap();
const OPENED_RELEASE_CACHE_MAX = 2;

/** @param {LogApplicationSession} app */
function getOpenedCache(app) {
  let cache = OPENED_RELEASE_CACHE.get(app);
  if (!cache) OPENED_RELEASE_CACHE.set(app, cache = new Map());
  return cache;
}

/**
 * Batch-prefetch all missing CAS roots (manifests + linked ciphertext chunks) for `files` in ONE
 * closure-enabled `fetchContent` RPC instead of 2 × N serial round trips per file.
 * @param {LogApplicationSession} app @param {readonly PrivateReleaseFile[]} files
 */
async function prefetchReleaseContent(app, files) {
  if (typeof app?.session?.fetchContent !== 'function' || !app?.cas?.getRaw) return;
  const ids = [...new Set(files.map(f => contentIdOf(f?.content)).filter(id => id !== undefined))];
  if (ids.length === 0) return;
  /** @type {string[]} */
  const missing = [];
  await Promise.all(ids.map(async id => {
    const raw = await app.cas.getRaw(id, 'public').catch(() => null);
    if (raw === null) missing.push(id);
  }));
  if (missing.length === 0) return;
  // Fetch manifests AND linked ciphertext chunks in one closure-enabled round trip.
  await app.session.fetchContent(missing).catch(() => {});
}

/**
 * Open `release` (a record from `readPrivateReleases`): checks its `treeRoot` against its files,
 * reads the entry, `app.html` and the CSS, then files up to `eagerBytes` each in release order
 * until they total `eagerTotalBytes`, each verified by its SHA-256. Every other file is read on
 * demand (`readFile`).
 * @param {LogApplicationSession} app @param {PrivateRelease} release
 * @param {{ readonly eagerBytes?: number, readonly eagerTotalBytes?: number }} [options]
 * @returns {Promise<OpenedPrivateRelease>}
 */
export async function openPrivateRelease(app, release, { eagerBytes = EAGER_FILE_BYTES, eagerTotalBytes = EAGER_TOTAL_BYTES } = {}) {
  const cacheable = eagerBytes === EAGER_FILE_BYTES && eagerTotalBytes === EAGER_TOTAL_BYTES && typeof release?.treeRoot === 'string';
  const cache = cacheable && app && typeof app === 'object' ? getOpenedCache(app) : null;
  const opening = cache?.get(release.treeRoot);
  if (opening) return opening;
  const run = (async () => {
    /** @param {PrivateReleaseFile} f */
    const needed = f => f.path === release.entry || f.path === 'app.html' || (release.css ?? []).includes(f.path);
    let budget = eagerTotalBytes;
    const eager = release.files.filter(f => {
      if (needed(f)) return true;
      if (f.size > eagerBytes || f.size > budget) return false;
      budget -= f.size;
      return true;
    });
    // Overlap treeRoot verification with the single batched content closure fetch for all eager files.
    const [readFile] = await Promise.all([
      privateReleaseReader(app, release),
      prefetchReleaseContent(app, eager),
    ]);
    // Decrypt and SHA-256 verify all eager files concurrently (WebCrypto runs off the JS thread).
    const files = /** @type {OpenedFile[]} */ (await Promise.all(eager.map(f => readFile(f.path)))); // each is one of the release's files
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
 * @param {LogApplicationSession} app
 */
export function prewarmPrivateRelease(app) {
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

/**
 * Read one file of `release` by path (null if it has none), verified by its SHA-256.
 * @param {LogApplicationSession} app @param {PrivateRelease} release
 * @returns {Promise<(path: string) => Promise<OpenedFile | null>>}
 */
async function privateReleaseReader(app, release) {
  if (release.treeRoot !== await privateReleaseTreeRoot(release.files)) throw fail('private_release_tree_mismatch', 'The release files do not rebuild its treeRoot.');
  const byPath = new Map(release.files.map(f => [f.path, f]));
  return async path => {
    const file = byPath.get(path);
    if (!file) return null;
    // Tabs reopening together can exhaust the local cache's immediate
    // revision retries. Yield before retrying only this immutable read.
    let bytes;
    for (let attempt = 0; ; attempt++) {
      try {
        bytes = await app.content.get(file.content, { expectedBytes: file.size });
        break;
      } catch (error) {
        if (/** @type {{ readonly message?: string } | null | undefined} */ (error)?.message !== 'CONTENT_CACHE_CONTENTION' || attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 25 : 100));
        app.signal?.throwIfAborted?.();
      }
    }
    if (!(bytes instanceof Uint8Array)) throw fail('private_content_missing', `Private file ${path} is not available yet.`);
    if (bytes.byteLength !== file.size || await sha256Hex(bytes) !== file.hash) throw fail('private_content_mismatch', `Private file ${path} failed its integrity check.`);
    return { path, bytes, type: file.type };
  };
}

/**
 * `group`'s private releases of `branch` this device can read, oldest first, from the final
 * history of its encrypted releases topic: each accepted publish, with the revision the releases
 * program gave it (an unpublish starts the count again) and its author time as `publishedAtMs`.
 * @param {LogApplicationSession} app @param {{ readonly group?: string, readonly branch?: string }} [options]
 */
export async function privateReleaseHistory(app, { group = 'default', branch = 'main' } = {}) {
  const target = domainFor(app, group);
  if (!readsDomain(app, target)) return [];
  const topic = releasesTopic(target.domain);
  /** @type {(PrivateRelease & { readonly revision: number, readonly publishedAtMs: number | null })[]} */
  const out = [];
  let revision = 0;
  /** @type {string | undefined} */
  let cursor;
  for (;;) {
    const page = await app.history({ topics: [topic], limit: 256, ...(cursor === undefined ? {} : { cursor }) });
    for (const command of page.commands) {
      for (const part of command.parts) {
        const input = /** @type {ReleaseCommand | undefined} */ (part.input); // The releases program accepted it
        if (part.topic !== topic || part.outcome !== 'accepted' || input?.branch !== branch) continue;
        if (input.command === 'unpublish') revision = 0;
        else if (input.command === 'publish') {
          revision += 1;
          out.push({ ...input.release, revision, publishedAtMs: command.authorTimeMs });
        }
      }
    }
    if (!page.more) return out;
    cursor = page.next;
  }
}

/** Withdraw `group`'s private release of `branch` (needs `bind`); false when it has none. @param {LogApplicationSession} app @param {{ readonly group?: string, readonly branch?: string }} [options] */
export async function unpublishPrivateRelease(app, { group = 'default', branch } = {}) {
  if (!app.can('bind')) throw fail('private_release_bind_required', 'Withdraw from the page owner’s device or its agent: it needs the bind right.');
  if (typeof branch !== 'string' || !BRANCH.test(branch)) throw fail('publication_branch_invalid', 'Use a publication branch of 1–48 lowercase letters, digits, underscores or dashes.');
  const topic = releasesTopic(domainFor(app, group).domain);
  if (!releasesState(app, topic)?.branches?.[branch]) return { unpublished: false, branch };
  const result = await (await app.write(topic, 'unpublish', { command: 'unpublish', branch })).materialized();
  await app.sync().catch(() => {});
  if (result.outcome !== 'accepted') throw fail(result.rejectionCode ?? 'private_publication_rejected', `Withdrawing the private release was refused (${result.rejectionCode ?? result.outcome})`);
  return { unpublished: true, branch };
}

/**
 * Set or clear an encrypted participant/invite branch route inside `group`'s releases topic
 * (`account:<id>`, `pk:<hex>`, `invite:<id>`, `link:<id>` -> `branch` or `null` to clear).
 * Branch names stay encrypted under the group's epoch key and never reach the host.
 * @param {LogApplicationSession} app @param {{ readonly target?: string, readonly branch?: string | null, readonly group?: string }} [options]
 */
export async function setPrivateReleaseRoute(app, { target, branch = null, group = 'default' } = {}) {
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
 * @param {LogApplicationSession} app @param {{ readonly branch?: string, readonly group?: string }} [options]
 */
export async function setPrivateDefaultBranch(app, { branch, group = 'default' } = {}) {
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

/** Whether the page's own domain is private (encrypted). @param {LogApplicationSession} app */
export const isPrivatePage = app => privateDomains(app).some(d => d.key === 'default');

/** Resolve `app.content.store` across Chronolog 0.6 (property) and 0.7+ (async method). @param {LogApplicationSession} app @returns {Promise<LogApplicationSession['content']['store']>} */
async function contentStoreOf(app) {
  const raw = /** @type {unknown} */ (app.content.store);
  return /** @type {LogApplicationSession['content']['store']} */ (typeof raw === 'function' ? await raw.call(app.content) : raw);
}

/**
 * Seal `release` (a record of `group`'s releases) for this device to open later, when its log no
 * longer names it (a device started from a checkpoint holds no older command, and the releases
 * program keeps only each branch's current release). The record is sealed like the release's files,
 * under the group's key, and kept in this device's local content store only (pinned, never sent to
 * the log service). Returns its reference; the page keeps the references (`rememberRelease`).
 * @param {LogApplicationSession} app @param {{ readonly release?: PrivateRelease, readonly group?: string }} [options]
 * @returns {Promise<ContentRef>}
 */
export async function sealRememberedRelease(app, { release, group = 'default' } = {}) {
  const target = domainFor(app, group);
  if (target.public || !readsDomain(app, target)) throw fail('private_release_group_not_held', 'This device does not hold the group’s key.');
  const record = knownRelease(app, release);
  const bytes = new TextEncoder().encode(JSON.stringify(record));
  const store = await contentStoreOf(app);
  const ref = await store.put(bytes, { visibility: 'private', deduplicate: true, durability: 'peer-only', mediaType: 'application/json',
    ...(target.key === 'default' || target.group === null ? {} : { group: target.group }) });
  await store.pin(ref);
  return JSON.parse(JSON.stringify(ref));
}

/** The release `ref` seals on this device (`sealRememberedRelease`), or null when it is not here or this device cannot open it. @param {LogApplicationSession} app @param {{ readonly ref?: ContentRef }} [options] */
export async function openRememberedRelease(app, { ref } = {}) {
  try {
    const store = await contentStoreOf(app);
    const bytes = await store.get(/** @type {ContentRef} */ (ref), { localOnly: true });
    return bytes instanceof Uint8Array ? knownRelease(app, JSON.parse(new TextDecoder().decode(bytes))) : null;
  } catch { return null; }
}

/** Stop keeping a remembered release on this device. @param {LogApplicationSession} app @param {{ readonly ref?: ContentRef }} [options] */
export async function forgetRememberedRelease(app, { ref } = {}) {
  try { await (await contentStoreOf(app)).unpin(/** @type {ContentRef} */ (ref)); } catch { /* Not held. */ }
  return true;
}

/**
 * The private release methods a page's owner serves (the page Worker, the agent program):
 * `privatePub.meta|publish|list|history|unpublish|open|readFile`.
 * @param {LogApplicationSession} app
 */
export function privateReleaseExtensions(app) {
  return {
    /** Each checks its options. */
    methods: {
      'privatePub.meta': () => ({
        privateLog: isPrivatePage(app),
        paranoid: app.admissionMode === 'approval',
        hasPublicShell: Boolean(app.releases()?.main?.files && Object.hasOwn(app.releases().main.files, 'shell.mjs')),
      }),
      'privatePub.publish': (/** @type {PublishPrivateReleaseOptions} */ options) => publishPrivateRelease(app, options ?? undefined),
      'privatePub.list': () => ({ publicationsByGroup: readPrivateReleases(app), ...selfAdmissionContext(app) }),
      'privatePub.route': (/** @type {Parameters<typeof setPrivateReleaseRoute>[1]} */ options) => setPrivateReleaseRoute(app, options ?? {}),
      'privatePub.defaultBranch': (/** @type {Parameters<typeof setPrivateDefaultBranch>[1]} */ options) => setPrivateDefaultBranch(app, options ?? {}),
      'privatePub.history': (/** @type {Parameters<typeof privateReleaseHistory>[1]} */ options) => privateReleaseHistory(app, options ?? {}),
      'privatePub.unpublish': (/** @type {Parameters<typeof unpublishPrivateRelease>[1]} */ options) => unpublishPrivateRelease(app, options ?? {}),
      'privatePub.open': async (/** @type {{ readonly release?: PrivateRelease }} */ { release } = {}) => {
        const { readFile: _read, ...opened } = await openPrivateRelease(app, knownRelease(app, release));
        return opened;
      },
      'privatePub.readFile': async (/** @type {{ readonly release?: PrivateRelease, readonly path?: string }} */ { release, path } = {}) => (await privateReleaseReader(app, knownRelease(app, release)))(path ?? ''),
      'privatePub.remember': (/** @type {Parameters<typeof sealRememberedRelease>[1]} */ options) => sealRememberedRelease(app, options ?? {}),
      'privatePub.recall': (/** @type {Parameters<typeof openRememberedRelease>[1]} */ options) => openRememberedRelease(app, options ?? {}),
      'privatePub.forget': (/** @type {Parameters<typeof forgetRememberedRelease>[1]} */ options) => forgetRememberedRelease(app, options ?? {}),
    },
    /** @type {Record<string, 'read' | 'write'>} */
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
    },
  };
}
