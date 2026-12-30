import { describe, expect, it } from 'vitest';
import {
  LOG_WIRE_TYPE,
  LogApplicationSession,
  MemoryBytesStore,
  connectLogService,
  createLog,
  createLogIdentity,
  decodeLogValue,
  encodeLogValue,
  generateEpochKey,
  groupEpoch,
  notaryPolicy,
  signHostRequest,
  type LogServiceApi,
  type SettlementPolicy,
} from '@chronolog/peer-session/log-service';
import { CHRONOLOG_PROTOCOL, deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import '../src/quickjs';
import { deliverCentralKeys, onlyWithdrewImportedGrants } from '../src/central-access';
import { runPageAnchorDuty } from '../src/log-service';
import { create, inDO, req, type Handle } from './helpers';
import { syncCentralAccess } from '../../session/log-central-access.ts';
import { openLogPage } from '../../session/log-page.ts';

const OWNERS_FAST: SettlementPolicy = { signers: { roles: ['owner', 'admin'] }, quorum: 'majority', quietMs: 300, intervalMs: 20 };

const logBase = (h: Handle) => `${h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`}_tendril/log`;
const client = (h: Handle): LogServiceApi => connectLogService(logBase(h), { fetch: (input, init) => req(input, init) });
const getJson = async (h: Handle, path: string, init?: RequestInit) => {
  const res = await req(`${logBase(h)}/${path}`, init);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};
const bytesHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
type OpenOpts = Parameters<typeof LogApplicationSession.open>[0];
const open = (genesis: OpenOpts['genesis'], identity: OpenOpts['identity'], h: Handle) => LogApplicationSession.open({
  genesis, identity, host: client(h), store: new MemoryBytesStore(), syncIntervalMs: 0,
});

/** A private page log as the page Worker makes it: one key group, sign-ins attested by the page's service. */
async function privatePage(h: Handle, settlement?: (page: { anchorKeyHex: string }) => SettlementPolicy) {
  const page = (await getJson(h, 'page')).body as { issuerPublicKeyHex: string; anchorKeyHex: string };
  const owner = createLogIdentity();
  const group = bytesHex(crypto.getRandomValues(new Uint8Array(32)));
  const key = generateEpochKey();
  const genesis = await createLog(client(h), {
    creator: owner, creatorAccountId: h.account!,
    settings: { '/': { readers: { group } } },
    trustedIssuers: [page.issuerPublicKeyHex],
    grants: [{ subject: '@signed-in', role: 'writer', target: 'page' }],
    initialGroups: [groupEpoch(group, key)],
    ...(settlement ? { finality: settlement(page) } : {}),
  });
  const app = await open(genesis, owner, h);
  app.session.setGroupKey(group, key);
  await app.sync();
  return { app, genesis, group, owner, key };
}

type JoinAttestationShape = { issuerHex: string; issuedAtMs: number; expiresAtMs: number; signatureHex: string };

/** A new device of the owner's account: attested by the host, joined, its wrap key published. */
async function newDevice(h: Handle, genesis: OpenOpts['genesis']) {
  const identity = createLogIdentity();
  const attestation = (await getJson(h, 'attest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: identity.publicKeyHex }) })).body as JoinAttestationShape;
  const app = await open(genesis, identity, h);
  await app.join({ accountId: h.account!, attestation });
  await app.sync();
  return app;
}

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 180 && !ok(value); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

describe('central access (the host as a key courier on a private page log)', () => {
  it('offers one keyring to all who open a new page at once', { timeout: 60_000 }, async () => {
    const h = await create();
    const offers = (await Promise.all(Array.from({ length: 4 }, () => getJson(h, 'page')))).map(({ body }) => (body.centralAccess as { keyring: string }).keyring);
    expect(new Set(offers).size).toBe(1);
    expect(((await getJson(h, 'page')).body.centralAccess as { keyring: string }).keyring).toBe(offers[0]);
  });

  it('seals the page keys to a new device of the account once the host made its admission final, and forgets them when removed', { timeout: 120_000 }, async () => {
    const h = await create();
    const { app, genesis, group } = await privatePage(h, page => notaryPolicy(page.anchorKeyHex, { quietMs: 180_000, intervalMs: 5_000 }));
    const devices: LogApplicationSession[] = [];
    try {
      // The owner's device is offered the host's keyring and admits it as a key courier
      const offer = (await getJson(h, 'page')).body.centralAccess as { keyring: string; wrapKey: string };
      expect(offer.keyring).toMatch(/^[0-9a-f]{3904}$/u);
      expect(JSON.stringify(await getJson(h, 'page'))).not.toMatch(/secret/u);
      expect((await getJson(h, 'central-access')).body).toMatchObject({ state: 'on', onLog: false });
      await syncCentralAccess(app, offer);
      expect((await getJson(h, 'central-access')).body).toMatchObject({ state: 'on', onLog: true, keyring: offer.keyring });

      // With every owner device gone, the host's keyring seals the keys to a new device as soon as
      // its admission is seen: nobody waits for finality
      await app.sync();
      await app.close();
      const device = await newDevice(h, genesis);
      devices.push(device);
      const keyed = await eventually(async () => {
        await inDO(h.id, t => deliverCentralKeys(t));
        await device.sync();
        return device.session.getGroupKey(group);
      }, k => k !== null);
      expect(keyed).not.toBeNull();
      expect(device.status.awaitingKeys).toBe(false);
      // The admission is not final yet, and need not be
      expect(device.finality('authority').finalThroughMs ?? 0).toBeLessThan(device.session.authority!.latestTimeMs);

      // Removing the keyring rotates the keys; the host forgets its secret and offers nothing more
      const owner = await open(genesis, createLogIdentity(), h);
      devices.push(owner);
      const attestation = (await getJson(h, 'attest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: owner.publicKeyHex }) })).body as JoinAttestationShape;
      await owner.join({ accountId: h.account!, attestation });
      await eventually(async () => {
        await inDO(h.id, t => deliverCentralKeys(t));
        await owner.sync();
        return owner.session.getGroupKey(group);
      }, k => k !== null);
      // Confirm `owner` via the creator device (Chronolog 0.4 §2.15) before revoking the host's keyring
      const creatorBack = await open(genesis, app.identity, h);
      devices.push(creatorBack);
      await creatorBack.sync();
      await creatorBack.confirmDevice(owner.id);
      await owner.sync();
      await owner.removeDevice(offer.keyring);
      const off = await eventually(async () => (await getJson(h, 'central-access')).body, s => s.state === 'off');
      expect(off).toMatchObject({ state: 'off', onLog: false, keyring: null });
      expect((await getJson(h, 'page')).body.centralAccess).toBeNull();
      expect(await inDO(h.id, t => JSON.stringify(t.db.get('central_access', null)))).not.toMatch(/secret/u);

      // Turned on again: a fresh keyring
      const on = await getJson(h, 'central-access', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(on.status).toBe(200);
      expect((on.body.offer as { keyring: string }).keyring).not.toBe(offer.keyring);

      // Paranoid pages keep no key at the host
      await owner.setAdmissionMode('approval');
      expect((await getJson(h, 'page')).body.centralAccess).toBeNull();
      expect((await getJson(h, 'central-access')).body).toMatchObject({ state: 'unavailable', reason: 'paranoid' });
    } finally {
      for (const d of devices) await d.close().catch(() => {});
      await app.close().catch(() => {});
    }
  });

  it('answers a join with the keys it seals the new device: alone with the host, it reads at once', { timeout: 120_000 }, async () => {
    const h = await create();
    const { app, genesis, group } = await privatePage(h, page => notaryPolicy(page.anchorKeyHex, { quietMs: 180_000, intervalMs: 5_000 }));
    const devices: LogApplicationSession[] = [];
    try {
      await syncCentralAccess(app, (await getJson(h, 'page')).body.centralAccess as { keyring: string; wrapKey: string });
      await app.sync();
      await app.close();
      // Every log call the new device makes, by method, and the lockboxes its join's answer carries
      const calls: string[] = [];
      let answered: { recipientHex: string; group: string; epoch: number }[] | null = null;
      const counted: LogServiceApi = connectLogService(logBase(h), { fetch: async (input, init) => {
        const method = new URL(String(input)).pathname.split('/').pop()!;
        calls.push(method);
        const res = await req(input, init);
        if (method === 'selfAdmit') answered = (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result: { lockboxes: typeof answered } }).result.lockboxes;
        return res;
      } });
      const identity = createLogIdentity();
      const attestation = (await getJson(h, 'attest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: identity.publicKeyHex }) })).body as JoinAttestationShape;
      const device = await LogApplicationSession.open({ genesis, identity, host: counted, store: new MemoryBytesStore(), syncIntervalMs: 0 });
      devices.push(device);
      await device.join({ accountId: h.account!, attestation });
      // The join's own answer carried the key, sealed to this device: no delivery run by hand, nothing awaited
      expect(calls.filter(method => method === 'selfAdmit')).toHaveLength(1);
      expect(answered!.map(lb => [lb.recipientHex === identity.id, lb.group, typeof lb.epoch === 'string'])).toEqual([[true, group, true]]);
      expect(device.session.getGroupKey(group)).not.toBeNull();
      expect(device.status.awaitingKeys).toBe(false);
      // The host stores it too, after its answer (a later boot of this device finds it), once
      const asked = { group, epoch: null, recipientHex: identity.id };
      const stored = () => counted.fetchLockbox(genesis.logId, signHostRequest({
        logId: genesis.logId, to: counted.address, signer: identity, issuedAtMs: Date.now(), action: 'fetch_lockbox', body: asked,
      }));
      expect((await eventually(stored, box => box !== null))?.recipientHex).toBe(identity.id);
      expect(await inDO(h.id, t => deliverCentralKeys(t))).toBe(0);
    } finally {
      for (const d of devices) await d.close().catch(() => {});
      await app.close().catch(() => {});
    }
  });

  it('delivers the published picture on a cold join when an authority checkpoint exists', { timeout: 120_000 }, async () => {
    const h = await create();
    const base = h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`;
    const fetchPage: typeof fetch = (input, init) => req(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init);
    const NOTES_MODULE = `export default {
      reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload.text] }; },
      query(state) { return state ?? []; },
    };`;
    const creator = await openLogPage({
      base,
      store: new MemoryBytesStore(),
      imports: { 'app/notes': NOTES_MODULE },
      topics: { notes: { module: 'app/notes' } },
      privateLog: true,
      settlement: { quietMs: 50, intervalMs: 0 },
      syncIntervalMs: 0,
      peers: false,
      fetch: fetchPage,
    });
    const devices: LogApplicationSession[] = [];
    try {
      await creator.background;
      creator.app.setFirstQueries([{ topic: 'notes', input: null }]);
      await creator.app.write('notes', 'add', { text: 'From the first device' });
      await creator.app.sync();
      await new Promise(resolve => setTimeout(resolve, 80));
      await inDO(h.id, t => runPageAnchorDuty(t));
      await creator.app.sync();
      // Publish checkpoints for both `/` (with the picture) and `authority`
      const published = await creator.app.publishCheckpoint();
      expect(published.some(cp => cp.domain === '/' && cp.picture !== undefined)).toBe(true);
      expect(published.some(cp => cp.domain === 'authority')).toBe(true);
      await creator.app.close();

      // A brand-new device joins with `onPictures`: the piggybacked `boot` in `selfAdmit` carries
      // central access's lockboxes, so it decrypts and shows the published picture on its first boot
      type JoinPictureResult = { lockboxes?: { group: string; epoch: string }[]; boot?: { lockboxes?: { group: string; epoch: string }[] } };
      const joined: { result: JoinPictureResult | null } = { result: null };
      const host = connectLogService(logBase(h), { fetch: async (input, init) => {
        const res = await req(input, init);
        if (new URL(String(input)).pathname.endsWith('/selfAdmit')) {
          joined.result = (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result: JoinPictureResult }).result;
        }
        return res;
      } });
      const identity = createLogIdentity();
      const attestation = (await getJson(h, 'attest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: identity.publicKeyHex }) })).body as JoinAttestationShape;
      const shown: { by: string; pictures: readonly { domain: string; answers: readonly { topic: string; value: unknown }[] }[] }[] = [];
      const device = await LogApplicationSession.open({
        genesis: creator.app.genesis,
        identity,
        host,
        store: new MemoryBytesStore(),
        syncIntervalMs: 0,
        deferSync: true,
        onPictures: set => { shown.push(set); },
      });
      devices.push(device);
      await device.join({ accountId: h.account!, attestation });
      await eventually(async () => shown.length, n => n > 0);
      expect(joined.result?.lockboxes?.length ?? 0).toBeGreaterThan(0);
      expect(joined.result?.boot?.lockboxes?.length ?? 0).toBeGreaterThan(0);
      expect(shown[0]).toMatchObject({
        by: 'page',
        pictures: [{ domain: '/', answers: [{ topic: 'notes', value: ['From the first device'] }] }],
      });
    } finally {
      for (const d of devices) await d.close().catch(() => {});
      await creator.app.close().catch(() => {});
    }
  });

  it('opens a private page open to anyone with its link with nobody online, the host anchoring its log', { timeout: 120_000 }, async () => {
    const h = await create();
    const { app, genesis, group } = await privatePage(h, page => notaryPolicy(page.anchorKeyHex, { quietMs: 180_000, intervalMs: 5_000 }));
    const devices: LogApplicationSession[] = [];
    try {
      const offer = (await getJson(h, 'page')).body.centralAccess as { keyring: string; wrapKey: string };
      await syncCentralAccess(app, offer);
      await app.setOpenRole('reader');
      await app.sync();
      await app.close();
      // A throwaway key, no account: joins as a reader and reads with nobody online. The page
      // object's alarm runs the host's anchoring duty; once the join is final the keyring seals the keys
      const visitor = await open(genesis, createLogIdentity(), h);
      devices.push(visitor);
      await visitor.join({ open: true });
      await visitor.sync();
      const keyed = await eventually(async () => {
        await inDO(h.id, t => deliverCentralKeys(t));
        await visitor.sync();
        return visitor.session.getGroupKey(group);
      }, k => k !== null);
      expect(keyed).not.toBeNull();
      expect(visitor.finality('authority').policy?.keys).toEqual([principalOfSubject(deviceSubjectOf((await getJson(h, 'page')).body.anchorKeyHex as string))]);
    } finally {
      for (const d of devices) await d.close().catch(() => {});
      await app.close().catch(() => {});
    }
  });

  it('seals the keys to a new device on a page whose owners anchor its log, with no owner device online', { timeout: 120_000 }, async () => {
    const h = await create();
    expect((await getJson(h, 'finality', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ finality: 'owners' }) })).status).toBe(200);
    const { app, genesis, group } = await privatePage(h, () => OWNERS_FAST);
    const devices: LogApplicationSession[] = [];
    try {
      const offer = (await getJson(h, 'page')).body.centralAccess as { keyring: string; wrapKey: string };
      await syncCentralAccess(app, offer);
      await app.sync();
      await app.close();
      const device = await newDevice(h, genesis);
      devices.push(device);
      // The host signs no anchor here, and nothing is final without an owner device: the keys go out all the same
      expect(await inDO(h.id, t => runPageAnchorDuty(t))).toBe(0);
      const keyed = await eventually(async () => {
        await inDO(h.id, t => deliverCentralKeys(t));
        await device.sync();
        return device.session.getGroupKey(group);
      }, k => k !== null);
      expect(keyed).not.toBeNull();
      const f = device.finality('authority');
      expect(f.finalThroughMs ?? 0).toBeLessThan(device.session.authority!.latestTimeMs);
      expect(f.waitingOn).toEqual([app.id]);
    } finally {
      for (const d of devices) await d.close().catch(() => {});
      await app.close().catch(() => {});
    }
  });

  it('is only the owner\'s to change, and is not offered on a public page', async () => {
    const h = await create();
    await createLog(client(h), { creator: createLogIdentity(), creatorAccountId: h.account! });
    expect((await getJson(h, 'page')).body.centralAccess).toBeNull();
    expect((await getJson(h, 'central-access')).body).toMatchObject({ state: 'unavailable', reason: 'public' });
    const anonymous = await req(`${logBase(h)}/central-access`, { method: 'DELETE', anonymous: true, headers: { Origin: new URL(h.page_url).origin } });
    expect(anonymous.status).toBe(401);
  });

  it('lets the owner\'s Home read who holds access and reach the log service, never put or delete a log', async () => {
    const h = await create();
    const { app } = await privatePage(h);
    try {
      const home = (path: string, init: RequestInit = {}, account = h.account!) => inDO(h.id, async t => {
        const res = await t.fetch(new Request(`https://tendril.internal/account/log/${path}`, { ...init, headers: { 'x-account-id': account, 'Content-Type': 'application/json', ...(init.headers ?? {}) } }));
        return { status: res.status, body: await res.text() };
      });
      const access = await home('access');
      expect(access.status).toBe(200);
      const summary = JSON.parse(access.body);
      expect(summary).toMatchObject({ logId: app.logId, private: true, admissionMode: 'attested', homeLinked: false, central: { state: 'on' } });
      expect(summary.members).toEqual([expect.objectContaining({ publicKey: app.id, role: 'owner', creator: true })]);
      expect((await home('access', {}, crypto.randomUUID())).status).not.toBe(200);
      expect((await home('openLog', { method: 'POST', body: '[]' })).status).toBe(404);
      expect((await home('deleteLog', { method: 'POST', body: '[]' })).status).toBe(404);
      expect((await home(`info?protocol=${CHRONOLOG_PROTOCOL}`, { method: 'POST', headers: { 'Content-Type': LOG_WIRE_TYPE }, body: encodeLogValue([]) as BodyInit })).status).toBe(200);
    } finally { await app.close(); }
  });

  it('delivers no keys after a change that only took imported grants away, and after any other change does', () => {
    const grant = (role: string) => ({ role, accountId: 'x' });
    const regs = (grants: [string, ReturnType<typeof grant>][], extra: Record<string, unknown> = {}) => ({
      revoked: new Set<string>(), wrapKeys: new Map([['k1', 'w1']]), groups: new Map([['g', { currentEpoch: 1 }]]),
      imports: new Map([['roster', { sourceLogId: 's', viewName: 'roster', exporterHex: 'e', cutTimeMs: grants.length, root: `r${grants.length}`, grants: new Map(grants) }]]),
      ...extra,
    });
    const before = regs([['account:a', grant('writer')], ['account:b', grant('writer')]]);
    // A member left the roster: nobody new needs a key
    expect(onlyWithdrewImportedGrants(before, regs([['account:a', grant('writer')]]))).toBe(true);
    // ...even when one who held a group's keys left (the group is due a rotation, an owner's duty)
    expect(onlyWithdrewImportedGrants({ ...before, staleGroups: new Set() }, regs([['account:a', grant('writer')]], { staleGroups: new Set(['g']) }))).toBe(true);
    expect(onlyWithdrewImportedGrants({ ...before, staleGroups: new Set(['g']) }, regs([['account:a', grant('writer')]], { staleGroups: new Set() }))).toBe(false);
    // Someone joined, or a grant changed: delivery runs
    expect(onlyWithdrewImportedGrants(before, regs([['account:a', grant('writer')], ['account:b', grant('writer')], ['account:c', grant('writer')]]))).toBe(false);
    expect(onlyWithdrewImportedGrants(before, regs([['account:a', grant('reader')]]))).toBe(false);
    // Anything else changed with it: delivery runs
    expect(onlyWithdrewImportedGrants(before, regs([['account:a', grant('writer')]], { wrapKeys: new Map([['k1', 'w1'], ['k2', 'w2']]) }))).toBe(false);
    expect(onlyWithdrewImportedGrants(before, regs([['account:a', grant('writer')]], { groups: new Map([['g', { currentEpoch: 2 }]]) }))).toBe(false);
  });

  it('admits the central-access keyring during openLogPage creation so a new browser unlocks without Home or an online creator', { timeout: 120_000 }, async () => {
    const h = await create();
    const base = h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`;
    const creator = await openLogPage({
      base,
      store: new MemoryBytesStore(),
      imports: { 'app/notes': 'export default (s = []) => s;' },
      topics: { notes: { module: 'app/notes' } },
      privateLog: true,
      syncIntervalMs: 0,
      peers: false,
      fetch: (input: RequestInfo | URL, init?: RequestInit) => req(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init),
    });
    const devices: LogApplicationSession[] = [];
    try {
      await creator.background;
      expect(creator.created).toBe(true);
      expect((await getJson(h, 'central-access')).body).toMatchObject({ state: 'on', onLog: true });
      const group = [...creator.app.session.authority!.latest().registers.groups.keys()][0]!;
      const genesis = creator.app.genesis;
      await creator.app.sync();
      await creator.app.close();

      // With the creator closed and no Home set up, a new device of the owner joins and immediately gets keys.
      const device = await newDevice(h, genesis);
      devices.push(device);
      const keyed = await eventually(async () => {
        await inDO(h.id, t => deliverCentralKeys(t));
        await device.sync();
        return device.session.getGroupKey(group);
      }, k => k !== null);
      expect(keyed).not.toBeNull();
      expect(device.status.awaitingKeys).toBe(false);
    } finally {
      for (const d of devices) await d.close().catch(() => {});
      await creator.app.close().catch(() => {});
    }
  });
});
