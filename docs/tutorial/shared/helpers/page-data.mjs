// Agent-first page data. `npm run init -- <slug>` creates the page's LogGenesis
// (pinning `$admission`, `$keys`, `$seals`, `$publications`, `$reducers`, and the host attestation
// key) and epoch 0 key before any browser exists. On private pages (`privateLog: true`), application
// reducers, schemas, and topic names are installed in the encrypted `chronolog.reducers.default`
// partition by default so the blind host never sees them.
import { createApplicationSession } from '@chronolog/peer-session';
import { installPrivateReducers, openPageGenesis, synchronizeHost } from '@tendriller/core/admission';
import { declareLabeledGroup, partitionGroupReducers } from '@tendriller/core/groups';

export async function initializePageData(context, { imports, topics, groups = null, browserFirst = false, ownerGrant, agentGrant, authority, privateLog, privateReducers = true, admissionSchedule, seals, signalPolicy, snapshotTrust, minClientVersion, fuel, paranoid } = {}) {
  const marker = { applicationId: context.page.applicationId, publicKey: context.signer.publicKey, creator: browserFirst ? 'browser' : 'agent' };
  const existing = await context.readPrivate('initialized.json', true);
  if (existing && JSON.stringify({ ...existing, creator: marker.creator }) !== JSON.stringify(marker)) {
    throw Object.assign(Error('Retained initialized.json belongs to another page or signer; inspect it, nothing was replaced.'), { code: 'page_marker_mismatch' });
  }
  let created = false;
  let metadata = await context.host.peers.application({ signal: context.signal });
  if (groups && browserFirst && metadata.genesis === null) {
    throw Object.assign(Error('Initialize declared key groups with the agent so each group receives its own reducer sources.'), { code: 'browser_first_groups_unsupported' });
  }
  if (!browserFirst || metadata.genesis !== null) {
    const partition = groups && await partitionGroupReducers({
      imports: { ...groups.imports, ...imports }, topics: { ...groups.bindings, ...topics }, groups: groups.declarations,
    });
    const device = await context.openDevice({ create: true });
    try {
      const opened = await openPageGenesis({
        store: device.store,
        identity: device.identity,
        wrapKey: context.wrapKey,
        ...(device.pqWrapKey?.publicKey ? { pqWrapKey: device.pqWrapKey.publicKey } : {}),
        peers: context.host.peers,
        applicationId: context.page.applicationId,
        imports: partition?.defaultImports ?? imports,
        topics: partition?.defaultTopics ?? topics,
        ...(privateLog === undefined ? {} : { privateLog }),
        privateReducers,
        ...(authority === undefined ? {} : { authority }),
        admissionSchedule,
        seals,
        ...(signalPolicy === undefined ? {} : { signalPolicy }),
        ...(snapshotTrust === undefined ? {} : { snapshotTrust }),
        ...(minClientVersion === undefined ? {} : { minClientVersion }),
        ...(fuel === undefined ? {} : { fuel }),
        // Unset: the account default the host reports (`paranoidRequired`) applies.
        ...(paranoid === undefined ? {} : { paranoid }),
        create: !browserFirst,
        subject: 'agent',
        ...(ownerGrant === undefined ? {} : { ownerGrant }),
        ...(agentGrant === undefined ? {} : { agentGrant }),
        signal: context.signal,
      });
      created = opened.created;
      if (opened.genesis?.privateLog && (opened.privateReducerSeed || groups)) {
        const session = await createApplicationSession({
          device,
          applicationId: context.page.applicationId,
          genesis: opened.genesisBytes,
          casNodes: opened.casNodes,
          ...(opened.epoch0Key ? { epochKeys: new Map([[0, opened.epoch0Key]]) } : {}),
        });
        try {
          await installPrivateReducers(session, opened.privateReducerSeed, { peers: context.host.peers, signal: context.signal });
          // Declared key groups (`tendril.json` "groups", `groups.declarations`): created now when
          // this agent is one of their members, otherwise left as a sealed request the owner's
          // browser materializes on its first visit.
          if (groups && Object.keys(groups.declarations ?? {}).length) {
            for (const decl of Object.values(groups.declarations)) {
              await declareLabeledGroup(session, device.store, decl, partition.groupReducers[decl.label]);
            }
            await synchronizeHost({ session, peers: context.host.peers, signal: context.signal }).catch(() => {});
          }
        } finally {
          await session.close();
        }
      }
      metadata = await context.host.peers.application({ signal: context.signal });
    } finally {
      await device.close();
    }
  }
  if (!existing) await context.savePrivate('initialized.json', { ...marker, creator: created ? 'agent' : marker.creator });
  return { created, dataInitialized: metadata.genesis !== null, creator: existing?.creator ?? (created ? 'agent' : marker.creator) };
}
