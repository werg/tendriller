// One page inside the workspace's single agent program: the page's log application session
// (`@tendriller/core/log-page`) under the agent's own identity, kept in the page's directory.
// The agent joins attested as its agent account (`agent:<id>`), is an admin on the log (it lets
// new devices in and delivers them the page's keys while no person's device is online), and opens
// the log of a page it prepares before anyone claims it.
import { join } from 'node:path';
import { describeApplication, exportSigningPrivateKey, hexToBytes } from '@chronolog/peer-session';
import { bindApplicationSession } from '@chronolog/peer-session/browser';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { createLogIdentity, createSqliteCasDriver, decodeLogWire, encodeLogWire, serveLogApplication } from '@chronolog/peer-session/log-service';
import { openLogPage, watchAccountRoles } from '@tendriller/core/log-page';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { forkExtensions, openForkSeed } from '@tendriller/core/log-forks';
import { privateReleaseExtensions } from '@tendriller/core/private-publication';
import { branchExtensions } from '@tendriller/core/publication';
import { pageSession } from '@tendriller/core/page-session';

/** What an attached terminal may call: its binding's capabilities, as owner-port access. */
function attachAccess(policy) {
  const caps = policy?.capabilities;
  if (!Array.isArray(caps)) return 'admin';
  if (caps.includes('admission') || policy.rawSubmit === true) return 'admin';
  return caps.includes('commands') || caps.includes('content') ? 'write' : 'read';
}

/** The agent's log identity: its one shared signing key and wrap key, on every page. */
export async function agentLogIdentity(context) {
  const signingSeed = await exportSigningPrivateKey(context.signer.privateKey);
  try {
    return createLogIdentity({ signingSeed, wrapSeed: Uint8Array.from(context.wrapKey.privateKey) });
  } finally { signingSeed.fill(0); }
}

/** The agent's page API, as `openLogPage`'s host routes. */
function agentPageRoutes(context) {
  const host = context.host;
  return {
    pageInfo: () => host.request('/log/page'),
    attest: deviceHex => host.request('/log/attest', { method: 'POST', body: { deviceHex } }),
    stateDefinition: body => host.request('/log/definition', { method: 'PUT', body }),
    inviteEmail: body => host.request('/log/invite-email', { method: 'POST', body }),
    homeSeal: async body => body === undefined ? (await host.request('/log/home-seal')).seal ?? null : (await host.request('/log/home-seal', { method: 'PUT', body }), null),
    async openLog(param) {
      const response = await host.fetch(`${host.base}/log/openLog`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: encodeLogWire([param]),
      });
      const body = decodeLogWire(await response.text());
      if (!response.ok) throw Object.assign(Error(body?.error ?? body?.message ?? `The page host answered ${response.status}`), { code: body?.code ?? `http_${response.status}` });
      return body.result;
    },
  };
}

/** Raw bytes per release-file upload request (base64 in JSON stays under the host's 8 MiB). */
const UPLOAD_BYTES = 5 * 1024 * 1024;
const releaseFileRecord = files => Object.fromEntries(files.map(f => [f.path, { hash: f.hash, size: f.size, type: f.type }]));

/**
 * The page's main-branch release on its log, for an attached terminal and the re-seed of a
 * restored page: `preparePublication` checks a release's files, `publish` stores the files the
 * host does not hold yet (`/log/assets`) and states the release on the log (`publishRelease`,
 * which the host serves once it settles). A release already current on the log is not stated again.
 */
export function publicationControl(context, definition, app) {
  const current = () => app.releases().main ?? null;
  return Object.freeze({
    definition: async () => ({ definition: describeApplication(definition) }),
    publication: async () => {
      const release = current();
      return release ? { branch: 'main', ...release } : null;
    },
    async preparePublication({ operationId, entry = 'index.html', files, treeRoot }) {
      // Every release names its files' chronolog-tree/v1 (the log refuses one without).
      if (typeof treeRoot !== 'string' || !/^cas:sha256-[0-9a-f]{64}$/u.test(treeRoot)) {
        throw Object.assign(Error('A publication names its files\' treeRoot (@tendriller/core/publication preparePublication).'), { code: 'publication_tree_root_required' });
      }
      if (!Array.isArray(files) || files.length === 0) throw Object.assign(Error('A publication names its files.'), { code: 'publication_files_required' });
      return { payload: { operationId, entry, treeRoot, files: files.map(({ path, hash, size, type }) => ({ path, hash, size, type })) } };
    },
    async publish(publication, assets) {
      const { entry, treeRoot, files } = publication?.payload ?? {};
      if (typeof treeRoot !== 'string' || !Array.isArray(files)) throw Object.assign(Error('Prepare the publication first (preparePublication).'), { code: 'publication_unprepared' });
      const host = context.host;
      const types = new Map(files.map(f => [f.hash, f.type]));
      const { missing } = await host.request('/log/assets', { method: 'POST', body: { have: assets.map(a => a.hash) } });
      const wanted = new Set(missing);
      let batch = [], bytes = 0, uploaded = 0;
      const flush = async () => {
        if (batch.length) await host.request('/log/assets', { method: 'POST', body: { assets: batch } });
        uploaded += batch.length; batch = []; bytes = 0;
      };
      for (const asset of assets) {
        if (!wanted.has(asset.hash)) continue;
        const size = Math.floor(asset.bytes.length * 3 / 4);
        if (bytes + size > UPLOAD_BYTES) await flush();
        batch.push({ hash: asset.hash, bytes: asset.bytes, type: types.get(asset.hash) ?? 'application/octet-stream' });
        bytes += size;
      }
      await flush();
      const unchanged = current()?.treeRoot === treeRoot;
      if (!unchanged) await app.publishRelease({ branch: 'main', treeRoot, entry, files: releaseFileRecord(files) });
      return { branch: 'main', treeRoot, uploaded, ...(unchanged ? { unchanged: true } : {}) };
    },
  });
}

export async function openNativePage(context, { definition, imports, topics, privateLog, groups } = {}) {
  context.signal?.throwIfAborted();
  const store = await NativeBytesStore.open(context.devicePath ?? join(context.page.directory, 'log.sqlite'));
  let opened, sqliteDriver;
  try {
    const identity = await agentLogIdentity(context);
    sqliteDriver = await createSqliteCasDriver();
    // A copy of another page (`tendril page fork`): the source sealed its data to this agent
    const kept = context.readPrivate ? await context.readPrivate('fork-seed.json', true).catch(() => null) : null;
    opened = await openLogPage({
      base: new URL(context.page.pageUrl.endsWith('/') ? context.page.pageUrl : `${context.page.pageUrl}/`).href,
      store,
      imports: definition?.imports ?? imports,
      topics: definition?.topics ?? topics,
      ...(groups ? { groups } : {}),
      identity,
      ...(privateLog === undefined ? {} : { privateLog }),
      sqliteDriver,
      ...(kept?.sealed ? { forkSeed: () => openForkSeed({ ...kept.sealed, ct: hexToBytes(kept.sealed.ct) }, identity, kept.context) } : {}),
      signal: context.signal,
      ...(definition ? { definition } : {}),
      ...agentPageRoutes(context),
    });
  } catch (error) {
    await store.close?.();
    throw error;
  }
  const { app } = opened;
  context.report({ admission: 'phase', phase: app.isMember() ? 'admitted' : 'waiting-admission', created: opened.created, joined: opened.joined });
  // A member whose account has no role yet may be the page's new owner (a claim): ask the host
  const stopRoles = watchAccountRoles(app, opened.refreshRoles, {
    onError: error => context.report({ admission: 'roles_failed', code: error?.code ?? 'roles_failed' }),
  });
  const owned = pageOwnerExtensions(app, { definition, onJoined: opened.bindTopics, inviteEmail: opened.inviteEmail });
  const forks = forkExtensions(app, { sqliteDriver }), releases = privateReleaseExtensions(app), branches = branchExtensions(app);
  const extensions = { ...owned, methods: { ...owned.methods, ...forks.methods, ...releases.methods, ...branches.methods }, access: { ...owned.access, ...forks.access, ...releases.access, ...branches.access } };
  // Report each device (or passkey) that joins while the agent runs; it seals them the page keys
  const reported = new Set();
  const stopNotices = extensions.subscribe(({ state }) => {
    for (const notice of state?.notices ?? []) {
      if (reported.has(notice.id)) continue;
      reported.add(notice.id);
      context.report({ admission: notice.kind, subject: notice.subject, publicKey: notice.publicKey });
    }
  });
  const paged = pageSession(app, { applicationId: context.page.applicationId, definition: definition ?? null });
  const session = definition ? bindApplicationSession(paged, definition) : paged;
  let closing;
  return {
    session,
    app,
    created: opened.created,
    control: publicationControl(context, definition, app),
    /** Serve the session to an attached terminal under its binding's policy. */
    attach: (port, policy) => serveLogApplication(app, port, { access: attachAccess(policy), extensions }),
    close: () => closing ??= (async () => {
      stopRoles();
      stopNotices?.();
      try { await app.close(); } finally { await store.close?.(); }
    })(),
  };
}
