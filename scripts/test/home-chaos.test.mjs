// Home Tendril Chaos, Convergence, Custody & Cross-Origin Unlock Stress Suite:
// Drives a 6-peer encrypted Home Tendril cluster (Cloud Steward, Owner Laptop, Owner Phone,
// Org Teammate, Connected Agent, and Cold-Replay Observer) through seeded randomized partitions,
// concurrent mutual admin removals, adversarial $publications/$admission/$keys/home/homeAccess
// mutations, clock skew, duplicate retries, and cross-origin unlock/sharing storms.
//
// Run: node --test scripts/test/home-chaos.test.mjs
// Custom seed: HOME_CHAOS_SEED=12345 node --test scripts/test/home-chaos.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import * as p from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createRng, parseSeed } from '../../test/chaos/prng.mjs';
import { preparePublication } from '../../session/publication.mjs';
import {
  HOME_UNLOCK_SOURCE,
  attachHomeUnlockResponder,
  buildHomeBounceUrl,
} from '../../session/home-unlock.mjs';
import { attachHomeSharingResponder, requestHomeSharing } from '../../session/home-sharing.mjs';
import * as homeDomain from '../../docs/tutorial/templates/home/domain.mjs';

const utf8 = s => new TextEncoder().encode(s);
const SEED = parseSeed(process.env.HOME_CHAOS_SEED ?? '424242');

function framedPair() {
  const stop = new AbortController(), queues = [[], []], wakes = [[], []];
  let closed = false;
  const side = idx => ({
    signal: stop.signal,
    async send(frame) {
      if (closed || stop.signal.aborted) return;
      queues[1 - idx].push(frame.slice());
      wakes[1 - idx].splice(0).forEach(fn => fn());
    },
    async *frames(sig) {
      const combined = sig ? AbortSignal.any([stop.signal, sig]) : stop.signal;
      while (!combined.aborted) {
        if (queues[idx].length) { yield queues[idx].shift(); continue; }
        await new Promise(resolve => {
          const wake = () => { combined.removeEventListener('abort', wake); resolve(); };
          wakes[idx].push(wake);
          combined.addEventListener('abort', wake, { once: true });
        });
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      wakes.flat().forEach(fn => fn());
      try { if (!stop.signal.aborted) stop.abort(); } catch { /* ignore listener abort */ }
    },
  });
  return [side(0), side(1)];
}

async function syncPair(sessionA, sessionB) {
  const [a, b] = framedPair();
  const [linkA, linkB] = await Promise.all([
    sessionA.connectPeer({ connection: a }),
    sessionB.connectPeer({ connection: b }),
  ]);
  try {
    await Promise.allSettled([linkA.synchronize(), linkB.synchronize()]);
  } finally {
    await Promise.allSettled([linkA.close(), linkB.close()]);
    await Promise.allSettled([a.close(), b.close()]);
  }
}

async function syncMesh(sessions, rng) {
  const indices = sessions.map((_, i) => i);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = indices.length - 1; i > 0; i--) {
      const j = rng.int(0, i);
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    const hub = indices[0];
    for (let k = 1; k < indices.length; k++) {
      await syncPair(sessions[hub], sessions[indices[k]]);
    }
  }
}

async function createHomeCluster(t) {
  const devSteward = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devLaptop = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devPhone = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devTeammate = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devAgent = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devCold = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const hostId = await p.createSigningIdentity();

  const created = await p.createLogGenesis({
    creator: {
      publicKey: devLaptop.identity.publicKey,
      wrapKey: devLaptop.wrapKey.publicKey,
      subject: 'device',
      label: 'Owner Laptop',
      reader: true,
      writer: true,
      administrator: true,
      publisher: true,
    },
    members: [
      {
        publicKey: devPhone.identity.publicKey,
        wrapKey: devPhone.wrapKey.publicKey,
        subject: 'device',
        label: 'Owner Phone',
        reader: true,
        writer: true,
        administrator: true,
        publisher: true,
      },
      {
        publicKey: devSteward.identity.publicKey,
        wrapKey: devSteward.wrapKey.publicKey,
        subject: 'agent',
        label: 'Tendriller Cloud Steward',
        scopes: ['steward'],
        reader: true,
        writer: false,
        administrator: false,
        publisher: true,
      },
      {
        publicKey: devTeammate.identity.publicKey,
        wrapKey: devTeammate.wrapKey.publicKey,
        subject: 'device',
        label: 'Org Teammate',
        reader: true,
        writer: true,
        administrator: false,
        publisher: false,
      },
      {
        publicKey: devAgent.identity.publicKey,
        wrapKey: devAgent.wrapKey.publicKey,
        subject: 'agent',
        label: 'Connected Agent',
        reader: true,
        writer: true,
        administrator: false,
        publisher: false,
      },
      {
        publicKey: devCold.identity.publicKey,
        wrapKey: devCold.wrapKey.publicKey,
        subject: 'device',
        label: 'Cold Observer',
        reader: true,
        writer: false,
        administrator: false,
        publisher: false,
      },
    ],
    privateLog: true,
    enableBranches: true,
    fuel: 'metered',
    admission: {
      hostKey: hostId.publicKey,
      mode: 'attested',
      accounts: ['acct_chaos'],
      grant: { reader: true, writer: true, administrator: true, publisher: true },
      agentGrant: homeDomain.agentGrant,
      invites: [],
    },
    imports: homeDomain.imports,
    topics: homeDomain.topics,
  });

  const open = async dev => {
    const s = await p.createApplicationSession({
      device: dev,
      definition: homeDomain.definition,
      applicationId: created.logId,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key]]),
    });
    t.after(() => s.close());
    return s;
  };

  return {
    created,
    hostId,
    devs: { steward: devSteward, laptop: devLaptop, phone: devPhone, teammate: devTeammate, agent: devAgent, cold: devCold },
    sessions: {
      steward: await open(devSteward),
      laptop: await open(devLaptop),
      phone: await open(devPhone),
      teammate: await open(devTeammate),
      agent: await open(devAgent),
      cold: await open(devCold),
    },
  };
}

function randomHex(rng, bytes = 32) {
  let out = '';
  for (let i = 0; i < bytes; i++) out += rng.int(0, 255).toString(16).padStart(2, '0');
  return out;
}

test('Home reducers chaos: 6-peer partitioned CRDT bursts, adversarial writes, mutual admin removal, and custody state machine converge cleanly', { timeout: 120_000 }, async t => {
  const rng = createRng(SEED);
  const { devs, sessions } = await createHomeCluster(t);
  const activePeers = [sessions.laptop, sessions.phone, sessions.teammate, sessions.agent, sessions.steward];
  const allPeers = [...activePeers, sessions.cold];

  const goodPub = await preparePublication([
    { path: 'index.html', bytes: utf8('<!doctype html><title>Chaos Home</title>') },
    { path: 'configuration.json', bytes: utf8('{"applicationId":"chaos"}') },
    { path: 'worker.mjs', bytes: utf8('export default {};') },
  ]);
  const badPubMissingWorker = await preparePublication([
    { path: 'index.html', bytes: utf8('<!doctype html><title>Broken</title>') },
    { path: 'configuration.json', bytes: utf8('{}') },
  ]);

  // 1. Steward one-shot bootstrap publish (rev 0 -> 1), followed by concurrent adversarial publish storm.
  const bootOp = await sessions.steward.submit({
    visibility: 'public',
    awaitMaterialized: true,
    updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: goodPub.files, treeRoot: goodPub.treeRoot } }],
  });
  assert.equal((await bootOp.materialized()).outcome, 'accepted');
  await syncMesh(activePeers, rng);

  // Adversarial publication storm across Steward, Agent, Teammate, and Laptop (incomplete + weaken policy)
  const badPubResults = await Promise.all([
    sessions.steward.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: goodPub.files, treeRoot: goodPub.treeRoot } }] }),
    sessions.steward.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input: { action: 'configureBranch', branch: 'main', policy: { kind: 'shared', write: { mode: 'publishers' }, read: { mode: 'all' } } } }] }),
    sessions.laptop.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input: { action: 'configureBranch', branch: 'main', policy: { kind: 'shared', write: { mode: 'publishers' }, read: { mode: 'all' } } } }] }),
    sessions.laptop.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: badPubMissingWorker.files, treeRoot: badPubMissingWorker.treeRoot } }] }),
    sessions.agent.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: goodPub.files, treeRoot: goodPub.treeRoot } }] }),
    sessions.teammate.submit({ visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: goodPub.files, treeRoot: goodPub.treeRoot } }] }),
  ]);
  for (const op of badPubResults) {
    assert.notEqual((await op.materialized()).outcome, 'accepted', 'every adversarial $publications mutation must be rejected');
  }

  // 2. Partitioned directory & custody chaos across 6 rounds with randomized out-of-order merges.
  const linkIds = Array.from({ length: 12 }, (_, i) => `page-${i}`);
  const childLogs = Array.from({ length: 6 }, (_, i) => ({
    logId: randomHex(rng, 32),
    origin: `https://child-${i}.tendriller.site`,
    pageId: `child${i}abcdef`,
  }));
  const adminOwnedLinks = new Map(); // id -> { origin, logId } created by Laptop/Phone

  // Seed 4 admin-owned links (3 with logId + 1 bookmark without logId to verify non-admins cannot inject a logId!)
  for (let i = 0; i < 4; i++) {
    const id = linkIds[i];
    const origin = `https://owner-${i}.tendriller.site`;
    const logId = i < 3 ? childLogs[i].logId : '';
    const op = await sessions.laptop.command('upsertLink', {
      id,
      slug: `owner-${i}`,
      title: `Owner App ${i}`,
      url: `${origin}/`,
      origin,
      ...(logId ? { logId } : {}),
      folder: 'Critical',
      notes: 'Seeded by admin',
      pinned: i === 0,
    });
    assert.equal((await op.materialized()).outcome, 'accepted');
    adminOwnedLinks.set(id, { origin, logId });
  }
  await syncMesh(activePeers, rng);

  // Explicit check: non-admin/agent MUST NOT be able to inject a logId onto an admin bookmark that had none!
  const injectLogIdOp = await sessions.agent.submit({
    awaitMaterialized: true,
    updates: [{
      topic: 'home',
      input: { command: 'upsert_link', arguments: {
        id: linkIds[3],
        title: 'Owner App 3',
        url: 'https://owner-3.tendriller.site/',
        origin: 'https://owner-3.tendriller.site',
        logId: childLogs[3].logId,
       } },
    }],
  });
  assert.notEqual((await injectLogIdOp.materialized()).outcome, 'accepted', 'non-admin must not inject logId into admin bookmark');

  // Track adversarial rejection counters to ensure attacks actually ran
  let adversarialRejected = 0;
  let totalOps = 0;

  for (let round = 0; round < 6; round++) {
    // Partition into two disconnected islands (Island A: laptop+agent, Island B: phone+teammate+steward)
    const opsPerRound = 20;
    for (let step = 0; step < opsPerRound; step++) {
      totalOps++;
      const roll = rng.int(0, 99);
      const id = linkIds[rng.int(0, linkIds.length - 1)];

      if (roll < 15) {
        // Adversarial URL / logId / origin mismatch / Steward write attacks
        const attacker = [sessions.steward, sessions.agent, sessions.teammate, sessions.laptop][rng.int(0, 3)];
        const badPayloads = [
          { command: 'upsert_link', arguments: { id, title: 'XSS', url: 'javascript:alert(1)', origin: 'javascript:'  } },
          { command: 'upsert_link', arguments: { id, title: 'Creds', url: 'https://user:pass@evil.example/', origin: 'https://user:pass@evil.example'  } },
          { command: 'upsert_link', arguments: { id, title: 'Mismatch', url: 'https://a.example/path', origin: 'https://b.example'  } },
          { command: 'upsert_link', arguments: { id, title: 'Ctrl', url: 'https://a.example/\nfoo', origin: 'https://a.example'  } },
          { command: 'upsert_link', arguments: { id, title: 'BadLog', url: 'https://a.example/', origin: 'https://a.example', logId: 'xyz'  } },
          { command: 'upsert_link', arguments: { id, title: 'RemoteHttp', url: 'http://evil.example/', origin: 'http://evil.example'  } },
        ];
        const chosen = attacker === sessions.steward
          ? { command: 'upsert_link', arguments: { id, title: 'StewardSneak', url: 'https://sneak.example/', origin: 'https://sneak.example'  } }
          : badPayloads[rng.int(0, badPayloads.length - 1)];
        const op = await attacker.submit({ awaitMaterialized: true, updates: [{ topic: 'home', input: chosen }] });
        const mat = await op.materialized();
        assert.notEqual(mat.outcome, 'accepted', `adversarial home op unexpectedly accepted: ${JSON.stringify(chosen)}`);
        adversarialRejected++;
      } else if (roll < 30) {
        // Non-admin attempts to hijack admin-owned link's origin/logId or delete it
        const targetId = linkIds[rng.int(0, 3)];
        const orig = adminOwnedLinks.get(targetId);
        const nonAdmin = rng.int(0, 1) === 0 ? sessions.agent : sessions.teammate;
        const attack = rng.int(0, 2);
        const input = attack === 0
          ? { command: 'upsert_link', arguments: { id: targetId, title: 'Hijacked', url: 'https://evil.example/', origin: 'https://evil.example', logId: orig.logId  } }
          : attack === 1
            ? { command: 'upsert_link', arguments: { id: targetId, title: 'LogHijack', url: `${orig.origin}/`, origin: orig.origin, logId: randomHex(rng, 32)  } }
            : { command: 'remove_link', arguments: { id: targetId  } };
        const op = await nonAdmin.submit({ awaitMaterialized: true, updates: [{ topic: 'home', input }] });
        const mat = await op.materialized();
        assert.notEqual(mat.outcome, 'accepted', `non-admin hijacked/deleted admin link ${targetId}`);
        adversarialRejected++;
      } else if (roll < 55) {
        // Legitimate concurrent directory upserts across laptop, phone, teammate, agent
        const actor = [sessions.laptop, sessions.phone, sessions.teammate, sessions.agent][rng.int(0, 3)];
        const isAdminLink = adminOwnedLinks.has(id);
        const origin = isAdminLink ? adminOwnedLinks.get(id).origin : `https://app-${id}.tendriller.site`;
        const logId = isAdminLink ? adminOwnedLinks.get(id).logId : undefined;
        const op = await actor.command('upsertLink', {
          id,
          slug: id,
          title: `App ${id} r${round}s${step}`,
          url: `${origin}/?r=${round}`,
          origin,
          ...(logId ? { logId } : {}),
          folder: ['General', 'Projects', 'Personal', 'Critical'][rng.int(0, 3)],
          notes: `Updated at round ${round} step ${step}`,
          pinned: rng.int(0, 3) === 0,
        });
        await op.materialized();
      } else if (roll < 65) {
        // Admin deletes a non-critical link
        const nonCritId = linkIds[rng.int(4, linkIds.length - 1)];
        const admin = rng.int(0, 1) === 0 ? sessions.laptop : sessions.phone;
        const op = await admin.command('removeLink', { id: nonCritId });
        await op.materialized();
      } else if (roll < 85) {
        // Owner-only homeAccess state machine transitions (concurrent prepare / activate / abort / re-prepare)
        const admin = rng.int(0, 1) === 0 ? sessions.laptop : sessions.phone;
        const child = childLogs[rng.int(0, childLogs.length - 1)];
        const cur = (await admin.query('homeAccess', {query:'entry',arguments:{ logId: child.logId }})).value;
        const actionRoll = rng.int(0, 3);
        let op;
        if (!cur || actionRoll === 0) {
          op = await admin.submit({
            awaitMaterialized: true,
            updates: [{
              topic: 'homeAccess',
              input: {command:'prepare',arguments:{logId: child.logId, origin: child.origin, pageId: child.pageId, bridgeId: randomHex(rng, 32), sourceGroup: randomHex(rng, 32), expected: cur?.version ?? null}},
            }],
          });
        } else if (cur.pending && actionRoll === 1) {
          op = await admin.submit({
            awaitMaterialized: true,
            updates: [{
              topic: 'homeAccess',
              input: {command:'activate',arguments:{logId: child.logId, bridgeId: cur.bridgeId, expected: cur.version}},
            }],
          });
        } else if (cur.pending && actionRoll === 2) {
          op = await admin.submit({
            awaitMaterialized: true,
            updates: [{
              topic: 'homeAccess',
              input: {command:'abort',arguments:{logId: child.logId, expected: cur.version}},
            }],
          });
        } else {
          // Intentionally stale expected token or mismatched bridge identifier -> must fail closed!
          const badInput = rng.int(0, 1) === 0
            ? {command:'activate',arguments:{logId:child.logId,bridgeId:'not-a-bridge',expected:cur.version}}
            : {command:'abort',arguments:{logId:child.logId,expected:'stale-version-token'}};
          op = await admin.submit({ awaitMaterialized: true, updates: [{ topic: 'homeAccess', input: badInput }] });
          const mat = await op.materialized();
          assert.notEqual(mat.outcome, 'accepted', 'invalid/stale homeAccess op must fail closed');
          adversarialRejected++;
          continue;
        }
        await op.materialized();
      } else {
        // Unauthorized actors (Steward, Agent, Teammate) trying to touch homeAccess or escalate Steward
        const attacker = [sessions.steward, sessions.agent, sessions.teammate][rng.int(0, 2)];
        const child = childLogs[0];
        const op = rng.int(0, 1) === 0
          ? await attacker.submit({
            awaitMaterialized: true,
            updates: [{ topic: 'homeAccess', input: {command:'prepare',arguments:{logId: child.logId, origin: child.origin, pageId: child.pageId, bridgeId: randomHex(rng, 32), sourceGroup: randomHex(rng, 32), expected: null}} }],
          })
          : await sessions.laptop.submit({
            visibility: 'public',
            awaitMaterialized: true,
            updates: [{
              topic: '$admission',
              input: {
                action: 'setMember',
                member: {
                  publicKey: devs.steward.identity.publicKey,
                  wrapKey: devs.steward.wrapKey.publicKey,
                  subject: 'agent',
                  scopes: ['steward'],
                  reader: true,
                  writer: true, // forbidden!
                  administrator: false,
                  publisher: false,
                },
              },
            }],
          });
        assert.notEqual((await op.materialized()).outcome, 'accepted', 'unauthorized recovery or steward escalation must fail');
        adversarialRejected++;
      }
    }

    // Intra-island sync first, then full cross-island randomized merge!
    await syncPair(sessions.laptop, sessions.agent);
    await syncPair(sessions.phone, sessions.teammate);
    await syncMesh(activePeers, rng);
  }

  assert.ok(totalOps === 120 && adversarialRejected >= 25, `expected substantial adversarial pressure (got ${adversarialRejected})`);

  // 3. Concurrent mutual admin removal across a partition!
  // Laptop (admin) removes Phone while Phone (admin, partitioned!) simultaneously removes Laptop.
  // In canonical order, one removal wins and the other MUST fail; Home MUST NEVER end up without a human admin!
  const [remPhone, remLaptop] = await Promise.all([
    sessions.laptop.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$admission', input: { action: 'removeMember', publicKey: devs.phone.identity.publicKey } }],
    }),
    sessions.phone.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$admission', input: { action: 'removeMember', publicKey: devs.laptop.identity.publicKey } }],
    }),
  ]);
  await Promise.all([remPhone.materialized(), remLaptop.materialized()]);

  // Now merge EVERYTHING including the cold-replay observer (who saw ZERO prior ops!)
  await syncMesh(allPeers, rng);

  // Verify strong convergence invariants across ALL surviving peers + cold observer
  const refDirectory = (await sessions.cold.query('directory', {})).value;
  const refRecovery = (await sessions.cold.query('homeAccess', {query:'list',arguments:{}})).value
    .slice().sort((a, b) => a.logId.localeCompare(b.logId));
  const refRoster = (await sessions.cold.query('$admission', { kind: 'roster' })).value.members;
  const refPub = (await sessions.cold.query('$publications', {})).value;

  const isHumanAdmin = m => Boolean(m && m.administrator && m.subject === 'device' && !(m.scopes ?? []).includes('steward'));
  const humanAdmins = refRoster.filter(isHumanAdmin);
  assert.ok(humanAdmins.length >= 1, 'Home MUST ALWAYS retain at least one human device administrator after concurrent mutual removal!');

  // Surviving human admin tries to remove themselves -> MUST be blocked by last_human_admin_required!
  if (humanAdmins.length === 1) {
    const survivorSession = humanAdmins[0].publicKey === devs.laptop.identity.publicKey ? sessions.laptop : sessions.phone;
    const selfRemove = await survivorSession.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$admission', input: { action: 'removeMember', publicKey: humanAdmins[0].publicKey } }],
    });
    assert.notEqual((await selfRemove.materialized()).outcome, 'accepted', 'last human device admin cannot remove themselves');

    // Surviving human admin CAN now remove Cloud Steward cleanly!
    const rmSteward = await survivorSession.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$admission', input: { action: 'removeMember', publicKey: devs.steward.identity.publicKey } }],
    });
    assert.equal((await rmSteward.materialized()).outcome, 'accepted', 'human admin can remove Steward once admitted');
    await syncMesh([survivorSession, sessions.teammate, sessions.agent, sessions.cold], rng);
  }

  // Verify admin-owned links still keep their original origin & logId intact
  const finalDirectory = (await sessions.cold.query('directory', {})).value;
  for (const [id, expected] of adminOwnedLinks.entries()) {
    const row = finalDirectory.links.find(l => l.id === id);
    assert.ok(row, `admin-owned link ${id} must never have been deleted by non-admins`);
    assert.equal(row.origin, expected.origin, `origin of ${id} must never be hijacked`);
    assert.equal(row.log_id, expected.logId, `logId of ${id} must never be hijacked`);
  }

  // Verify every active peer (not removed) converged to bit-identical directory, recovery list, and $publications
  const finalRoster = (await sessions.cold.query('$admission', { kind: 'roster' })).value.members;
  const finalPub = (await sessions.cold.query('$publications', {})).value;
  assert.equal(finalPub.branches.main.policy.write.mode, 'admins', 'main branch must stay admins-only');
  assert.equal(finalPub.branches.main.revision, 1, 'only Steward bootstrap rev 1 should have succeeded');
  assert.ok(!finalRoster.some(m => m.publicKey === devs.steward.identity.publicKey), 'Steward removed cleanly');

  for (const peer of [sessions.teammate, sessions.agent, sessions.cold]) {
    assert.deepEqual((await peer.query('directory', {})).value, finalDirectory, 'directory converged across peers');
    assert.deepEqual(
      (await peer.query('homeAccess', {query:'list',arguments:{}})).value.slice().sort((a, b) => a.logId.localeCompare(b.logId)),
      (await sessions.cold.query('homeAccess', {query:'list',arguments:{}})).value.slice().sort((a, b) => a.logId.localeCompare(b.logId)),
      'homeAccess converged across peers',
    );
  }

  // Verify every homeAccess entry satisfies structural invariants (exact bridge identifiers when active, valid origin)
  for (const entry of refRecovery) {
    const full = (await sessions.cold.query('homeAccess', {query:'entry',arguments:{ logId: entry.logId }})).value;
    if (full && !full.pending) {
      assert.match(full.bridgeId, /^[0-9a-f]{64}$/u);
      assert.match(full.sourceGroup, /^[0-9a-f]{64}$/u);
      assert.equal(full.secret, undefined);
      assert.equal(full.keyring, undefined);
    }
  }
});

test('Home cross-origin unlock & sharing chaos: adversarial messages, replay protection, witness coalescing, and out-of-order delivery', { timeout: 30_000 }, async () => {
  const rng = createRng(SEED + 7);
  const logId = randomHex(rng, 32);
  const secret = randomHex(rng, 32);
  const homeOrigin = 'https://home.tendriller.site';
  const childOrigin = 'https://child.tendriller.site';
  const evilOrigin = 'https://evil.example';

  // Build synthetic message-bus windows for Home + Child + Evil
  const makeWindow = origin => {
    const listeners = new Set();
    const storage = new Map();
    const win = {
      closed: false,
      location: { origin, href: `${origin}/`, pathname: '/', search: '', hash: '' },
      history: { replaceState(_s, _t, url) { win.location.hash = ''; win.location.pathname = url; } },
      sessionStorage: {
        getItem: k => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: k => storage.delete(k),
      },
      addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
      postMessage(data, targetOrigin) {
        // Dispatch asynchronously with randomized origin check
        if (targetOrigin && targetOrigin !== '*' && targetOrigin !== origin) return;
        queueMicrotask(() => {
          for (const fn of [...listeners]) fn({ data, origin: this._senderOrigin, source: this._senderWindow });
        });
      },
      _deliverFrom(senderWin, senderOrigin, data, targetOrigin) {
        if (targetOrigin && targetOrigin !== '*' && targetOrigin !== origin) return;
        for (const fn of [...listeners]) fn({ data, origin: senderOrigin, source: senderWin });
      },
    };
    return win;
  };

  const homeWin = makeWindow(homeOrigin);
  const childWin = makeWindow(childOrigin);
  const evilWin = makeWindow(evilOrigin);

  // Routing hints do not authorize a device or transport credentials.
  const responder = attachHomeUnlockResponder({
    targetWindow: homeWin,
    isAllowedOrigin: (orig, id) => orig === childOrigin && id === logId,
  });
  assert.deepEqual(await responder.handleBounceHash('#home-admit=!!!not-base64!!!'), { handled: true, reason: 'invalid_request' });
  const badSchemeBounce = '#home-admit=' + Buffer.from(JSON.stringify({
    logId, nonce: 'a'.repeat(32), returnUrl: 'javascript:alert(1)',
  })).toString('base64url');
  assert.deepEqual(await responder.handleBounceHash(badSchemeBounce), { handled: true, reason: 'invalid_return_url' });
  const evilBounce = '#home-admit=' + Buffer.from(JSON.stringify({
    logId, nonce: 'a'.repeat(32), returnUrl: `${evilOrigin}/steal`,
  })).toString('base64url');
  assert.deepEqual(await responder.handleBounceHash(evilBounce), { handled: true, reason: 'origin_denied' });
  const bounceUrl = buildHomeBounceUrl({ homeUrl: `${homeOrigin}/`, logId, returnUrl: `${childOrigin}/app` });
  const bounceRes = await responder.handleBounceHash(new URL(bounceUrl).hash);
  assert.equal(bounceRes.handled, true);
  assert.equal(new URL(bounceRes.redirectUrl).hash, '#home-origin=' + encodeURIComponent(homeOrigin));
  assert.equal(bounceRes.redirectUrl.includes(secret), false);
  // Replaying a routing hint conveys no additional rights or key material.
  assert.deepEqual(await responder.handleBounceHash(new URL(bounceUrl).hash), bounceRes);

  // Spoofed postMessage from evilOrigin MUST NOT leak secret
  let evilLeaked = false;
  evilWin.postMessage = () => { evilLeaked = true; };
  homeWin._deliverFrom(evilWin, evilOrigin, {
    source: HOME_UNLOCK_SOURCE,
    type: 'request',
    logId,
    nonce: 'abcdefghijklmnop1234',
  }, homeOrigin);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(evilLeaked, false, 'evil origin must never receive page secret');
  responder.close();

  // 2. Home Sharing responder under 16-tab storm + witness coalescing + out-of-order evidence-before-admission!
  let authorizeCalls = 0;
  let shareCalls = 0;
  const changeListeners = new Set();
  const groupHex = randomHex(rng, 32);
  const keyCommitment = randomHex(rng, 32);
  const mailboxVerifyKey = randomHex(rng, 1952);
  const homeLogId = randomHex(rng, 32);
  const grants = new Map();

  const mockHomeSession = {
    onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
    groups: {
      async visibility(topic) {
        if (topic === 'homeAccess') return { canRead: true, everyone: false, group: groupHex };
        return null;
      },
    },
    extensions: { async call() { return { logId: homeLogId }; } },
    async query(topic, args) {
      if (topic === '$exports') return { value: null };
      return { value: null };
    },
    authority: {
      async query(input) {
        if(input.kind==='controllers')return {epoch:'root'};
        if(input.kind==='devices')return [...grants.values()].filter(g=>g.publicKey===input.publicKey);
        return grants.has(input.generation);
      },
      async endorse({command}) {
        authorizeCalls++;
        await new Promise(r=>setTimeout(r,15));
        const generation=randomHex(rng,32);
        grants.set(generation,{...command.grant,generation});
        return {id:generation,operation:{async materialized(){return {outcome:'accepted'};}}};
      },
      async prepare(input) {return mockHomeSession.observations.share('authority-'+input.generation);},
    },
    async openReceiveBridge() { return { recipient: 'encrypted-device-capsule' }; },
    observations: {
      async prepare(input) { return mockHomeSession.observations.share(JSON.stringify(input)); },
      async verifyStep() { return {status:'verified'}; },
      async defineExport() { return { async materialized() { return { outcome: 'accepted' }; } }; },
      async share(name) {
        shareCalls++;
        await new Promise(r => setTimeout(r, 10));
        return {
          name,
          certificate: {
            source: homeLogId,
            result: { value: { group: groupHex, epoch: 0, keyCommitment, mailboxVerifyKey, rotateOnRemove: true } },
          },
        };
      },
    },
  };

  const sharingResponder = attachHomeSharingResponder({
    session: mockHomeSession,
    getPageBridge: (orig, id) => (orig === childOrigin && id === logId ? {bridgeId: 'b'.repeat(64), sourceGroup: groupHex} : null),
    isAllowedOrigin: (orig, id) => orig === childOrigin && id === logId,
    targetWindow: homeWin,
  });

  // A preexisting native grant is required; duplicate transport requests never issue authority.
  const devPub = randomHex(rng, 1952);
  const devWrap = randomHex(rng, 1184);
  const nonce = randomHex(rng, 16);
  const generation = randomHex(rng, 32);
  grants.set(generation, {generation, publicKey:devPub, wrapKey:devWrap, capabilities:['member']});
  const receivedByChild = [];
  const childPeer = {
    closed: false,
    postMessage(msg, targetOrigin) {
      if (targetOrigin === childOrigin) receivedByChild.push(msg);
    },
  };

  for (let i = 0; i < 8; i++) {
    homeWin._deliverFrom(childPeer, childOrigin, {
      channel: 'tendriller-sharing/v1',
      type: 'request',
      logId,
      nonce,
      device: { publicKey: devPub, wrapKey: devWrap },
    }, homeOrigin);
  }
  await new Promise(r => setTimeout(r, 120));
  assert.equal(authorizeCalls, 0, 'transport must never mint an authority grant');
  assert.ok(receivedByChild.length >= 1);
  assert.ok(receivedByChild.every(m => m.type === 'bridge-request'));
  homeWin._deliverFrom(childPeer, childOrigin, {
    channel:'tendriller-sharing/v1', type:'bridge', logId, nonce,
    capsule:{packet:{certificate:{projection:{kind:'query',topic:'$keys',input:{kind:'receiveBridge',id:'b'.repeat(64)}}}}},
  }, homeOrigin);
  await new Promise(r=>setTimeout(r,80));
  assert.ok(receivedByChild.some(m=>m.type==='admission'));
  const unknownReplies=[];
  homeWin._deliverFrom({closed:false,postMessage(m){unknownReplies.push(m);}},childOrigin,{
    channel:'tendriller-sharing/v1',type:'request',logId,nonce:randomHex(rng,16),
    device:{publicKey:randomHex(rng,1952),wrapKey:randomHex(rng,1184)},
  },homeOrigin);
  await new Promise(r=>setTimeout(r,40));
  assert.equal(authorizeCalls,0,'allowlisted origin cannot authorize an unknown supplied device');
  assert.equal(unknownReplies[0]?.type,'error');
  assert.match(unknownReplies[0]?.message,/Approve this device/);

  // Verify closed peers are pruned cleanly even past the 64-peer cap!
  for (let i = 0; i < 70; i++) {
    const ephemeral = { closed: true, postMessage() {} };
    homeWin._deliverFrom(ephemeral, childOrigin, {
      channel: 'tendriller-sharing/v1',
      type: 'request',
      logId,
      nonce: randomHex(rng, 16),
      device: { publicKey: devPub, wrapKey: devWrap },
    }, homeOrigin);
  }
  await new Promise(r => setTimeout(r, 60));
  // Trigger onChange: live childPeer still receives fresh evidence update!
  for (const fn of changeListeners) fn();
  await new Promise(r => setTimeout(r, 80));
  assert.ok(receivedByChild.some(m => m.type === 'evidence'), 'live peer still receives evidence after 70 closed peers pruned');
  sharingResponder.close();

  // 3. Client-side requestHomeSharing: out-of-order evidence-before-admission + transient Worker failure recovery!
  const childClientWin = makeWindow(childOrigin);
  let capturedNonce = null;
  const fakeHomePopup = {
    closed: false,
    postMessage(msg, targetOrigin) {
      if (targetOrigin === homeOrigin && msg?.type === 'request') capturedNonce = msg.nonce;
    },
  };
  let unlockAttempts = 0;
  const eventsSeen = [];
  const fakeChildSession = {
    extensions: {
      async call(name, args) {
        if (name === 'admission.sharing.verifyStep') return {status:'verified'};
        if (name === 'admission.sharing.identity') return { logId, publicKey: devPub, wrapKey: devWrap };
        if (name === 'admission.sharing.unlock') {
          unlockAttempts++;
          if (unlockAttempts === 1) throw new Error('Transient Worker wake failure');
          eventsSeen.push(['unlock', args[0].capsule.generation]);
          return { phase: 'admitted' };
        }
        if (name === 'admission.sharing.receive') {
          eventsSeen.push(['receive', args[0].seq]);
          return { ok: true };
        }
        throw new Error(`unexpected ${name}`);
      },
    },
  };
  const errors = [];
  const reqHandle = requestHomeSharing(fakeChildSession, `${homeOrigin}/`, {
    targetWindow: childClientWin,
    homeWindow: fakeHomePopup,
    timeoutMs: 8000,
    onError: e => errors.push(e.message),
  });
  // Wait for request nonce
  for (let i = 0; i < 20 && !capturedNonce; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(capturedNonce, 'requestHomeSharing sent request');

  // Deliver EVIDENCE *before* ADMISSION, plus spoofed-origin packet that must be ignored!
  childClientWin._deliverFrom(fakeHomePopup, evilOrigin, {
    channel: 'tendriller-sharing/v1', type: 'error', nonce: capturedNonce, logId, message: 'spoofed error',
  }, childOrigin);
  childClientWin._deliverFrom(fakeHomePopup, homeOrigin, {
    channel: 'tendriller-sharing/v1', type: 'evidence', nonce: capturedNonce, logId,
    packet: { seq: 2 }, sourcePacket: { seq: 2 },
  }, childOrigin);
  childClientWin._deliverFrom(fakeHomePopup, homeOrigin, {
    channel: 'tendriller-sharing/v1', type: 'admission', nonce: capturedNonce, logId,
    capsule: { generation: 'gen-1' }, packet: { seq: 1 }, sourcePacket: { seq: 1 },
  }, childOrigin);

  const res = await reqHandle.ready;
  assert.deepEqual(res, { received: true });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(unlockAttempts, 2, 'transient Worker failure retried cleanly');
  assert.deepEqual(eventsSeen, [['receive', 2], ['unlock', 'gen-1']], 'earlier evidence is consumed before attempting admission');
  assert.equal(errors.length, 1);
  reqHandle.close();
});
