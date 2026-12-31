// What tendril.json may say of a verified page (docs/VERIFIED_PAGES.md).
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createBuiltinRuntime, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { verifiedDomain } from '../../../docs/tutorial/shared/helpers/verified-owner.ts';
import { BASE, imports, openLogPage, pageHost } from '../../../scripts/test/helpers/log-page-host.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { instanceSource, loadTemplate } from '../lib/template-registry.ts';
import { handInVerifiedApp, releaseVerifiedApp, verifiedOf } from '../lib/verified-page.ts';

const app = { module: 'Board', topic: 'tasks', releases: 'app' };
const theme = { light: {}, dark: {}, fontStack: 'system', baseFontPx: 16, radiusPx: 8 };

test('a verified page names its app, and at most a currency or its owner\'s acts, and a theme', async t => {
  const folder = tempDir(t, 'verified-page-');
  assert.equal(verifiedOf({}, folder), null);
  assert.deepEqual(verifiedOf({ verified: app }, folder), app);
  assert.deepEqual(verifiedOf({ verified: { ...app, theme } }, folder), { ...app, theme });
  assert.deepEqual(verifiedOf({ verified: { ...app, currency: 'club points' } }, folder), { ...app, currency: 'club points' });
  assert.deepEqual(verifiedOf({ verified: { ...app, owner: true } }, folder), { ...app, owner: true });
  for (const more of [{ owner: false }, { owner: 'ada' }, { owner: true, currency: 'points' }]) assert.throws(() => verifiedOf({ verified: { ...app, ...more } }, folder), { code: 'verified_invalid' }, JSON.stringify(more));
  // It stands in the words of every payment
  assert.deepEqual(verifiedOf({ verified: { ...app, currency: '{{currency}}' } }, folder, { currency: 'gold' }), { ...app, currency: 'gold' });
  assert.throws(() => verifiedOf({ verified: { ...app, currency: '{{currency}}' } }, folder, { currency: 'gold (ours)' }), { code: 'verified_invalid' });
  for (const currency of ['', ' points', 'points to Bea (directory)', 'po\u200bints', 'p'.repeat(33), 5]) assert.throws(() => verifiedOf({ verified: { ...app, currency } }, folder), { code: 'verified_invalid' }, String(currency));
  assert.throws(() => verifiedOf({ verified: { ...app, ledger: true } }, folder), /but not "ledger"/u);
  assert.throws(() => verifiedOf({ verified: { module: 'Pay', releases: 'app' } }, folder), { code: 'verified_invalid' });
  assert.throws(() => verifiedOf({ verified: { ...app, topic: 'app' } }, folder), { code: 'verified_invalid' });
  await writeFile(join(folder, 'page.mjs'), '');
  assert.throws(() => verifiedOf({ verified: app }, folder), { code: 'verified_code' });
});

test('a page of the template has its money under the name it was made with, from the first setup on', async t => {
  const folder = tempDir(t, 'verified-page-'), template = await loadTemplate(folder, 'verified-money');
  const { manifest, directory, params } = await instanceSource(
    template,
    { template: 'verified-money', params: { title: 'Club', currency: 'gold' } } as unknown as Parameters<typeof instanceSource>[1],
    join(folder, 'dist'),
  );
  assert.equal(verifiedOf(manifest, directory, params)?.currency, 'gold');
});

test('whoever may not release hands a version in, with what it is held to, and once', async t => {
  const folder = tempDir(t, 'verified-page-'), ref = (c: string) => `cas:sha256-${c.repeat(64)}`;
  await mkdir(join(folder, 'verified'));
  for (const name of ['rules.mjs', 'spec.json', 'app.release']) await writeFile(join(folder, 'verified', name), name);
  let state: Record<string, unknown> = { release: ref('0') };
  let refuses: string | null = null;
  const said: Array<Record<string, unknown> | string> = [];
  const stored: Record<string, string> = { 'app.release': 'a', 'spec.json': 'b' };
  const session = {
    query: async () => state,
    content: { put: async (bytes: Uint8Array, { visibility }: { visibility: string }) => ({ visibility, hash: stored[new TextDecoder().decode(bytes)].repeat(64) }) },
    submit: async (it: Record<string, unknown>) => { said.push(it); return { materialized: async () => (refuses ? { outcome: 'rejected', rejectionCode: refuses } : { outcome: 'accepted' }) }; },
    extensions: {
      call: async (name: string) => {
        said.push(name);
        if (name === 'log.release') {
          if (refuses) throw Object.assign(new Error(refuses), { code: refuses });
          return { program: ref('c') };
        }
        return undefined;
      },
    },
  } as unknown as Parameters<typeof handInVerifiedApp>[0];
  const kit = {
    tellVerified: async () => ({
      bind: {},
      release: { topic: 'app', command: 'release', input: { release: ref('a') } },
      handIn: { topic: 'app', command: 'handIn', input: { handIn: ref('a'), spec: ref('b') } },
    }),
  } as unknown as Parameters<typeof handInVerifiedApp>[3];
  const numbers = { number: 'a'.repeat(64), words: 'b'.repeat(64) };
  assert.deepEqual(await handInVerifiedApp(session, folder, app, kit), { handedIn: true, ...numbers });
  assert.equal(said.length, 1);
  assert.deepEqual((said[0] as { updates: unknown }).updates, [{ topic: 'app', command: 'handIn', input: { handIn: ref('a'), spec: ref('b') } }]);
  assert.deepEqual((said[0] as { content: unknown }).content, [numbers.number, numbers.words]);
  state = { release: ref('0'), waits: { release: ref('a'), spec: ref('b') } };
  assert.deepEqual(await handInVerifiedApp(session, folder, app, kit), { handedIn: false, ...numbers });
  assert.equal(said.length, 1);
  // And what the log says against a release is said with its reason
  refuses = 'app:not_proved: missing:Board.keeps';
  await assert.rejects(releaseVerifiedApp(session, folder, app, kit), { code: 'release_refused', message: /its proof doesn't hold .*missing:Board\.keeps/u });
  assert.equal(said[1], 'log.bind');
  assert.equal(said[2], 'log.release');
});

test('the money of a verified page begins in a log whose ledger is ordered as the page is, and keeps its limit', { timeout: 60_000 }, async t => {
  const host = pageHost();
  const { topics } = verifiedDomain({ ...app, currency: 'points' });
  const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, builtins: createBuiltinRuntime(), syncIntervalMs: 0, fetch: host.fetchAs('acct:owner') });
  t.after(() => page.app.close());
  const { settings } = page.app.genesis;
  assert.ok(settings.ledger.limits.fuel > 0);
  assert.deepEqual(settings.ledger.order, settings['/'].order);
  assert.equal(settings[app.topic], undefined, 'a topic that says nothing of its own begins as the root does');
});
