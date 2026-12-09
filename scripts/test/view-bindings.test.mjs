import assert from 'node:assert/strict';
import test from 'node:test';
import * as p from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { pageClient, pageLogHost } from './page-log-fixture.mjs';
import {
  createViewBindingSource,
  resolveViewBinding,
  viewBindingCommands,
  viewBindingQueries,
  VIEW_BINDING_REDUCER_SOURCE,
} from '../../docs/tutorial/shared/helpers/view-bindings.mjs';


const definition = p.defineApplication({
  id: 'view-bindings-test',
  version: '1',
  commands: viewBindingCommands,
  queries: viewBindingQueries,
});

/** One device of a page log holding the bindings, which can close and open again from its store. */
async function fixture(t) {
  const host = pageLogHost();
  t.after(() => host.close());
  const store = new MemoryBytesStore();
  const open = async () => pageClient(await host.open({
    imports: { 'app/view-binding': VIEW_BINDING_REDUCER_SOURCE },
    topics: { 'ui/view-binding': { module: 'app/view-binding' } },
    definition, store,
  }), definition);
  let session = await open();
  return {
    get session() { return session; },
    async reopen() {
      await session.close();
      session = await open();
    },
  };
}

test('view bindings enforce validation, resolve device > participant > role precedence, notify live, and persist across reopen', { timeout: 20_000 }, async t => {
  const f = await fixture(t);

  for (const [input, code] of [
    [{ targetKind: 'device', targetId: 'bad id!', facetId: 'kiosk' }, 'VIEW_BINDING_TARGET_INVALID'],
    [{ targetKind: 'role', targetId: 'guest', facetId: 'INVALID' }, 'VIEW_BINDING_FACET_INVALID'],
  ]) {
    const result = await (await f.session.command('setViewBinding', input)).materialized();
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.rejectionCode, code);
  }

  const source = createViewBindingSource(f.session, {
    deviceId: 'dev_kitchen',
    participantId: 'acc_alex',
    role: 'guest',
  });
  t.after(() => source.close());
  await source.ready;
  assert.equal(source.resolve(), null);

  let changes = 0;
  source.onChange(() => { changes++; });

  // 1. Role binding takes effect
  await source.setBinding({ targetKind: 'role', targetId: 'guest', facetId: 'guest-home' }, 'vb-1');
  assert.equal(source.resolve(), 'guest-home');
  assert.equal(changes, 1);

  // 2. Participant binding overrides role
  await source.setBinding({ targetKind: 'participant', targetId: 'acc_alex', facetId: 'alex-view', label: 'Alex' }, 'vb-2');
  assert.equal(source.resolve(), 'alex-view');
  assert.equal(changes, 2);

  // 3. Device binding overrides participant
  await source.setBinding({ targetKind: 'device', targetId: 'dev_kitchen', facetId: 'kiosk', label: 'Kitchen wall' }, 'vb-3');
  assert.equal(source.resolve(), 'kiosk');
  assert.equal(changes, 3);

  // 4. Clearing device binding falls back cleanly to participant binding
  await source.setBinding({ targetKind: 'device', targetId: 'dev_kitchen', facetId: null }, 'vb-4');
  assert.equal(source.resolve(), 'alex-view');
  assert.equal(changes, 4);

  source.close();

  // 5. Reopen device and verify query + pure resolver match persisted state
  await f.reopen();
  const { value } = await f.session.query('viewBindings', null);
  assert.equal(value.bindings.length, 2);
  assert.equal(resolveViewBinding(value, { deviceId: 'dev_kitchen', participantId: 'acc_alex', role: 'guest' }), 'alex-view');
  assert.equal(resolveViewBinding(value, { deviceId: 'other', participantId: 'other', role: 'guest' }), 'guest-home');
  assert.equal(resolveViewBinding(value, { role: 'owner' }), null);
});
