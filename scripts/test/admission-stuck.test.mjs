// A stuck unmetered reducer on a trusted-fuel page: the local watchdog (30 s) stops it, the
// session reports it and an administrator skips it. Its own file: the watchdog alone takes 30 s.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MESSAGE_REDUCER, until, world, owner, messages } from './helpers/admission-world.mjs';

test('a stuck unmetered reducer surfaces as admission state.stuck; an administrator skips it and later updates resume', { timeout: 180_000 }, async () => {
  // On a page that opted into trusted fuel its own reducer runs unmetered, so `hang` never runs out
  // of fuel: the local watchdog (30 s) stops it and the session reports it as `status.stuck`.
  const HANG_REDUCER = MESSAGE_REDUCER.replace('reduce(state, tx) {', "reduce(state, tx) {\n    if (tx.payload.arguments === 'hang') for (;;) {}");
  const w = await world();
  try {
    const admin = await w.participant({ principal: owner, genesisOptions: { imports: { 'app/messages': HANG_REDUCER }, fuel: 'trusted' } });
    await until(() => admin.admission.state.phase === 'admitted', 'admin admitted');
    assert.equal(admin.admission.state.stuck, null);
    await admin.session.submit({ visibility: 'encrypted', updates: [{ topic: 'messages', input: { command: 'say', arguments: 'hang' } }] });
    await until(() => admin.admission.state.stuck !== null, 'stuck surfaces', 120_000);
    const { stuck } = admin.admission.state;
    assert.equal(stuck.topic, 'messages');
    assert.equal(stuck.method, 'reduce');
    assert.equal(stuck.opId, admin.session.status.stuck.opId);
    await admin.session.submit({ visibility: 'encrypted', updates: [{ topic: 'messages', input: { command: 'say', arguments: 'after' } }] });
    assert.ok(!(await messages(admin)).includes('after'), 'later ops wait behind the stuck op');
    const result = await admin.admission.call('admission.quarantine', stuck.opId);
    assert.equal(result.quarantined, stuck.opId);
    await until(async () => admin.admission.state.stuck === null && (await messages(admin)).includes('after'), 'materialization resumes', 60_000);
    assert.ok(!(await messages(admin)).includes('hang'), 'the quarantined op is never applied');
    await assert.rejects(admin.admission.call('admission.quarantine', 'nope'), { code: 'QUARANTINE_INPUT_INVALID' });
  } finally { await w.close(); }
});
