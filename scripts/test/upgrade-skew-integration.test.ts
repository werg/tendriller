// Cross-version workspace upgrade & mixed-client skew integration test:
// 1. Creates a real workspace initialized on a prior composition, with:
//    - a private SQLite-CAS page retaining committed rows in `log.sqlite` (`NativeBytesStore`),
//    - a custom user module in `shared/custom-helper.mjs`,
//    - a locally modified kit file (`shared/helpers/local-edit.mjs`).
// 2. Runs real `upgradeWorkspace`:
//    - stops safely with a plan (zero mutation) when a kit file has local modifications;
//    - upgrades cleanly with `--keep-local`, preserving user files & local kit edits while updating
//      unmodified kit files and composition metadata.
// 3. Reopens the retained `log.sqlite` device store on the upgraded runtime alongside an already-open
//    pre-upgrade session on the same page log, proving zero data loss and clean bidirectional SQL
//    convergence under mixed-client skew.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { upgradeWorkspace, verifyWorkspaceComposition } from '../../tools/cli/lib/workspace.ts';
import { pageLogHost } from './page-log-fixture.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const sqlReducer = `
import { openDb } from 'chronolog:sqlite';
export default {
  reduce(state, tx) {
    const db = openDb(state?.dbRoot ?? null);
    const input = tx.payload?.arguments ?? tx.payload;
    if (input?.action === 'init') db.exec('CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    else if (input?.action === 'put') db.exec('INSERT OR REPLACE INTO records (id, body) VALUES (?, ?)', [input.id, input.body]);
    else return { ok: false, code: 'unknown' };
    return { ok: true, state: { dbRoot: db.commit() } };
  },
  query(state) {
    if (!state?.dbRoot) return [];
    return openDb(state.dbRoot).query('SELECT id, body FROM records ORDER BY id').rows.map(([id, body]) => ({ id, body }));
  },
};
`;

async function packMinimalTarball(dir: string, filename: string, pkgJson: Record<string, unknown>, files: Record<string, string> = {}) {
  const stage = ownedTempDir('upgrade-tgz-');
  try {
    const pkgDir = join(stage, 'package');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify(pkgJson, null, 2) + '\n');
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(pkgDir, name)), { recursive: true });
      await writeFile(join(pkgDir, name), content);
    }
    const out = join(dir, filename);
    execFileSync('tar', ['-czf', out, '-C', stage, 'package']);
    const bytes = await readFile(out);
    return { file: filename, sha256: sha256(bytes), size: bytes.length };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function createVersionedKit(dir: string, { version = '0.3.0-rc.17', sourceCommit, runtimeId, marker, files }: {
  version?: string;
  sourceCommit: string;
  runtimeId: string;
  marker: string;
  files: Record<string, string>;
}) {
  await mkdir(join(dir, 'packages'), { recursive: true });
  const sdk = await packMinimalTarball(join(dir, 'packages'), `tendriller-sdk-${version}.tgz`, {
    name: '@tendriller/core', version, type: 'module', tendriller: { contract: 3, sourceCommit },
  }, { 'index.mjs': `export const marker = ${JSON.stringify(marker)};\n` });
  const tools = await packMinimalTarball(join(dir, 'packages'), `tendriller-tools-${version}.tgz`, {
    name: '@tendriller/tools', version, type: 'module', tendriller: { contract: 3, runtime: runtimeId, sourceCommit },
  }, { 'index.mjs': `export const marker = ${JSON.stringify(marker)};\n` });
  const body = {
    format: 'tendriller-release-composition-v1',
    version,
    contract: 3,
    core: { repository: 'werg/tendriller', source: sourceCommit, sourceTree: sourceCommit, dirty: false },
    runtime: runtimeId,
    profiles: { events: { session: 'tools', packages: ['sdk', 'tools'] } },
    components: [{ role: 'sdk', ...sdk }, { role: 'tools', ...tools }],
  };
  const composition = { ...body, id: sha256(Buffer.from(JSON.stringify(body))) };
  await writeFile(join(dir, 'composition.json'), JSON.stringify(composition, null, 2) + '\n');
  await writeFile(join(dir, 'first-app-profile.json'), JSON.stringify({ profile: 'events', packages: ['sdk', 'tools'] }, null, 2) + '\n');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  await writeFile(join(dir, 'kit-files.json'), JSON.stringify({
    format: 'tendriller-kit-files-v1',
    compositionId: composition.id,
    files: Object.fromEntries(Object.entries(files).map(([path, content]) => [path, sha256(Buffer.from(content))])),
  }, null, 2) + '\n');
  return composition;
}

test('workspace upgrade preserves user modules, respects local kit edits, and reopens retained SQLite-CAS page logs across mixed-client skew', { timeout: 120_000 }, async t => {
  const work = ownedTempDir('ws-skew-');
  const oldKit = ownedTempDir('kit-v1-');
  const newKit = ownedTempDir('kit-v2-');
  const host = pageLogHost();
  t.after(async () => {
    await host.close();
    await rm(work, { recursive: true, force: true });
    await rm(oldKit, { recursive: true, force: true });
    await rm(newKit, { recursive: true, force: true });
  });

  // 1. Build v1 and v2 kits (same semver, different sourceCommit + compositionId)
  const v1Files: Record<string, string> = {
    'shared/helpers/kit-auto.mjs': 'export const version = "v1";\n',
    'shared/helpers/local-edit.mjs': 'export const custom = "v1-default";\n',
  };
  const v2Files: Record<string, string> = {
    'shared/helpers/kit-auto.mjs': 'export const version = "v2";\n',
    'shared/helpers/local-edit.mjs': 'export const custom = "v2-default";\n',
  };
  const compV1 = await createVersionedKit(oldKit, { sourceCommit: '1'.repeat(40), runtimeId: 'r'.repeat(64), marker: 'v1', files: v1Files });
  const compV2 = await createVersionedKit(newKit, { sourceCommit: '2'.repeat(40), runtimeId: 's'.repeat(64), marker: 'v2', files: v2Files });

  // Populate workspace from v1 kit + custom user helper + local edit on one kit file
  await mkdir(join(work, 'shared/helpers'), { recursive: true });
  await mkdir(join(work, 'pages/ledger'), { recursive: true });
  await mkdir(join(work, '.tendriller'), { recursive: true });
  await writeFile(join(work, 'package.json'), JSON.stringify({
    name: 'skew-workspace',
    private: true,
    type: 'module',
    dependencies: {
      '@tendriller/core': `file:packages/tendriller-sdk-0.3.0-rc.17.tgz`,
      '@tendriller/tools': `file:packages/tendriller-tools-0.3.0-rc.17.tgz`,
    },
  }, null, 2) + '\n');
  await writeFile(join(work, 'tendriller.json'), JSON.stringify({ format: 'tendriller-workspace/v1', service: 'https://service.test', pages: {} }, null, 2) + '\n');
  await writeFile(join(work, 'composition.json'), await readFile(join(oldKit, 'composition.json')));
  await writeFile(join(work, 'kit-files.json'), await readFile(join(oldKit, 'kit-files.json')));
  await writeFile(join(work, 'first-app-profile.json'), await readFile(join(oldKit, 'first-app-profile.json')));
  await mkdir(join(work, 'packages'), { recursive: true });
  for (const c of compV1.components) await writeFile(join(work, 'packages', c.file), await readFile(join(oldKit, 'packages', c.file)));
  await writeFile(join(work, 'shared/helpers/kit-auto.mjs'), v1Files['shared/helpers/kit-auto.mjs']);
  await writeFile(join(work, 'shared/helpers/local-edit.mjs'), 'export const custom = "user-hand-tuned";\n');
  await writeFile(join(work, 'shared/custom-helper.mjs'), 'export const mine = 42;\n');

  // 2. Open a real persistent NativeBytesStore SQLite-CAS page log in pages/ledger/log.sqlite (pre-upgrade)
  const dbPath = join(work, 'pages/ledger/log.sqlite');
  const imports = { 'app/ledger': sqlReducer };
  const topics = { ledger: { module: 'app/ledger' } };
  const storeA = await NativeBytesStore.open(dbPath);
  const preUpgradeOwner = await host.open({ account: 'acct:owner', imports, topics, store: storeA as unknown as Parameters<typeof host.open>[0] extends { store?: infer S } ? S : never });
  await (await preUpgradeOwner.app.write('ledger', 'init', { action: 'init' })).finalized();
  await (await preUpgradeOwner.app.write('ledger', 'put', { action: 'put', id: 'row-1', body: 'pre-upgrade data' })).finalized();

  // A second peer stays open across the upgrade (mixed-client skew!)
  const longLivedPeer = await host.open({ account: 'acct:owner', imports, topics });
  await host.syncAll();
  assert.deepEqual(await longLivedPeer.app.query('ledger', null), [{ id: 'row-1', body: 'pre-upgrade data' }]);

  // Close the workspace device cleanly before upgrading the workspace
  await preUpgradeOwner.app.close();
  await storeA.close();

  // 3. Upgrade stops safely when local-edit.mjs differs from kit-files.json
  await assert.rejects(
    upgradeWorkspace(work, { kit: newKit, noInstall: true }),
    (err: Error & { code?: string }) => /kit-owned file\(s\) differ.*local-edit\.mjs/u.test(String(err?.message)),
    'upgrade must refuse to silently overwrite locally modified kit files',
  );
  // Nothing mutated yet
  assert.equal(await readFile(join(work, 'shared/helpers/kit-auto.mjs'), 'utf8'), v1Files['shared/helpers/kit-auto.mjs']);

  // 4. Upgrade with keepLocal: true updates unmodified kit files, preserves user files & local edits
  const upgraded = await upgradeWorkspace(work, { kit: newKit, keepLocal: true, noInstall: true });
  assert.ok('upgraded' in upgraded);
  assert.equal(upgraded.upgraded, true);
  assert.equal(await readFile(join(work, 'shared/helpers/kit-auto.mjs'), 'utf8'), v2Files['shared/helpers/kit-auto.mjs'], 'unmodified kit file updated to v2');
  assert.equal(await readFile(join(work, 'shared/helpers/local-edit.mjs'), 'utf8'), 'export const custom = "user-hand-tuned";\n', 'locally modified kit file preserved');
  assert.equal(await readFile(join(work, 'shared/custom-helper.mjs'), 'utf8'), 'export const mine = 42;\n', 'user module preserved');
  const verified = await verifyWorkspaceComposition(work);
  assert.equal(verified.compositionId, compV2.id);

  // 5. Reopen the SAME retained log.sqlite device store after upgrade and verify mixed-client convergence
  const storeB = await NativeBytesStore.open(dbPath);
  t.after(() => storeB.close());
  const postUpgradeOwner = await host.open({ account: 'acct:owner', imports, topics, store: storeB as unknown as Parameters<typeof host.open>[0] extends { store?: infer S } ? S : never });
  assert.deepEqual(await postUpgradeOwner.app.query('ledger', null), [{ id: 'row-1', body: 'pre-upgrade data' }], 'pre-upgrade SQLite-CAS rows survived upgrade intact');

  // Pre-upgrade still-open peer and freshly reopened post-upgrade device both write and converge
  await (await longLivedPeer.app.write('ledger', 'put', { action: 'put', id: 'row-2', body: 'from older live tab' })).finalized();
  await (await postUpgradeOwner.app.write('ledger', 'put', { action: 'put', id: 'row-3', body: 'from upgraded device' })).finalized();
  await host.syncAll();

  const expected = [
    { id: 'row-1', body: 'pre-upgrade data' },
    { id: 'row-2', body: 'from older live tab' },
    { id: 'row-3', body: 'from upgraded device' },
  ];
  assert.deepEqual(await postUpgradeOwner.app.query('ledger', null), expected);
  assert.deepEqual(await longLivedPeer.app.query('ledger', null), expected);
});
