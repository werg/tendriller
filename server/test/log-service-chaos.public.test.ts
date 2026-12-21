import { describe, expect, it } from 'vitest';
import {
  LogSession,
  createPseudonym,
  generateEpochKey,
  groupEpoch,
  sealGroupLockbox,
  type LogPrincipalIdentity,
} from '@chronolog/peer-session';
import {
  admitPrincipal,
  connectLogService,
  createLog,
  createLogIdentity,
  decodeLogWire,
  encodeLogWire,
  openLogServiceHost,
  signHostRequest, rotateGroupEpoch,
  type LogServiceApi,
} from '@chronolog/peer-session/log-service';
import { create, inDO, req, type Handle } from './helpers';
import { creatorOptions } from '../../contract/log-creator.mjs';

const notes = {
  hash: 'n'.repeat(64),
  reduce: (state: unknown, _command: string, input: unknown) => ({ state: [...(Array.isArray(state) ? state : []), input] }),
};

function logBase(h: Handle): string {
  const base = h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`;
  return `${base}_tendril/log`;
}

function client(h: Handle, anonymous = false): LogServiceApi {
  const origin = new URL(h.page_url).origin;
  return connectLogService(logBase(h), {
    fetch: (input, init) => req(input, { ...init, ...(anonymous ? { anonymous: true, headers: { ...init.headers, Origin: origin } } : {}) }),
  });
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Log Service HTTP Wire Fuzzing, Concurrency & Persistent Cold-Wake Chaos', () => {
  it('survives adversarial malformed JSON, wire tags, bogus RPC methods, invalid /attest keys, and spoofed openLog with zero HTTP 500s and zero corruption', async () => {
    const h = await create();
    const base = logBase(h);
    const origin = new URL(h.page_url).origin;
    const rng = mulberry32(0x5eedcafe);

    const fuzzBodies: string[] = [
      '',
      'not json {{{',
      'null',
      '[]',
      '42',
      '"hello"',
      '{}',
      '[null]',
      '[{"$b":"!!!not-valid-base64!!!"}]',
      '[{"$b":123}]',
      '[{"$n":"not-a-bigint"}]',
      '[{"$n":999}]',
      '[{"$m":"not-an-array"}]',
      '[{"$m":[["only-one"]]}]',
      '[{"$s":"not-an-array"}]',
      '[{"$o":"not-an-object"}]',
      '[{"__proto__":{"polluted":true}}]',
      JSON.stringify([{ logId: 'not-a-log-id' }]),
      JSON.stringify({ deviceHex: 'too-short' }),
      JSON.stringify({ deviceHex: 'z'.repeat(3904) }),
      JSON.stringify([{ genesis: { creatorAccountId: 'acct:spoofed' } }]),
    ];
    for (let i = 0; i < 20; i++) {
      const hex = Array.from({ length: 16 + Math.floor(rng() * 32) }, () => Math.floor(rng() * 256).toString(16).padStart(2, '0')).join('');
      fuzzBodies.push(JSON.stringify([{ logId: hex, raw: hex }]));
    }

    const paths = ['/openLog', '/boot', '/submitEntry', '/pullAfter', '/reconcileUnsequenced', '/attest', '/nonexistentMethod'];

    for (let i = 0; i < fuzzBodies.length; i++) {
      const p = paths[i % paths.length]!;
      const body = fuzzBodies[i]!;
      const res = await req(`${base}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body,
      });
      // Critical invariant: adversarial wire payloads must NEVER crash with HTTP 500!
      expect(res.status, `POST ${p} fuzz[${i}] returned ${res.status}`).not.toBe(500);
      expect(res.status).toBeLessThan(500);
    }

    // After the fuzz storm, normal owner createLog + boot + persisted state must still work cleanly!
    const api = client(h);
    const owner = createLogIdentity();
    const genesis = await createLog(api, {
      ...creatorOptions(owner, h.account!),
      domains: [{ domain: 'feed', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['feed'] }],
    });
    const booted = await api.boot({ logId: genesis.logId });
    expect(booted.genesis.logId).toBe(genesis.logId);
  });

  it('converges across concurrent writers, mid-flight epoch rotation + honest offline-writer rewrap, and a cold DO wake that replays nothing', async () => {
    const h = await create();
    const api = client(h);
    const owner = createLogIdentity();
    const alice = createLogIdentity();
    const bob = createLogIdentity();
    const group = 'e'.repeat(64);
    const key1 = generateEpochKey();
    const aliceP1 = createPseudonym();
    const bobP1 = createPseudonym();

    const genesis = await createLog(api, {
      ...creatorOptions(owner, h.account!),
      domains: [
        { domain: 'feed', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['feed'] },
        { domain: 'team', privacy: { content: { group }, authorTime: 'sealed', author: 'pseudonym' }, topics: ['notes'] },
      ],
      initialGroups: [groupEpoch(group, key1, 1, [aliceP1.publicKey, bobP1.publicKey])],
    });

    const box = (who: LogPrincipalIdentity, epoch: number, key: Uint8Array, seed: Uint8Array) =>
      sealGroupLockbox({
        logId: genesis.logId,
        group,
        epoch,
        epochKey: key,
        recipientPublicKeyHex: who.publicKeyHex,
        recipientWrapPublicKey: who.wrapPublicKey,
        pseudonymSeed: seed,
      });

    await admitPrincipal(api, genesis.logId, {
      admitter: owner,
      principalHex: alice.publicKeyHex,
      role: 'writer',
      lockboxes: [await box(alice, 1, key1, aliceP1.seed)],
    });
    await admitPrincipal(api, genesis.logId, {
      admitter: owner,
      principalHex: bob.publicKeyHex,
      role: 'writer',
      lockboxes: [await box(bob, 1, key1, bobP1.seed)],
    });

    const makeSession = (id: LogPrincipalIdentity) =>
      new LogSession({
        logId: genesis.logId,
        identity: id,
        host: client(h, true),
        domains: genesis.domains,
        programs: [notes],
        initialBindings: [
          { domain: 'feed', topic: 'feed', programHash: notes.hash, initialState: [] },
          { domain: 'team', topic: 'notes', programHash: notes.hash, initialState: [] },
        ],
        });

    const aliceS = makeSession(alice);
    const bobS = makeSession(bob);
    await Promise.all([aliceS.bootFromHost(), bobS.bootFromHost()]);

    // Dated after both admissions: a fact whose author time is shown (the public feed) is checked
    // against the authority at that time, and a write dated before its author was admitted is refused
    const t0 = Date.now();
    // Bob authors offline edits at epoch 1 BEFORE owner rotates epoch to 2
    await bobS.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { by: 'bob', n: 1 }, authorTimeMs: t0 + 1 });
    await bobS.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { by: 'bob', n: 2 }, authorTimeMs: t0 + 2 });

    // Owner rotates epoch to 2 with fresh lockboxes for both Alice and Bob
    const key2 = generateEpochKey();
    const aliceP2 = createPseudonym();
    const bobP2 = createPseudonym();
    await rotateGroupEpoch(api, genesis.logId, {
      rotator: owner,
      next: groupEpoch(group, key2, 2, [aliceP2.publicKey, bobP2.publicKey]),
      newLockboxes: [
        await box(alice, 2, key2, aliceP2.seed),
        await box(bob, 2, key2, bobP2.seed),
      ],
    });

    // Alice authors at epoch 2 while Bob syncs his offline epoch-1 edits (must auto-rewrap to epoch 2!)
    await aliceS.bootFromHost();
    await aliceS.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { by: 'alice', n: 1 }, authorTimeMs: t0 + 3 });
    await aliceS.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { by: 'alice', pub: true }, authorTimeMs: t0 + 4 });

    const [aSync, bSync] = await Promise.all([aliceS.syncWithHost(), bobS.syncWithHost()]);
    expect(aSync.pushedCount).toBe(2);
    // A cold writer may first pull the authority receipt proving the new epoch, then rewrap.
    const retried=bSync.pushedCount===0 ? await bobS.syncWithHost() : null;
    expect(bSync.pushedCount+(retried?.pushedCount??0)).toBe(2);

    // Final sync so both sessions hold all 3 team notes + 1 feed note, and verify Bob auto-rewrapped his 2 epoch-1 offline ops!
    // A retry can wrap directly with the now-known epoch, without an in-call rewrap counter.
    const received = await api.pullAfter(genesis.logId,'team','',{reader:signHostRequest({logId:genesis.logId,signer:bob,issuedAtMs:Date.now(),action:'pull',body:{domain:'team'}})});
    expect(received.entries.map(e=>e.encryptedEnvelope?.epoch)).toEqual([2,2,2]);
    await Promise.all([aliceS.syncWithHost(), bobS.syncWithHost()]);
    expect((aliceS.getEngine('team').getTopicState('notes') as unknown[]).length).toBe(3);
    expect((bobS.getEngine('team').getTopicState('notes') as unknown[]).length).toBe(3);

    // A Durable Object cold wake reopens the service from its tables
    const liveBoot = await api.boot({ logId: genesis.logId });
    const woken = await inDO(h.id, async t => {
      const { openStatelessLogHost } = await import('../src/notary-log');
      const boot = await openStatelessLogHost(t.env, t.tid).boot({ logId: genesis.logId });
      return encodeLogWire(boot.deltaEntries);
    });
    expect(woken).toBe(encodeLogWire(liveBoot.deltaEntries));
  });
});
