import { expect, it } from 'vitest';
import {
  bytesToHex, createSigningIdentity, encodeSignedOperation, genesisLogId, hexToBytes, signOperationCore, type TopicUpdate,
} from '@chronolog/peer-session';
import { createPageGenesis } from '../../session/admission.mjs';
import { authorityRecord } from '../../contract/authority.mjs';
import { preparePublication } from '../../session/publication.mjs';
import { createTestPage } from './public-fixture';
import { testWrapKey } from './helpers';
import { syncRequest } from './sync-v3';

const encoder = new TextEncoder();
async function body(response: Response): Promise<any> {
  const value = await response.json();
  if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(value)}`);
  return value;
}

/**
 * On an open-read page `_tendril/cas` answers are shared-cacheable (`public`), except a node only
 * a read-restricted branch names: that answer depends on who asks, so it stays `private`. A
 * subgraph answer is filtered per viewer, so it is never `public` either.
 */
it('never marks a CAS node of a read-restricted branch, or a subgraph, as publicly cacheable', async () => {
  const page = await createTestPage();
  const owner = await createSigningIdentity();
  const created = await createPageGenesis({ identity: owner, wrapKey: testWrapKey(),
    authority: { mode: 'open', openRead: true, openWrite: true }, privateLog: false });
  const logId = genesisLogId(created.genesisBytes);
  await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'initialize', genesis: authorityRecord(created.genesisBytes),
    casNodes: created.casNodes.map(node => ({ hash: node.hash, bytes: bytesToHex(node.bytes) })) }));
  let seq = 0;
  const sign = async (updates: readonly TopicUpdate[]) => encodeSignedOperation(await signOperationCore({
    version: 1, logId, author: hexToBytes(owner.publicKey), operationId: `op-${++seq}`, authorTimestampMs: BigInt(Date.now() + seq),
    nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public', updates,
  }, owner.privateKey));
  const publish = async (branch: string, files: { path: string; bytes: Uint8Array }[]) => {
    const release = await preparePublication(files);
    const op = await sign([{ topic: '$publications', input: { action: 'publish', branch, entry: 'index.html', files: release.files, treeRoot: release.treeRoot } }]);
    await body(await page.ownerApi('POST', 'peers/publication', { action: 'publish', op: authorityRecord(op), assets: release.assets }));
    return release;
  };
  const exchange = await syncRequest(page.ownerSync, 'control', [await sign([{ topic: '$publications', input: {
    action: 'configureBranch', branch: 'secret', policy: { kind: 'shared', write: { mode: 'publishers' }, read: { mode: 'restricted' } },
  } }])]);
  expect(exchange.reply?.accepted ?? 0).toBe(1);

  const main = await publish('main', [{ path: 'index.html', bytes: encoder.encode('<!doctype html><title>Main</title>') }]);
  const secret = await publish('secret', [
    { path: 'index.html', bytes: encoder.encode('<!doctype html><title>Secret</title>') },
    { path: 'plan.js', bytes: encoder.encode('export const plan = "restricted";\n') },
  ]);
  // A public control node reads the same for everyone: shared-cacheable. Its subgraph is not.
  const controlHash = created.casNodes[0]!.hash;
  const shared = await page.ownerApi('GET', `cas/sha256-${controlHash}`);
  expect(shared.status).toBe(200);
  expect(shared.headers.get('Cache-Control')).toMatch(/^public,/u);
  const subgraph = await page.ownerApi('GET', `cas/sha256-${controlHash}?subgraph=1`);
  expect(subgraph.status).toBe(200);
  expect(subgraph.headers.get('Cache-Control')).toMatch(/^private,/u);
  // A file only the read-restricted branch names is never answered as `public`.
  const secretHash = secret.files.find(f => f.path === 'plan.js')!.hash;
  const restricted = await page.ownerApi('HEAD', `cas/sha256-${secretHash}`);
  expect(restricted.headers.get('Cache-Control') ?? '').not.toMatch(/^public/u);
  expect(main.files.length).toBe(1);
});
