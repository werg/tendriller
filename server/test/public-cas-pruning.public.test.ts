import { expect, it } from 'vitest';
import { casRef, collectControlReferencedCasHashes, ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel';

it('retains the public execution graph without retaining private execution roots', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const leaf = await cas.put(new TextEncoder().encode('public receipts'), [], 'public');
  const root = await cas.put(new TextEncoder().encode('public indexes'), [leaf], 'public');
  const privateRoot = await cas.put(new TextEncoder().encode('private indexes'), [], 'private');
  const kept = await collectControlReferencedCasHashes({ executionState: { public: casRef(root), default: casRef(privateRoot) }, cas });
  expect([...kept].sort()).toEqual([root, leaf].sort());
});
