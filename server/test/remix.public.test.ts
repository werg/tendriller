import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { create, inDO, req } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
import { allocateFork, createPageFromBlueprint } from '../src/owner-pages';
import { versionTreeRoot } from '../src/release-tree';
import { preparePublication } from '../../session/publication.mjs';
import { createPageGenesis } from '../../session/admission.mjs';
import { exportPageBlueprint, type PageBlueprint } from '../../session/blueprint.mjs';
import { createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteWasmModule from '@chronolog/peer-session/sqlite-cas.wasm';

describe('One-click Remix / Fork isolation', () => {
  it('copies ONLY immutable public publication files with rewritten configuration.json and zero private state, and enforces owner/public boundaries', async () => {
    const h = await create();
    const ownerAccount = await inDO(h.id, t => t.db.get<string>('owner_account', ''));
    expect(ownerAccount).toBeTruthy();

    // Publish v1 files + store sensitive private DO data that must NEVER be copied on remix
    const htmlBytes = new TextEncoder().encode('<!doctype html><h1>Hello Remix</h1>');
    const cfgBytes = new TextEncoder().encode(JSON.stringify({ applicationId: h.application.id, page_url: h.page_url }));
    const htmlHash = await sha256Hex(htmlBytes);
    const cfgHash = await sha256Hex(cfgBytes);

    await inDO(h.id, async t => {
      await storeContent(t, htmlBytes.slice().buffer, 'text/html');
      await storeContent(t, cfgBytes.slice().buffer, 'application/json');
      await createVersion(t, new Map([
        ['index.html', { path: 'index.html', hash: htmlHash, type: 'text/html', size: htmlBytes.byteLength }],
        ['configuration.json', { path: 'configuration.json', hash: cfgHash, type: 'application/json', size: cfgBytes.byteLength }],
      ]), null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
      t.db.run('INSERT OR REPLACE INTO mcp_store(k, v) VALUES (?, ?)', 'envelope/secret', new Uint8Array([1, 2, 3]).buffer);
      await t.createLink('guest', 'Secret guest', null);
    });

    // Non-owner CANNOT remix a private page
    await expect(
      allocateFork(env, h.id, { accountId: 'acct_stranger_123', lifetime: 'ad_hoc' }),
    ).rejects.toMatchObject({ status: 403 });

    // Owner remixes cleanly via helper (same path as POST /dashboard/t/:id/fork)
    const remixed = await allocateFork(env, h.id, { accountId: ownerAccount, lifetime: 'ad_hoc', name: 'My Fork' });
    expect(remixed.id).not.toBe(h.id);
    expect(remixed.application.id).not.toBe(h.application.id);
    expect(remixed.version).toBe(1);
    expect(remixed.name).toBe('My Fork');

    // Verify zero private state leaked into the remixed DO
    const leakCheck = await inDO(remixed.id, t => ({
      mcpRows: t.db.all('SELECT k FROM mcp_store').length,
      links: t.db.all('SELECT id FROM links').length,
      grants: t.db.all('SELECT agent_id FROM agent_grants').length,
      logRows: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM log_store')!.n,
      cfgFile: t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'configuration.json'),
    }));
    expect(leakCheck.mcpRows).toBe(0);
    expect(leakCheck.links).toBe(1); // Only its own l_main
    expect(leakCheck.grants).toBe(0); // Zero agent grants copied
    expect(leakCheck.logRows).toBe(0); // No page log copied
    expect(leakCheck.cfgFile?.hash).toBeTruthy();

    // Verify configuration.json was rewritten to target the NEW applicationId & page_url
    const cfgObj = await env.FILES.get(`t/${remixed.id}/files/${leakCheck.cfgFile!.hash}`);
    expect(cfgObj).toBeTruthy();
    const copiedConfig = new Uint8Array(await cfgObj!.arrayBuffer());
    const parsedCfg = JSON.parse(new TextDecoder().decode(copiedConfig)) as { applicationId: string; page_url: string };
    expect(parsedCfg.applicationId).toBe(remixed.application.id);
    expect(parsedCfg.page_url).toBe(remixed.page_url);
    const prepared = await preparePublication([
      { path: 'index.html', bytes: htmlBytes },
      { path: 'configuration.json', bytes: copiedConfig },
    ]);
    expect(await inDO(remixed.id, t => versionTreeRoot(t, remixed.version))).toBe(prepared.treeRoot);

    // Enabling open_readers allows another signed-in user to remix the public page cleanly
    await inDO(h.id, t => { t.db.set('open_readers', true); });
    await env.ACCOUNTS.prepare('INSERT OR IGNORE INTO accounts (id, email, created_at) VALUES (?, ?, ?)').bind('acct_stranger_123', 'stranger@example.com', Date.now()).run();
    const publicRemix = await allocateFork(env, h.id, { accountId: 'acct_stranger_123', lifetime: 'ad_hoc' });
    expect(publicRemix.id).not.toBe(h.id);
    expect(publicRemix.version).toBe(1);

    // Launching from a portable PageBlueprint clones UI from sourcePageId with embedded blueprint & zero private data
    const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const created = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
      admission: null, privateLog: true, topics: { db: { module: 'chronolog/sql' } } });
    const session = await createApplicationSession({ device, genesis: created.genesisBytes,
      casNodes: created.casNodes, epochKeys: new Map([[0, created.epoch0Key!]]),
      wasmModule: quickJsWasm, sqliteWasmModule });
    let blueprint: PageBlueprint;
    try {
      const migration = await session.submit({ updates: [{ topic: 'db', input: {
        command: 'migrate', arguments: { statements: ['CREATE TABLE items (id TEXT PRIMARY KEY)'] },
      } }] });
      expect((await migration.materialized()).outcome).toBe('accepted');
      // The public exporter retains only the exact program closure and canonical
      // CAS node bytes. Unused standard modules are not a portable template.
      blueprint = await exportPageBlueprint(session, { title: 'Portable SQL Tracker',
        includePublication: false, wasmModule: quickJsWasm });
    } finally { await session.close(); await device.close(); }
    const fromBp = await createPageFromBlueprint(env, ownerAccount, { sourcePageId: h.id, blueprint, visibility: 'private' });
    expect(fromBp.name).toBe('Portable SQL Tracker');
    expect(fromBp.version).toBe(1);
    const bpCfgHash = await inDO(fromBp.id, t => t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'configuration.json'));
    const bpCfg = JSON.parse(await (await env.FILES.get(`t/${fromBp.id}/files/${bpCfgHash!.hash}`))!.text());
    expect(bpCfg.applicationId).toBe(fromBp.application.id);
    expect(bpCfg.blueprint).toEqual(blueprint);
    expect(bpCfg.blueprint?.schemas?.length).toBe(1);

    await expect(createPageFromBlueprint(env, ownerAccount, {
      blueprint: { ...blueprint, interpretation: { ...blueprint.interpretation, export: 'authorityChronological' } },
      visibility: 'private',
    })).rejects.toMatchObject({ status: 400, code: 'invalid_blueprint' });

    // Invalid blueprint rejects cleanly with 400
    await expect(
      createPageFromBlueprint(env, ownerAccount, { blueprint: { format: 'wrong' } }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_blueprint' });
  });

  it('only shows the fork confirmation title to an account allowed to copy the source', async () => {
    const title = 'Private source title';
    const source = await create({ name: title });
    const accountId = await inDO(source.id, t => t.db.get<string>('owner_account', ''));
    const stranger = `acct_${crypto.randomUUID()}`;
    await env.ACCOUNTS.prepare('INSERT INTO accounts (id, email, created_at) VALUES (?, ?, ?)')
      .bind(stranger, `${stranger}@example.com`, Date.now()).run();
    const signIn = async (account: string) => {
      const token = `test-${crypto.randomUUID()}`;
      await env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .bind(await sha256Hex(token), account, Date.now(), Date.now() + 60_000).run();
      return { headers: { Cookie: `__Host-tendriller=${token}` } };
    };
    await inDO(source.id, async t => {
      const bytes = new TextEncoder().encode('<!doctype html><h1>Source</h1>');
      const stored = await storeContent(t, bytes.slice().buffer, 'text/html');
      await createVersion(t, new Map([['index.html', { path: 'index.html', ...stored, type: 'text/html' }]]),
        null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
    });
    const path = `/fork?from=${source.id}`;
    const owner = await req(path, await signIn(accountId));
    expect(owner.status).toBe(200);
    expect(await owner.text()).toContain(title);
    const credentials = await signIn(stranger);
    const denied = await req(path, credentials);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain(title);
    await inDO(source.id, t => t.db.set('open_readers', true));
    const publicForm = await req(path, credentials);
    expect(publicForm.status).toBe(200);
    expect(await publicForm.text()).toContain(title);
  });

  it('refuses blind server-only remix of a two-layer encrypted shell page without a browser handoff', async () => {
    const h = await create();
    const ownerAccount = await inDO(h.id, t => t.db.get<string>('owner_account', ''));
    const htmlBytes = new TextEncoder().encode('<!doctype html><script type="module" src="./shell.mjs"></script>');
    const shellBytes = new TextEncoder().encode('export const shell = true;\n');
    const htmlHash = await sha256Hex(htmlBytes);
    const shellHash = await sha256Hex(shellBytes);
    await inDO(h.id, async t => {
      await storeContent(t, htmlBytes.slice().buffer, 'text/html');
      await storeContent(t, shellBytes.slice().buffer, 'text/javascript');
      await createVersion(t, new Map([
        ['index.html', { path: 'index.html', hash: htmlHash, type: 'text/html', size: htmlBytes.byteLength }],
        ['shell.mjs', { path: 'shell.mjs', hash: shellHash, type: 'text/javascript', size: shellBytes.byteLength }],
      ]), null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
    });

    await expect(
      allocateFork(env, h.id, { accountId: ownerAccount, lifetime: 'ad_hoc' }),
    ).rejects.toMatchObject({ status: 409, code: 'encrypted_remix_requires_page' });

    // A client-driven fork with a handoff is still permitted.
    const withHandoff = await allocateFork(env, h.id, { accountId: ownerAccount, lifetime: 'ad_hoc', handoff: { requestId: 'req-1' } });
    expect(withHandoff.id).not.toBe(h.id);
  });
});
