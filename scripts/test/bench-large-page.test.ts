// The large-page fixture's checkpoint (scripts/bench/large-page.ts `publishAtTip`), on a real page
// log against the in-process page host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { publishAtTip, type CheckpointStatus } from '../bench/large-page.ts';
import { pageOwnerExtensions } from '../../session/log-admission.ts';
import { openPublicLog } from '../../session/log-public-reader.ts';
import { BASE, imports, openLogPage, pageHost, topics } from './helpers/log-page-host.ts';

test('the fixture is left with nothing past its checkpoint, however many writes the cadence left there', { timeout: 120_000 }, async (t) => {
  const builtins = createBuiltinRuntime(), host = pageHost();
  const owner = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, privateLog: false, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  t.after(() => owner.app.close());
  const extensions = pageOwnerExtensions(owner.app);
  t.after(() => extensions.close());
  const status = async () => (await extensions.methods['log.checkpointStatus']()) as CheckpointStatus[];
  let publications = 0;
  const publish = async () => {
    publications++;
    return (await extensions.methods['log.checkpoint']()) as Array<{ domain: string }>;
  };
  let written = 0;
  const write = async (count: number) => {
    for (let i = 0; i < count; i++) await owner.app.write('notes', 'add', { command: 'add', arguments: { text: `note ${written++}` } });
    await owner.app.sync();
    await owner.app.whenFinal('app', { signal: AbortSignal.timeout(60_000) });
  };
  // Fewer than the cadence's 32, twice: the second time behind a checkpoint of the first
  for (const [count, total] of [[6, 6], [2, 8]] as const) {
    await write(count);
    assert.ok((await status()).some((row) => row.tip === total && row.checkpointed! < total), 'facts past the checkpoint');
    await publishAtTip({ status, publish });
    assert.deepEqual((await status()).filter((row) => row.tip).map((row) => [row.tip, row.checkpointed]), [[total, total]]);
    const reader = await openPublicLog(BASE, owner.app.logId, { fetch: host.fetchAs(null), builtins });
    assert.equal(reader.app.familyFacts({}, 100).facts.length, 0, 'a new reader folds nothing past it');
    assert.equal((reader.app.topic('notes') as unknown[]).length, total);
    await reader.close();
  }
  const before = publications;
  await publishAtTip({ status, publish });
  assert.equal(publications, before, 'nothing is published where nothing is behind');
  // A checkpoint the service did not take is no checkpoint of the tip, whatever the status says
  await write(1);
  await assert.rejects(publishAtTip({ status, publish: async () => [], limitMs: 0 }), /no checkpoint of all of/u);
});
