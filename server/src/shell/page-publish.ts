// Publishing a page from its source for a hosted connection, and taking a release back. The shell runner
// builds it (runner.ts), and the connection's own session on the page's log publishes it, as the page's
// other publishers do (contract/sandbox-publish.ts). What the log lets the connection publish is
// contract/assistant-publishing.ts.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { givesPublishing } from '../../../contract/assistant-publishing.ts';
import type { PageBuildProblem } from '../../../contract/page-build.ts';
import { assertNoLinkKey, assertNoOwnerLinks } from '../../../contract/owner-links.ts';
import { readOrigin } from '../../../contract/page-template.ts';
import {
  DEFAULT_PRIVATE_RELEASE_HISTORY_LIMIT,
  MAX_PRIVATE_RELEASE_HISTORY_LIMIT,
  mayPublishPrivately,
  privateReleaseHistory,
  readPrivateReleases,
  restorePrivateRelease,
} from '../../../contract/private-publication.ts';
import { logReleaseHistory, mayPublishBranch, preparePublication, publicationType, type PageHostRequest } from '../../../contract/publication.ts';
import { asLogSession, isPrivateSession, publishSandboxBuild, type PageBuildSession, type PublishSandboxBuildOptions } from '../../../contract/sandbox-publish.ts';
import { HttpError, isPlainObject } from '../http.ts';
import type { ShellRunnerBinding } from './lane.ts';
import type { PageSource } from './page-check.ts';

/** The page as the host knows it, which a release says in its `configuration.json`. */
export interface PublishedAs {
  readonly name: string;
  /** The device that publishes it, and the key of the page's own link, which no release names. */
  readonly publisher: string;
  readonly linkKey: string;
  readonly identity: { readonly applicationId: string; readonly page_url: string; readonly serviceOrigin: string; readonly pageId: string };
}

/** What the page's releases say now, for the next one to go on from. */
export interface ReleaseBase {
  readonly privateApp: boolean;
  /** A private page's public part is there: every release of its app uses the same. */
  readonly hasShell: boolean;
  /** Nothing was published for visitors yet. */
  readonly first: boolean;
  readonly params: Record<string, unknown>;
  /** The hash of the public release's `configuration.json`. */
  readonly configuration: { readonly hash: string; readonly size: number } | null;
}

export interface PublishedPage {
  readonly ok: boolean;
  readonly branch: string;
  readonly commitSha: string;
  readonly problems?: readonly PageBuildProblem[];
  readonly treeRoot?: string;
  readonly files?: number;
  readonly url?: string;
  /** Said with the first release: how this connection hears the page. */
  readonly listening?: PageHearing;
}

/** As commands of the CLI that create a page say it (`listening`, tools/cli/lib/page-listening.ts). */
export type PageHearing = { readonly state: 'opted-out'; readonly note: string }
  | { readonly state: 'open'; readonly since: 'before-publication'; readonly idleWake: 'not-established'; readonly after: string; readonly note: string; readonly now: string };

/**
 * A page asks people to write to it from the moment it is published, so its first release says how this connection
 * hears them. The service keeps what they write; `after` is where a wait goes on from, so that nothing written
 * before the first one is missed.
 */
export const pageHearing = (pageId: string, after: string | null): PageHearing => after === null
  ? { state: 'opted-out', note: 'Nobody answers this page. Tell its people so.' }
  : { state: 'open', since: 'before-publication', idleWake: 'not-established', after,
    note: 'The service keeps what people write on this page. Nothing is waiting for it yet, and a finished turn does not hear it.',
    now: `Call wait_for_messages with page "${pageId}" and after "${after}" before you give anybody the link, and again after each answer. If you will not, tell the person when you will look.` };

const DEFAULT_BRANCH = 'main';
const BRANCH = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const onDevice = (why: string) => new HttpError(409, 'needs_own_device', `${why} Publish it from a device: tendril page publish with the CLI.`);

export function publicationBranch(value: string): string {
  if (!BRANCH.test(value)) throw new HttpError(400, 'publication_branch_invalid', 'A branch is 1 to 48 lowercase letters, digits, underscores or dashes.');
  return value;
}

/** Refuse, in words that say what to do, before anything is built or stored. */
export function requirePublishing(app: LogApplicationSession, branch: string): void {
  const registers = app.session.authority?.latest().registers, privateApp = isPrivateSession(app as unknown as PageBuildSession);
  // A private page's releases take whoever may publish on every branch, so whose a branch is, is asked here
  if (privateApp && !app.can('bind') && app.branchPolicies()[branch]?.kind === 'personal') {
    throw new HttpError(403, 'publish_not_permitted', `"${branch}" is somebody’s own branch, which only they and the page’s administrators publish.`);
  }
  if (privateApp ? mayPublishPrivately(app) && mayPublishBranch(app, DEFAULT_BRANCH) : mayPublishBranch(app, branch)) return;
  if (registers && !givesPublishing(registers)) throw new HttpError(403, 'publish_not_permitted', 'Several people confirm who administers this page, so one of them publishes it.');
  if (mayPublishBranch(app, DEFAULT_BRANCH)) throw new HttpError(403, 'publish_not_permitted', `This assistant publishes the page's own branches, main and preview among them, and "${branch}" is a new one.`);
  throw new HttpError(409, 'publish_not_ready', 'The page has yet to give this assistant the right to publish. Its owner opens the page once, or their Home, and it does. Then publish again.');
}

/** The branches that the page's own address gives people: main, and one that was chosen instead. */
export const servedBranches = (app: LogApplicationSession): ReadonlySet<string> =>
  new Set([DEFAULT_BRANCH, app.routes().default ?? DEFAULT_BRANCH, readPrivateReleases(app).default?.defaultBranch ?? DEFAULT_BRANCH]);

export function releaseBase(app: LogApplicationSession): ReleaseBase {
  const files = app.releases()[DEFAULT_BRANCH]?.files ?? {}, configuration = files['configuration.json'];
  const privateApp = isPrivateSession(app as unknown as PageBuildSession), current = readPrivateReleases(app).default?.branches[DEFAULT_BRANCH]?.current;
  return {
    privateApp, hasShell: files['shell.mjs'] !== undefined, first: privateApp ? current === undefined : Object.keys(files).length === 0,
    params: { ...current?.params },
    configuration: configuration ? { hash: configuration.hash, size: configuration.size } : null,
  };
}

interface Manifest {
  readonly publication: NonNullable<PublishSandboxBuildOptions['publication']>;
  readonly encrypted: boolean | undefined;
  readonly copy: readonly string[];
  /** Files for members, which only an encrypted release holds. */
  readonly encryptedAssets: readonly string[];
  readonly configuration: Record<string, unknown>;
}

/** What the page's tendril.json says of its release. Where it asks for more than is done here, a device publishes it. */
function readManifest(files: ReadonlyMap<string, Uint8Array>): Manifest {
  let manifest: Record<string, unknown> = {};
  // The build says what is wrong with one that is no JSON
  try { const read: unknown = JSON.parse(new TextDecoder().decode(files.get('tendril.json'))); if (isPlainObject(read)) manifest = read; } catch { /* below */ }
  for (const script of ['build.mjs', 'publish.mjs']) if (files.has(script)) throw onDevice(`This page is built by a script of its own (${script}).`);
  if (Array.isArray(manifest.modules) && manifest.modules.length > 0) throw onDevice('This page names modules of its own to serve beside it.');
  const said = manifest.publication, { mode = typeof said === 'string' ? said : 'auto', publicAssets, publicBranding, encryptedAssets, ...rest } = isPlainObject(said) ? said : {};
  const more = Object.entries(rest).filter(([name, value]) => !(name === 'group' && value === 'default') && !(Array.isArray(value) && value.length === 0));
  if (typeof mode !== 'string' || !['auto', 'public', 'encrypted'].includes(mode) || more.length > 0) throw onDevice(`This page's tendril.json asks for a publication of its own (${more.map(([name]) => name).join(', ') || String(mode)}).`);
  const list = (value: unknown): string[] => Array.isArray(value) ? value.filter((path): path is string => typeof path === 'string') : [];
  return {
    encrypted: mode === 'auto' ? undefined : mode === 'encrypted',
    copy: list(manifest.copy),
    encryptedAssets: list(encryptedAssets),
    publication: { ...(publicAssets ? { publicAssets: list(publicAssets) } : {}), ...(publicBranding ? { publicBranding: publicBranding as Record<string, string> } : {}) },
    configuration: {
      ...(isPlainObject(manifest.configuration) ? manifest.configuration : {}),
      ...(manifest.starter ? { starter: manifest.starter } : {}),
      ...(manifest.upstreamUrl ? { upstreamUrl: manifest.upstreamUrl } : {}),
      ...(isPlainObject(manifest.worker) ? { worker: manifest.worker } : {}),
    },
  };
}

export interface BuiltPage { readonly ok: boolean; readonly problems: readonly PageBuildProblem[]; readonly release: Omit<PublishSandboxBuildOptions, 'request' | 'session' | 'branch'> | null }

/** Build `source` as the page `as` publishes it. `before`: the `configuration.json` that its public release has now. */
export async function buildRelease(runner: ShellRunnerBinding, source: PageSource, as: PublishedAs, base: ReleaseBase, before: Readonly<Record<string, unknown>>, branch = DEFAULT_BRANCH): Promise<BuiltPage> {
  const manifest = readManifest(source.files), { privateApp: _shell, params: said, ...kept } = before;
  if (manifest.encrypted === false && base.privateApp) throw onDevice('This private page publishes its app for everybody to read.');
  if (manifest.encrypted === true && !base.privateApp) throw new HttpError(409, 'encrypted_publication_unsupported', 'This page is public, so it has no encrypted release. Take "publication" out of its tendril.json.');
  // Its settings are its source's where that says them, as on every device that builds it
  const origin = readOrigin(new TextDecoder().decode(source.files.get('origin.json')));
  const params = origin?.params ?? { ...(isPlainObject(said) ? said : {}), ...base.params };
  // `$signer.publicKey` names the device that made the page, which its releases go on naming
  const own = Object.fromEntries(Object.entries(manifest.configuration).map(([name, value]) => [name, value === '$signer.publicKey' ? kept[name] ?? as.publisher : value]));
  // On a private page, only main's publication puts its configuration in front of everybody
  const configuration = base.privateApp && branch !== DEFAULT_BRANCH
    ? { ...kept, ...as.identity }
    : { ...kept, ...own, ...as.identity, ...(origin ? { template: origin.template } : {}), ...(!base.privateApp && Object.keys(params).length > 0 ? { params } : {}) };
  // Whoever may open the page reads this, on a private page too
  assertNoOwnerLinks(configuration, { secrets: [as.linkKey] });
  const { ok, problems, built } = await runner.build(source.files, base.privateApp ? undefined : { configuration, pageName: as.name, params });
  if (!ok || !built) return { ok: false, problems, release: null };
  let page = built;
  const there = new Set((built.entries ?? []).map(({ path }) => path));
  const added = [...manifest.copy, ...(base.privateApp ? manifest.encryptedAssets : [])].filter(path => !there.has(path) && source.files.has(path));
  if (added.length > 0) {
    const entries = [...built.entries ?? [], ...added.map(path => ({ path, bytes: source.files.get(path)!, type: publicationType(path) }))];
    const { files, assets, treeRoot } = await preparePublication(entries);
    page = { ...built, entries, files, assets, treeRoot };
  }
  assertNoLinkKey(page.entries ?? [], as.linkKey);
  return { ok: true, problems: [], release: {
    built: page, configuration, params, pageName: as.name, publication: manifest.publication, sourceCommit: source.commitSha,
  } };
}

/** Publish what `buildRelease` made on `branch`, through the connection's session. */
export async function publishRelease(app: LogApplicationSession, release: NonNullable<BuiltPage['release']>, branch: string, request: PageHostRequest): Promise<{ readonly treeRoot: string; readonly files: number }> {
  requirePublishing(app, branch);
  const { treeRoot } = await publishSandboxBuild({ ...release, session: app as unknown as PageBuildSession, request, branch });
  return { treeRoot, files: release.built.files?.length ?? 0 };
}

/** Give visitors an earlier release of `branch` again: `revision`, or the one before the current one. */
export async function rollBack(app: LogApplicationSession, branch: string, revision: number | undefined, request: PageHostRequest): Promise<{ readonly branch: string; readonly from: number; readonly treeRoot: string }> {
  requirePublishing(app, branch);
  const encrypted = isPrivateSession(app as unknown as PageBuildSession);
  const history = encrypted
    ? await privateReleaseHistory(asLogSession(app as unknown as PageBuildSession), { branch, limit: revision === undefined ? DEFAULT_PRIVATE_RELEASE_HISTORY_LIMIT : MAX_PRIVATE_RELEASE_HISTORY_LIMIT })
    : logReleaseHistory(app, branch), last = history.at(-1);
  if (!last) throw new HttpError(404, 'release_unknown', `Branch "${branch}" has no release.`);
  const target = history.findLast(release => revision === undefined ? release.treeRoot !== last.treeRoot : release.revision === revision);
  if (!target) throw new HttpError(404, 'release_unknown', revision === undefined ? `Branch "${branch}" had no other release before this one.` : `Branch "${branch}" has no release ${revision}. See tendril page releases.`);
  if ('css' in target) {
    await restorePrivateRelease(app, target, { branch });
    return { branch, from: target.revision, treeRoot: target.treeRoot };
  }
  const { treeRoot, entry, files } = target;
  const { missing = [] } = await request('/log/assets', { method: 'POST', body: { have: [...new Set(Object.values(files).map(file => file.hash))] } }) as { readonly missing?: readonly string[] };
  if (missing.length > 0) throw new HttpError(409, 'release_files_gone', `The files of release ${target.revision} are not kept any more. Publish it again from its source.`);
  await app.publishRelease({ branch, treeRoot, entry, files });
  return { branch, from: target.revision, treeRoot };
}
