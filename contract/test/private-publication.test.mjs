import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_PADDING_BUCKET,
  openEncryptedRelease,
  openPrivateBlob,
  packEncryptedBundle,
  paddedBucketSize,
  prepareEncryptedRelease,
  PRIVATE_RELEASE_FORMAT,
  resolveEncryptedBranch,
  sha256Hex,
  unpackEncryptedBundle,
} from '../private-publication.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();

describe('private-publication (two-layer encrypted bundles & branch resolution)', () => {
  it('packs and unpacks deterministic power-of-2 padded bundles with per-file SHA-256 verification', async () => {
    const packed = await packEncryptedBundle([
      { path: 'app.mjs', bytes: enc.encode('export function mount(){ return "secret"; }'), type: 'text/javascript; charset=utf-8' },
      { path: 'app.css', bytes: enc.encode('body{color:rebeccapurple}'), type: 'text/css; charset=utf-8' },
    ]);
    assert.equal(packed.bytes.byteLength, MIN_PADDING_BUCKET);
    assert.equal(packed.files.length, 2);
    assert.equal(paddedBucketSize(5000), 8192);

    const unpacked = await unpackEncryptedBundle(packed.bytes, { expectedRootHash: packed.plainRootHash });
    assert.equal(unpacked.plainRootHash, packed.plainRootHash);
    assert.equal(dec.decode(unpacked.files.get('app.mjs').bytes), 'export function mount(){ return "secret"; }');
    assert.equal(dec.decode(unpacked.files.get('app.css').bytes), 'body{color:rebeccapurple}');

    // Tampering with a single byte fails integrity verification.
    const tampered = packed.bytes.slice();
    tampered[200] ^= 0xff;
    await assert.rejects(() => unpackEncryptedBundle(tampered, { expectedRootHash: packed.plainRootHash }), { code: /mismatch|invalid/u });
  });

  it('encrypts and opens full releases including large external encrypted content blobs', async () => {
    const logId = 'a'.repeat(64);
    const group = 'b'.repeat(64);
    const epochKey = crypto.getRandomValues(new Uint8Array(32));
    const reportBytes = enc.encode(JSON.stringify({ confidential: 'Project Helios Q4' }));
    const blobStore = new Map();

    const prepared = await prepareEncryptedRelease({
      files: [
        { path: 'app.mjs', bytes: enc.encode('export const hello = 42;'), type: 'text/javascript; charset=utf-8' },
        { path: 'app.css', bytes: enc.encode('.secret{display:block}'), type: 'text/css; charset=utf-8' },
      ],
      externalBlobs: [
        { path: 'reports/q4.json', bytes: reportBytes, type: 'application/json' },
      ],
      entry: 'app.mjs',
      css: ['app.css'],
      params: { title: 'Helios Executive Brief' },
      logId,
      group,
      epoch: 2,
      epochKey,
      message: 'Initial confidential release',
    });

    assert.equal(prepared.release.format, PRIVATE_RELEASE_FORMAT);
    assert.equal(prepared.uploads.length, 2);
    for (const u of prepared.uploads) {
      assert.equal(await sha256Hex(u.bytes), u.cipherHash);
      // Ciphertext must never contain plaintext secrets.
      assert.equal(dec.decode(u.bytes).includes('Project Helios'), false);
      blobStore.set(u.cipherHash, u.bytes);
    }

    const opened = await openEncryptedRelease({
      release: prepared.release,
      fetchBlob: async hash => blobStore.get(hash) ?? null,
      logId,
      epochKey,
    });
    assert.equal(opened.params.title, 'Helios Executive Brief');
    assert.equal(dec.decode(opened.files.get('app.mjs').bytes), 'export const hello = 42;');
    const report = await opened.readBlob('reports/q4.json');
    assert.equal(dec.decode(report.bytes), JSON.stringify({ confidential: 'Project Helios Q4' }));

    // The worker path (`privatePub.readBlob`) opens one asset from its signed metadata alone.
    const meta = prepared.release.blobs['reports/q4.json'];
    const ciphertext = blobStore.get(meta.cipherHash);
    assert.equal(dec.decode(await openPrivateBlob({ ciphertext, epochKey, logId, meta })), JSON.stringify({ confidential: 'Project Helios Q4' }));
    // ...and refuses a substituted ciphertext or metadata that names other plaintext.
    const other = prepared.uploads.find(u => u.cipherHash !== meta.cipherHash).bytes;
    await assert.rejects(() => openPrivateBlob({ ciphertext: other, epochKey, logId, meta }), { code: 'private_blob_cipher_mismatch' });
    await assert.rejects(() => openPrivateBlob({ ciphertext, epochKey, logId, meta: { ...meta, plainSize: meta.plainSize + 1 } }), { code: 'private_blob_plain_mismatch' });

    // Wrong key fails AEAD authentication.
    const wrongKey = crypto.getRandomValues(new Uint8Array(32));
    await assert.rejects(() => openEncryptedRelease({
      release: prepared.release,
      fetchBlob: async hash => blobStore.get(hash) ?? null,
      logId,
      epochKey: wrongKey,
    }));
  });

  it('resolves encrypted branches with fragment > pk route > confidential subgroup > default priority', () => {
    const fakeRel = title => ({
      current: {
        opId: '1'.repeat(64),
        revision: 1,
        author: '2'.repeat(64),
        authorTimestampMs: 1000,
        release: { format: PRIVATE_RELEASE_FORMAT, entry: 'app.mjs', params: { title }, bundle: {}, files: [] },
      },
    });
    const execGroup = 'c'.repeat(64);
    const publicationsByGroup = {
      default: {
        defaultBranch: 'main',
        branches: { main: fakeRel('Main'), draft: fakeRel('Draft') },
        routes: { 'pk:alice': 'draft' },
      },
      [execGroup]: {
        defaultBranch: 'supervisor',
        branches: { supervisor: fakeRel('Supervisor View') },
        routes: {},
      },
    };

    // Subgroup member lands on confidential subgroup branch automatically.
    const autoExec = resolveEncryptedBranch({ publicationsByGroup, selfPublicKey: 'bob' });
    assert.equal(autoExec.branch, 'supervisor');
    assert.equal(autoExec.group, execGroup);

    // Explicit `#~main` fragment overrides cleanly client-side.
    const explicit = resolveEncryptedBranch({ publicationsByGroup, selfPublicKey: 'bob', fragmentBranch: 'main' });
    assert.equal(explicit.branch, 'main');
    assert.equal(explicit.group, 'default');

    // Member without exec group key only has `default` decrypted and honors `pk:alice` route.
    const defaultOnly = { default: publicationsByGroup.default };
    const alice = resolveEncryptedBranch({ publicationsByGroup: defaultOnly, selfPublicKey: 'alice' });
    assert.equal(alice.branch, 'draft');
    const carol = resolveEncryptedBranch({ publicationsByGroup: defaultOnly, selfPublicKey: 'carol' });
    assert.equal(carol.branch, 'main');
  });
});
