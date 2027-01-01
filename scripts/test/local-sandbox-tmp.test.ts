import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { localSandboxExtensions, localVfsAdapter, type SandboxBytesStore } from '../../docs/tutorial/shared/helpers/local-sandbox.ts';

const REF_A = `cas:sha256-${'a'.repeat(64)}`;
const REF_B = `cas:sha256-${'b'.repeat(64)}`;
const REF_C = `cas:sha256-${'c'.repeat(64)}`;

function memoryStore(): SandboxBytesStore & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    async get(key) { return map.get(key) ?? null; },
    async put(key, value) { map.set(key, value.slice()); },
    async delete(key) { map.delete(key); },
  };
}

function fakeApp(heldHashes: Set<string>, logId = 'log-test-1') {
  const makeBranch = () => ({
    persisted: true,
    persistId: 'private-os',
    pending: [],
    async exportCas(hashes: readonly string[]) {
      for (const h of hashes) {
        if (!heldHashes.has(h)) throw new Error(`BRANCH_EXPORT_MISSING:${h}`);
      }
      return [];
    },
    async close() {},
    async destroy() { heldHashes.clear(); },
  });
  return {
    logId,
    async branch() { return makeBranch(); },
  } as unknown as Parameters<typeof localSandboxExtensions>[0]['app'];
}

it('everyone who asks for the saved /tmp while it is being read gets it', async () => {
  const store = memoryStore();
  store.map.set('sandbox-tmp:log-page-1:private-os', new TextEncoder().encode(REF_A));
  const ext = localSandboxExtensions({ app: fakeApp(new Set(['a'.repeat(64)]), 'log-page-1'), store });
  const get = ext.methods['sandbox.tmpGet'];
  assert.deepEqual(await Promise.all([get(), get()]), [{ tmpRoot: REF_A }, { tmpRoot: REF_A }]);
});

it('a private file stored by reference reads from its blob, and a part is never taken for the whole', async () => {
  const bytes = new TextEncoder().encode('a large file a command wrote');
  const drive = (part: object, held: Uint8Array | null) => localVfsAdapter({
    async query(_topic: string, input: unknown) {
      return (input as { query: string }).query === 'stat' ? { kind: 'file', size: bytes.length } : { size: bytes.length, ...part };
    },
    content: { get: async (hash: string) => hash === 'a'.repeat(64) ? held : null },
  } as unknown as Parameters<typeof localVfsAdapter>[0]).file('/mnt/big');
  assert.equal(await drive({ pageRoot: null, ref: REF_A }, bytes).readText(), 'a large file a command wrote');
  await assert.rejects(drive({ pageRoot: null, ref: REF_A }, null).readBytes(), /not on this device/u);
  await assert.rejects(drive({ pageRoot: REF_B }, null).readBytes(), /could not be read/u);
});

describe('Worker-owned localSandboxExtensions /tmp persistence', () => {
  it('persists per-logId /tmp in BytesStore, verifies CAS presence, enforces baseTmpRoot CAS, and wipes on reset/forkClose', async () => {
    const store = memoryStore();
    const held = new Set<string>(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]);
    const ext = localSandboxExtensions({ app: fakeApp(held, 'log-page-1'), store });

    // Initial state is null
    assert.deepEqual(await ext.methods['sandbox.tmpGet'](), { tmpRoot: null });

    // Set REF_A -> persisted under logId-scoped key
    assert.deepEqual(await ext.methods['sandbox.tmpSet']({ tmpRoot: REF_A, baseTmpRoot: null }), { updated: true, tmpRoot: REF_A });
    assert.deepEqual(await ext.methods['sandbox.tmpGet'](), { tmpRoot: REF_A });
    assert.ok(store.map.has('sandbox-tmp:log-page-1:private-os'));

    // Stale baseTmpRoot (concurrent job exit) must NOT clobber REF_A
    assert.deepEqual(await ext.methods['sandbox.tmpSet']({ tmpRoot: REF_B, baseTmpRoot: null }), { updated: false, tmpRoot: REF_A });
    assert.deepEqual(await ext.methods['sandbox.tmpGet'](), { tmpRoot: REF_A });

    // Matching baseTmpRoot updates cleanly
    assert.deepEqual(await ext.methods['sandbox.tmpSet']({ tmpRoot: REF_B, baseTmpRoot: REF_A }), { updated: true, tmpRoot: REF_B });

    // Reopening a fresh Worker instance restores REF_B from BytesStore for same logId, NOT for another logId
    const extReopened = localSandboxExtensions({ app: fakeApp(held, 'log-page-1'), store });
    assert.deepEqual(await extReopened.methods['sandbox.tmpGet'](), { tmpRoot: REF_B });
    const extOtherPage = localSandboxExtensions({ app: fakeApp(held, 'log-page-2'), store });
    assert.deepEqual(await extOtherPage.methods['sandbox.tmpGet'](), { tmpRoot: null });

    // Missing CAS node auto-clears stale tmpRoot instead of wedging with MissingDependencyError
    held.delete('b'.repeat(64));
    assert.deepEqual(await extReopened.methods['sandbox.tmpGet'](), { tmpRoot: null });
    assert.equal(store.map.has('sandbox-tmp:log-page-1:private-os'), false);

    // Scratch fork keeps independent in-memory /tmp and drops it on forkClose
    await extReopened.methods['sandbox.fork']({ fork: 'f1' });
    assert.deepEqual(await extReopened.methods['sandbox.tmpSet']({ fork: 'f1', tmpRoot: REF_C, baseTmpRoot: null }), { updated: true, tmpRoot: REF_C });
    assert.deepEqual(await extReopened.methods['sandbox.tmpGet']({ fork: 'f1' }), { tmpRoot: REF_C });
    await extReopened.methods['sandbox.forkClose']({ fork: 'f1' });
    await extReopened.methods['sandbox.fork']({ fork: 'f1' });
    assert.deepEqual(await extReopened.methods['sandbox.tmpGet']({ fork: 'f1' }), { tmpRoot: null });

    // sandbox.reset() wipes persisted /tmp
    assert.deepEqual(await extReopened.methods['sandbox.tmpSet']({ tmpRoot: REF_A }), { updated: true, tmpRoot: REF_A });
    await extReopened.methods['sandbox.reset']();
    assert.equal(store.map.has('sandbox-tmp:log-page-1:private-os'), false);
    assert.deepEqual(await extReopened.methods['sandbox.tmpGet'](), { tmpRoot: null });

    await ext.close();
    await extReopened.close();
    await extOtherPage.close();
  });
});
