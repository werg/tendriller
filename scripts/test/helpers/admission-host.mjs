// An in-memory Chronolog blind host for unit/integration tests of page admission.
// It attests account-bound key proofs (`signHostAttestationV2`), replays public-control
// ops (`$admission`, `$keys`, `$seals`, `$publications`) via `TopicKernel({ blindHostMode: true })`,
// and never holds data keys or signs membership.
import {
  bytesToHex, createSigningIdentity, decodeLogGenesis, decodeRecord, decodeSignedOperation,
  encodeRecord, genesisLogId, hexToBytes, httpSyncFactId, isControlTopic, keyedMapGet, signHostAttestationV2,
  verifyRecord, verifySignedOperation,
} from '@chronolog/peer-session';
import { createHttpSyncHandler } from '@chronolog/peer-session/mirror';
import {
  ContentAddressedStore, MemoryBytesStore, TopicKernel, computeCasHash, decodeCasNode, hashCasNode, seedStandardModules,
} from '@chronolog/peer-session/kernel';
import { authorityRecord, authorityRecordBytes } from '../../../contract/authority.mjs';

const ENROLLMENT_REQUEST_DOMAIN = 'chronolog/enrollment-request/v2';
const REVISION_NONCE = 'a1b2c3d4e5f6';
const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
const decode = value => decodeRecord(authorityRecordBytes(value));
const record = value => authorityRecord(encodeRecord(value));
const sha256 = async bytes => bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const inviteCapacity = invite => Number.isSafeInteger(invite.maxUses) ? invite.maxUses : Number.MAX_SAFE_INTEGER;
const hmacHex = async (keyBytes, text) => {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text))));
};

export async function createAdmissionHost({
  applicationId,
  configuration = null,
  owner = { accountId: 'acct_owner', email: 'owner@example.test' },
  now = () => Date.now(),
  windowMs = 3_600_000,
} = {}) {
  const host = await createSigningIdentity();
  const pinnedSelectionId = applicationId ?? null;
  const state = {
    applicationId: applicationId ?? bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
    selectionId: applicationId ?? null,
    genesis: null,
    genesisBytes: null,
    publicOps: new Map(), // opId -> { raw, kernelInput }
    publicCas: new Map(), // hash -> Uint8Array
    checkpoints: new Map(), // evidence digest -> raw
    control: null,
    pending: new Map(),
    enrollmentNonces: new Set(),
    redemptions: [],
    agents: new Map(),
    notified: 0,
  };
  // Like the real host, public control state names emails only by a host-salted digest.
  const emailSalt = crypto.getRandomValues(new Uint8Array(32));
  const emailDigest = async email => email ? `h1:${await hmacHex(emailSalt, `tendriller/admission-email/v1:${email.toLowerCase()}`)}` : null;
  const ownerDigest = await emailDigest(owner.email);
  const admissionAccounts = [owner.accountId, ...(ownerDigest ? [`email:${ownerDigest}`] : [])];

  async function replay() {
    if (!state.genesisBytes) { state.control = null; return null; }
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    await seedStandardModules(cas);
    for (const [hash, bytes] of state.publicCas.entries()) {
      if (hashCasNode(bytes) === hash) { decodeCasNode(bytes); await cas.putRaw(hash, bytes, 'public'); }
      else await cas.put(bytes, [], 'public');
    }
    const kernel = new TopicKernel({ genesis: state.genesisBytes, cas, blindHostMode: true });
    try {
      const res = await kernel.materialize([...state.publicOps.values()].map(o => o.kernelInput));
      const topics = kernel.topics;
      state.control = {
        stateRoot: res.revision.stateRoot,
        historyDigest: res.revision.historyDigest,
        permissions: topics.$admission ?? { members: {}, admission: null },
        keys: topics.$keys ?? { groups: {} },
      };
    } finally {
      kernel.dispose();
    }
    return state.control;
  }

  const perms = () => state.control?.permissions ?? { members: {}, admission: null };
  const isMember = publicKey => keyedMapGet(perms().members, publicKey) !== undefined;
  const controlFacts = (knownOps = new Set(), knownCas = new Set()) => ({
    publicOps: [...state.publicOps.entries()].filter(([id]) => !knownOps.has(id)).map(([, v]) => authorityRecord(v.raw)),
    casNodes: [...state.publicCas.entries()].filter(([h]) => !knownCas.has(h)).map(([hash, bytes]) => ({ hash, bytes: bytesToHex(bytes) })),
    checkpoints: [...state.checkpoints.values()].map(raw => authorityRecord(raw)),
    revision: `${REVISION_NONCE}.${state.notified}`,
  });
  const metadata = () => ({
    selection: { id: pinnedSelectionId ?? state.applicationId },
    configuration,
    genesis: state.genesis,
    stateRoot: state.control?.stateRoot ?? null,
    historyDigest: state.control?.historyDigest ?? null,
    currentEpoch: state.control?.keys?.groups?.default?.currentEpoch ?? -1,
    closedThroughMs: null,
    hostAttestationKey: host.publicKey,
    admissionAccounts,
  });

  // Like the host's discovery watchers: every change (a pending attestation included) is pushed.
  const notifyListeners = new Set();
  const notify = () => { state.notified++; for (const listener of [...notifyListeners]) { try { listener(); } catch {} } };
  let tail = Promise.resolve();
  const serial = work => { const task = tail.then(work); tail = task.catch(() => {}); return task; };

  const attest = async (payload) => {
    const time = now();
    const attestation = await signHostAttestationV2({
      pageId: 'abcdefghijkl',
      logId: state.applicationId,
      issuedAt: time,
      expiresAtMs: time + windowMs,
      nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
      inviteId: null,
      ...payload,
    }, host);
    if (!isMember(payload.publicKey)) { state.pending.set(payload.publicKey, record(attestation)); notify(); }
    return { ...metadata(), attestation: record(attestation) };
  };

  async function redeem(invite, account, publicKey) {
    const value = (perms().admission?.invites ?? []).find(item => item.inviteId === invite.inviteId);
    if (!value) fail(404, 'invite_unknown');
    if (value.revoked) fail(410, 'invite_revoked');
    if (now() >= value.expiresAt) fail(410, 'invite_expired');
    if (await sha256(hexToBytes(invite.secret)) !== value.secretDigest) fail(403, 'invite_secret_invalid');
    const bound = value.binding.kind === 'email'
      ? `i1:${await hmacHex(hexToBytes(invite.secret), `tendriller/invite-email/v1:${String(account.email ?? '').toLowerCase()}`)}`
      : null;
    if (value.binding.kind === 'email' && bound !== value.binding.email) fail(403, 'invite_email_mismatch');
    const prior = state.redemptions.filter(item => item.inviteId === value.inviteId);
    const accounts = new Set(prior.map(item => item.accountId));
    // As the host: an early refusal only; the kernel enforces `maxUses` on admission.
    if (!accounts.has(account.accountId) && Math.max(accounts.size, value.uses ?? 0) >= inviteCapacity(value)) {
      fail(409, value.binding.kind === 'public' ? 'invite_exhausted' : 'invite_redeemed');
    }
    state.redemptions.push({ inviteId: value.inviteId, accountId: account.accountId, publicKey });
    return bound;
  }

  // Sync-v3 store: public facts (control ops, evidence, public-log app ops) and envelopes.
  state.appOps = new Map();
  state.envelopes = new Map();
  state.pushes = []; // { scope, ids } per put, for redundant-upload assertions
  const syncStore = {
    async listIds(scope) {
      return scope === 'mailbox' ? [...state.envelopes.keys()] : [...state.publicOps.keys(), ...state.checkpoints.keys(), ...state.appOps.keys()];
    },
    async getFacts(scope, ids) {
      const out = [];
      for (const id of ids) {
        const raw = scope === 'mailbox' ? state.envelopes.get(id) : state.publicOps.get(id)?.raw ?? state.checkpoints.get(id) ?? state.appOps.get(id);
        if (raw) out.push({ id, bytes: raw });
      }
      return out;
    },
    putFacts: (scope, items, casPush) => serial(async () => {
      if (!state.genesisBytes) fail(409, 'application_uninitialized');
      state.pushes.push({ scope, ids: items.map(item => item.id), cas: casPush.map(node => node.hash) });
      let added = 0, controlAdded = 0;
      for (const node of casPush) if (!state.publicCas.has(node.hash)) { state.publicCas.set(node.hash, node.bytes); controlAdded++; }
      for (const { bytes: raw } of items) {
        const id = await httpSyncFactId(scope, raw);
        if (scope === 'mailbox') { if (!state.envelopes.has(id)) { state.envelopes.set(id, raw); added++; } continue; }
        let signed;
        try { signed = decodeSignedOperation(raw); } catch { signed = null; }
        if (!signed) { if (!state.checkpoints.has(id)) { state.checkpoints.set(id, raw); added++; controlAdded++; } continue; }
        const { core, opId } = await verifySignedOperation(signed);
        if (bytesToHex(core.logId) !== state.applicationId) continue;
        if (core.updates.every(u => isControlTopic(u.topic))) {
          if (!state.publicOps.has(id)) { state.publicOps.set(id, { raw, kernelInput: { opId, core } }); added++; controlAdded++; }
        } else if (!state.appOps.has(id)) { state.appOps.set(id, raw); added++; }
      }
      if (controlAdded > 0) await replay();
      for (const pk of state.pending.keys()) if (isMember(pk)) state.pending.delete(pk);
      if (added > 0 || controlAdded > 0) notify();
      return { accepted: added, meta: { controlRevision: `${REVISION_NONCE}.${state.notified}`, mailboxRevision: `${REVISION_NONCE}.${state.notified}` } };
    }),
    async getCasNodes(_scope, hashes) {
      return hashes.filter(hash => state.publicCas.has(hash)).map(hash => ({ hash, bytes: state.publicCas.get(hash) }));
    },
    async getMeta() { return { controlRevision: `${REVISION_NONCE}.${state.notified}`, mailboxRevision: `${REVISION_NONCE}.${state.notified}` }; },
  };
  const handler = createHttpSyncHandler({ store: syncStore, basePath: '/_tendril' });

  function client(principal) {
    return Object.freeze({
      async application({ bootstrap } = {}) {
        return { ...metadata(), ...(bootstrap && state.genesis ? { control: controlFacts() } : {}) };
      },
      enroll: (proof, invite) => serial(async () => {
        if (!principal.account) fail(403, 'browser_account_required');
        const signed = decode(proof);
        await verifyRecord(ENROLLMENT_REQUEST_DOMAIN, signed);
        const { applicationId, publicKey, wrapKey, pqWrapKey, issuedAt, nonce } = signed.payload;
        // Like the host: the proof names the page's selection id.
        if (applicationId !== (pinnedSelectionId ?? state.applicationId) || publicKey !== signed.signer ||
            !/^[a-f0-9]{64}$/u.test(wrapKey) || !/^[a-f0-9]{32}$/u.test(nonce) ||
            !Number.isSafeInteger(issuedAt) || Math.abs(now() - issuedAt) > 300_000) {
          fail(400, 'enrollment_proof_invalid');
        }
        const proofId = `${publicKey}:${nonce}`;
        if (state.enrollmentNonces.has(proofId)) fail(403, 'enrollment_proof_replayed');
        const bound = invite ? await redeem(invite, principal.account, publicKey) : null;
        state.enrollmentNonces.add(proofId);
        return attest({
          subject: 'device',
          accountId: principal.account.accountId,
          email: bound ?? await emailDigest(principal.account.email ?? null),
          publicKey,
          wrapKey,
          ...(pqWrapKey ? { pqWrapKey } : {}),
          label: principal.label ?? 'Browser device',
          inviteId: invite?.inviteId ?? null,
        });
      }),
      async enrollAgent() {
        const agent = principal.agent && state.agents.get(principal.agent.publicKey);
        if (!agent) fail(403, 'agent_grant_required');
        return attest({
          subject: 'agent',
          accountId: owner.accountId,
          email: ownerDigest,
          publicKey: agent.publicKey,
          wrapKey: agent.wrapKey,
          label: `@${agent.handle}`,
        });
      },
      initialize: ({ genesis, casNodes = [] }) => serial(async () => {
        const genesisBytes = authorityRecordBytes(genesis, 1024 * 1024);
        if (state.genesisBytes !== null) {
          if (bytesToHex(state.genesisBytes) === bytesToHex(genesisBytes)) return metadata();
          fail(409, 'application_initialized');
        }
        const parsed = decodeLogGenesis(genesisBytes);
        const logId = bytesToHex(genesisLogId(genesisBytes));
        const p = parsed.initialTopics.$admission;
        const admins = Object.values(p?.members ?? {}).filter(m => m.administrator && m.reader && m.writer);
        if (!admins.length || p?.admission?.hostKey !== host.publicKey ||
            !admissionAccounts.every(acc => (p?.admission?.accounts ?? []).includes(acc))) {
          fail(400, 'genesis_invalid');
        }
        if (principal.agent ? !admins.some(a => a.publicKey === principal.agent.publicKey) : principal.account?.accountId !== owner.accountId) {
          fail(403, 'owner_required');
        }
        for (const node of casNodes) {
          const bytes = hexToBytes(node.bytes);
          if (hashCasNode(bytes) !== node.hash && computeCasHash(bytes) !== node.hash) fail(400, 'cas_hash_mismatch');
          state.publicCas.set(node.hash, bytes);
        }
        state.applicationId = logId;
        state.genesisBytes = genesisBytes;
        state.genesis = genesis;
        await replay();
        notify();
        return metadata();
      }),
      syncEndpoint: Object.freeze({ baseUrl: 'https://host.test/_tendril', fetch: (url, init) => handler(new Request(url, init)) }),
      async admissions() {
        const time = now();
        const pending = [];
        for (const [pk, item] of state.pending) {
          if (decode(item).payload.expiresAtMs <= time || isMember(pk)) state.pending.delete(pk);
          else pending.push(item);
        }
        return { pending };
      },
    });
  }

  return Object.freeze({
    host,
    state,
    client,
    grantAgent({ publicKey, wrapKey, handle = 'agent' }) {
      state.agents.set(publicKey, { publicKey, wrapKey, handle });
      return client({ agent: { publicKey } }).enrollAgent();
    },
    forge: attest,
    emailDigest,
    /** Observe host pushes (discovery `changed` notifications). */
    onNotify(listener) { notifyListeners.add(listener); return () => notifyListeners.delete(listener); },
  });
}
