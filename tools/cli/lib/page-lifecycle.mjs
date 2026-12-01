// Page lifecycle commands (issue #168): `tendril pages`, `tendril page archive|restore|pin|unpin`,
// and the agent program's re-seed of a page whose host copy was deleted. Archiving and
// host deletion never touch this workspace: the local log and retained blobs stay.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { recoverPublication } from '@tendriller/core/publication-blobs';

const fail = (code, message, extra = {}) => Object.assign(Error(message), { code, ...extra });
const STATES = ['all', 'active', 'archived', 'host_data_deleted', 'pinned'];
const SORTS = ['last_active', 'created', 'size'];
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

/** `tendril pages [--archived] [--search TEXT] [--state S] [--sort S] [--limit N] [--cursor C]` */
export async function listPages(workspace, flags = {}, { signal } = {}) {
  const state = flags.archived ? 'archived' : (flags.state ?? 'all');
  if (!STATES.includes(state)) throw fail('invalid_state', `--state must be one of ${STATES.join(', ')}`);
  if (flags.sort !== undefined && !SORTS.includes(flags.sort)) throw fail('invalid_sort', `--sort must be one of ${SORTS.join(', ')}`);
  const limit = flags.limit === undefined ? 50 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail('invalid_limit', '--limit must be 1–100');
  const client = await workspace.client();
  const local = new Map((await workspace.pages()).map(page => [page.id, page.slug]));
  const result = await client.pages.list({ state, limit, signal,
    ...(flags.search ? { search: String(flags.search) } : {}), ...(flags.sort ? { sort: flags.sort } : {}), ...(flags.cursor ? { cursor: String(flags.cursor) } : {}) });
  const self = await client.self({ signal }).catch(() => null);
  // With the owner's paranoid default on, pages that are not paranoid are flagged.
  const wantParanoid = self?.account?.account_defaults?.paranoid === true;
  return {
    pages: result.pages.map(page => ({
      slug: local.get(page.id) ?? page.slug ?? null, id: page.id, name: page.name ?? null, lifecycle: page.lifecycle ?? 'active',
      pinned: Boolean(page.pinned), last_active_at: page.last_active_at ?? null, archived_at: page.archived_at ?? null,
      bytes: page.bytes ?? 0, page_url: page.page_url ?? null, local: local.has(page.id),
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
 * host copy was deleted it waits (bounded) for the running agent program to re-seed it
 * from this workspace's local copy.
 */
export async function changePageLifecycle(workspace, action, ref, { signal, waitMs = 20_000 } = {}) {
  const page = await workspace.page(ref);
  const host = (await workspace.client()).page(page.id);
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
    return { slug: page.slug, ...restored, next: 'The host copy was deleted. Start tendril agent run in this workspace: it re-seeds the page from its local copy (log, envelopes and the current publication).' };
  }
  const deadline = Date.now() + waitMs;
  let lifecycle = restored.lifecycle;
  while (lifecycle === 'restoring' && Date.now() < deadline) {
    await sleep(1000, signal);
    const info = await host.info({ signal }).catch(() => null);
    lifecycle = info?.lifecycle?.lifecycle ?? lifecycle;
  }
  return { slug: page.slug, ...restored, lifecycle,
    ...(lifecycle === 'active' ? { reseed: 'complete' } : { next: 'The running agent program is re-seeding this page; check tendril pages or the agent program log.' }) };
}

/**
 * Files of the signed manifest found in this workspace's build output (`pages/<slug>/dist/`) with
 * exactly the signed SHA-256: `tendril page publish` signs and uploads from there without the
 * page session, so the output is this workspace's copy of what it published.
 */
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

/**
 * Re-seed a host-data-deleted page from the agent program's open session: the host sync
 * pushes the log as soon as the session connects; this re-sends the current publication
 * from this workspace's build output (`output`, verified against the signed hashes), the
 * blobs the session retained at publish time, or connected peers.
 */
export async function reseedPublication({ session, control }, { output, signal, attempts = 5, report = () => {} } = {}) {
  if (!control) return { republished: false, reason: 'no_publisher_port' };
  const current = (await session.query('$publications', {}))?.value?.current ?? null;
  if (!current || !Array.isArray(current.files) || !current.files.length) return { republished: false, reason: 'no_publication' };
  const local = await outputAssets(output, current.files);
  const rest = current.files.filter(file => !local.has(file.hash));
  const recovered = rest.length ? await recoverPublication(session, { ...current, files: rest }, { signal }) : { complete: true, files: [], missing: [] };
  if (!recovered.complete) throw fail('reseed_assets_missing', 'Some published files are not in this workspace or on connected peers; publish the page source again.', { missing: recovered.missing.map(f => f.path) });
  const files = current.files.map(file => ({ path: file.path, type: file.type, size: file.size, hash: file.hash }));
  const assets = [...new Map([...local, ...recovered.files.map(file => [file.hash, file.bytes])]
    .map(([hash, bytes]) => [hash, { hash, bytes: Buffer.from(bytes).toString('base64') }])).values()];
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const publication = await control.preparePublication({ operationId: `reseed-${String(current.opId).slice(0, 16)}`, entry: current.entry, files, ...(current.treeRoot ? { treeRoot: current.treeRoot } : {}) });
      const receipt = await control.publish(publication, assets);
      report({ reseed: 'published', version: receipt?.version ?? null });
      return { republished: true, receipt };
    } catch (error) {
      // The host may still be receiving the log from this session's first sync round.
      lastError = error;
      await sleep(1000 * (attempt + 1), signal);
    }
  }
  throw lastError;
}
