import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { importWasmOsModule, resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.ts';
import { buildPortablePage } from '../../tools/cli/lib/sandbox-build.ts';
import { diffSqlSchemas, diffPageBranches } from '../../docs/tutorial/shared/helpers/branch-diff.ts';
import { ensurePersonalBranch, personalBranchName } from '../../docs/tutorial/shared/helpers/branch-view.ts';
import {
  discardProposalBranch,
  listProposalBranches,
  promoteProposalBranch,
  proposalBranchId,
} from '../../docs/tutorial/shared/helpers/customize-panel.ts';
import { resolveEncryptedBranch } from '../../contract/private-publication.ts';
import { createSourceRepo } from '../../contract/source.ts';
import type { PrivateReleasesState } from '../../contract/private-publication.ts';
import { runSourceCheck } from '../../contract/sandbox-tools.ts';
import { fake } from './helpers/fake.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const encoder = new TextEncoder();
const decoder = new TextDecoder();

test('unit helpers: diffSqlSchemas, personalBranchName and proposalBranchId', () => {
  const diff = diffSqlSchemas(
    {
      tables: [
        { name: 'notes', sql: 'CREATE TABLE notes(id TEXT)', columns: [{ name: 'id', type: 'TEXT', notnull: true }] },
        { name: 'legacy', sql: 'CREATE TABLE legacy(x INT)', columns: [{ name: 'x', type: 'INT' }] },
      ],
    },
    {
      tables: [
        { name: 'notes', sql: 'CREATE TABLE notes(id TEXT, tag TEXT)', columns: [{ name: 'id', type: 'TEXT', notnull: true }, { name: 'tag', type: 'TEXT' }] },
        { name: 'kanban', sql: 'CREATE TABLE kanban(id TEXT)', columns: [{ name: 'id', type: 'TEXT' }] },
      ],
    },
  );
  assert.equal(diff.hasChanges, true);
  assert.deepEqual(diff.addedTables.map(t => t.name), ['kanban']);
  assert.deepEqual(diff.removedTables.map(t => t.name), ['legacy']);
  assert.deepEqual(diff.changedTables.map(t => t.name), ['notes']);
  assert.deepEqual(diff.changedTables[0].addedColumns, ['tag:TEXT']);

  assert.equal(personalBranchName('acc_Alice-42'), 'u-alice-42');
  assert.equal(personalBranchName('a'.repeat(64)), 'u-aaaaaaaaaa');
  assert.match(proposalBranchId('Add a Kanban Board Tab!'), /^proposal-add-a-kanban-board-tab-[a-z0-9]+$/u);

  // resolveEncryptedBranch precedence: #~fragment > account > pk > invite > link > subgroup > defaultBranch
  const mkRec = (name: string, ts = 100) => ({ current: { entry: `${name}.mjs`, files: [{ path: `${name}.mjs` }], timestampMs: ts }, revision: 1 });
  const pubs = {
    default: {
      defaultBranch: 'custom-def',
      branches: {
        main: mkRec('main', 100),
        'custom-def': mkRec('custom-def', 101),
        byAccount: mkRec('byAccount', 102),
        byPk: mkRec('byPk', 103),
        byInvite: mkRec('byInvite', 104),
        byLink: mkRec('byLink', 105),
      },
      routes: {
        'account:acc_1': 'byAccount',
        [`pk:${'a'.repeat(64)}`]: 'byPk',
        [`invite:${'b'.repeat(64)}`]: 'byInvite',
        'link:lnk_1': 'byLink',
      },
    },
  };
  const publicationsByGroup = pubs as unknown as Readonly<Record<string, PrivateReleasesState>>;
  assert.equal(resolveEncryptedBranch({ publicationsByGroup })?.branch, 'custom-def');
  assert.equal(resolveEncryptedBranch({ publicationsByGroup, selfLinkId: 'lnk_1' })?.branch, 'byLink');
  assert.equal(resolveEncryptedBranch({ publicationsByGroup, selfLinkId: 'lnk_1', selfInviteId: 'b'.repeat(64) })?.branch, 'byInvite');
  assert.equal(resolveEncryptedBranch({ publicationsByGroup, selfInviteIds: ['c'.repeat(64), 'b'.repeat(64)] })?.branch, 'byInvite');
  assert.equal(resolveEncryptedBranch({ publicationsByGroup, selfInviteId: 'b'.repeat(64), selfPublicKey: 'a'.repeat(64) })?.branch, 'byPk');
  assert.equal(resolveEncryptedBranch({ publicationsByGroup, selfPublicKey: 'a'.repeat(64), selfAccountId: 'acc_1' })?.branch, 'byAccount');
  assert.equal(resolveEncryptedBranch({ publicationsByGroup, selfAccountId: 'acc_1', fragmentBranch: 'main' })?.branch, 'main');
  // A group's people get its newest release, or the branch it was given as its default
  const board = { branches: { main: mkRec('main', 200), preview: mkRec('preview', 201) } };
  const withGroup = (state: object) => ({ ...pubs, board: state }) as unknown as typeof publicationsByGroup;
  assert.equal(resolveEncryptedBranch({ publicationsByGroup: withGroup(board) })?.branch, 'preview');
  assert.equal(resolveEncryptedBranch({ publicationsByGroup: withGroup({ ...board, defaultBranch: 'main' }) })?.branch, 'main');
});

test('a target is routed in one private group at most, and clearing it finds that group', async () => {
  const record = { current: { files: [] }, revision: 1 };
  const groups: Record<string, { branches: object; routes: Record<string, string> }> = {
    default: { branches: { main: record }, routes: { 'account:ada': 'main' } }, board: { branches: { draft: record }, routes: {} },
  };
  const repo = createSourceRepo({ content: {}, query: async () => null, extensions: { call: async (name: string, [asked]: [{ target: string; branch: string | null; group: string }]) => {
    if (name === 'source.meta') return { log: true, privateLog: true };
    if (name === 'branches.list') return { branches: [] };
    if (name === 'privatePub.list') return { publicationsByGroup: groups };
    assert.equal(name, 'privatePub.route');
    if (asked.branch === null) delete groups[asked.group]!.routes[asked.target];
    else groups[asked.group]!.routes[asked.target] = asked.branch;
    return asked;
  } } } as unknown as Parameters<typeof createSourceRepo>[0]);
  await repo.route('account:ada', 'draft');
  assert.deepEqual([groups.default!.routes, groups.board!.routes], [{}, { 'account:ada': 'draft' }]);
  await repo.route('account:ada', null);
  assert.deepEqual([groups.default!.routes, groups.board!.routes], [{}, {}]);
});

test('wasm-page-build byte-budget + CAS-ref staging compiles >160 KiB files with zero ATOMIC_FACT_ROLLED_BACK', { timeout: 60_000 }, async () => {
  const bigModule = `export const BIG = ${JSON.stringify('x'.repeat(140_000))};\nexport function len() { return BIG.length; }\n`;
  const bigAsset = encoder.encode('A'.repeat(180_000));
  const manifest = {
    format: 'tendriller-page/v1',
    name: 'large-oxc-demo',
    title: 'Large Oxc Demo',
    entry: 'page.mjs',
    html: 'index.html',
    copy: ['data.bin'],
  };
  const commitFiles = new Map([
    ['tendril.json', encoder.encode(JSON.stringify(manifest))],
    ['index.html', encoder.encode('<!doctype html><html><head><title>{{title}}</title></head><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>')],
    ['big.mjs', encoder.encode(bigModule)],
    ['page.mjs', encoder.encode("import { len } from './big.mjs';\nexport const n = len();\n")],
    ['domain.mjs', encoder.encode('export const definition = { id: "large-oxc-demo", version: "1", commands: {}, queries: {} };\n')],
    ['data.bin', bigAsset],
  ]);
  const appId = 'a'.repeat(64);
  const built = await buildPortablePage({
    workspaceRoot: ROOT,
    // A plan and a context with what the bundler reads
    plan: fake<Parameters<typeof buildPortablePage>[0]['plan']>({
      mode: 'bundle',
      pageDir: ROOT,
      source: { kind: 'declarative', directory: ROOT, manifest, output: join(ROOT, '.tmp-unused') },
      params: { configuration: { applicationId: appId, page_url: 'https://large.example/' }, html: { params: { title: 'Large' }, pageName: 'Large' } },
    }),
    context: fake<Parameters<typeof buildPortablePage>[0]['context']>({ page: { id: 'p1', name: 'Large', applicationId: appId, pageUrl: 'https://large.example/' }, signer: { publicKey: 'b'.repeat(3904) }, service: 'https://s.example' }),
    commitFiles,
    writeOutput: false,
  });
  assert.equal(built.engine, 'tendril-build.wasm');
  assert.ok(built.built.has('big.mjs'));
  assert.ok((built.built.get('big.mjs')?.byteLength ?? 0) > 130_000);
});

test('end-to-end stretch goals on encrypted page: buildAttestation verification, source_check CI gate, proposals to promote and discard, branch diff, and personal branch', { timeout: 180_000 }, async () => {
  const shellWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('chronolog-shell.wasm')));
  const builderWasmBytes = new Uint8Array(await readFile(resolveWasmArtifact('tendril-build.wasm')));
  const [
    { createLog, createLogIdentity, generateEpochKey, groupEpoch, LogApplicationSession, LogService },
    { MemoryBytesStore, seedStandardModules },
    { createOs },
    { buildPageOnSandbox, installSandboxBuilder, installTendrillerSdkPackage, publishSandboxBuild, verifyReleaseBuild },
    { openPrivateRelease, privateReleaseExtensions, readPrivateReleases },
    { createSourceRepo, readSourceTreeText },
    { putSourceObjects },
  ] = await Promise.all([
    import('@chronolog/peer-session'),
    import('@chronolog/peer-session/kernel'),
    importWasmOsModule('os.mjs'),
    import('../../session/sandbox-build.ts'),
    import('../../contract/private-publication.ts'),
    import('../../contract/source.ts'),
    import('../../session/log-source.ts'),
  ]);

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const groupId = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  const epochKey = generateEpochKey();
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: 'owner-stretch',
    settings: { '/': { readers: { group: groupId } } },
    initialGroups: [groupEpoch(groupId, epochKey)],
  });
  /** The private release extensions, once installed. */
  let releases: Record<string, (...args: unknown[]) => unknown> = {};
  const routes = new Map<unknown, unknown>();
  const app = Object.assign(await LogApplicationSession.open({
    genesis,
    identity: owner,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  }), { extensions: {
    async call(name: string, args: readonly unknown[] = []): Promise<unknown> {
      if (name === 'source.meta') return { log: true, privateLog: true, bound: true, topic: 'source', defaultBranch: 'main' };
      if (name === 'source.tree') return readSourceTreeText(app, String(args[1]));
      if (name === 'source.put') return putSourceObjects(app, ...(args as [Parameters<typeof putSourceObjects>[1], Parameters<typeof putSourceObjects>[2]]));
      if (name === 'branches.route') { routes.set(args[0], args[1]); return { ok: true }; }
      if (Object.hasOwn(releases, name)) return releases[name](...args);
      throw new Error(`Unexpected extension call: ${name}`);
    },
  } });

  try {
    app.session.setGroupKey(groupId, epochKey);
    await app.sync();
    const std = await seedStandardModules(app.cas);
    const runConfig = { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 };
    await app.session.bindTopic({ topic: 'source', module: std['chronolog/source'], exportName: 'sourceRepo', imports: std, config: runConfig });
    await app.session.bindTopic({ topic: 'vfs', module: std['chronolog/vfs'], imports: std, config: runConfig });
    await createOs(app, { name: 'dev', drive: 'vfs', writes: ['source', 'db', 'procs'], shellWasmBytes });
    await installSandboxBuilder(app, { topic: 'os/dev', wasmBytes: builderWasmBytes });
    await installTendrillerSdkPackage(app, { topic: 'os/dev', baseUrl: '/_tendril/sdk' });

    releases = privateReleaseExtensions(app).methods as unknown as Record<string, (...args: unknown[]) => unknown>;
    const source = app as unknown as Parameters<typeof createSourceRepo>[0];

    const repo = createSourceRepo(source);
    const seed = {
      'tendril.json': encoder.encode(JSON.stringify({ format: 'tendriller-page/v1', name: 'stretch-demo', entry: 'page.tsx', html: 'index.html' })),
      'index.html': encoder.encode('<!doctype html><html><head><title>Stretch</title></head><body><div id="app"></div><script type="module" src="./page.mjs"></script></body></html>'),
      'page.tsx': encoder.encode("export const version: string = 'hello-v1';\nexport function mount() { return version; }\n"),
      'domain.mjs': encoder.encode('export const definition = { id: "stretch-demo" };\nexport function reduce(s) { return { ok: true, state: s ?? {} }; }\n'),
    };
    const seedCommit = await repo.commit({
      ref: 'refs/heads/main',
      message: 'Seed v1',
      operationId: 'seed-stretch-1',
      files: seed,
    });

    // 1. Verifiable in-log build + encrypted release with buildAttestation
    const built = await buildPageOnSandbox(app, { topic: 'os/dev', pageDir: '/src', outDir: '/mnt/dist', preview: true, minify: true, lint: true });
    assert.equal(built.ok, true);
    const pub = await publishSandboxBuild({
      request: async () => ({ ok: true }),
      session: app,
      built,
      branch: 'main',
      configuration: { applicationId: 'app-stretch-1' },
    });
    assert.equal(pub.encrypted, true);
    assert.equal(pub.buildAttestation?.format, 'tendriller-build-attestation/v1');
    assert.equal(pub.buildAttestation?.sourceCommit, seedCommit.commitSha);

    const verified = await verifyReleaseBuild(app, { branch: 'main' });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    assert.equal(verified.verified, true);
    assert.ok('filesChecked' in verified);
    assert.ok(verified.filesChecked >= 2);
    assert.deepEqual(verified.mismatches, []);

    // 2. In-log CI / pre-merge gate (`tendril source check`)
    const { next: beforeCheck } = await app.history({ tail: true, limit: 1 });
    const checkOk = await runSourceCheck(app, {
      ref: 'refs/heads/main',
      cmd: 'echo check-passed',
    });
    assert.equal(checkOk.format, 'tendriller-source-check/v1');
    assert.equal(checkOk.ok, true, JSON.stringify(checkOk));
    assert.equal(checkOk.commitSha, seedCommit.commitSha);
    assert.equal(checkOk.tests?.stdout?.trim(), 'check-passed');
    assert.deepEqual((await app.history({ cursor: beforeCheck })).commands, [], 'source_check must commit zero facts');

    const checkFail = await runSourceCheck(app, {
      ref: 'refs/heads/main',
      cmd: 'exit 7',
      build: false,
      lint: false,
    });
    assert.equal(checkFail.ok, false);
    assert.equal(checkFail.tests?.exitCode, 7);

    // A domain module in TypeScript is loaded as the build compiled it, and one that imports the kit is not loaded alone
    const loaded: [string, boolean][] = [];
    const dryRunReducer = async (path: string, code: string) => { loaded.push([path, code.includes(': number')]); };
    const { 'domain.mjs': _, ...rest } = seed, withDomain = (text: string) => ({ ...rest, 'domain.ts': encoder.encode(text) });
    const typed = await runSourceCheck(app, { sourceFiles: withDomain('export const limit: number = 3;\n') }, { dryRunReducer });
    assert.deepEqual([typed.reducerDryRun, loaded], [{ ok: true, path: 'domain.ts' }, [['domain.ts', false]]], JSON.stringify(typed));
    const kitted = await runSourceCheck(app, { sourceFiles: withDomain("import { defineDomain } from '@tendriller/kit';\nexport default defineDomain;\n") }, { dryRunReducer });
    assert.deepEqual([kitted.reducerDryRun, loaded.length], [undefined, 1]);

    // 3. A proposal: a branch of the source, published beside main (-> list -> diff -> promote -> discard)
    const propose = async (branch: string, text: string) => {
      const files = { ...seed, 'page.tsx': encoder.encode(`export const version: string = '${text}';\nexport function mount() { return version; }\n`) };
      const { commitSha } = await repo.commit({ ref: `refs/heads/${branch}`, message: 'Propose', files });
      const proposal = await buildPageOnSandbox(app, { topic: 'os/dev', sourceFiles: files, pageDir: '/mnt/src', outDir: '/mnt/dist', preview: true, minify: true, lint: true });
      assert.equal(proposal.ok, true, JSON.stringify(proposal));
      return publishSandboxBuild({ request: async () => ({ ok: true }), session: app, built: proposal, branch, configuration: { applicationId: 'app-stretch-1' }, sourceCommit: commitSha });
    };
    const proposed = await propose('proposal-kanban', 'kanban-v2');
    assert.equal(proposed.encrypted, true);
    assert.equal(proposed.buildAttestation?.format, 'tendriller-build-attestation/v1');

    const proposals = await listProposalBranches({ session: app });
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].branch, 'proposal-kanban');

    // 4. Branch diffing across `/src` (`main` vs `proposal-kanban`)
    const diff = await diffPageBranches(source, { base: 'main', head: 'proposal-kanban', createSourceRepo });
    assert.equal(diff.source.available, true);
    assert.ok(diff.source.changes.some(c => c.path === 'page.tsx' && c.status === 'modified'));

    // Promote `proposal-kanban` to `main` and verify decrypted `main` now serves `kanban-v2`
    const promoted = await promoteProposalBranch(app, { branch: 'proposal-kanban', targetBranch: 'main' });
    assert.equal(promoted.promoted, true);
    const mainOpened = await openPrivateRelease(app, readPrivateReleases(app).default.branches.main.current);
    const mainPageFile = mainOpened.files.find(f => f.path === 'page.mjs');
    assert.ok(mainPageFile);
    const mainPageCode = decoder.decode(mainPageFile.bytes);
    assert.ok(mainPageCode.includes('kanban-v2'));
    assert.equal((await listProposalBranches({ session: app })).length, 0);

    // Discard path check
    await propose('proposal-discard', 'temp-v3');
    await discardProposalBranch(app, { branch: 'proposal-discard' });
    assert.equal((await listProposalBranches({ session: app })).length, 0);

    // 5. Personal per-user UI branch (`ensurePersonalBranch`) + idempotency (encrypted route, zero public leak)
    // Without an account the branch is named after the session's own key, in hex
    assert.match((await ensurePersonalBranch(app, { baseBranch: 'main' })).branch, /^u-[0-9a-f]{10}$/u);
    const personal1 = await ensurePersonalBranch(app, { accountId: 'acc_alice', baseBranch: 'main' });
    assert.equal(personal1.branch, 'u-alice');
    assert.equal(personal1.created, true);
    assert.equal(personal1.routed, true);
    assert.equal(routes.size, 0, 'private personal route must never leak to public branches.route');
    assert.equal(readPrivateReleases(app).default.routes?.['account:acc_alice'], 'u-alice');
    assert.ok(readPrivateReleases(app).default.branches['u-alice']?.current);
    const resolvedForAlice = resolveEncryptedBranch({
      publicationsByGroup: readPrivateReleases(app),
      selfAccountId: 'acc_alice',
    });
    assert.equal(resolvedForAlice?.branch, 'u-alice');

    const personal2 = await ensurePersonalBranch(app, { accountId: 'acc_alice', baseBranch: 'main' });
    assert.equal(personal2.branch, 'u-alice');
    assert.equal(personal2.created, false);
  } finally {
    await app.close();
  }
});
