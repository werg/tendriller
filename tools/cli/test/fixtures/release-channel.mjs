import { createLog, signExportedViewCutQuorum } from '@chronolog/peer-session';
import { createLogIdentity, createLogServiceHandler, MemoryBytesStore, openLogServiceHost, signHostRequest } from '@chronolog/peer-session/log-service';

export async function releaseChannelFixture(viewName = 'channel/production') {
  const members = [createLogIdentity(), createLogIdentity()];
  const signer = members[0];
  const host = openLogServiceHost({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    creator: signer,
    finality: { signers: { keys: members.map(member => member.publicKeyHex) }, quorum: 2, slackMs: 5000, intervalMs: 0 },
    domains: [{ domain: 'release', isDefaultDomain: true, topics: ['releases'] }],
  });
  const logId = genesis.logId;
  const logUrl = 'https://releases.example/_tendril/log';
  let lastTime = 0;
  let servedAt = null;
  let tampered = false;
  const handler = createLogServiceHandler({
    async call(method, args) {
      if (method === 'readExportedView') {
        const [id, stream, options] = /** @type {Parameters<typeof host.readExportedView>} */ (args);
        const result = await host.readExportedView(id, stream, { ...options, ...(servedAt === null ? {} : { cutTimeMs: servedAt }) });
        if (tampered) return { ...result, cut: { ...result.cut, auth: { ...result.cut.auth, signers: [] } } };
        return result;
      }
      return host.call(method, args);
    },
  }, { prefix: '/_tendril/log' });

  return {
    source: { logId, logUrl, viewName },
    async publish(entries, stream = viewName) {
      const now = Math.max(lastTime + 1, Date.now());
      lastTime = now;
      const body = { domain: 'release', viewName: stream, keyMode: /** @type {const} */ ('order-keyed'),
        entries: Object.entries(entries).map(([key, value]) => /** @type {const} */ ([key, Buffer.from(JSON.stringify(value))])) };
      const draft = await host.draftExportedView(logId, (signHostRequest({ logId, action: 'publish_export', body, signer, issuedAtMs: now })));
      const cut = signExportedViewCutQuorum(members, { logId, viewName: stream, domain: 'release', cutTimeMs: now, viewRoot: draft.viewRoot, authoritySeq: 0 });
      await host.publishExportedView(logId, (signHostRequest({ logId, action: 'publish_export', body: { ...body, cut }, signer, issuedAtMs: now })));
      return cut;
    },
    serveAt(cutTimeMs) { servedAt = cutTimeMs; },
    tamper() { tampered = true; },
    async fetch(input, init) {
      return (await handler(new Request(input, init))) ?? new Response('missing', { status: 404 });
    },
  };
}
