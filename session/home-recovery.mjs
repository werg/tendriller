// Home recovery runs in the owning Worker. The printed seed derives a reader-only keyring.
// Its native authorization restores full Personal Home management until explicitly disabled.
import { authorityCommandId, bytesToHex, encodeRecord, encodeSignedOperation, hexToBytes, normalizeJsonValue, signOperationCore } from '@chronolog/peer-session';
import { authorityRecord } from '../contract/authority.mjs';
import { openKeyBytes } from '../contract/key-envelope.mjs';
import { deriveKeyringKeys, openKeyringBoxes, sessionCasReader } from '../contract/keyring.mjs';

async function recoveryEnrollment(session) {
  return (await session.query('$authority', {query:'view',arguments:{}})).value?.recovery;
}

export async function setHomeRecoveryKey(session, key, expectedEnrollment) {
  const policy = await session.authority.query({ kind: 'controllers' });
  if (policy?.threshold !== 1 || !policy.controllers.includes(session.identity.publicKey)) {
    throw Error('A Personal Home manager must change the recovery code.');
  }
  const active = await recoveryEnrollment(session);
  if ((active?.epoch === policy.epoch ? active.key : null) === key) return;
  if (expectedEnrollment !== undefined && (active?.enrollment ?? null) !== expectedEnrollment) {
    throw Error('Recovery changed on another device. Reopen setup to use the current method.');
  }
  const command = { action: 'setRecovery', epoch: policy.epoch, nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))), key };
  const { operation } = await session.authority.endorse({ command, operationId: authorityCommandId(session.logId, command) });
  if ((await operation.materialized()).outcome !== 'accepted') throw Error('Home refused the recovery credential.');
}

export function homeRecoveryActions(session, { enroll, remove, sync, recordedKeyrings, backup, ownerAttestation }) {
  const accountGroup = async () => {
    const { group } = await session.groups.visibility('homeAccess');
    if (!group || !session.groups.policy(group)?.members.includes('home-recovery')) {
      throw new Error('Enable recovery on an unlocked Personal Home.');
    }
    return group;
  };
  const controllers = async () => {
    const policy = await session.authority.query({ kind: 'controllers' });
    if (policy?.threshold !== 1 || !policy.controllers.includes(session.identity.publicKey)) {
      throw new Error('Use a Personal Home device that can approve access.');
    }
    return policy;
  };
  const withKit = async (seed, work) => {
    if (!(seed instanceof Uint8Array && seed.length === 32) && !/^[0-9a-f]{64}$/u.test(seed)) throw Error('Enter the 64 characters of your Home recovery code.');
    const bytes = seed instanceof Uint8Array ? seed : hexToBytes(seed);
    try {
      const keys = await deriveKeyringKeys(bytes, session.logId);
      try { return await work(bytes, keys); } finally { keys.wipe(); }
    } finally { bytes.fill(0); }
  };
  const activeKit = async () => {
    const kit = await recoveryEnrollment(session);
    if (!kit) throw Error('Home recovery is disabled.');
    return kit;
  };
  async function cipher(prf, enrollment) {
    if (!/^[0-9a-f]{64}$/u.test(prf)) throw Error('The passkey could not unlock its recovery copy.');
    const raw = hexToBytes(prf);
    try {
      const material = await crypto.subtle.importKey('raw',raw,'HKDF',false,['deriveKey']);
      return await crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:hexToBytes(session.logId),
        info:new TextEncoder().encode('home-passkey-recovery/' + enrollment)},material,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    } finally { raw.fill(0); }
  }
  async function wrapWithPasskey(bytes, prf, enrollment) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await cipher(prf,enrollment);
    return bytesToHex(iv) + bytesToHex(new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,bytes)));
  }
  async function trustRecoveredOwner() {
    const attestation = await ownerAttestation();
    const accountId = attestation?.payload?.accountId;
    if (typeof accountId !== 'string') throw Error('Sign in to your Home account before enabling recovery.');
    const previous = session.topic('$admission')?.admission?.observationSources?.[session.logId];
    const capabilities = { ...(previous?.capabilities ?? {}) };
    if (previous && !previous.capabilities) {
      const {capability, capabilities: _caps, maxDelegationDepth: _depth, reader: _reader, ...role} = previous;
      capabilities[capability || 'member'] = role;
    }
    capabilities['home:owner'] = {accountId,writer:true,administrator:true,publisher:true};
    const op = await session.authority.trust({source:session.logId,capabilities,
      ...(previous?.maxDelegationDepth === undefined ? {} : {maxDelegationDepth:previous.maxDelegationDepth})});
    if ((await op.materialized()).outcome !== 'accepted') throw Error('Home recovery setup needs another attempt.');
  }
  async function open(seed, inboxOnly = false) {
    return withKit(seed, async (bytes, keys) => {
      await sync();
      const kit = await activeKit(), {publicKey} = session.identity, wrapKey = session.device.wrapKey.publicKey;
      const policy = await session.authority.query({kind:'controllers'});
      if (kit.key !== keys.publicKey || kit.epoch !== policy?.epoch) throw Error('This Home recovery code has expired or belongs to a different Home.');
      if (inboxOnly) {
        if (!session.isReader(publicKey)) throw Error('First recover this Home device.');
        session.unlockRecoveryInbox(kit.enrollment, keys.wrapKey.publicKey, keys.wrapKey.privateKey);
        return;
      }
      const opened = await openKeyringBoxes(session.keysState(), keys, session.logId, sessionCasReader(session));
      try {
        if (!opened.some(k => k.group === 'default' && k.epoch === session.currentEpoch())) throw Error('This code cannot open the current Home keys. Use the latest recovery code.');
        for (const item of opened) await session.installEpochKey(item.epoch,item.key,item.group);
      } finally { for (const item of opened) item.key.fill(0); }
      if (!policy.controllers.includes(publicKey) || !session.isAdministrator(publicKey)) {
        let grant = (await session.authority.query({kind:'devices',publicKey,target:session.logId}))
          ?.find(row => row.wrapKey === wrapKey && row.capabilities?.includes('home:owner'));
        if (!grant) {
          const command = {action:'recoverController',epoch:kit.epoch,enrollment:kit.enrollment,publicKey,wrapKey};
          const id = authorityCommandId(session.logId,command);
          const signed = await signOperationCore({
            version:1,logId:hexToBytes(session.logId),author:hexToBytes(keys.publicKey),authorTimestampMs:BigInt(Date.now()),
            nonce:crypto.getRandomValues(new Uint8Array(16)),visibility:'public',operationId:id,
            updates:[{topic:'$authority',input:normalizeJsonValue({command:'endorse',arguments:{command}})}],
          },keys.identity.privateKey);
          await session.mergeFacts({publicOps:[encodeSignedOperation(signed)],encryptedEnvelopes:[],casNodes:[],retentions:[],evidence:[]});
          grant = (await session.authority.query({kind:'devices',publicKey,target:session.logId}))
            ?.find(row => row.generation === id && row.wrapKey === wrapKey && row.capabilities?.includes('home:owner'));
          if (!grant) throw Error('Home refused to authorize this device.');
        }
        const existing = session.member(publicKey);
        if (!existing?.administrator || existing.observation) {
          // The recovery credential already supplied the authorized epoch keys. Establish
          // membership separately from the independently healable per-group lockboxes.
          const admitted = await session.submit({operationId:'home-recovery-join-'+grant.generation,
            visibility:'public',awaitMaterialized:true,updates:[{topic:'$admission',input:{
              action:'admitObserved',source:session.logId,generation:grant.generation,capability:'home:owner',
              member:{publicKey,wrapKey},
            }}]});
          const result = await admitted.materialized();
          if (result.outcome !== 'accepted') throw Object.assign(Error('Home could not finish recovering this device. Try again with the same code.'), {code:result.rejectionCode});
        }
      }
      // Lockboxes identify every entitled group even before its encrypted policy has replayed.
      for (const {group:id, epoch} of opened) {
        if (epoch !== session.currentEpoch(id)) continue;
        const hasReceipt = async () => {
          const info = (await session.query('$keys',{kind:'memberEpochs',group:id,member:publicKey})).value;
          return Object.hasOwn(info?.memberEpochs ?? {}, String(epoch));
        };
        if (!await hasReceipt()) {
          const receipt = await session.groups.addMember(id, publicKey);
          if ((await receipt.materialized()).outcome !== 'accepted' && !await hasReceipt()) {
            throw Error('Home could not retain the device key receipt.');
          }
        }
      }
      session.unlockRecoveryInbox(kit.enrollment, keys.wrapKey.publicKey, keys.wrapKey.privateKey);
      await sync();
    });
  }
  async function repairExposure() {
    // Native withdrawal can roll old atomic admissions and boxes out of replay.
    // Exposure evidence survives: rotate those keys even when no old row remains.
    const debt = await session.keysNeedsRotation(), pending = [];
    for (const group of debt.staleGroups) {
      if (!session.groups.hasKey(group, session.currentEpoch(group))) { pending.push(group); continue; }
      const {operation} = await session.rotateEpoch({group});
      if ((await operation.materialized()).outcome !== 'accepted') throw Error('This device could not finish updating its Home keys. Open Home again to retry.');
    }
    return pending;
  }
  async function saveMethod(bytes, enrollment, options) {
    if (options.hosted === true) await backup({action: 'save-hosted', enrollment, seed: bytesToHex(bytes)});
    if (options.passkey) await backup({action: 'save-passkey', enrollment, sealed: await wrapWithPasskey(bytes, options.passkey, enrollment)});
  }
  async function hostedSeed() {
    const {enrollment} = await activeKit();
    const attestation = authorityRecord(encodeRecord(await ownerAttestation()));
    const {box} = await backup({action:'open-hosted',enrollment,attestation});
    const wrap = session.device.wrapKey;
    return openKeyBytes(wrap.privateKey,wrap.publicKey,box,'tendriller/home-recovery/v1',
      JSON.stringify([session.logId,enrollment,session.identity.publicKey]));
  }

  async function passkeySeed(prf) {
    const {enrollment} = await activeKit();
    const {sealed} = await backup({action:'open-passkey',enrollment});
    if (!/^[0-9a-f]{120}$/u.test(sealed)) throw Error('The passkey recovery copy is invalid.');
    const key = await cipher(prf,enrollment);
    return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:hexToBytes(sealed.slice(0,24))},key,hexToBytes(sealed.slice(24))));
  }

  return {
    async 'homeRecovery.saveMethod'(credential, options) {
      await controllers();
      const seed = credential?.hosted ? await hostedSeed()
        : credential?.passkey ? await passkeySeed(credential.passkey) : credential;
      return withKit(seed, async (bytes, keys) => {
        const kit = await activeKit();
        if (kit.key !== keys.publicKey) throw Error('Enter the recovery code for this Home.');
        await saveMethod(bytes, kit.enrollment, options);
      });
    },
    async 'homeRecovery.enable'(seed, options = {}) {
      const group = await accountGroup();
      await controllers();
      return withKit(seed, async (bytes, keys) => {
        await trustRecoveredOwner();
        await setHomeRecoveryKey(session, keys.publicKey, options.expectedEnrollment);
        await enroll(bytes);
        await repairExposure();
        const opened = await openKeyringBoxes(session.keysState(), keys, session.logId, sessionCasReader(session));
        try {
          for (const id of ['default', group]) {
            if (!opened.some(k => k.group === id && k.epoch === session.currentEpoch(id))) throw Error('The recovery kit is still missing a current Home key.');
          }
        } finally { for (const k of opened) k.key.fill(0); }
        for (const m of recordedKeyrings()) {
          if (m.publicKey !== keys.publicKey && m.scopes?.includes('keyring:recovery')) await remove(m.publicKey);
        }
        await sync();
        const { enrollment } = await activeKit();
        await saveMethod(bytes, enrollment, options);
        session.unlockRecoveryInbox(enrollment, keys.wrapKey.publicKey, keys.wrapKey.privateKey);
      });
    },
    async 'homeRecovery.disable'() {
      await controllers();
      const prior = await recoveryEnrollment(session);
      await setHomeRecoveryKey(session, null);
      session.lockRecoveryInbox();
      for (const m of recordedKeyrings()) if (m.scopes?.includes('keyring:recovery')) await remove(m.publicKey);
      const pendingRotations = await repairExposure();
      await sync();
      if (prior && backup) await backup({ action: 'forget', enrollment: prior.enrollment });
      return {pendingRotations};
    },
    'homeRecovery.open': open,
    'homeRecovery.methods': () => backup(),
    async 'homeRecovery.removeHosted'() {
      await backup({action:'remove-hosted',enrollment:(await activeKit()).enrollment});
    },
    'homeRecovery.openHosted': async (inboxOnly = false) => open(await hostedSeed(), inboxOnly),
    'homeRecovery.openPasskey': async (prf, inboxOnly = false) => open(await passkeySeed(prf), inboxOnly),
  };
}
