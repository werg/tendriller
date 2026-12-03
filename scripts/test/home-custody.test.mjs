// Keep the full Home lifecycle in its own Node test process: its 120-second
// deadline must not consume the separate public-access/keyring file's budget.
// Sessions use real ML-DSA-65 identities and X-Wing lockboxes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { keyringWorld, until } from './helpers/keyring-world.mjs';

const secret = () => crypto.getRandomValues(new Uint8Array(32));

test('Home renews interrupted custody, preserves independent device grants, and excludes expired recovery keys', { timeout: 120_000 }, async () => {
  const { homeCommand } = await import('../../tools/cli/lib/home.mjs');
  const { createPhysicalSession } = await import('../../collaboration/test/physical-fixture.mjs');
  const domain = await import('../../docs/tutorial/templates/home/domain.mjs');
  const home = await createPhysicalSession({
    definition: domain.definition, imports: { 'app/home': domain.imports['app/home'] }, topics: { home: domain.topics.home },
  });
  const w = await keyringWorld();
  try {
    await home.groups.create({
      topics: { homeRecovery: domain.topics.homeRecovery }, imports: { 'app/home-recovery': domain.imports['app/home-recovery'] },
      memberPolicy: { members: ['owner'] }, members: [home.identity.publicKey],
    });
    const child = await w.participant();
    await until(() => child.admission.state.keyringEnroll, 'child ready for enrollment');
    const pages = { home: { id: 'my-home' }, child: { id: 'my-child', bare_url: 'https://child.example/' } };
    const workspace = {
      config: { pages },
      page: async slug => pages[slug],
      client: async () => ({ home: { get: async () => ({ home: { account: pages.home, orgs: [] } }) } }),
    };
    let detached = 0, interrupt = false;
    const extensions = { async call(name, args) {
      if (interrupt && name === 'admission.sharing.configure') throw Error('Child unavailable');
      return child.admission.call(name, ...args);
    } };
    const attach = async (_, id) => ({
      session: id === pages.home.id ? home : { applicationId: 'native-endpoint', extensions },
      async detach() { detached++; },
    });
    const run = (action, flags = {}) => homeCommand(workspace, [action, 'child'], flags, { attach });
    const read = async () => (await home.query('homeRecovery', { logId: child.session.logId })).value;
    assert.equal((await run('link')).enrolled, true);
    const original = await read();
    assert.equal(original.pending, false);
    assert.ok(child.session.isMember(original.keyring));
    assert.ok(!JSON.stringify((await home.query('directory')).value).includes(original.secret));
    interrupt = true;
    await assert.rejects(run('rotate'), /Child unavailable/u);
    const pending = await read();
    assert.equal(pending.pending, true);
    assert.equal(pending.previous, original.keyring);
    assert.notEqual(pending.secret, original.secret);
    interrupt = false;
    await run('rotate');
    const active = await read();
    assert.notEqual(active.secret, pending.secret, 'a retried enrollment never reuses a possibly exposed prior-epoch secret');
    assert.equal(active.pending, false);
    assert.ok(child.session.isMember(active.keyring));
    assert.equal(child.session.isMember(original.keyring), false);
    assert.equal(detached, 6);
    assert.equal(child.session.member(child.device.identity.publicKey).admittedBy,child.device.identity.publicKey,'verified membership is self-signed independently of custody');
    const {prepareHomeCustody}=await import('../../session/home-sharing.mjs');
    const before=await prepareHomeCustody(home,child.session.logId);
    await home.rotateEpoch({group:before.group,newEpochKey:secret()});
    const after=await prepareHomeCustody(home,child.session.logId);
    const generation=child.session.member(child.device.identity.publicKey).observation.expected.generation;
    await child.admission.call('admission.sharing.receive',await home.observations.share('grant-'+generation,child.session.logId),after.packet);
    assert.equal(child.session.isReader(active.keyring),false);
    assert.equal(child.session.isAdministrator(child.device.identity.publicKey),true,'custody expiry cannot retract device-signed verified membership');
    assert.equal((await child.session.keysNeedsRotation()).needsRotation,true);
    assert.equal((await (await child.session.command('say','after recovery epoch change')).materialized()).outcome,'accepted');
    const held=(await child.session.query('$keys',{member:active.keyring})).value;
    assert.ok(!Object.hasOwn(held.memberEpochs,String(held.currentEpoch)),'expired custodian receives no fresh epoch');
    await child.admission.refresh();
    const late=await w.participant();
    await late.admission.refresh();
    await until(()=>late.admission.state.phase==='waiting-admission' && late.session.topic('$admission')?.admission?.observationSources?.[home.logId],'new device receives Home policy after custody expiry')
      .catch(error => { throw new Error(`${error.message}; actual admission phase: ${late.admission.state.phase}`, { cause: error }); });
    assert.equal(late.session.isReader(late.device.identity.publicKey), false, 'an online target administrator cannot automatically bypass maintained Home membership with a host attestation');
    const identity=await late.admission.call('admission.sharing.identity');
    const lateGrant=await home.observations.authorizeDevice({target:child.session.logId,publicKey:identity.publicKey,wrapKey:identity.wrapKey});
    await assert.rejects(late.admission.call('admission.sharing.unlock',{secret:active.secret,...lateGrant,custodyPacket:(await prepareHomeCustody(home,child.session.logId)).packet}),{code:'SHARING_CUSTODY_UNAVAILABLE'});
    assert.equal(late.session.isReader(identity.publicKey),false,'expired custody does not grant effective private-page access');
    await run('rotate');
    const renewed=await read();
    assert.notEqual(renewed.secret,active.secret);
    await child.admission.refresh();await late.admission.refresh();
    const currentPacket=await home.observations.share('grant-'+lateGrant.generation,child.session.logId);
    const currentCustody=await prepareHomeCustody(home,child.session.logId);
    assert.equal((await late.admission.call('admission.sharing.unlock',{secret:renewed.secret,...lateGrant,packet:currentPacket,custodyPacket:currentCustody.packet})).phase,'admitted');
    assert.equal(late.session.isReader(identity.publicKey), true, 'the current Home grant and renewed custody admit the waiting device');
    assert.equal(late.session.member(identity.publicKey).admittedBy,identity.publicKey);
    assert.equal(late.session.member(identity.publicKey).observation.expected.generation, lateGrant.generation);
    await home.observations.revokeDevice(lateGrant.generation);
    await late.admission.call('admission.sharing.receive',await home.observations.share('grant-'+lateGrant.generation,child.session.logId),(await prepareHomeCustody(home,child.session.logId)).packet);
    assert.equal(late.admission.state.phase,'access-unavailable');
    assert.equal(late.session.isReader(identity.publicKey), false, 'source revocation removes the maintained grant');
    assert.equal(late.admission.state.selfRemoved,false,'source denial alone cannot trigger a local wipe');
    assert.ok(!late.admission.state.notices.some(n=>n.kind==='removed'&&n.self));
    await assert.rejects(late.admission.call('admission.sharing.unlock',{secret:renewed.secret,...lateGrant,packet:currentPacket,custodyPacket:currentCustody.packet}),{code:'ADMISSION_POLICY_REJECTED'});
    assert.equal(late.admission.state.phase,'access-unavailable','old proof with retained local keys cannot report successful unlock');

  } finally { await w.close(); await home.close(); }
});
