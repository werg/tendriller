// A signed-out reader starts from the owner device's checkpoint of 300 writes, against the
// in-process page host (helpers/log-page-host.mjs).
// The page log tests are split so that no file nears the 120 s per-file limit of test:ci:
// log-page (joining, groups, agents, keyrings), log-page-copies (copies, releases, public reading),
// log-page-home (Home recovery and keyrings), log-page-scale (a 300-write checkpoint; a short page's
// checkpoint at the page cadence).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { CHECKPOINT_TAIL_BOUND } from '@chronolog/peer-session';
import { openPublicLog } from '../../session/log-public-reader.mjs';
import { BASE, imports, openLogPage, pageHost, topics } from './helpers/log-page-host.mjs';
import { PAGE_CHECKPOINTS } from '../../session/log-page-checkpoints.mjs';
import { pageOwnerExtensions } from '../../session/log-admission.mjs';

test('a signed-out reader of a public page starts from the owner device\'s checkpoint and fetches only what came after', { timeout: 300_000 }, async () => {
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const N = 300;
  for (let i = 0; i < N; i++) {
    await owner.app.write('notes', 'add', { command: 'add', arguments: { text: `note ${i}` } });
    // Pushed often enough that each write reaches the host's signer within the test's window
    if ((i + 1) % 10 === 0) await owner.app.sync();
  }
  await owner.app.sync();
  // A checkpoint covers final state only (checkpoints are where finality belongs)
  await owner.app.whenFinal('app', { signal: AbortSignal.timeout(60_000) });
  await owner.app.sync();
  await owner.app.sync();
  assert.deepEqual([...owner.app.checkpointNotes], [], 'The owner device published its checkpoint');
  // At the page cadence (PAGE_CHECKPOINTS) the first checkpoint lands once 32 writes are final, and
  // the interval holds the next one back until a tail of CHECKPOINT_TAIL_BOUND x 32 writes, so where
  // the newest checkpoint sits depends on when finality reached the owner
  const /** @type {any} */ extensions = pageOwnerExtensions(owner.app);
  const [status] = await extensions.methods['log.checkpointStatus']();
  extensions.close();

  const /** @type {any} */ reader = await openPublicLog(BASE, owner.app.logId, { fetch: host.fetchAs(null), builtins });
  assert.deepEqual([...reader.app.checkpointNotes], []);
  const base = reader.app.session.checkpointBaseOf('notes') ?? reader.app.session.checkpointBaseOf(reader.app.genesis.domains[0].domain);
  assert.ok(base, 'The reader started from a checkpoint');
  assert.equal(reader.app.topic('notes').length, N, 'With the whole state');
  assert.equal(base.entryCount, status.checkpointed, `From the newest checkpoint the owner published (${JSON.stringify(status)})`);
  assert.ok(base.entryCount >= PAGE_CHECKPOINTS.publishEvery && N - base.entryCount < CHECKPOINT_TAIL_BOUND * PAGE_CHECKPOINTS.publishEvery, `A checkpoint within the tail bound (${base.entryCount} of ${N})`);
  assert.equal(reader.app.familyFacts({}, 1000).facts.length, N - base.entryCount, 'Holding only the facts after the checkpoint');
  // Following and merging still reach the facts before it, fetched on demand
  assert.equal((await reader.familyFacts({}, 1000)).facts.length, N);
  await reader.close();

  // A reader that opts out replays, and agrees
  const replay = await openPublicLog(BASE, owner.app.logId, { fetch: host.fetchAs(null), builtins, checkpoints: { trust: 'none' } });
  assert.equal(replay.app.session.checkpointBaseOf(replay.app.genesis.domains[0].domain), undefined);
  assert.deepEqual(replay.app.topic('notes'), owner.app.topic('notes'));
  await replay.close();
  await owner.app.close();
});

test('a page of 40 writes has a checkpoint at the page cadence (PAGE_CHECKPOINTS): a new reader folds only the tail', { timeout: 300_000 }, async () => {
  // With Chronolog's default cadence (256) or the old 5-minute interval no checkpoint existed below
  // 256 settled writes, and every new device folded the page from its genesis.
  const builtins = createBuiltinRuntime();
  const host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const N = 40;
  for (let i = 0; i < N; i++) {
    await owner.app.write('notes', 'add', { command: 'add', arguments: { text: `note ${i}` } });
    if ((i + 1) % 10 === 0) await owner.app.sync();
  }
  await owner.app.sync();
  await owner.app.whenFinal('app', { signal: AbortSignal.timeout(60_000) });
  await owner.app.sync();
  await owner.app.sync();
  assert.deepEqual([...owner.app.checkpointNotes], []);
  // The owner's log.checkpointStatus counts the checkpoints it published itself (it read the
  // checkpoint the device started from, none here, and reported 0)
  const /** @type {any} */ extensions = pageOwnerExtensions(owner.app);
  const [status] = await extensions.methods['log.checkpointStatus']();
  assert.ok(status.checkpointed >= PAGE_CHECKPOINTS.publishEvery && status.tip - status.checkpointed < PAGE_CHECKPOINTS.publishEvery, JSON.stringify(status));
  extensions.close();

  const /** @type {any} */ reader = await openPublicLog(BASE, owner.app.logId, { fetch: host.fetchAs(null), builtins });
  const base = reader.app.session.checkpointBaseOf('notes') ?? reader.app.session.checkpointBaseOf(reader.app.genesis.domains[0].domain);
  assert.ok(base, 'The reader started from the owner device\'s checkpoint');
  assert.ok(base.entryCount >= PAGE_CHECKPOINTS.publishEvery, `The checkpoint covers at least ${PAGE_CHECKPOINTS.publishEvery} writes (${base.entryCount})`);
  assert.equal(reader.app.topic('notes').length, N);
  assert.ok(reader.app.familyFacts({}, 1000).facts.length <= N - PAGE_CHECKPOINTS.publishEvery, 'Holding only the facts after the checkpoint');
  await reader.close();
  await owner.app.close();
});
