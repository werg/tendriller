import assert from 'node:assert/strict';
import test from 'node:test';
import { genesisForDevices, memoryStore, p } from '../../collaboration/test/physical-fixture.mjs';
import { intake, INTAKE_TOPICS } from '../../test/e2e/specimens/sql-domains.mjs';

test('private SQL intake enforces the full respondent identity against another admitted writer', async () => {
  const devices = await Promise.all([0, 1].map(() => p.openApplicationDevice({ store: memoryStore(), create: true })));
  const sessions = [];
  try {
    const respondent = devices[0].identity.publicKey;
    const definition = intake(p, respondent);
    const { genesisBytes, casNodes, key } = await genesisForDevices(devices, { topics: INTAKE_TOPICS });
    for (const device of devices) sessions.push(await p.createApplicationSession({
      device, definition, genesis: genesisBytes, casNodes, epochKeys: new Map([[0, key]]),
    }));
    const [owner, facilitator] = sessions;
    const command = async (session, name, input) => (await session.command(name, input)).materialized();
    assert.equal((await command(owner, 'initialize', null)).outcome, 'accepted');
    assert.equal((await command(owner, 'submit', { body: 'Respondent answer', revision: 0 })).outcome, 'accepted');
    await facilitator.mergeFacts(await owner.exportFacts({ includePrivateCas: true }));
    assert.equal(facilitator.isWriter(facilitator.identity.publicKey), true, 'the other device is admitted to write on the log');
    assert.deepEqual((await facilitator.query('answer', null)).value, [['Respondent answer', 1]]);
    assert.equal((await command(facilitator, 'submit', { body: 'Unauthorized replacement', revision: 1 })).outcome,
      'rejected', 'the SQL policy still limits answers to the respondent');
    assert.deepEqual((await facilitator.query('answer', null)).value, [['Respondent answer', 1]]);
    assert.equal((await command(owner, 'submit', { body: 'Respondent correction', revision: 1 })).outcome, 'accepted');
    await facilitator.mergeFacts(await owner.exportFacts({ includePrivateCas: true }));
    assert.deepEqual((await facilitator.query('answer', null)).value, [['Respondent correction', 2]]);
  } finally {
    await Promise.allSettled(sessions.map(session => session.close()));
    await Promise.allSettled(devices.map(device => device.close()));
  }
});

test('private SQL intake rejects absent, classical-sized and malformed respondent identities', () => {
  for (const respondent of [undefined, '', 'ab'.repeat(32), 'ab'.repeat(1951), 'AB'.repeat(1952), "' OR 1 = 1 --"])
    assert.throws(() => intake(p, respondent), /respondent signing identity/);
});
