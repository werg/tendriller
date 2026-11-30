import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createApplicationSession, openApplicationDevice, privatePublicationsTopic, privateReducersTopic } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageGenesis, installPrivateReducers } from '../../session/admission.mjs';
import { buildTwoLayerPrivatePage, generatePrivateShellHtml } from '../../tools/cli/lib/page-derivation.mjs';
import { openEncryptedRelease, prepareEncryptedRelease } from '../../contract/private-publication.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const APP_REDUCER = `
export default {
  reduce(state, tx) {
    const items = Array.isArray(state?.items) ? [...state.items] : [];
    if (tx.payload?.action === 'add') {
      items.push(tx.payload.text);
      return { ok: true, state: { items } };
    }
    return { ok: false, code: 'bad' };
  },
  query(state) { return Array.isArray(state?.items) ? state.items : []; },
};
`;

describe('Tendriller private reducers + two-layer encrypted publications', () => {
  it('keeps app reducers off public genesis and publishes encrypted UI + confidential branch views', async () => {
    const admin = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const hostKey = 'f'.repeat(64);
    const created = await createPageGenesis({
      identity: admin.identity,
      wrapKey: admin.wrapKey.publicKey,
      hostKey,
      privateLog: true,
      privateReducers: true,
      imports: { 'app/journal': APP_REDUCER },
      topics: { journal: { module: 'app/journal' } },
      seals: { reducers: ['journal'] },
    });

    // Public genesis contains ZERO app topics, ZERO app imports, and ZERO app seals!
    const pubReducers = created.genesis.initialTopics.$reducers;
    assert.deepEqual(Object.keys(pubReducers.topics).filter(t => !t.startsWith('$')), []);
    assert.deepEqual(Object.keys(pubReducers.imports).filter(s => !s.startsWith('chronolog/')), []);
    assert.deepEqual(Object.keys(created.genesis.initialTopics.$seals.reducers), []);
    assert.ok(created.privateReducerSeed);

    const session = await createApplicationSession({
      device: admin,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key]]),
    });
    try {
      const res = await installPrivateReducers(session, created.privateReducerSeed);
      assert.equal(res.installed, true);
      assert.deepEqual(res.changedTopics, ['journal']);
      assert.ok(session.topic(privateReducersTopic('default')));

      const addOp = await session.submit({
        awaitMaterialized: true,
        updates: [{ topic: 'journal', input: { action: 'add', text: 'encrypted entry' } }],
      });
      assert.equal((await addOp.materialized()).outcome, 'accepted');
      assert.deepEqual((await session.query('journal')).value, ['encrypted entry']);

      // Simulate opaque host blob store and publish an encrypted two-layer release.
      const r2Blobs = new Map();
      const epoch = session.currentEpoch('default');
      const epochKey = session.epochKey(epoch, 'default');
      const prepared = await prepareEncryptedRelease({
        files: [
          { path: 'app.mjs', bytes: new TextEncoder().encode('export function mount(root){ root.textContent = "Private App"; }'), type: 'text/javascript; charset=utf-8' },
          { path: 'app.css', bytes: new TextEncoder().encode('body{background:#111}'), type: 'text/css; charset=utf-8' },
        ],
        entry: 'app.mjs',
        css: ['app.css'],
        params: { title: 'My Private Journal' },
        logId: session.logId,
        group: 'default',
        epoch,
        epochKey,
      });
      for (const u of prepared.uploads) r2Blobs.set(u.cipherHash, u.bytes);
      const pubOp = await session.submit({
        awaitMaterialized: true,
        updates: [{ topic: privatePublicationsTopic('default'), input: { action: 'publish', branch: 'main', release: prepared.release } }],
      });
      assert.equal((await pubOp.materialized()).outcome, 'accepted');
      assert.equal(r2Blobs.size, 1);
      // Host R2 blob never contains plaintext title or code.
      const rawCipher = new TextDecoder().decode(r2Blobs.get(prepared.release.bundle.cipherHash));
      assert.equal(rawCipher.includes('Private App'), false);
      assert.equal(rawCipher.includes('My Private Journal'), false);

      // Reader decrypts from `chronolog.publications.default` + opaque R2 blob cleanly.
      const pubState = (await session.query(privatePublicationsTopic('default'), { branch: 'main' })).value;
      const opened = await openEncryptedRelease({
        release: pubState.current.release,
        fetchBlob: async hash => r2Blobs.get(hash) ?? null,
        logId: session.logId,
        epochKey: session.epochKey(pubState.current.release.bundle.epoch, 'default'),
      });
      assert.equal(opened.params.title, 'My Private Journal');
      assert.ok(new TextDecoder().decode(opened.files.get('app.mjs').bytes).includes('Private App'));

      // Generic shell HTML leaks zero bespoke content when publicBranding is false.
      const genericShell = generatePrivateShellHtml({ publicBranding: false, importMap: { '@tendriller/kit': './kit.mjs' }, preloads: ['shell.mjs', 'kit.mjs'] });
      assert.ok(genericShell.includes('<title>Tendril</title>'));
      assert.ok(genericShell.includes('"@tendriller/kit":"./kit.mjs"'));
      assert.equal(genericShell.includes('My Private Journal'), false);

      // Opt-in publicBranding sets title and icon explicitly.
      const brandedShell = generatePrivateShellHtml({ publicBranding: { title: 'Family Board', icon: './icon.svg', themeColor: '#123456' } });
      assert.ok(brandedShell.includes('<title>Family Board</title>'));
      assert.ok(brandedShell.includes('href="./icon.svg"'));
      assert.ok(brandedShell.includes('content="#123456"'));
    } finally {
      await session.close();
    }
  });

  it('builds a real notes template into a zero-leak generic public shell + encrypted app bundle', async () => {
    const notesDir = join(REPO_ROOT, 'docs/tutorial/templates/notes');
    const sharedDir = join(REPO_ROOT, 'docs/tutorial/shared');
    const built = await buildTwoLayerPrivatePage({
      workspaceRoot: join(REPO_ROOT, 'tools'),
      pageDir: notesDir,
      rootDir: notesDir,
      entry: 'page.mjs',
      sharedDir,
      pageName: 'Top Secret Clinic Notes',
      configuration: {
        applicationId: 'a'.repeat(64),
        page_url: 'https://demo.example.test/',
        serviceOrigin: 'https://service.example.test',
        pageId: 'page_123',
        params: { title: 'Top Secret Clinic Notes', subtitle: 'Confidential Intake' },
      },
      params: { title: 'Top Secret Clinic Notes', subtitle: 'Confidential Intake' },
      publication: { mode: 'encrypted', publicBranding: false, publicDependencies: true },
    });

    // Public files include generic shell, generic worker, preloaded shared runtime modules, boot hints, minimal config.
    for (const required of ['index.html', 'shell.mjs', 'worker.mjs', 'kit.mjs', 'chronolog-browser.mjs', 'browser-owner.mjs', 'configuration.json', 'tendriller-boot.json']) {
      assert.ok(built.publicFiles.has(required), `missing public file ${required}`);
    }

    // ZERO leakage in ANY public file: no app title, no private params, no SQLite notes schema, no reducer source!
    const decoder = new TextDecoder();
    for (const [path, bytes] of built.publicFiles) {
      if (path.endsWith('.wasm')) continue;
      const text = decoder.decode(bytes);
      assert.equal(text.includes('Top Secret Clinic Notes'), false, `public file ${path} leaked private title`);
      assert.equal(text.includes('Shared notes'), false, `public file ${path} leaked bespoke app heading`);
      assert.equal(text.includes('Confidential Intake'), false, `public file ${path} leaked private params`);
      assert.equal(text.includes('CREATE TABLE IF NOT EXISTS notes'), false, `public file ${path} leaked app SQL schema`);
      assert.equal(text.includes('NOTES_REDUCER_SOURCE'), false, `public file ${path} leaked reducer identifier`);
      assert.equal(text.includes('putNote'), false, `public file ${path} leaked app command name`);
    }

    // Public configuration.json has privateApp: true and zero `params`.
    const pubConfig = JSON.parse(decoder.decode(built.publicFiles.get('configuration.json')));
    assert.equal(pubConfig.privateApp, true);
    assert.equal(pubConfig.params, undefined);

    // Public index.html carries importmap for preloaded shared modules.
    const pubHtml = decoder.decode(built.publicFiles.get('index.html'));
    assert.ok(pubHtml.includes('"@tendriller/kit":"./kit.mjs"'));
    assert.ok(pubHtml.includes('"@chronolog/peer-session/browser":"./chronolog-browser.mjs"'));
    assert.ok(pubHtml.includes('"@tendriller/core/browser-owner":"./browser-owner.mjs"'));

    // Encrypted files carry app.html (with interpolated private params) and compact app.mjs (externalizing shared deps).
    const encMap = new Map(built.encryptedFiles.map(f => [f.path, f]));
    assert.ok(encMap.has('app.html'), 'missing encrypted app.html');
    assert.ok(encMap.has('app.mjs'), 'missing encrypted app.mjs');
    assert.ok(decoder.decode(encMap.get('app.html').bytes).includes('<h1>Shared notes</h1>'));
    const appJs = decoder.decode(encMap.get('app.mjs').bytes);
    assert.ok(appJs.includes('registerDefinition'), 'encrypted app.mjs should auto-register domain.definition');
    assert.ok(appJs.includes('@chronolog/peer-session/browser'), 'encrypted app.mjs should externalize @chronolog/peer-session/browser');
    assert.ok(appJs.includes('@tendriller/core/browser-owner'), 'encrypted app.mjs should externalize @tendriller/core/browser-owner');
    assert.deepEqual(built.encryptedParams, { subtitle: 'Confidential Intake', title: 'Top Secret Clinic Notes' });
  });
});
