import {prepareHomeBridge} from '@tendriller/core/home-sharing';

export async function connectToHome({session, responder, item, logId, child, arrivalNonce}) {
  await session.extensions?.call?.('groups.ensureDeclared', []).catch(() => {});
  const visibility = await session.groups?.visibility?.('homeAccess');
  if (!visibility?.canRead || !/^[0-9a-f]{64}$/u.test(visibility.group ?? '') || visibility.everyone) {
    throw new Error('This device must hold Home’s private access-group key before it can link pages.');
  }
  const topic = `g.${visibility.group}.homeAccess`;
  const readEntry = async () => (await session.query(topic, {query:'entry',arguments:{origin:item.origin,logId}})).value;
  const writeAccess = async (command, args) => {
    const op = await session.submit({ updates: [{ topic, input: {command,arguments:{...args,logId}} }] });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') throw new Error(settled.rejectionCode || 'Home access update was rejected.');
  };
  const bridge = await prepareHomeBridge(session, logId);
  try {
    let entry = await readEntry();
    if (!entry?.pending || entry.sourceGroup !== bridge.sourceGroup) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const bridgeId = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      await writeAccess('prepare', { expected: entry?.version ?? null, bridgeId, sourceGroup: bridge.sourceGroup, origin: item.origin, pageId: item.accountPage?.id || item.id });
      entry = await readEntry();
    }
    if (!entry?.pending || !entry.bridgeId) throw new Error('Could not prepare the Home connection.');
    // An uncertain target reply retains the same identifier for an exact retry.
    const enrollment = await responder.enrollPage(item.url, { child, logId, arrivalNonce, id: entry.bridgeId, ...bridge });
    const { bridgeId } = enrollment;
    if (bridgeId !== entry.bridgeId) throw new Error('The target returned a different Home connection.');
    const linkId = item.encryptedLink?.id || item.accountPage?.id || item.id;
    const bookmark = await session.command('connectLink', {id:linkId, title:item.title, url:item.url, origin:item.origin, logId});
    const result = await bookmark.materialized();
    if (result.outcome !== 'accepted') throw Error(result.rejectionCode || 'Home could not save the connected page.');
    // Keep the accepted target bridge pending until its directory entry is durable.
    // A failed bookmark save can then retry the same enrollment.
    await writeAccess('activate', { expected: entry.version, bridgeId });
    enrollment.finish();
  } finally { if (bridge.packet.transfer) await session.observations.releasePrepared(bridge.packet.transfer); }
}
