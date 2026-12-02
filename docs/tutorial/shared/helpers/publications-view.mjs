// Client-side `$publications` history inspector, P2P hash-recovery verifier, and signed rollback helper.
import { recoverPublication } from '@tendriller/core/publication-blobs';
import { adoptDesign, el, icon, badge, toast, timeAgo, formatAbsolute, confirmInPlace, emptyState, whatsThis } from '../ui/design.mjs';

/**
 * Wire the page's Service Worker P2P asset-recovery callback so pruned historical
 * publication assets (HTTP 404/410 from the host) transparently recover from connected
 * Chronolog peers with SHA-256 verification.
 */
export function wireServiceWorkerP2pRecovery({ runtime = globalThis.window?.tendril, session } = {}) {
  if (typeof runtime?.publication?.registerP2pAssetProvider !== 'function' || typeof session?.extensions?.call !== 'function') {
    return () => {};
  }
  return runtime.publication.registerP2pAssetProvider(async req => {
    try {
      return await session.extensions.call('publication.recoverAsset', [req]);
    } catch {
      return null;
    }
  });
}

async function verifyReleaseFiles(session, release, { fetchHost, mirror } = {}) {
  return recoverPublication(session, release, { fetchHost, mirror });
}

/** Query the signed `$publications` history from the local Chronolog session. */
export async function listPublicationHistory(session) {
  const res = await session.query('$publications', { history: true });
  const list = Array.isArray(res?.value) ? res.value : [];
  return [...list].sort((a, b) => Number(b.revision ?? 0) - Number(a.revision ?? 0));
}

/** Submit a signed `$publications` rollback operation targeting a historical revision or opId. */
export async function rollbackPublication(session, target, { operationId } = {}) {
  const payload = typeof target === 'number' || /^\d+$/.test(String(target))
    ? { action: 'rollback', revision: Number(target) }
    : { action: 'rollback', opId: String(target) };
  return session.submit({
    visibility: 'public',
    ...(operationId ? { operationId } : {}),
    updates: [{ topic: '$publications', input: payload }],
  });
}

const STYLE = `
.pv [hidden],.pv[hidden]{display:none!important}
.pv,.pv *{box-sizing:border-box}
.pv{display:grid;gap:.9rem;min-width:0}
.pv .pv-h{margin:0;font-size:1.05rem;display:flex;gap:.5rem;align-items:center}
.pv .pv-note{margin:0;font-size:.88rem;color:var(--ds-muted)}
.pv ol{list-style:none;margin:0;padding:0;display:grid;gap:.5rem;position:relative}
.pv li{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.2rem .8rem;align-items:start;padding:.75rem .9rem;border-radius:14px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.pv li[data-current=true]{border-color:color-mix(in srgb,var(--ds-accent) 45%,var(--ds-line));background:color-mix(in srgb,var(--ds-accent) 6%,var(--ds-surface))}
.pv li .rev{grid-row:1/3;display:grid;place-items:center;min-width:2.4rem;height:2.4rem;border-radius:12px;background:var(--ds-surface-2);font-weight:750;font-size:.85rem}
.pv li .title{display:flex;gap:.4rem;flex-wrap:wrap;align-items:center;font-weight:650}
.pv li .meta{font-size:.84rem;color:var(--ds-muted)}
.pv li .acts{grid-column:2;display:flex;gap:.4rem;flex-wrap:wrap;margin-top:.35rem}
.pv .pv-status{margin:0;font-size:.88rem}.pv .pv-status:empty{display:none}
`;

/**
 * Mount a reactive `$publications` version history panel with peer-backed SHA-256 recovery
 * checks and one-click signed rollback (confirmed in place) for authorized publishers/administrators.
 */
export function mountPublicationsHistory({ root, session, fetchHost } = {}) {
  if (!root || !session) return { refresh: async () => {}, destroy() {} };
  adoptDesign(document, { page: false });
  if (!document.getElementById('pv-style')) document.head.append(el('style', { id: 'pv-style' }, STYLE));
  const status = el('p.pv-status', { role: 'status' });
  const list = el('ol', { 'aria-label': 'Published versions' });
  const section = el('section.pv',
    el('h2.pv-h', icon('clock'), 'Published versions'),
    el('p.pv-note', 'Every version of this page’s app is signed and kept. You can go back to any of them. ',
      whatsThis('The host keeps the last 3 versions’ files (a rolling R2 cache). Older ones stay listed in the signed $publications history and are recovered from connected devices by their SHA-256 hash.', { title: 'Where old versions live' })),
    status, list);
  root.append(section);
  let destroyed = false;

  async function refresh() {
    if (destroyed) return;
    const history = await listPublicationHistory(session).catch(() => []);
    const current = (await session.query('$publications', {}))?.value?.current ?? null;
    const perms = typeof session.admission?.roster === 'function' ? await Promise.resolve(session.admission.roster()).catch(() => null) : null;
    const canPublish = Boolean(perms?.administrator || perms?.publisher);

    if (!history.length) {
      status.textContent = '';
      list.replaceChildren(emptyState({ icon: 'clock', title: 'Nothing published yet', body: 'When you or your agent publish this page’s app, each version shows up here, and you can go back to any of them.' }));
      return;
    }
    const items = history.map(rel => {
      const files = rel.files ?? [];
      const totalBytes = files.reduce((sum, file) => sum + Number(file.size ?? 0), 0);
      const isCurrent = Boolean(current && rel.opId === current.opId);
      const at = Number(rel.timestampMs ?? 0);
      const verifyBtn = el('button.ds-btn.secondary.sm', { type: 'button' }, icon('shield'), 'Check it can be restored');
      verifyBtn.onclick = async () => {
        verifyBtn.disabled = true;
        status.textContent = `Checking version ${rel.revision} with the host and connected devices…`;
        try {
          const rec = await verifyReleaseFiles(session, { ...rel, files }, { fetchHost });
          status.textContent = rec.complete
            ? `Version ${rel.revision} can be restored: ${rec.fromHost} files from the host, ${rec.fromPeers} from connected devices.`
            : `Version ${rel.revision} is missing ${rec.missing.length} ${rec.missing.length === 1 ? 'file' : 'files'} here and on connected devices. Open the page on a device that had it, then check again.`;
        } catch (err) {
          status.textContent = `Couldn’t check: ${err?.message ?? String(err)}`;
        } finally { verifyBtn.disabled = false; }
      };
      let rbBtn = null;
      if (canPublish && !isCurrent) {
        rbBtn = el('button.ds-btn.ghost.sm', { type: 'button' }, icon('undo'), 'Go back to this version');
        rbBtn.onclick = async () => {
          if (!await confirmInPlace(rbBtn, { message: `Make version ${rel.revision} current for everyone?`, confirmLabel: 'Go back', cancelLabel: 'Cancel', tone: 'neutral' })) return;
          rbBtn.disabled = true;
          status.textContent = `Going back to version ${rel.revision}…`;
          try {
            const op = await rollbackPublication(session, rel.revision, { operationId: `rollback-${rel.revision}-${crypto.randomUUID().slice(0, 8)}` });
            const mat = await op.materialized();
            status.textContent = mat.outcome === 'accepted' ? `Version ${rel.revision} is current again. Everyone gets it on their next load.` : `Couldn’t go back (${mat.rejectionCode ?? mat.outcome}).`;
            if (mat.outcome === 'accepted') toast(`Back on version ${rel.revision}`);
            await refresh();
          } catch (err) {
            status.textContent = `Couldn’t go back: ${err?.message ?? String(err)}`;
            rbBtn.disabled = false;
          }
        };
      }
      return el('li', { dataset: { current: String(isCurrent), revision: String(rel.revision) } },
        el('span.rev', `v${rel.revision}`),
        el('span.title', at ? timeAgo(at) : `Version ${rel.revision}`, isCurrent ? badge('Current', 'ok') : null, rel.rollbackOf ? badge(`went back to v${rel.rollbackOf}`, 'neutral') : null),
        el('span.meta', { title: at ? formatAbsolute(at) : '' }, `${files.length} ${files.length === 1 ? 'file' : 'files'} · ${totalBytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(totalBytes / 1024))} KB` : `${(totalBytes / 1024 / 1024).toFixed(1)} MB`}${at ? ` · ${formatAbsolute(at)}` : ''}`),
        el('span.acts', verifyBtn, rbBtn));
    });
    if (!destroyed) list.replaceChildren(...items);
  }

  void refresh();
  const off = typeof session.onChange === 'function' ? session.onChange(() => void refresh()) : () => {};
  return Object.freeze({
    element: section,
    refresh,
    destroy() { destroyed = true; off(); section.remove(); },
  });
}
