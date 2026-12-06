import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, computeAdmissionEpochId, createApplicationSession, createLogGenesis, createSigningIdentity, decodeRecord, encodeLogGenesis, encodeRecord, openApplicationDevice,
  encodeSignedOperation, genesisLogId, hexToBytes, signAdmissionCheckpoint, signOperationCore, signRecord,
  verifyHostAttestationV2, computeIncludedSetDigest,
  type AdmissionCheckpointPayload, type AdmissionEvidence, type AdmissionScheduleEntry, type JsonValue, type SigningIdentity,
  type TopicUpdate,
} from '@chronolog/peer-session';
import { TopicKernel, ContentAddressedStore, MemoryBytesStore, seedStandardModules, operationIdDigest } from '@chronolog/peer-session/kernel';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import { syncRequest, type SyncSend } from './sync-v3';
import { createTestPage } from './public-fixture';
import { advance, create, api, req, inDO, ownerHeaders, base64urlKey, testWrapKey, testPeerId, joinAccountAgent, grantAgent, BASE } from './helpers';
import { requireHostAttestationIdentity } from '../src/host-attestation';
import type { SignedHostAttestationV2 } from '../src/attestation-issuer';
import { sha256Hex } from '../src/ids';
import { inviteEmailDigest } from '../src/attestation-issuer';
import { routeInvite } from '../src/accounts/page';

const hostKey = JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey as string;
const ENROLLMENT_REQUEST_DOMAIN = 'chronolog/enrollment-request/v2';

type Send = (method: string, path: string, input?: unknown) => Promise<Response>;
type Page = Awaited<ReturnType<typeof createTestPage>>;
interface Device { identity: SigningIdentity; wrapKey: string }
interface ChainFixture {
  logId: string;
  logIdBytes: Uint8Array;
  genesisBytes: Uint8Array;
  casNodes: Array<{ hash: string; bytes: Uint8Array }>;
}

const rec = (value: unknown) => authorityRecord(encodeRecord(value));
const dec = <T = any>(value: unknown): T => decodeRecord<T>(authorityRecordBytes(value));
async function body(response: Response): Promise<any> {
  const value = await response.json();
  if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(value)}`);
  return value;
}
async function failure(response: Response): Promise<{ status: number; code: string }> {
  return { status: response.status, code: ((await response.json()) as any).error?.code };
}
const device = async (): Promise<Device> => ({ identity: await createSigningIdentity(), wrapKey: testWrapKey() });

async function buildGenesis(
  root: Device,
  options: {
    accounts: string[];
    hostKey?: string;
    mode?: 'attested' | 'paranoid';
    admissionSchedule?: readonly AdmissionScheduleEntry[];
    publisher?: boolean;
    extraMembers?: Array<Record<string, unknown>>;
    salt?: Uint8Array;
    privateLog?: boolean;
    imports?: Parameters<typeof createLogGenesis>[0]['imports'];
    topics?: Parameters<typeof createLogGenesis>[0]['topics'];
  },
): Promise<ChainFixture> {
  const created = await createLogGenesis({
    creator: {
      publicKey: root.identity.publicKey,
      wrapKey: root.wrapKey,
      reader: true,
      writer: true,
      administrator: true,
      publisher: options.publisher ?? true,
    },
    privateLog: options.privateLog ?? true,
    hostPublicKey: options.hostKey ?? hostKey,
    ...(options.imports ? { imports: options.imports } : {}),
    ...(options.topics ? { topics: options.topics } : {}),
    ...(options.admissionSchedule ? { admissionSchedule: options.admissionSchedule } : {}),
    ...(options.salt ? { salt: options.salt } : {}),
  });
  const genesis = structuredClone(created.genesis);
  const perms = genesis.initialTopics.$admission as any;
  // `$admission.members` is keyed by public key.
  for (const member of options.extraMembers ?? []) perms.members[member.publicKey as string] = member;
  perms.admission = {
    mode: options.mode ?? 'attested',
    hostKey: options.hostKey ?? hostKey,
    accounts: [...options.accounts],
    grant: { reader: true, writer: true, administrator: true },
    invites: [],
  };
  const genesisBytes = encodeLogGenesis(genesis);
  const logIdBytes = genesisLogId(genesisBytes);
  return {
    logId: bytesToHex(logIdBytes),
    logIdBytes,
    genesisBytes,
    casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: n.bytes })),
  };
}

async function signControlOp(
  logIdBytes: Uint8Array,
  signer: SigningIdentity,
  updates: readonly TopicUpdate[],
  options: { operationId?: string; authorTimestampMs?: bigint } = {},
) {
  const signed = await signOperationCore({
    version: 1,
    logId: logIdBytes,
    author: hexToBytes(signer.publicKey),
    operationId: options.operationId ?? crypto.randomUUID(),
    authorTimestampMs: options.authorTimestampMs ?? BigInt(Date.now()),
    nonce: crypto.getRandomValues(new Uint8Array(16)),
    visibility: 'public',
    updates,
  }, signer.privateKey);
  const raw = encodeSignedOperation(signed);
  const opId = bytesToHex(operationIdDigest(signed.coreBytes));
  return { signed, raw, opId, record: authorityRecord(raw) };
}

interface EnrollmentProof { applicationId: string; publicKey: string; wrapKey: string; issuedAt: number; nonce: string }

/** Fresh timestamped key proof with a single-use nonce, as a browser device sends. Returns the raw enroll response. */
async function enrollRaw(
  send: Send,
  member: Device,
  invite?: { inviteId: string; secret: string },
  alter?: (payload: EnrollmentProof) => EnrollmentProof,
): Promise<Response> {
  const payload: EnrollmentProof = {
    // The page's selection id, which a device knows from its configuration before genesis.
    applicationId: (await body(await send('GET', 'application'))).selection.id,
    publicKey: member.identity.publicKey,
    wrapKey: member.wrapKey,
    issuedAt: Date.now(),
    nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
  };
  const proof = await signRecord(ENROLLMENT_REQUEST_DOMAIN, alter ? alter(payload) : payload, member.identity);
  return send('POST', 'peers/enrollment', { action: 'enroll', proof: rec(proof), ...(invite ? { invite } : {}) });
}
async function enroll(
  send: Send,
  member: Device,
  invite?: { inviteId: string; secret: string },
): Promise<SignedHostAttestationV2> {
  return dec<SignedHostAttestationV2>((await body(await enrollRaw(send, member, invite))).attestation);
}

async function ownerRooted(page: Page, options: Partial<Parameters<typeof buildGenesis>[1]> = {}) {
  const root = await device();
  const metadata = await body(await page.ownerApi('GET', 'application'));
  const fixture = await buildGenesis(root, { accounts: metadata.admissionAccounts, ...options });
  await body(await page.ownerApi('POST', 'peers/enrollment', {
    action: 'initialize',
    genesis: authorityRecord(fixture.genesisBytes),
    casNodes: fixture.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
  }));
  return { root, fixture };
}

/** Push signed control ops and evidence over sync-v3; resolves to the reply metadata plus `accepted`. */
async function syncOps(send: SyncSend, ops: Array<{ raw: Uint8Array }>, checkpoints: Array<{ record: string }> = [], casNodes: Array<{ hash: string; bytes: Uint8Array }> = []): Promise<Record<string, any> & { accepted: number }> {
  const exchange = await syncRequest(send, 'control', [...ops.map(op => op.raw), ...checkpoints.map(item => authorityRecordBytes(item))], { casPush: casNodes });
  if (exchange.status !== 200) throw new Error(`sync failed ${exchange.status} ${exchange.error?.code}`);
  return { ...exchange.meta, accepted: exchange.reply!.accepted ?? 0, rejected: exchange.rejected, casRejected: exchange.casRejected };
}

describe('host attestation key and published metadata', () => {
  it('publishes the attestation key in discovery, the service descriptor and application metadata', async () => {
    const known = await body(await req(`${BASE}/.well-known/tendriller.json`, { anonymous: true }));
    expect(known.attestationKey).toBe(hostKey);
    expect((await body(await req(`${BASE}/api/service`, { anonymous: true }))).attestationKey).toBe(hostKey);
    const readiness = await body(await req(`${BASE}/api/readiness`, { anonymous: true }));
    expect(readiness.attestation).toMatchObject({ available: true, key: hostKey, code: null });
    const page = await createTestPage();
    const metadata = await body(await page.api('GET', 'application'));
    expect(metadata.hostAttestationKey).toBe(hostKey);
    expect(metadata.genesis).toBeNull();
    const owner = await inDO((await body(await page.api('GET', ''))).id, t => t.db.get<string>('owner_account', ''));
    expect(metadata.admissionAccounts).toEqual([owner, expect.stringMatching(/^email:h1:[0-9a-f]{64}$/)]);
    expect(JSON.stringify(metadata.admissionAccounts)).not.toContain('@');
    const unclaimed = await create({ claim: false });
    expect((await body(await api(unclaimed, 'GET', 'application'))).admissionAccounts).toEqual([expect.stringMatching(/^email:h1:[0-9a-f]{64}$/)]);
  });

  it('fails closed with attestation_unconfigured without a valid secret', async () => {
    for (const secret of [undefined, '{}', JSON.stringify({ publicKey: '00'.repeat(1952), privateKey: JSON.parse(env.HOST_ATTESTATION_KEY!).privateKey })]) {
      await expect(requireHostAttestationIdentity({ ...env, HOST_ATTESTATION_KEY: secret } as typeof env)).rejects.toMatchObject({ status: 503, code: 'attestation_unconfigured' });
    }
  });
});

describe('browser device enrollment', () => {
  it('signs exact attested v2 fields with the published host key', async () => {
    const page = await createTestPage();
    const { fixture } = await ownerRooted(page);
    const member = await device();
    const signed = await enroll(page.ownerApi, member);
    const pageId = (await body(await page.api('GET', ''))).id as string;
    const owner = await inDO(pageId, t => t.db.get<string>('owner_account', ''));
    const expected = { logId: fixture.logId, atMs: signed.payload.issuedAt };
    expect(await verifyHostAttestationV2(signed, hostKey, expected)).toBe(true);
    expect(signed.payload).toMatchObject({
      subject: 'device',
      pageId,
      logId: fixture.logId,
      accountId: owner,
      publicKey: member.identity.publicKey,
      wrapKey: member.wrapKey,
      label: 'Browser device',
      inviteId: null,
    });
    expect(signed.payload.email).toMatch(/^h1:[0-9a-f]{64}$/u);
    expect(signed.payload.expiresAtMs - signed.payload.issuedAt).toBe(600_000);
    expect(signed.payload.nonce).toMatch(/^[0-9a-f]{64}$/);
    for (const forged of [
      { ...signed.payload, accountId: 'someone-else' },
      { ...signed.payload, wrapKey: testWrapKey() },
      { ...signed.payload, expiresAtMs: signed.payload.expiresAtMs + 1 },
    ]) {
      expect(await verifyHostAttestationV2({ ...signed, payload: forged }, hostKey, expected)).toBe(false);
    }
    const admissions = await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'admissions' }));
    expect(admissions.pending.map((r: unknown) => dec<SignedHostAttestationV2>(r).payload)
      .filter((item: any) => item.subject === 'device')
      .map((item: any) => item.publicKey)).toEqual([member.identity.publicKey]);
  });

  it('rejects unauthenticated, display, wrong-origin, stale and replayed enrollment proofs; agents cannot enroll browser keys', async () => {
    const handle = await create();
    const send: Send = (method, path, input) => req(`${handle.page_url}_tendril/${path}`, {
      method,
      headers: { ...ownerHeaders(handle.page_url), 'Content-Type': 'application/json' },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    });
    const root = await device();
    const meta = await body(await send('GET', 'application'));
    const fixture = await buildGenesis(root, { accounts: meta.admissionAccounts });
    await body(await send('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(fixture.genesisBytes),
      casNodes: fixture.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }));

    const member = await device();
    const endpoint = `${handle.page_url}_tendril/peers/enrollment`;
    const jsonHdr = { 'Content-Type': 'application/json' };
    const proof = await signRecord(ENROLLMENT_REQUEST_DOMAIN, {
      applicationId: meta.selection.id, publicKey: member.identity.publicKey, wrapKey: member.wrapKey,
      issuedAt: Date.now(), nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
    }, member.identity);
    const enrollBody = { action: 'enroll', proof: rec(proof) };
    expect((await req(endpoint, { method: 'POST', anonymous: true, headers: { ...jsonHdr, Origin: new URL(handle.page_url).origin }, body: JSON.stringify(enrollBody) })).status).toBe(401);
    expect((await req(endpoint, { method: 'POST', headers: { ...ownerHeaders(handle.page_url), ...jsonHdr, Origin: 'https://evil.example' }, body: JSON.stringify(enrollBody) })).status).toBe(403);
    const display = await inDO(handle.id, async t => t.renderLink(await t.createLink('display', 'wall', null)));
    const displayed = await req(`${display.url}_tendril/peers/enrollment`, { method: 'POST', anonymous: true, headers: { ...jsonHdr, Origin: new URL(display.url).origin }, body: JSON.stringify(enrollBody) });
    expect(displayed.status).toBe(403);
    expect((await api(handle, 'POST', 'peers/enrollment', enrollBody)).status).toBe(403);
    // The two-step challenge form no longer exists.
    expect(await failure(await send('POST', 'peers/enrollment', { action: 'challenge' }))).toEqual({ status: 400, code: 'enrollment_action_invalid' });
    expect(await failure(await enrollRaw(send, member, undefined, p => ({ ...p, issuedAt: Date.now() - 10 * 60_000 })))).toEqual({ status: 400, code: 'enrollment_proof_invalid' });
    expect(await failure(await enrollRaw(send, member, undefined, p => ({ ...p, applicationId: 'ab'.repeat(32) })))).toEqual({ status: 403, code: 'enrollment_application_mismatch' });
    // The proof names the page's selection id, never the log id.
    expect(await failure(await enrollRaw(send, member, undefined, p => ({ ...p, applicationId: fixture.logId })))).toEqual({ status: 403, code: 'enrollment_application_mismatch' });
    const legacy = await signRecord(ENROLLMENT_REQUEST_DOMAIN, {
      applicationId: fixture.logId, publicKey: member.identity.publicKey, wrapKey: member.wrapKey, challenge: crypto.randomUUID(),
    }, member.identity);
    expect(await failure(await send('POST', 'peers/enrollment', { action: 'enroll', proof: rec(legacy) }))).toEqual({ status: 400, code: 'enrollment_proof_invalid' });
    expect((await send('POST', 'peers/enrollment', enrollBody)).status).toBe(200);
    // A captured proof cannot be replayed inside its validity window.
    expect(await failure(await send('POST', 'peers/enrollment', enrollBody))).toEqual({ status: 403, code: 'enrollment_proof_replayed' });
  });
});

describe('v2 genesis initialization', () => {
  it('stores a member-created Chronolog v2 genesis once, rejects unpinned variants, and never holds a host authority key', async () => {
    const page = await createTestPage();
    const root = await device();
    const metadata = await body(await page.ownerApi('GET', 'application'));
    const accounts = metadata.admissionAccounts as string[];
    const init = (fixture: ChainFixture, send: Send = page.ownerApi) => send('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(fixture.genesisBytes),
      casNodes: fixture.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    });

    const outsider = await createSigningIdentity();
    expect(await failure(await init(await buildGenesis(root, { accounts, hostKey: outsider.publicKey })))).toEqual({ status: 400, code: 'admission_host_key_mismatch' });
    expect(await failure(await init(await buildGenesis(root, { accounts: ['email:someone@example.com'] })))).toEqual({ status: 400, code: 'admission_accounts_mismatch' });
    const guest = await page.participant();
    expect(await failure(await init(await buildGenesis(root, { accounts }), guest.api))).toEqual({ status: 403, code: 'owner_required' });

    const valid = await buildGenesis(root, { accounts: [...accounts, 'email:extra@example.com'] });
    const stored = await body(await init(valid));
    expect(bytesToHex(genesisLogId(authorityRecordBytes(stored.genesis)))).toBe(valid.logId);
    expect(stored.genesis).toEqual(authorityRecord(valid.genesisBytes));
    // Exact retry is idempotent.
    expect((await body(await init(valid))).genesis).toEqual(stored.genesis);
    // Different genesis is rejected with 409.
    expect(await failure(await init(await buildGenesis(root, { accounts, salt: crypto.getRandomValues(new Uint8Array(16)) })))).toEqual({ status: 409, code: 'application_initialized' });
    // The host has no authority identity.
    expect(await inDO((await body(await page.api('GET', ''))).id, t => t.db.all("SELECT name FROM sqlite_schema WHERE name LIKE '%authority%' OR name = 'participant_records'"))).toEqual([]);
  });

  it('lets only the agent whose registered key is a root administrator initialize, including before claim', async () => {
    const agent = await device();
    const handle = await create({ claim: false, agentKeys: { publicKey: base64urlKey(agent.identity.publicKey), wrapKey: agent.wrapKey } });
    const send: Send = (method, path, input) => api(handle, method, path, input);
    const accounts = (await body(await send('GET', 'application'))).admissionAccounts as string[];
    expect(accounts).toEqual([expect.stringMatching(/^email:h1:[0-9a-f]{64}$/)]);
    const stranger = await device();
    const badFixture = await buildGenesis(stranger, { accounts });
    expect(await failure(await send('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(badFixture.genesisBytes),
      casNodes: badFixture.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }))).toEqual({ status: 403, code: 'initializer_root_required' });

    const goodFixture = await buildGenesis(agent, { accounts });
    const initialized = await body(await send('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(goodFixture.genesisBytes),
      casNodes: goodFixture.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }));
    expect(bytesToHex(genesisLogId(authorityRecordBytes(initialized.genesis)))).toBe(goodFixture.logId);
  });
});

describe('agent attestation', () => {
  it('attests the creator and newly granted agents automatically, and on enroll-agent', async () => {
    const creatorKeys = await device();
    const handle = await create({ agentKeys: { publicKey: base64urlKey(creatorKeys.identity.publicKey), wrapKey: creatorKeys.wrapKey } });
    const send: Send = (method, path, input) => api(handle, method, path, input);
    const pending = async () => (await body(await send('POST', 'peers/enrollment', { action: 'admissions' }))).pending.map((r: unknown) => dec<SignedHostAttestationV2>(r).payload);
    const owner = handle.account!;
    expect(await pending()).toEqual([expect.objectContaining({ subject: 'agent', accountId: owner, publicKey: creatorKeys.identity.publicKey, wrapKey: creatorKeys.wrapKey, label: '@maintainer', inviteId: null })]);
    const enrolled = await body(await send('POST', 'peers/enrollment', { action: 'enroll-agent' }));
    const signed = dec<SignedHostAttestationV2>(enrolled.attestation);
    expect(await verifyHostAttestationV2(signed, hostKey, { logId: enrolled.selection.id, atMs: signed.payload.issuedAt })).toBe(true);
    expect(signed.payload).toMatchObject({ subject: 'agent', accountId: owner, pageId: handle.id, email: expect.stringMatching(/^h1:[0-9a-f]{64}$/) });
    const helperKeys = await device();
    const helper = await joinAccountAgent(handle, 'helper', '', { publicKey: base64urlKey(helperKeys.identity.publicKey), wrapKey: helperKeys.wrapKey });
    await grantAgent(handle, helper);
    expect((await pending()).map((item: any) => [item.publicKey, item.label])).toEqual(expect.arrayContaining([[helperKeys.identity.publicKey, '@helper'], [creatorKeys.identity.publicKey, '@maintainer']]));
    expect(await failure(await req(`${handle.page_url}_tendril/peers/enrollment`, {
      method: 'POST', headers: { ...ownerHeaders(handle.page_url), 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'enroll-agent' }),
    }))).toEqual({ status: 403, code: 'agent_required' });
  });

  it('binds an unclaimed page agent to the intended owner placeholder and requires wrap keys at registration', async () => {
    const handle = await create({ claim: false });
    const { attestation } = await body(await api(handle, 'POST', 'peers/enrollment', { action: 'enroll-agent' }));
    expect(dec<SignedHostAttestationV2>(attestation).payload).toMatchObject({ accountId: `pending:${handle.id}`, email: expect.stringMatching(/^h1:[0-9a-f]{64}$/) });
    const response = await req('/api/agents', {
      method: 'POST', anonymous: true, headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.18.40.1' },
      body: JSON.stringify({ owner: 'wrap-owner@example.com', handle: 'nowrap', publicKey: base64urlKey(testPeerId('nowrap')) }),
    });
    expect(await failure(response)).toEqual({ status: 400, code: 'invalid_wrap_key' });
  });
});

describe('public-control sync, invites, and late-revocation host reconciliation', () => {
  it('pushes the admitting commit\'s public control ops to the admitted device\'s own discovery socket', async () => {
    const page = await createTestPage();
    const { root, fixture } = await ownerRooted(page);
    const laptop = await device();
    const laptopAtt = await enroll(page.ownerApi, laptop);
    const frames = (socket: EventTarget) => {
      const seen: any[] = [];
      const ready = new Promise<void>((resolve, reject) => {
        socket.addEventListener('message', (event: Event) => { const frame = JSON.parse(String((event as MessageEvent).data)); seen.push(frame); if (frame.type === 'ready') resolve(); });
        socket.addEventListener('error', reject, { once: true });
      });
      return { seen, ready };
    };
    // The waiting laptop's socket names its attested key; another socket of the same account does not.
    const own = frames(page.ownerDiscoverySocket(laptop.identity.publicKey));
    const other = frames(page.ownerDiscoverySocket(testPeerId('observer')));
    await Promise.all([own.ready, other.ready]);
    const admitOp = await signControlOp(fixture.logIdBytes, root.identity, [{
      topic: '$admission',
      input: {
        action: 'setMember',
        member: { publicKey: laptop.identity.publicKey, wrapKey: laptop.wrapKey, reader: true, writer: true, administrator: false, publisher: false },
        attestation: laptopAtt as any,
      },
    }]);
    expect((await syncOps(page.ownerSync, [admitOp])).accepted).toBe(1);
    const deadline = Date.now() + 5_000;
    while ((own.seen.length < 2 || other.seen.length < 2) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    const pushed = own.seen.find(frame => frame.type === 'admitted');
    expect(pushed).toMatchObject({ type: 'admitted', rev: expect.stringMatching(/^[0-9a-f]{12}(?:\.\d+){4}$/), casNodes: [] });
    expect(pushed.publicOps).toEqual([bytesToHex(admitOp.raw)]);
    expect(own.seen.some(frame => frame.type === 'changed')).toBe(false);
    // Every other watcher gets only the ordinary invalidation, carrying no facts.
    expect(other.seen.filter(frame => frame.type !== 'ready')).toEqual([{ type: 'changed', rev: pushed.rev }]);
  });

  it('merges member-signed $permissions ops, prunes pending admissions, and enforces invite rules', async () => {
    const page = await createTestPage();
    const { root, fixture } = await ownerRooted(page);
    const laptop = await device();
    const laptopAtt = await enroll(page.ownerApi, laptop);

    const admitOp = await signControlOp(fixture.logIdBytes, root.identity, [{
      topic: '$admission',
      input: {
        action: 'setMember',
        member: { publicKey: laptop.identity.publicKey, wrapKey: laptop.wrapKey, reader: true, writer: true, administrator: false, publisher: false },
        attestation: laptopAtt as any,
      },
    }]);
    const synced = await syncOps(page.ownerSync, [admitOp]);
    expect(synced.accepted).toBe(1);
    const pendingAfter = (await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'admissions' }))).pending;
    expect(pendingAfter.map((r: unknown) => dec<SignedHostAttestationV2>(r).payload.publicKey)).not.toContain(laptop.identity.publicKey);

    // Issue an open invite + an email invite + a public(max=2) invite via $permissions public-control ops.
    const makeInvite = async (binding: any, extra: Record<string, unknown> = {}) => {
      const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
      const inviteId = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
      const secretDigest = await sha256Hex(hexToBytes(secret));
      // An email binding is never plaintext on the log: HMAC(secret, address), as the session computes it.
      if (binding.kind === 'email') binding = { kind: 'email', email: await inviteEmailDigest(secret, binding.email) };
      return {
        // As the session creates it: email/open invites admit one member, a public one up to `max`.
        entry: { inviteId, role: 'writer', binding, expiresAtMs: Date.now() + 86_400_000, secretDigest, maxUses: binding.kind === 'public' ? binding.max : 1, ...extra },
        redemption: { inviteId, secret },
      };
    };
    const openInv = await makeInvite({ kind: 'open' });
    const emailInv = await makeInvite({ kind: 'email', email: 'invitee@example.com' });
    const invitee = await page.participant();
    const boundInv = await makeInvite({ kind: 'email', email: `${invitee.account.toUpperCase()}@Example.test` });
    const pubInv = await makeInvite({ kind: 'public', max: 2 });
    const revokedInv = await makeInvite({ kind: 'open' });
    const expiredInv = await makeInvite({ kind: 'open' }, { expiresAtMs: Date.now() - 1000 });
    const meta = await body(await page.ownerApi('GET', 'application'));
    const invOp = await signControlOp(fixture.logIdBytes, root.identity, [
      ...[openInv, emailInv, boundInv, pubInv, revokedInv, expiredInv].map(inv => ({ topic: '$admission', input: { action: 'createInvite', invite: inv.entry } })),
      { topic: '$admission', input: { action: 'revokeInvite', inviteId: revokedInv.entry.inviteId } },
    ]);
    expect((await syncOps(page.ownerSync, [invOp])).accepted).toBe(1);

    const guest = await page.participant();
    const other = await page.participant();
    const guestAtt = await enroll(guest.api, await device(), openInv.redemption);
    expect(guestAtt.payload).toMatchObject({ accountId: guest.account, inviteId: openInv.redemption.inviteId });
    expect((await enroll(guest.api, await device(), openInv.redemption)).payload.inviteId).toBe(openInv.redemption.inviteId);
    expect(await failure(await enrollRaw(other.api, await device(), openInv.redemption))).toEqual({ status: 409, code: 'invite_redeemed' });

    expect(await failure(await enrollRaw(guest.api, await device(), { ...emailInv.redemption, secret: 'ff'.repeat(32) }))).toEqual({ status: 403, code: 'invite_secret_invalid' });
    expect(await failure(await enrollRaw(guest.api, await device(), emailInv.redemption))).toEqual({ status: 403, code: 'invite_email_mismatch' });
    const boundAtt = await enroll(invitee.api, await device(), boundInv.redemption);
    expect(boundAtt.payload.email).toBe(boundInv.entry.binding.email);
    // Neither attestations nor the public control state carry a plaintext address.
    expect(guestAtt.payload.email).toMatch(/^h1:[0-9a-f]{64}$/u);
    const control = JSON.stringify(await body(await page.ownerApi('GET', 'application')));
    expect(control).not.toContain('@example');
    expect(JSON.stringify(meta.admissionAccounts)).not.toContain('@');
    expect(await failure(await enrollRaw(guest.api, await device(), { inviteId: 'ab'.repeat(16), secret: 'ab'.repeat(32) }))).toEqual({ status: 404, code: 'invite_unknown' });
    for (let i = 0; i < 2; i++) await enroll((await page.participant()).api, await device(), pubInv.redemption);
    expect(await failure(await enrollRaw((await page.participant()).api, await device(), pubInv.redemption))).toEqual({ status: 409, code: 'invite_exhausted' });
    expect(await failure(await enrollRaw((await page.participant()).api, await device(), expiredInv.redemption))).toEqual({ status: 410, code: 'invite_expired' });
    expect(await failure(await enrollRaw((await page.participant()).api, await device(), revokedInv.redemption))).toEqual({ status: 410, code: 'invite_revoked' });
  });

  it('the invite route checks the signed invite, records one use atomically and opens the page gate for that account', async () => {
    const page = await createTestPage();
    const { root, fixture } = await ownerRooted(page);
    const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const inviteId = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
    const meta = await body(await page.ownerApi('GET', 'application'));
    const pageId = (await body(await page.api('GET', ''))).id as string;
    expect(meta.inviteBase).toMatch(new RegExp(`/invite/${pageId}/$`, 'u'));
    const invOp = await signControlOp(fixture.logIdBytes, root.identity, [{
      topic: '$admission',
      input: { action: 'createInvite', invite: { inviteId, role: 'writer', binding: { kind: 'open' }, maxUses: 1, expiresAtMs: Date.now() + 86_400_000, secretDigest: await sha256Hex(hexToBytes(secret)) } },
    }]);
    await syncOps(page.ownerSync, [invOp]);
    const accounts = [crypto.randomUUID(), crypto.randomUUID()];
    for (const account of accounts) await env.ACCOUNTS.prepare('INSERT INTO accounts(id,created_at,email) VALUES(?,?,?)').bind(account, Date.now(), `${account}@example.test`).run();
    const redeem = (account: string, value = secret) => inDO(pageId, async t => {
      const res = await t.fetch(new Request('https://tendril.internal/claim/invite', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account_id: account, invite_id: inviteId, secret: value }) }));
      return { status: res.status, body: await res.json() as any };
    });
    expect((await redeem(accounts[0], 'ff'.repeat(32))).body.error.code).toBe('invite_secret_invalid');
    const first = await redeem(accounts[0]);
    expect(first.status).toBe(200);
    expect(first.body.role).toBe('guest');
    expect((await redeem(accounts[0])).status).toBe(200); // the same account again (another device) is not a further use
    expect((await redeem(accounts[1])).body.error.code).toBe('invite_redeemed');
    const gate = await inDO(pageId, t => t.db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM guest_accounts g JOIN links l ON l.id = g.link_id
      WHERE g.account_id = ? AND g.approved = 1 AND l.key = ?`, accounts[0], first.body.key)?.n ?? 0);
    expect(gate).toBe(1);
  });

  it('the invite page ships its redemption code as an executable script, never as visible text', async () => {
    const url = new URL(`${BASE}/invite/abcdefghijkm/${'ab'.repeat(16)}`);
    const html = await (await routeInvite(new Request(url), env as never, url)).text();
    expect(html).toMatch(/<script>\(\(\)=>\{const c=document\.getElementById\('invite-context'\)/u);
    const visible = html.replace(/<script[\s\S]*?<\/script>/gu, '');
    expect(visible).not.toContain("document.getElementById('invite-context')");
  });

  it('publishes signed $publications releases and rolls back a provisional release on late earlier revocation', async () => {
    const page = await createTestPage();
    const pub2 = await device();
    const { root, fixture } = await ownerRooted(page, {
      extraMembers: [{
        publicKey: pub2.identity.publicKey,
        wrapKey: pub2.wrapKey,
        reader: true,
        writer: true,
        administrator: false,
        publisher: true,
      }],
    });

    // Helper to publish one signed HTML release at an explicit authorTimestampMs.
    const publishHtml = async (signer: SigningIdentity, html: string, tsMs: bigint) => {
      const bytes = new TextEncoder().encode(html);
      const hash = await sha256Hex(bytes);
      const op = await signControlOp(fixture.logIdBytes, signer, [{
        topic: '$publications',
        input: {
          action: 'publish',
          entry: 'index.html',
          files: [{ path: 'index.html', hash, size: bytes.length, type: 'text/html' }], treeRoot: `cas:sha256-${'7'.repeat(64)}`,
        },
      }], { authorTimestampMs: tsMs });
      return body(await page.ownerApi('POST', 'peers/publication', {
        action: 'publish',
        op: op.record,
        assets: [{ hash, bytes: btoa(String.fromCharCode(...bytes)) }],
      }));
    };

    const t0 = BigInt(Date.now());
    const r1 = await publishHtml(root.identity, '<!doctype html><html><title>Release 1</title><body>Safe v1</body></html>', t0 + 100n);
    expect(r1.version).toBe(1);
    expect(await (await page.asset()).text()).toContain('Safe v1');

    // pub2 publishes Release 2 at t0 + 300 (provisional under finality: none).
    const r2 = await publishHtml(pub2.identity, '<!doctype html><html><title>Release 2</title><body>From pub2</body></html>', t0 + 300n);
    expect(r2.version).toBe(2);
    expect(await (await page.asset()).text()).toContain('From pub2');

    // Now a LATE-ARRIVING earlier revocation signed by root at t0 + 200 arrives (before pub2's release at t0 + 300)!
    const revokeOp = await signControlOp(fixture.logIdBytes, root.identity, [{
      topic: '$admission',
      input: { action: 'removeMember', publicKey: pub2.identity.publicKey },
    }], { authorTimestampMs: t0 + 200n });
    await syncOps(page.ownerSync, [revokeOp]);

    // Blind host deterministically replays authored-time order -> pub2's release at t0+300 is now unauthorized ->
    // `reconcileHostEffects` immediately rolls served `current` back to Release 1!
    const afterRollback = await page.asset();
    expect(afterRollback.status).toBe(200);
    expect(await afterRollback.text()).toContain('Safe v1');
    const head = await body(await page.ownerApi('POST', 'peers/publication', { action: 'read' }));
    expect(head.opId).toBe(r1.opId);
    expect(head.version).toBe(1);
  });

  it('accepts public control ops over sync-v3 and refuses public application-topic ops on a private log', async () => {
    const page = await createTestPage();
    const { root, fixture } = await ownerRooted(page);
    const read = await syncRequest(page.ownerSync, 'control');
    expect(read.status).toBe(200);
    expect(read.meta.logId).toBe(fixture.logId);

    // Blind host refuses non-control application topic updates on a private log, by fact id.
    const appOp = await signOperationCore({
      version: 1,
      logId: fixture.logIdBytes,
      author: hexToBytes(root.identity.publicKey),
      operationId: 'forbidden-app-topic',
      authorTimestampMs: BigInt(Date.now()),
      nonce: crypto.getRandomValues(new Uint8Array(16)),
      visibility: 'public',
      updates: [{ topic: 'notes', input: { text: 'must not enter blind host' } }],
    }, root.identity.privateKey);
    const refused = await syncRequest(page.ownerSync, 'control', [encodeSignedOperation(appOp)]);
    expect(refused.status).toBe(200);
    expect(refused.reply!.accepted).toBe(0);
    expect(refused.rejected).toEqual([{ id: bytesToHex(operationIdDigest(appOp.coreBytes)), code: 'policy' }]);
    // A body that is not sync-v3 CBOR is a structured 400, never executed.
    expect((await page.ownerSync('control', new TextEncoder().encode('{"program":"host-must-not-execute-this"}'))).status).toBe(400);
  });

  it('keeps an open-scope release online while a later scope awaits its checkpoint', async () => {
    const page = await createTestPage();
    const { root, fixture } = await ownerRooted(page);
    const timestamp = Date.now();
    const publish = async (title: string, at: number) => {
      const html = new TextEncoder().encode(`<!doctype html><title>${title}</title>`);
      const hash = await sha256Hex(html);
      const op = await signControlOp(fixture.logIdBytes, root.identity, [{
        topic: '$publications', input: { action: 'publish', entry: 'index.html', files: [{ path: 'index.html', hash, size: html.length, type: 'text/html' }], treeRoot: `cas:sha256-${'7'.repeat(64)}` },
      }], { authorTimestampMs: BigInt(at) });
      await body(await page.ownerApi('POST', 'peers/publication', { action: 'publish', op: op.record, assets: [{ hash, bytes: btoa(String.fromCharCode(...html)) }] }));
      return op.opId;
    };
    const initial = await publish('Open scope', timestamp);
    const scheduled = await signControlOp(fixture.logIdBytes, root.identity, [{
      topic: '$admission', input: { action: 'schedulePolicy', effectiveAfterMs: timestamp + 2, policy: { kind: 'signed-frontier', signer: root.identity.publicKey } },
    }], { authorTimestampMs: BigInt(timestamp + 1) });
    await syncOps(page.ownerSync, [scheduled]);
    await publish('Awaiting checkpoint', timestamp + 3);
    const served = await body(await page.ownerApi('POST', 'peers/publication', { action: 'read' }));
    expect(served.opId).toBe(initial);
  });

  it('verifies v2 admission checkpoints and waits for finalized releases when $admission history policy is active', async () => {
    const page = await createTestPage();
    const root = await device();
    const meta = await body(await page.ownerApi('GET', 'application'));
    const policy: JsonValue = { kind: 'signed-frontier', signer: root.identity.publicKey };
    const fixture = await buildGenesis(root, {
      accounts: meta.admissionAccounts,
      admissionSchedule: [{ effectiveAfterMs: -1, policy }],
    });
    await body(await page.ownerApi('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(fixture.genesisBytes),
      casNodes: fixture.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }));

    // Publish a release while finality is active -> stored, NOT served provisionally until finalized by checkpoint!
    const html = new TextEncoder().encode('<!doctype html><html><title>Finalized</title><body>Finalized UI</body></html>');
    const hash = await sha256Hex(html);
    const pubTs = BigInt(Date.now());
    const pubOp = await signControlOp(fixture.logIdBytes, root.identity, [{
      topic: '$publications',
      input: { action: 'publish', entry: 'index.html', files: [{ path: 'index.html', hash, size: html.length, type: 'text/html' }], treeRoot: `cas:sha256-${'7'.repeat(64)}` },
    }], { authorTimestampMs: pubTs });
    const receipt = await body(await page.ownerApi('POST', 'peers/publication', {
      action: 'publish',
      op: pubOp.record,
      assets: [{ hash, bytes: btoa(String.fromCharCode(...html)) }],
    }));
    expect(receipt.finalized).toBe(false);
    // The receipt says so: the publisher can tell the page waits for history to close over it.
    expect(receipt.served).toBe(false);
    // Served release is not yet active before checkpoint!
    expect(await body(await page.ownerApi('POST', 'peers/publication', { action: 'read' }))).toBeNull();

    // The checkpoint is an actual replay computation over exact signed history,
    // using the same derivation/attestation format as builds.
    const checkpointDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true, managedSigner: root.identity });
    const replica = await createApplicationSession({ device: checkpointDevice, genesis: fixture.genesisBytes,
      casNodes: fixture.casNodes.map(node => ({ ...node, partition: 'public' as const })), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
    let checkpoint: AdmissionEvidence, checkpointCas: Array<{ hash: string; bytes: Uint8Array }>;
    try {
      await replica.mergeFacts({ publicOps: [pubOp.raw], encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
      checkpoint = (await replica.admission.createCheckpoint({ throughMs: pubTs + 10n })).evidence;
      const facts = await replica.exportFacts();
      checkpointCas = facts.casNodes.filter(node => node.partition === 'public').map(({ hash, bytes }) => ({ hash, bytes }));
    } finally { await replica.close(); }
    const checkpointPayload = checkpoint.payload as AdmissionCheckpointPayload;

    // A checkpoint signed by an unauthorized key is rejected.
    const rogue = await createSigningIdentity();
    const rogueSig = await signAdmissionCheckpoint(checkpointPayload, rogue);
    const member = await device();
    const independent = await signControlOp(fixture.logIdBytes, root.identity, [{
      topic:'$admission', input:{action:'setMember', member:{publicKey:member.identity.publicKey, wrapKey:member.wrapKey, reader:true}},
    }], { authorTimestampMs:pubTs + 20n });
    const rogueSync = await syncOps(page.ownerSync, [independent], [rec({ kind: 'checkpoint', payload: checkpointPayload, data: { signatures: [rogueSig] } })], checkpointCas);
    expect(rogueSync.accepted).toBe(1);
    expect(rogueSync.refused).toBe('checkpoint_unverified');
    expect(rogueSync.rejected).toEqual([expect.objectContaining({ code: 'auth' })]);

    // Valid checkpoint promotes the finalized release!
    const synced = await syncOps(page.ownerSync, [], [rec(checkpoint)], checkpointCas);
    expect(synced.accepted).toBe(1);
    const head = await body(await page.ownerApi('POST', 'peers/publication', { action: 'read' }));
    expect(head.opId).toBe(pubOp.opId);
    expect(head.finalized).toBe(true);
    expect(await (await page.asset()).text()).toContain('Finalized UI');
    expect((await body(await page.ownerApi('POST', 'peers/publication', { action: 'read', id: pubOp.opId }))).served).toBe(true);
  });

  it('returns structured 400 for malformed canonical records at untrusted request boundaries', async () => {
    const fresh = await createTestPage();
    const badInit = await fresh.ownerApi('POST', 'peers/enrollment', { action: 'initialize', genesis: { record: '00' } });
    expect(badInit.status).toBe(400);
    expect((await badInit.json<any>()).error.code).toBe('authority_genesis_invalid');

    const page = await createTestPage();
    await ownerRooted(page);
    for (const [path, input] of [
      ['peers/enrollment', { action: 'enroll', proof: { record: '00' } }],
    ] as const) {
      const answer = await page.ownerApi('POST', path, input);
      expect(answer.status, `${path} ${JSON.stringify(input)}`).toBe(400);
      expect((await answer.json<any>()).error.code).toBe('authority_record_invalid');
    }
  });

  it('stops granting an expiring member at its expiresAtMs without any new operation', async () => {
    const owner = await device();
    const guest = await device();
    const page = await createTestPage();
    const created = await createLogGenesis({
      creator: { publicKey: owner.identity.publicKey, wrapKey: owner.wrapKey, reader: true, writer: true, administrator: true },
      privateLog: true,
      topics: { $admission: { module: 'chronolog/admission', export: 'multisigAdmission',
        initialState: { threshold: 1, signers: [owner.identity.publicKey], members: {}, proposals: {} } } },
    });
    await body(await page.ownerApi('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }));
    const id = (await body(await page.api('GET', ''))).id;
    const host = (key: string) => inDO(id, async t => {
      const { controlBranchAdmission, isReader, canWrite } = await import('../src/control/state');
      const { readControlState } = await import('../src/control/replay');
      const state = (await readControlState(t))!;
      const now = t.now();
      const branch = controlBranchAdmission(state, now);
      let visited = false;
      branch.visit((_m, k) => { if (k === key) { visited = true; return true; } return false; });
      return {
        read: isReader(state, key, now),
        write: canWrite(state, key, now),
        branchMember: branch.member(key) !== undefined,
        branchVisited: visited,
      };
    });
    const expiresAtMs = Date.now() + 60_000;
    const admit = await signControlOp(hexToBytes(created.logId), owner.identity, [{
      topic: '$admission',
      input: { action: 'propose', id: 'add-guest', kind: 'setMember',
        member: { publicKey: guest.identity.publicKey, wrapKey: guest.wrapKey, reader: true, writer: true, administrator: false, publisher: false, expiresAtMs } },
    }], { authorTimestampMs: BigInt(Date.now()) });
    await syncOps(page.ownerSync, [admit]);
    expect(await host(guest.identity.publicKey)).toEqual({ read: true, write: true, branchMember: true, branchVisited: true });
    await page.advance(120_000);
    expect(await host(guest.identity.publicKey)).toEqual({ read: false, write: false, branchMember: false, branchVisited: false });
    expect((await host(owner.identity.publicKey)).read).toBe(true);
  });

  it('initializes and syncs non-host-attested multisigAdmission (2-of-3 quorum) and openAdmission chains via $admission.query()', async () => {
    const s1 = await device();
    const s2 = await device();
    const s3 = await device();
    const newcomer = await device();

    // 1. Multisig 2-of-3 governance with ZERO host attestation and map-shaped members state!
    const msPage = await createTestPage();
    const msCreated = await createLogGenesis({
      creator: { publicKey: s1.identity.publicKey, wrapKey: s1.wrapKey, reader: true, writer: true, administrator: true },
      privateLog: true,
      topics: {
        $admission: {
          module: 'chronolog/admission',
          export: 'multisigAdmission',
          initialState: {
            threshold: 2,
            signers: [s1.identity.publicKey, s2.identity.publicKey, s3.identity.publicKey],
            members: {},
            proposals: {},
          },
        },
        inventory: { module: 'chronolog/sql' },
      },
    });

    await body(await msPage.ownerApi('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(msCreated.genesisBytes),
      casNodes: msCreated.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }));

    // The blind host's own roster decides who reads the mailbox.
    const msId = (await body(await msPage.api('GET', ''))).id;
    const hostReads = (key: string) => inDO(msId, async t => {
      const { isReader } = await import('../src/control/state');
      const { readControlState } = await import('../src/control/replay');
      return isReader((await readControlState(t))!, key, t.now());
    });
    expect(await hostReads(newcomer.identity.publicKey)).toBe(false);

    // Signer 1 proposes admitting newcomer (1/2 approvals — still not admitted)
    const logIdBytes = hexToBytes(msCreated.logId);
    const propOp = await signControlOp(logIdBytes, s1.identity, [{
      topic: '$admission',
      input: {
        action: 'propose',
        id: 'add-newcomer',
        kind: 'setMember',
        member: { publicKey: newcomer.identity.publicKey, wrapKey: newcomer.wrapKey, reader: true, writer: true, administrator: false, publisher: false },
      },
    }], { authorTimestampMs: 1000n });
    await syncOps(msPage.ownerSync, [propOp]);
    expect(await hostReads(newcomer.identity.publicKey)).toBe(false);

    // Signer 2 approves -> 2/2 quorum executes atomically; blind host recognizes newcomer via $admission.query()!
    const approveOp = await signControlOp(logIdBytes, s2.identity, [{
      topic: '$admission',
      input: { action: 'approve', id: 'add-newcomer' },
    }], { authorTimestampMs: 2000n });
    await syncOps(msPage.ownerSync, [approveOp]);
    expect(await hostReads(newcomer.identity.publicKey)).toBe(true);

    // 2. Open-read / open-write chain (zero host attestation): stranger can sync immediately!
    const openPage = await createTestPage();
    const openCreated = await createLogGenesis({
      creator: { publicKey: s1.identity.publicKey, wrapKey: s1.wrapKey, reader: true, writer: true, administrator: true },
      privateLog: false,
      topics: {
        $admission: {
          module: 'chronolog/admission',
          export: 'openAdmission',
          initialState: {
            admins: [s1.identity.publicKey],
            members: [],
            openRead: true,
            openWrite: true,
            admission: null,
          },
        },
        board: { module: 'chronolog/sql' },
      },
    });
    await body(await openPage.ownerApi('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(openCreated.genesisBytes),
      casNodes: openCreated.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }));
    // Unauthenticated visitor (zero OAuth cookie) can load the open-read page, read /_tendril/application,
    // and sync public control facts — while owner-only /_tendril/manage stays forbidden.
    const openUrl = new URL(openPage.pageUrl);
    const anonPageRes = await req(openPage.pageUrl, { anonymous: true });
    expect(anonPageRes.status).toBe(200);
    const anonAppRes = await req(new URL('_tendril/application', openUrl).href, { anonymous: true });
    expect(anonAppRes.status).toBe(200);
    const anonSync = await syncRequest((scope, payload) => req(new URL(`_tendril/sync/${scope}`, openUrl).href, {
      anonymous: true,
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor', Origin: openUrl.origin },
      body: payload,
    }), 'control');
    expect(anonSync.status).toBe(200);
    const anonManageRes = await req(new URL('_tendril/manage', openUrl).href, { anonymous: true });
    expect(anonManageRes.status).toBe(403);
  });

  it('checkpoints exact public control history and never claims opaque private mailbox coverage', async () => {
    const page = await createTestPage();
    const { root, fixture } = await ownerRooted(page, {
      admissionSchedule: [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer: hostKey } }],
    });
    const opId = '11'.repeat(32);
    expect((await page.ownerApi('POST', 'peers/enrollment', {
      action: 'notary', extraInclusions: [{ opId, authorTimestampMs: 100, author: root.identity.publicKey }],
    })).status).toBe(400);
    const { encodeEncryptedEnvelope, decodeDerivationNode, derivationInput, parseCasRef } = await import('@chronolog/peer-session/kernel');
    const stored = await syncRequest(page.ownerSync, 'mailbox', [encodeEncryptedEnvelope({
      version: 1, logId: fixture.logIdBytes, opId: hexToBytes(opId), author: hexToBytes(root.identity.publicKey),
      epoch: 0, nonce: new Uint8Array(24), ciphertext: new Uint8Array(32).fill(1),
    })]);
    expect(stored.reply!.accepted).toBe(1);
    const notarized = await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'notary' }));
    const cp = dec<AdmissionEvidence>(notarized.checkpoint);
    expect(cp.kind).toBe('checkpoint');
    expect((cp.data as { signatures: Array<{ signer: string }> }).signatures[0].signer).toBe(hostKey);
    const payload = cp.payload as AdmissionCheckpointPayload;
    expect(payload.derivation.runtime).toBe('chronolog/replay/v1');
    const { id } = await body(await page.api('GET', ''));
    const retained = await inDO(id, t => t.db.all<{ hash: string; bytes: ArrayBuffer }>('SELECT hash, bytes FROM control_cas'));
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    await cas.putManyVerified(retained.map(node => ({ hash: node.hash, bytes: new Uint8Array(node.bytes), partition: 'public' as const })));
    const { readCoverageIds } = await import('@chronolog/peer-session/kernel');
    expect(await readCoverageIds(cas, payload.coverageRef, 'public')).not.toContain(opId);
    const drv = decodeDerivationNode((await cas.get(parseCasRef(payload.derivation.drvRef), 'public'))!.bytes);
    expect(drv.profile).toBe('chronolog-replay-v1');
    expect(decodeRecord((await cas.get(parseCasRef(derivationInput(drv, 'context')!), 'public'))!.bytes)).toMatchObject({ partition: 'public' });
    await advance(id, 1_000);
    const next = await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'notary' }));
    expect((dec<AdmissionEvidence>(next.checkpoint).payload as AdmissionCheckpointPayload).coverageRef).toBe(payload.coverageRef);
  });

  it('notarizes archived public originals and refuses a frontier advance after original history is lost', async () => {
    const page = await createTestPage();
    const { root, fixture } = await ownerRooted(page, {
      privateLog: false,
      admissionSchedule: [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer: hostKey } }],
      imports: { counter: `export default { reduce(state, tx) { return {ok:true,state:{
        value:state.value+tx.payload.amount, attachment:tx.payload.attachment ?? state.attachment
      }}; } };` },
      topics: { counter: { module: 'counter', initialState: { value: 0, attachment: null } } },
    });
    const attachmentCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    const attachment = await attachmentCas.put(new TextEncoder().encode('public checkpoint attachment'), [], 'public');
    const first = await signControlOp(fixture.logIdBytes, root.identity, [{
      topic: 'counter', input: { amount: 7, attachment: `cas:sha256-${attachment}` },
    }], { authorTimestampMs: 1000n });
    const pushed = await syncOps(page.ownerSync, [first], [], [{ hash: attachment, bytes: (await attachmentCas.getRaw(attachment, 'public'))! }]);
    expect(pushed.accepted).toBe(1);
    expect(pushed.rejected).toEqual([]);
    // The op's bytes leave the hot store for a history segment: notarization streams it back.
    const { id: pageId } = await body(await page.api('GET', ''));
    const { archiveHistory } = await import('../src/history-archive');
    const { readControlState } = await import('../src/control/replay');
    expect(await inDO(pageId, async t => archiveHistory(t, (await readControlState(t))!, { segmentOps: 1, controlSegmentOps: 10_000 }))).toBe(1);
    expect(await inDO(pageId, t => t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE LENGTH(raw) > 0')!.n)).toBe(0);
    const firstEvidence = dec<AdmissionEvidence>((await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'notary' }))).checkpoint);
    const firstPayload = firstEvidence.payload as AdmissionCheckpointPayload;
    // This frontier is host-signed (the optional notary), so history closing never acts on it: the
    // host never chooses what history to forget. The segment stays archived and listed.
    const closed = await inDO(pageId, async t => {
      const state = (await readControlState(t))!;
      await archiveHistory(t, state, { segmentOps: 1, controlSegmentOps: 10_000 });
      const { historyManifest } = await import('../src/history-archive');
      const { manifest } = await historyManifest(t, (await readControlState(t))!);
      return {
        closed: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE spill = -1')!.n,
        objects: (await t.env.FILES.list({ prefix: `t/${t.tid}/history/` })).objects.length,
        rows: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops')!.n,
        listed: manifest.segments.filter(segment => segment.kind === 'ops').length,
        coverage: manifest.coverage.ops,
      };
    });
    expect(closed).toMatchObject({ closed: 0, rows: 1, listed: 1, coverage: { count: 1, dropped: 0, closedThroughMs: null } });
    expect(closed.objects).toBeGreaterThan(0);
    const { id } = await body(await page.api('GET', ''));
    const { decodeDerivationNode, derivationInput, parseCasRef, readCoverageIds, readReplayCheckpoint, evaluateDerivation, QuickJsSandbox } = await import('@chronolog/peer-session/kernel');
    const retainedCas = async () => {
      const nodes = await inDO(id, t => t.db.all<{ hash: string; bytes: ArrayBuffer }>('SELECT hash, bytes FROM control_cas'));
      const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
      await cas.putManyVerified(nodes.map(node => ({ hash: node.hash, bytes: new Uint8Array(node.bytes), partition: 'public' as const })));
      return cas;
    };
    const firstCas = await retainedCas();
    expect(await readCoverageIds(firstCas, firstPayload.coverageRef, 'public')).toContain(first.opId);
    const derivation = decodeDerivationNode((await firstCas.get(parseCasRef(firstPayload.derivation.drvRef), 'public'))!.bytes);
    expect(decodeRecord((await firstCas.get(parseCasRef(derivationInput(derivation, 'context')!), 'public'))!.bytes)).toMatchObject({ partition: 'log' });
    expect((await readReplayCheckpoint(firstCas, firstPayload.derivation.outputRef, 'public')).topics.counter)
      .toEqual({ value: 7, attachment: `cas:sha256-${attachment}` });
    expect(await firstCas.get(attachment, 'public')).not.toBeNull();
    const sandbox = new QuickJsSandbox({ wasmModule: quickJsWasm });
    try {
      const replayed = await evaluateDerivation({ drvRefOrHash: firstPayload.derivation.drvRef, cas: firstCas, sandbox,
        replayOptions: { wasmModule: quickJsWasm }, skipMemo: true });
      expect(replayed.outputRef).toBe(firstPayload.derivation.outputRef);
    } finally { sandbox.dispose(); }

    // Hot payloads are already archived. Keep their index and original segment: a
    // checkpoint cannot replace them. The attachment is retained by its computation closure.
    await inDO(id, t => {
      expect(t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM mailbox_ops WHERE segment IS NOT NULL')!.n).toBe(1);
      t.db.run('DELETE FROM mailbox_cas');
    });
    await advance(id, 1_000);
    const second = await signControlOp(fixture.logIdBytes, root.identity, [{ topic: 'counter', input: { amount: 2 } }], {
      authorTimestampMs: BigInt(firstPayload.closedThroughMs) + 1n,
    });
    expect((await syncOps(page.ownerSync, [second])).accepted).toBe(1);
    const secondPayload = dec<AdmissionEvidence>((await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'notary' }))).checkpoint).payload as AdmissionCheckpointPayload;
    const secondCas = await retainedCas();
    expect(new Set(await readCoverageIds(secondCas, secondPayload.coverageRef, 'public'))).toEqual(new Set([first.opId, second.opId]));
    expect((await readReplayCheckpoint(secondCas, secondPayload.derivation.outputRef, 'public')).topics.counter)
      .toEqual({ value: 9, attachment: `cas:sha256-${attachment}` });
    expect(await secondCas.get(attachment, 'public')).not.toBeNull();
    // Neither the signed inclusion decision nor the previous state output can replace missing originals.
    await inDO(id, t => t.db.run('DELETE FROM mailbox_ops'));
    await advance(id, 1_000);
    expect(await failure(await page.ownerApi('POST', 'peers/enrollment', { action: 'notary' })))
      .toEqual({ status: 409, code: 'notary_history_incomplete' });
  });

  it('keeps a checkpoint record small when its coverage would exceed 256 KiB inline', async () => {
    const page = await createTestPage();
    const { root, fixture } = await ownerRooted(page, {
      privateLog: false,
      admissionSchedule: [{ effectiveAfterMs: 0, policy: { kind: 'signed-frontier', signer: hostKey } }],
      imports: { count: 'export default { reduce(state, tx) { return { ok: true, state: state + tx.payload }; } };' },
      topics: { count: { module: 'count', initialState: 0 } },
    });
    const { id } = await body(await page.api('GET', ''));
    const { storeMailboxOps } = await import('../src/mailbox');
    const { readControlState } = await import('../src/control/replay');
    const { readCheckpointCoverage, readReplayCheckpoint } = await import('@chronolog/peer-session/kernel');
    // Full ML-DSA author identities exceed the same 256 KiB boundary with 80 entries.
    const count = 80;
    const ops = await Promise.all(Array.from({ length: count }, (_, index) => signControlOp(fixture.logIdBytes, root.identity,
      [{ topic: 'count', input: 1 }], { operationId: `count-${index}`, authorTimestampMs: BigInt(index + 1) })));
    const inclusions = ops.map((op, index) => ({ opId: op.opId, author: root.identity.publicKey, authorTimestampMs: BigInt(index + 1) }));
    expect(encodeRecord(inclusions).byteLength).toBeGreaterThan(256 * 1024);
    await inDO(id, async t => {
      const state = (await readControlState(t))!;
      t.transaction(() => {
        const stored = storeMailboxOps(t, state, ops.map((op, index) => ({
          opId: op.opId, author: root.identity.publicKey, authorTs: index + 1, raw: op.raw, logId: fixture.logId,
        })), { owner: true, uploader: 'test' });
        expect(stored.rejected).toBe(0);
        expect(stored.added).toHaveLength(count);
      });
    });

    const first = await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'notary' }));
    const evidence = dec<AdmissionEvidence>(first.checkpoint);
    expect(first.includedCount).toBe(count);
    expect(authorityRecordBytes(first.checkpoint).byteLength).toBeLessThan(16 * 1024);
    expect(evidence.payload).toMatchObject({ coverageRef: expect.stringMatching(/^cas:sha256-/) });
    const payload = evidence.payload as AdmissionCheckpointPayload;
    const rows = await inDO(id, t => t.db.all<{ hash: string; bytes: ArrayBuffer }>('SELECT hash, bytes FROM control_cas'));
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    await cas.putManyVerified(rows.map(node => ({ hash: node.hash, bytes: new Uint8Array(node.bytes), partition: 'public' as const })));
    expect(await readCheckpointCoverage(cas, payload, fixture.logId)).toEqual(ops.map(op => op.opId).sort());
    expect((await readReplayCheckpoint(cas, payload.derivation.outputRef, 'public')).topics.count).toBe(count);

    // Advancing the frontier keeps coverage compact while independently replaying the originals.
    await advance(id, 1_000);
    const next = await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'notary' }));
    expect(next.includedCount).toBe(count);
    expect(authorityRecordBytes(next.checkpoint).byteLength).toBeLessThan(16 * 1024);
    expect(dec<AdmissionEvidence>(next.checkpoint).payload).toMatchObject({
      includedSetDigest: payload.includedSetDigest, stateRoot: payload.stateRoot,
    });

    // Neither the signed coverage root nor the previous state output replaces missing originals.
    await inDO(id, t => t.db.run("UPDATE mailbox_ops SET raw = X''"));
    await advance(id, 1_000);
    expect(await failure(await page.ownerApi('POST', 'peers/enrollment', { action: 'notary' })))
      .toEqual({ status: 409, code: 'public_history_incomplete' });
  }, 90_000);

});

describe('stored control operation decoding', () => {
  it('decodes verified rows without another signature check and rejects a row under a different identity', async () => {
    const { storedKernelOp } = await import('../src/control/state');
    const { verifySignedOperation } = await import('@chronolog/peer-session/kernel');
    const identity = await createSigningIdentity();
    const signed = await signOperationCore({
      version: 1, logId: new Uint8Array(32), author: hexToBytes(identity.publicKey), operationId: 'stored-decode',
      authorTimestampMs: 1n, nonce: new Uint8Array(16), visibility: 'public',
      updates: [{ topic: '$admission', input: { action: 'noop' } }],
    }, identity.privateKey);
    const raw = encodeSignedOperation(signed);
    const verified = await verifySignedOperation(signed);
    const subtle = crypto.subtle, original = subtle.verify;
    let verifications = 0;
    subtle.verify = (...args: Parameters<SubtleCrypto['verify']>) => { verifications++; return original.apply(subtle, args); };
    try {
      const op = storedKernelOp({ op_id: bytesToHex(verified.opId), raw });
      expect(bytesToHex(op.opId)).toBe(bytesToHex(verified.opId));
      expect(op.core.operationId).toBe('stored-decode');
      expect(verifications).toBe(0);
      expect(() => storedKernelOp({ op_id: 'f'.repeat(64), raw })).toThrow(/does not match/);
    } finally { subtle.verify = original; }
  });
});
