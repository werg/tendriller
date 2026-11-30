// A release prepared exactly as every publisher prepares it (`@tendriller/core/publication`,
// used by the kit's publishPage) is accepted, stored and served by the host: one definition of a
// publication file's hash on both sides. A regression here broke every first-app deploy.
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  bytesToHex, createLogGenesis, createSigningIdentity, encodeLogGenesis, encodeSignedOperation, genesisLogId, hexToBytes, signOperationCore,
} from '@chronolog/peer-session';
import { computeBlobDagHash } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { preparePublication } from '../../session/publication.mjs';
import { createTestPage } from './public-fixture';
import { ownerHeaders, req, testWrapKey } from './helpers';

const hostKey = JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey as string;
async function body(response: Response): Promise<any> {
  const value = await response.json();
  if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(value)}`);
  return value;
}

describe('code publication files', () => {
  it('serves a release prepared by the shared publication module, chunked files included', async () => {
    const page = await createTestPage();
    const signer = await createSigningIdentity();
    const metadata = await body(await page.ownerApi('GET', 'application'));
    const created = await createLogGenesis({
      creator: { publicKey: signer.publicKey, wrapKey: testWrapKey(), reader: true, writer: true, administrator: true, publisher: true },
      privateLog: true, hostPublicKey: hostKey,
    });
    const genesis = structuredClone(created.genesis);
    (genesis.initialTopics.$admission as any).admission = {
      mode: 'attested', hostKey, accounts: [...metadata.admissionAccounts], grant: { reader: true, writer: true, administrator: true }, invites: [],
    };
    const genesisBytes = encodeLogGenesis(genesis);
    await body(await page.ownerApi('POST', 'peers/enrollment', {
      action: 'initialize', genesis: authorityRecord(genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }));

    const encoder = new TextEncoder();
    // app.js is larger than one 64 KiB CAS chunk, where a blob-DAG hash and a plain SHA-256 differ most.
    const app = encoder.encode('console.log("release");\n'.repeat(4000));
    const release = await preparePublication([
      { path: 'index.html', bytes: encoder.encode('<!doctype html><title>Shared definition</title>') },
      { path: 'app.js', bytes: app },
    ]);
    const hash = release.files.find(file => file.path === 'app.js')!.hash;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', app));
    expect(hash).toBe(bytesToHex(digest));
    expect(hash).not.toBe(computeBlobDagHash(app));

    const signed = await signOperationCore({
      version: 1, logId: genesisLogId(genesisBytes), author: hexToBytes(signer.publicKey), operationId: 'shared-publication',
      authorTimestampMs: BigInt(Date.now()), nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public',
      updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: release.files, treeRoot: release.treeRoot } }],
    }, signer.privateKey);
    const receipt = await body(await page.ownerApi('POST', 'peers/publication', {
      action: 'publish', op: authorityRecord(encodeSignedOperation(signed)), assets: release.assets,
    }));
    expect(receipt.release.treeRoot).toBe(release.treeRoot);
    const served = await req(`${page.pageUrl}_publications/${receipt.version}/app.js`, { headers: ownerHeaders(page.pageUrl) });
    expect(served.status).toBe(200);
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(app);

    // A blob-DAG hash is not a publication file hash: the host refuses it.
    const wrong = await preparePublication([{ path: 'index.html', bytes: encoder.encode('<!doctype html>x') }]);
    const dagHash = computeBlobDagHash(encoder.encode('<!doctype html>x'));
    const forged = await signOperationCore({
      version: 1, logId: genesisLogId(genesisBytes), author: hexToBytes(signer.publicKey), operationId: 'dag-hash-publication',
      authorTimestampMs: BigInt(Date.now()), nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public',
      updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: [{ ...wrong.files[0], hash: dagHash }] } }],
    }, signer.privateKey);
    const refused = await page.ownerApi('POST', 'peers/publication', {
      action: 'publish', op: authorityRecord(encodeSignedOperation(forged)), assets: [{ hash: dagHash, bytes: wrong.assets[0].bytes }],
    });
    expect(refused.status).toBe(400);
  });
});
