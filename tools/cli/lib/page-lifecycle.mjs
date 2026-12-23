// Page lifecycle commands (issue #168): `tendril pages`, `tendril page archive|restore|pin|unpin`,
// and the agent program's re-seed of a page whose host copy was deleted. Archiving and
// host deletion never touch this workspace: the local log and retained blobs stay.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { recoverPublication } from '@tendriller/core/publication-blobs';

/** @param {string} code @param {string} message @param {Record<string, unknown>} [extra] */
const fail = (code, message, extra = {}) => Object.assign(Error(message), { code, ...extra });
const STATES = ['all', 'active', 'archived', 'host_data_deleted', 'pinned'];
const SORTS = ['last_active', 'created', 'size'];
/** @param {number} ms @param {AbortSignal=} signal @returns {Promise<void>} */
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/** `tendril pages [--archived] [--search TEXT] [--state S] [--sort S] [--limit N] [--cursor C]` */
/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** @typedef {Partial<{ archived: boolean, all: boolean, state: string, sort: string, limit: number | string, search: string, cursor: string }>} PageFilters */
/** How long `page restore` waits for the running agent program to re-seed a deleted host copy. */
export const RESEED_WAIT_MS = 150_000;

/**
 * @param {Workspace} workspace
 * @param {PageFilters} [flags]
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function listPages(workspace, flags = {}, { signal } = {}) {
  const state = flags.archived ? 'archived' : (flags.state ?? 'all');
  if (!STATES.includes(state)) throw fail('invalid_state', `--state must be one of ${STATES.join(', ')}`);
  if (flags.sort !== undefined && !SORTS.includes(flags.sort)) throw fail('invalid_sort', `--sort must be one of ${SORTS.join(', ')}`);
  const limit = flags.limit === undefined ? 50 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail('invalid_limit', '--limit must be 1–100');
  const client = await workspace.client();
  const local = new Map((await workspace.pages()).map(page => [page.id, page.slug]));
  const scope = flags.all ? 'account' : undefined;
  const result = await client.pages.list({ state: /** @type {NonNullable<Parameters<typeof client.pages.list>[0]>['state']} */ (state), limit, signal,
    ...(scope ? { scope } : {}),
    ...(flags.search ? { search: String(flags.search) } : {}), ...(flags.sort ? { sort: /** @type {NonNullable<Parameters<typeof client.pages.list>[0]>['sort']} checked above */ (flags.sort) } : {}), ...(flags.cursor ? { cursor: String(flags.cursor) } : {}) });
  const self = /** @type {{ account?: { account_defaults?: { paranoid?: boolean }, pages?: unknown } } | null} */ (await client.self({ signal }).catch(() => null));
  // With the owner's paranoid default on, pages that are not paranoid are flagged.
  const wantParanoid = self?.account?.account_defaults?.paranoid === true;
  return {
    ...(scope ? { scope } : {}),
    pages: result.pages.map(page => ({
      slug: local.get(page.id) ?? page.slug ?? null, id: page.id, name: page.name ?? null,
      ...(page.subdomain !== undefined ? { subdomain: page.subdomain } : {}),
      lifecycle: page.lifecycle ?? 'active',
      pinned: Boolean(page.pinned), last_active_at: page.last_active_at ?? null, archived_at: page.archived_at ?? null,
      bytes: page.bytes ?? 0, page_url: page.page_url ?? null, local: local.has(page.id),
      ...(page.granted !== undefined ? { granted: Boolean(page.granted) } : {}),
      paranoid: page.paranoid ?? null,
      ...(wantParanoid && page.paranoid === false ? { flag: 'not paranoid' } : {}),
    })),
    total: result.total ?? result.pages.length,
    next_cursor: result.next_cursor ?? null,
    ...(self?.account?.pages ? { usage: self.account.pages } : {}),
  };
}

/**
 * `tendril page archive|restore|pin|unpin <slug>`. Restore needs active headroom; when the
 * host copy was deleted it waits (bounded, `waitMs`) for the running agent program to re-seed it
 * from this workspace's local copy: the agent uploads the page log's whole history and content,
 * then re-sends the publication, which takes tens of seconds for a page of a few MB on a busy
 * machine (the CLI gives `page restore` a build's invocation limit). `restore --start-over` (`startOver`) gives up on a lost page
 * log no device holds: the page starts over with a new log.
 * @param {Workspace} workspace
 * @param {string} action
 * @param {string} ref
 * @param {{ signal?: AbortSignal, waitMs?: number, startOver?: boolean, now?: () => number, pause?: typeof sleep }} [options]
 */
export async function changePageLifecycle(workspace, action, ref, { signal, waitMs = RESEED_WAIT_MS, startOver = false, now = Date.now, pause = sleep } = {}) {
  const page = await workspace.page(ref);
  const host = (await workspace.client()).page(page.id);
  if (startOver && action !== 'restore') throw fail('invalid_flag', '--start-over goes with page restore');
  if (startOver) {
    // The owner's explicit choice when no device or agent holds the page log the host lost
    const result = await host.restore({ body: { start_over: true }, signal });
    return { slug: page.slug, ...result,
      next: 'Started over: the page gets a new, empty log the next time it is opened (by you, or by tendril agent run here). The old log can no longer be restored as this page\'s log; a device that kept it still holds its own copy.' };
  }
  if (action === 'archive') {
    const result = await host.archive({ signal });
    return { slug: page.slug, ...result, next: 'Archived: the page freed its active slot. Your local copy is untouched; tendril page restore brings it back.' };
  }
  if (action === 'pin' || action === 'unpin') return { slug: page.slug, ...await host.pin(action === 'pin', { signal }) };
  if (action !== 'restore') throw fail('invalid_action', 'Use page archive|restore|pin|unpin <slug>');
  const restored = await host.restore({ signal });
  if (restored.reseed !== 'required') return { slug: page.slug, ...restored };
  const running = Boolean(await workspace.attachBinding().catch(() => null));
  if (!running) {
    return { slug: page.slug, ...restored, next: 'The host copy was deleted. Start tendril agent run in this workspace: it restores the page log from its local copy (as an administrator holding the whole history) and re-sends the current publication.' };
  }
  const deadline = now() + waitMs;
  /** @type {string} */
  let lifecycle = restored.lifecycle;
  while (lifecycle === 'restoring' && now() < deadline) {
    await pause(1000, signal);
    const info = /** @type {{ lifecycle?: { lifecycle?: string, awaiting?: string[] } } | null} */ (await host.info().catch(() => null));
    lifecycle = info?.lifecycle?.lifecycle ?? lifecycle;
    // The agent sends the files after a log it gives back itself: files without one mean that it may not
    if (lifecycle === 'restoring' && info?.lifecycle?.awaiting?.join() === 'log') return { slug: page.slug, ...restored, lifecycle, awaiting: 'log', next: ownerRestores(page.bare_url ?? page.page_url) };
  }
  return { slug: page.slug, ...restored, lifecycle,
    ...(lifecycle === 'active' ? { reseed: 'complete' } : { next: 'The running agent program is re-seeding this page; check tendril pages or the agent program log.' }) };
}

/** What brings back the log of a page this agent does not govern. @param {string | undefined} pageUrl */
export const ownerRestores = pageUrl => `The page's files are back. Its data comes back once an owner of the page opens it${pageUrl ? ` (${pageUrl})` : ''} in a browser where they had it open before: only an owner's device may give the log back.`;

const PAGE_ID_RE = /^[a-z2-7]{12}$/u;

/**
 * `tendril page purge-rooms <slug|pageId>`: permanently delete all anonymous ephemeral
 * transitory shared rooms forked from this page via `POST /api/agent/actions` (`page.purge_transitory_rooms`).
 * @param {Workspace} workspace
 * @param {string} ref
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function purgeTransitoryRooms(workspace, ref, { signal } = {}) {
  let pageId;
  let slug = null;
  try {
    const page = await workspace.page(ref);
    pageId = page.id;
    slug = page.slug;
  } catch (error) {
    if (typeof ref === 'string' && PAGE_ID_RE.test(ref)) pageId = ref;
    else throw error;
  }
  const client = await workspace.client();
  const response = await client.actions.run('page.purge_transitory_rooms', { pageId }, { signal });
  return { ...(slug ? { slug } : {}), pageId, ...response };
}

/**
 * Files of the signed manifest found in this workspace's build output (`pages/<slug>/dist/`) with
 * exactly the signed SHA-256: `tendril page publish` signs and uploads from there without the
 * page session, so the output is this workspace's copy of what it published.
 */
/** @typedef {{ path: string, type: string, size: number, hash: string }} ReleaseFile */
/** @param {string | undefined} output @param {ReleaseFile[]} files */
async function outputAssets(output, files) {
  const found = new Map();
  if (!output) return found;
  for (const file of files) {
    if (found.has(file.hash)) continue;
    const path = normalize(join(output, file.path));
    if (!path.startsWith(normalize(output) + sep)) continue;
    const bytes = await readFile(path).catch(() => null);
    if (bytes && createHash('sha256').update(bytes).digest('hex') === file.hash) found.set(file.hash, bytes);
  }
  return found;
}

/** @typedef {Awaited<ReturnType<import('@chronolog/peer-session').LogApplicationSession['releases']>>} Releases */
/** What holds the page log's releases: the application, else the session. @typedef {{ releases?: () => Releases | Promise<Releases> }} ReleaseLog */
/** @typedef {{ preparePublication(request: object): Promise<unknown>, publish(publication: unknown, assets: { hash: string, bytes: string }[]): Promise<{ treeRoot?: unknown } | null | undefined> }} Publisher */

/**
 * Re-send the files of the page log's main release (`app.releases()`) from the agent program's
 * open page: from this workspace's build output (`output`, verified against the release's
 * hashes), or the blobs the session retained at publish time (the page log's content).
 * @param {{ session?: Parameters<typeof recoverPublication>[0] & ReleaseLog, app?: ReleaseLog, control?: Publisher }} options
 * @param {{ output?: string, signal?: AbortSignal, attempts?: number, report?: (event: Record<string, unknown>) => unknown }} [options2]
 */
export async function reseedPublication({ session, app, control }, { output, signal, attempts = 5, report = () => {} } = {}) {
  if (!control) return { republished: false, reason: 'no_publisher_port' };
  const log = app ?? session;
  // The page log's main release (its files keyed by path)
  const release = typeof log?.releases === 'function' ? (await log.releases())?.main ?? null : null;
  const files = release?.files ? Object.entries(release.files).map(([path, f]) => ({ path, type: f.type, size: f.size, hash: f.hash })) : [];
  if (!files.length) return { republished: false, reason: 'no_publication' };
  const local = await outputAssets(output, files);
  const rest = files.filter(file => !local.has(file.hash));
  const recovered = rest.length ? await recoverPublication(session, { ...release, files: rest }, { signal }) : { complete: true, files: [], missing: [] };
  if (!recovered.complete) throw fail('reseed_assets_missing', 'Some published files are not in this workspace or on the page log; publish the page source again.', { missing: recovered.missing.map(f => f.path) });
  const held = /** @type {NonNullable<typeof release>} it lists files */ (release);
  const assets = [...new Map([...local, ...recovered.files.map(file => [file.hash, file.bytes])]
    .map(([hash, bytes]) => [hash, { hash, bytes: Buffer.from(bytes).toString('base64') }])).values()];
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const publication = await control.preparePublication({ operationId: `reseed-${String(held.treeRoot).slice(-16)}`, entry: held.entry, files, treeRoot: held.treeRoot });
      const receipt = await control.publish(publication, assets);
      report({ reseed: 'published', treeRoot: receipt?.treeRoot ?? held.treeRoot });
      return { republished: true, receipt };
    } catch (error) {
      // The host may still be receiving the log from this session's first sync round.
      lastError = error;
      await sleep(1000 * (attempt + 1), signal);
    }
  }
  throw lastError;
}
