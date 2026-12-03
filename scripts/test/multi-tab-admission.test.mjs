// docs/MULTI_TAB.md: two tabs of one administrator device both network, share its key and rank
// the same, so both would auto-admit a newcomer. The device duty lock (`asDeviceDuty`, a Web Lock
// per device and log) makes the second tab first read what its sibling stored, and skip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSigningIdentity } from '@chronolog/peer-session';
import { MemoryStore, until, world, owner, relay } from './helpers/admission-world.mjs';

/** A minimal `navigator.locks`: exclusive, FIFO, per name (Node has no Web Locks). */
function installLocks() {
  const tails = new Map();
  const locks = {
    request(name, callback) {
      const previous = tails.get(name) ?? Promise.resolve();
      const run = previous.then(() => callback({ name }));
      tails.set(name, run.catch(() => {}));
      return run;
    },
  };
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { ...(globalThis.navigator ?? {}), locks } });
  return () => { if (prior) Object.defineProperty(globalThis, 'navigator', prior); else delete globalThis.navigator; };
}

test('two tabs of one administrator device admit a pending device once', async () => {
  const restore = installLocks();
  const w = await world();
  try {
    // Tab A creates the page; tab B is the same device (same signer and store) in another tab.
    const signer = await createSigningIdentity(), store = new MemoryStore();
    const tabA = await w.participant({ principal: owner, signer, store });
    await until(() => tabA.admission.state.phase === 'admitted', 'tab A admitted');
    const tabB = await w.participant({ principal: owner, signer, store });
    await relay(tabA, tabB);
    await until(async () => { await tabB.admission.refresh(); return tabB.admission.state.phase === 'admitted'; }, 'tab B sees its device admitted');
    // What BroadcastChannel store sync does between real tabs: tab B reads what tab A stored.
    tabB.session.syncFromStore = async () => { await relay(tabA, tabB); return true; };
    tabA.session.syncFromStore = async () => { await relay(tabB, tabA); return true; };
    const admits = { A: 0, B: 0 };
    for (const [name, tab] of [['A', tabA], ['B', tabB]]) {
      const admit = tab.session.admitMember.bind(tab.session);
      tab.session.admitMember = async (...args) => { admits[name]++; return admit(...args); };
    }

    const phone = await w.participant({ principal: owner });
    await until(async () => {
      await Promise.all([tabA.admission.refresh(), tabB.admission.refresh()]);
      await relay(tabA, phone); await relay(tabB, phone);
      await phone.admission.refresh();
      return phone.admission.state.phase === 'admitted';
    }, 'the phone is admitted', 15_000);
    await Promise.all([tabA.admission.refresh(), tabB.admission.refresh()]);
    assert.equal(admits.A + admits.B, 1, `admitted once across the device's tabs (A ${admits.A}, B ${admits.B})`);
  } finally { await w.close(); restore(); }
});
