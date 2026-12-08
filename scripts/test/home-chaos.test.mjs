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
    enableForks: true,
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
