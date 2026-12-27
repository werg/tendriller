// Who sits in a shared live game (its process tree) after an administrator kicks somebody: the seat goes in
// the same write as their windows (docs/tutorial/templates/desktop/moderation.ts).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import type { LiveTree } from '@chronolog/wasm-os/live-session';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.ts';
import { liveGame, startCommands } from '../../docs/tutorial/templates/desktop/live-games.ts';
import { kickUpdates } from '../../docs/tutorial/templates/desktop/moderation.ts';
import { setGrant } from '../../session/log-grants.ts';
import { bindPageTopics, pageLogDomains } from '../../session/log-page.ts';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.ts';
import './helpers/core-from-source.ts';
import { fake } from './helpers/fake.ts';

const { ensureProcTreeTopic } = await import('../../docs/tutorial/shared/helpers/wasm-os-setup.ts');

test('a kick frees the seat in a live game with the windows, in one write; a guest frees nobody else’s', { timeout: 90_000 }, async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const creator = createLogIdentity();
  const genesis = await createLog(host, { creator, domains: pageLogDomains(fake({ topics: { ...topics, 'proc-tree/*': {} }, privateLog: false })) });
  const open = async (identity = createLogIdentity()) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' } } });
    t.after(() => app.close());
    await app.sync();
    return app;
  };
  const owner = await open(creator);
  await bindPageTopics(owner, { cas: owner.cas, topics, imports });
  await setGrant(owner, '@anyone', 'writer', 'domain:app');
  const game = liveGame('life');
  assert.ok(game);
  const [life] = await ensureProcTreeTopic(owner, { topic: 'proc-tree/*', domain: 'app', apps: [{ name: 'life', kind: 'game', maxFuel: 1_000_000_000_000 }], artifactsDir: join(resolveWasmArtifact('life.continuation.wasm'), '..') });
  assert.ok(life);
  await owner.sync();

  const topic = 'proc-tree/life-1';
  const update = (at: string, command: string, args: Record<string, unknown>) => ({ topic: at, command, input: { command, arguments: args } });
  const write = async (app: LogApplicationSession, updates: ReturnType<typeof update>[]) => {
    await app.sync();
    const done = await (await app.submit({ updates })).materialized();
    await app.sync();
    return done.outcome === 'accepted' ? 'accepted' : done.rejectionCode;
  };
  const seats = async (app: LogApplicationSession) => {
    await app.sync();
    const live = await app.query(topic, { query: 'live', arguments: {} }) as LiveTree;
    return live.seats.map(seat => seat?.key ?? null);
  };
  const guest = await open(), other = await open();
  assert.equal(await write(owner, [
    ...startCommands(game, { pid: 'life-1', descriptorRef: life.descriptorRef, permissions: { deliver: 'anyone' } }).map(({ command, arguments: args }) => update(topic, command, args)),
    update('wm', 'openWindow', { id: 'game', kind: 'canvas', appName: 'life', pid: 'life-1' }),
  ]), 'accepted');
  assert.equal(await write(guest, [update(topic, 'seat', {}), update('wm', 'openWindow', { id: 'theirs', kind: 'terminal' })]), 'accepted');
  assert.equal(await write(other, [update(topic, 'seat', {})]), 'accepted');
  assert.deepEqual(await seats(owner), [guest.id, other.id, null, null]);

  const { kick } = kickUpdates(guest.id, [], [{ topic, slot: 0 }]);
  assert.equal(await write(other, kick), 'wm:admin_only');
  assert.equal(await write(other, kick.slice(1)), 'proc:seat_denied');
  assert.deepEqual(await seats(owner), [guest.id, other.id, null, null]);
  assert.equal(await write(owner, kick), 'accepted');
  for (const app of [owner, guest, other, await open()]) {
    assert.deepEqual(await seats(app), [null, other.id, null, null]);
    assert.deepEqual(Object.keys((await app.query('wm', { query: 'wm', arguments: {} }) as { windows: object }).windows), ['game']);
  }
});
