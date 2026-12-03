import assert from 'node:assert/strict';
import test from 'node:test';
import { createPhysicalSession } from '../../collaboration/test/physical-fixture.mjs';
import * as homeDomain from '../../docs/tutorial/templates/home/domain.mjs';
import { prepareHomeCustody } from '../../session/home-sharing.mjs';
import { keyringWorld, until } from './helpers/keyring-world.mjs';

test('existing admission distinguishes unavailable access from verified removal through proof recovery and source revocation', { timeout: 120_000 }, async () => {
  const w = await keyringWorld();
  const home = await createPhysicalSession({
    definition: homeDomain.definition,
    imports: { 'app/home': homeDomain.imports['app/home'] },
    topics: { home: homeDomain.topics.home },
  });
  try {
    await home.groups.create({
      topics: { homeRecovery: homeDomain.topics.homeRecovery },
      imports: { 'app/home-recovery': homeDomain.imports['app/home-recovery'] },
      memberPolicy: { members: ['owner'] }, members: [home.identity.publicKey],
    });
    const owner = await w.participant();
    await until(() => owner.admission.state.keyringEnroll, 'owner can enroll');
    const logId = owner.session.logId;
    const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const custody = await prepareHomeCustody(home, logId);
    const { keyring } = await owner.admission.call('admission.keyring.enroll', secret, { scope: 'home', custody });
    await owner.admission.call('admission.sharing.configure', { source: home.logId });
    await owner.admission.refresh();
    owner.admission.close();

    const children = [];
    for (let i = 0; i < 2; i++) {
      const child = await w.participant({ create: false,
        admissionOptions: { memberIntervalMs: 0, waitingIntervalMs: 0, pushedWaitingIntervalMs: 0 } });
      await child.admission.refresh();
      await until(() => child.session.topic('$admission')?.admission?.observationSources?.[home.logId],
        'child receives configured Home source');
      const identity = await child.admission.call('admission.sharing.identity');
      const grant = await home.observations.authorizeDevice({ target: logId,
        publicKey: identity.publicKey, wrapKey: identity.wrapKey,
      });
      await child.admission.call('admission.sharing.unlock', {
        secret, ...grant, custodyPacket: (await prepareHomeCustody(home, logId)).packet,
      });
      await child.admission.refresh();
      children.push({ ...child, grant });
    }
    const [desktop, phone] = children;
    await desktop.admission.refresh();
    await desktop.session.observations.reconcile();
    await until(() => desktop.admission.state.phase === 'admitted' && desktop.admission.state.canWrite, 'desktop admitted');
    phone.admission.close();
    const self = desktop.device.identity.publicKey;
    const states = [];
    desktop.admission.subscribe(state => states.push(state));
    const selfNotices = () => desktop.admission.state.notices.filter(n => n.kind === 'removed' && n.self);
    assert.deepEqual(selfNotices(), []);

    // A newer proof for the other device temporarily invalidates this device's older
    // projection while the core replays the disclosed source history in the background.
    await home.rotateEpoch({ group: custody.group, newEpochKey: crypto.getRandomValues(new Uint8Array(32)) });
    await desktop.session.observations.receive(await home.observations.share('grant-' + phone.grant.generation, logId));
    await until(() => desktop.admission.state.phase === 'admitted' && desktop.admission.state.canWrite &&
      !desktop.session.isReader(keyring), 'own access recovers without restoring expired Home custody');
    assert.ok(states.some(state => state.phase === 'access-unavailable'), 'the real proof gap is visible');
    assert.ok(states.every(state => state.phase !== 'removed' && state.selfRemoved === false),
      'temporary loss of effective roles never means confirmed removal');
    assert.deepEqual(selfNotices(), [], 'proof reconciliation must not publish a self-removal notice');
    assert.equal((await (await desktop.session.command('say', 'after proof recovery')).materialized()).outcome, 'accepted');

    // A completed source revocation has the same unavailable-access boundary. The UI
    // must not claim reconciliation is underway or promise that this grant will return.
    assert.equal((await (await home.observations.revokeDevice(desktop.grant.generation)).materialized()).outcome, 'accepted');
    const revoked = await home.observations.share('grant-' + desktop.grant.generation, logId);
    assert.equal(revoked.certificate.result.value, null);
    await desktop.session.observations.receive(revoked);
    await desktop.session.observations.reconcile();
    await until(() => desktop.admission.state.phase === 'access-unavailable', 'verified source denial is unavailable');
    assert.equal(desktop.session.isWriter(self), false);
    assert.equal(desktop.admission.state.canWrite, false);
    assert.equal(desktop.admission.state.selfRemoved, false);
    assert.deepEqual(selfNotices(), []);

    // Explicit target-log removal still produces its notice even though the device
    // was already absent from the effective roster before that operation arrived.
    await phone.session.mergeFacts(await desktop.session.exportFacts({ includePrivateCas: true }));
    await phone.session.observations.reconcile();
    assert.equal(phone.session.isAdministrator(phone.device.identity.publicKey), true);
    assert.equal((await (await phone.session.removeMember(self)).materialized()).outcome, 'accepted');
    await desktop.session.mergeFacts(await phone.session.exportFacts({ includePrivateCas: true }));
    await until(() => desktop.admission.state.phase === 'removed', 'explicit signed removal');
    assert.deepEqual(selfNotices().map(n => n.publicKey), [self]);
    await desktop.admission.refresh();
    await desktop.admission.refresh();
    await until(() => desktop.admission.state.selfRemoved, 'explicit removal confirmed by host syncs');
    assert.equal(selfNotices().length, 1, 'confirmation does not duplicate the notice');
  } finally { await w.close(); await home.close(); }
});
