// End-to-end QuickJS-NG verification of Home's custom Chronolog control & app reducers:
// - app/home-admission (Steward privilege ceiling, Steward exit requires human device admin, last human admin guard)
// - app/home-publications (admins-only main, one-shot Steward bootstrap publish, structural release guard)
// - app/home (SQLite directory URL/logId validation, creator/admin delete & origin/logId protection)
// - app/home-access (abort un-wedges pending slot, strict origin/pageId validation, Steward forbidden)
// - createPageGenesis DX with privateReducers: true + custom $admission/$publications overlays
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createApplicationSession,
  createLogGenesis,
  createSigningIdentity,
  MemoryBytesStore,
  openApplicationDevice,
} from '@chronolog/peer-session';
import { createPageGenesis } from '../../session/admission.mjs';
import { preparePublication } from '../../session/publication.mjs';
import * as homeDomain from '../../docs/tutorial/templates/home/domain.mjs';

const utf8 = s => new TextEncoder().encode(s);
const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const HEX_C = 'c'.repeat(64);

test('createPageGenesis keeps custom $admission/$publications imports in public genesis when privateReducers: true', async () => {
  const dev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const hostId = await createSigningIdentity();
  const created = await createPageGenesis({
    identity: dev.identity,
    wrapKey: dev.wrapKey.publicKey,
    hostKey: hostId.publicKey,
    accounts: ['acct_1'],
    privateLog: true,
    privateReducers: true,
    imports: homeDomain.imports,
    topics: homeDomain.topics,
    agentGrant: homeDomain.agentGrant,
  });
  const pubTopics = created.genesis.initialTopics.$reducers.topics;
  const pubImports = created.genesis.initialTopics.$reducers.imports;
  assert.equal(pubTopics.$admission.module, 'app/home-admission');
  assert.equal(pubTopics.$publications.module, 'app/home-publications');
  assert.ok(pubImports['app/home-admission'], 'custom $admission import kept in public genesis');
  assert.ok(pubImports['app/home-publications'], 'custom $publications import kept in public genesis');
  assert.equal(pubImports['app/home'], undefined, 'private app reducer stays out of public genesis');
  assert.equal(created.privateReducerSeed?.topics?.home?.module, 'app/home');
  assert.equal(created.genesis.initialTopics.$admission.admission?.hostKey, hostId.publicKey, 'hostAttested policy preserved on composable $admission overlay');
  assert.equal(created.genesis.initialTopics.$admission.admission?.agentGrant?.publisher, false, 'custom agentGrant applied');
});

test('Home custom $admission, $publications, home, and homeAccess reducers enforce all safety invariants in QuickJS-NG', async () => {
  const stewardDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const adminDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const writerDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const hostId = await createSigningIdentity();

  const created = await createLogGenesis({
    creator: {
      publicKey: adminDev.identity.publicKey,
      wrapKey: adminDev.wrapKey.publicKey,
      subject: 'device',
      label: 'Owner Laptop',
      reader: true,
      writer: true,
      administrator: true,
      publisher: true,
    },
    members: [
      {
        publicKey: stewardDev.identity.publicKey,
        wrapKey: stewardDev.wrapKey.publicKey,
        subject: 'agent',
        label: 'Tendriller Cloud Steward',
        scopes: ['steward'],
        reader: true,
        writer: false,
        administrator: false,
        publisher: true,
      },
      {
        publicKey: writerDev.identity.publicKey,
        wrapKey: writerDev.wrapKey.publicKey,
        subject: 'device',
        label: 'Teammate',
        reader: true,
        writer: true,
        administrator: false,
        publisher: false,
      },
    ],
    privateLog: false,
    enableBranches: true,
    fuel: 'metered',
    admission: {
      hostKey: hostId.publicKey,
      mode: 'attested',
      accounts: ['acct_owner'],
      grant: { reader: true, writer: true, administrator: true, publisher: true },
      agentGrant: homeDomain.agentGrant,
      invites: [],
    },
    imports: homeDomain.imports,
    topics: homeDomain.topics,
  });

  const admin = await createApplicationSession({
    device: adminDev,
    applicationId: created.logId,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
  });
  const steward = await createApplicationSession({
    device: stewardDev,
    applicationId: created.logId,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
  });
  const writer = await createApplicationSession({
    device: writerDev,
    applicationId: created.logId,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
  });

  const syncAll = async () => {
    for (const from of [admin, steward, writer]) {
      const facts = await from.exportFacts();
      for (const to of [admin, steward, writer]) {
        if (to !== from) await to.mergeFacts(facts);
      }
    }
  };

  try {
    // 1. $publications: incomplete main release (missing worker.mjs) rejected
    const badPub = await preparePublication([
      { path: 'index.html', bytes: utf8('<!doctype html><title>Home</title>') },
      { path: 'configuration.json', bytes: utf8('{}') },
    ]);
    const badOp = await steward.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: badPub.files, treeRoot: badPub.treeRoot } }],
    });
    assert.equal((await badOp.materialized()).rejectionCode, 'home_release_incomplete');

    // 2. $publications: Steward's ONE-SHOT bootstrap publish (rev 0 -> 1) succeeds
    const goodPub = await preparePublication([
      { path: 'index.html', bytes: utf8('<!doctype html><title>Home</title>') },
      { path: 'configuration.json', bytes: utf8('{}') },
      { path: 'worker.mjs', bytes: utf8('export default {};') },
    ]);
    const bootOp = await steward.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: goodPub.files, treeRoot: goodPub.treeRoot } }],
    });
    assert.equal((await bootOp.materialized()).outcome, 'accepted');
    await syncAll();

    // 3. $publications: Steward's SECOND publish attempt (rev >= 1) is permanently blocked!
    const secondStewardOp = await steward.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: goodPub.files, treeRoot: goodPub.treeRoot } }],
    });
    assert.equal((await secondStewardOp.materialized()).rejectionCode, 'steward_bootstrap_publish_only');

    // 4. $publications: weakening main branch write policy away from 'admins' is blocked
    const weakenOp = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$publications', input: { action: 'configureBranch', branch: 'main', policy: { kind: 'shared', write: { mode: 'publishers' }, read: { mode: 'all' } } } }],
    });
    assert.equal((await weakenOp.materialized()).rejectionCode, 'home_main_admins_only');

    // 5. $publications: non-admin writer cannot publish to main, but human admin CAN publish rev 2!
    const writerPubOp = await writer.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: goodPub.files, treeRoot: goodPub.treeRoot } }],
    });
    assert.equal((await writerPubOp.materialized()).rejectionCode, 'admin_required');

    const adminPubOp = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$publications', input: { action: 'publish', entry: 'index.html', files: goodPub.files, treeRoot: goodPub.treeRoot } }],
    });
    const adminPubMat = await adminPubOp.materialized();
    assert.equal(adminPubMat.outcome, 'accepted', `adminPub rejected: ${adminPubMat.rejectionCode}`);
    await syncAll();

    // 6. $admission: escalating Steward to administrator/publisher/writer is blocked
    const escalateOp = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{
        topic: '$admission',
        input: {
          action: 'setMember',
          member: {
            publicKey: stewardDev.identity.publicKey,
            wrapKey: stewardDev.wrapKey.publicKey,
            subject: 'agent',
            scopes: ['steward'],
            reader: true,
            writer: false,
            administrator: true,
            publisher: false,
          },
        },
      }],
    });
    assert.equal((await escalateOp.materialized()).rejectionCode, 'steward_privilege_escalation_forbidden');

    // 7. $admission: removing or demoting the LAST human device administrator is blocked!
    const selfRemoveOp = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$admission', input: { action: 'removeMember', publicKey: adminDev.identity.publicKey } }],
    });
    assert.notEqual((await selfRemoveOp.materialized()).outcome, 'accepted');

    // 8. home directory reducer: invalid logId & URL credentials rejected; writer cannot delete or hijack admin's link
    const badLogId = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'home', input: { command: 'upsert_link', arguments: { id: 'l1', title: 'Bad', url: 'https://a.tendriller.site/', origin: 'https://a.tendriller.site', logId: 'not-hex'  } } }],
    });
    assert.equal((await badLogId.materialized()).rejectionCode, 'invalid_write');

    const credUrl = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'home', input: { command: 'upsert_link', arguments: { id: 'l1', title: 'Cred', url: 'https://user:pass@a.tendriller.site/', origin: 'https://user:pass@a.tendriller.site'  } } }],
    });
    assert.equal((await credUrl.materialized()).rejectionCode, 'invalid_write');

    const okLink = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'home', input: { command: 'upsert_link', arguments: { id: 'l1', title: 'Roadmap', url: 'https://roadmap.tendriller.site/#/plans', origin: 'https://roadmap.tendriller.site', folder: 'Work', notes: 'Review Friday', pinned: true  } } }],
    });
    assert.equal((await okLink.materialized()).outcome, 'accepted');
    const connect = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'home', input: { command: 'connect_link', arguments: { id: 'service-page-id', title: 'Default title', url: 'https://roadmap.tendriller.site/', origin: 'https://roadmap.tendriller.site', logId: HEX_A  } } }],
    });
    assert.equal((await connect.materialized()).outcome, 'accepted');
    const {links} = (await admin.query('home', { query: 'directory', arguments: {} })).value;
    assert.deepEqual(links.map(({id, title, url, folder, notes, pinned, log_id}) => [id, title, url, folder, notes, pinned, log_id]), [
      ['l1', 'Roadmap', 'https://roadmap.tendriller.site/#/plans', 'Work', 'Review Friday', 1, HEX_A],
    ]);
    await syncAll();

    // Steward cannot write to home directory
    const stewardWrite = await steward.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'home', input: { command: 'upsert_link', arguments: { id: 'l2', title: 'Steward', url: 'https://x.tendriller.site/', origin: 'https://x.tendriller.site'  } } }],
    });
    assert.equal((await stewardWrite.materialized()).outcome, 'rejected');

    // Non-admin writer cannot hijack origin of admin's link or delete it
    const hijack = await writer.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'home', input: { command: 'upsert_link', arguments: { id: 'l1', title: 'Roadmap', url: 'https://evil.example/', origin: 'https://evil.example', logId: HEX_A  } } }],
    });
    assert.equal((await hijack.materialized()).rejectionCode, 'invalid_write');

    const writerDelete = await writer.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'home', input: { command: 'remove_link', arguments: { id: 'l1'  } } }],
    });
    assert.equal((await writerDelete.materialized()).rejectionCode, 'invalid_write');

    // The pinned program carries its own interface; this session has no local definition.
    const discovered = await admin.describe();
    assert.deepEqual(discovered.commands.filter(entry=>entry.name.startsWith('homeAccess.')).map(entry=>entry.name),
      ['homeAccess.abort','homeAccess.activate','homeAccess.prepare']);
    assert.deepEqual(discovered.queries.filter(entry=>entry.name.startsWith('homeAccess.')).map(entry=>entry.name),
      ['homeAccess.entry','homeAccess.list']);
    const malformedAccess = await admin.submit({visibility:'public',updates:[{topic:'homeAccess',input:{
      command:'prepare',arguments:{logId:HEX_A,expected:null,bridgeId:HEX_B,sourceGroup:HEX_C,
        origin:'https://roadmap.tendriller.site',pageId:'note22222222',undeclared:true},
    }}]});
    assert.equal((await malformedAccess.materialized()).outcome,'rejected','VM schema validation rejects undeclared fields');

    // 9. homeAccess reducer: strict origin/pageId validation, prepare -> abort un-wedges, prepare -> activate works!
    const badOrigin = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'homeAccess', input: {command:'prepare',arguments:{logId: HEX_A, expected: null, bridgeId: HEX_B, sourceGroup: HEX_C, origin: 'https://evil.example/path', pageId: 'note00000001'}} }],
    });
    assert.equal((await badOrigin.materialized()).rejectionCode, 'invalid_home_access_transition');

    const prep1 = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'homeAccess', input: {command:'prepare',arguments:{logId: HEX_A, expected: null, bridgeId: HEX_B, sourceGroup: HEX_C, origin: 'https://roadmap.tendriller.site', pageId: 'note22222222'}} }],
    });
    assert.equal((await prep1.materialized()).outcome, 'accepted');
    const pendingRow = (await admin.query('homeAccess', {query:'entry',arguments:{ logId: HEX_A }})).value;
    assert.equal(pendingRow.pending, true);

    // Abort cleanly removes stuck pending entry!
    const abortOp = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'homeAccess', input: {command:'abort',arguments:{logId: HEX_A, expected: pendingRow.version}} }],
    });
    assert.equal((await abortOp.materialized()).outcome, 'accepted');
    assert.equal((await admin.query('homeAccess', {query:'entry',arguments:{ logId: HEX_A }})).value, null);

    // Prepare + activate succeeds cleanly
    const prep2 = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'homeAccess', input: {command:'prepare',arguments:{logId: HEX_A, expected: null, bridgeId: HEX_B, sourceGroup: HEX_C, origin: 'https://roadmap.tendriller.site', pageId: 'note22222222'}} }],
    });
    assert.equal((await prep2.materialized()).outcome, 'accepted');
    const pending2 = (await admin.query('homeAccess', {query:'entry',arguments:{ logId: HEX_A }})).value;
    const actOp = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: 'homeAccess', input: {command:'activate',arguments:{logId: HEX_A, expected: pending2.version, bridgeId: HEX_B}} }],
    });
    assert.equal((await actOp.materialized()).outcome, 'accepted');
    const activeRow = (await admin.query('homeAccess', {query:'entry',arguments:{ logId: HEX_A }})).value;
    assert.equal(activeRow.pending, false);
    assert.equal(activeRow.bridgeId, HEX_B);
    assert.equal(activeRow.sourceGroup, HEX_C);
    assert.equal(activeRow.secret, undefined);
    assert.equal(activeRow.keyring, undefined);

    // 10. Steward exit succeeds cleanly since human device admin is admitted!
    const removeSteward = await admin.submit({
      visibility: 'public',
      awaitMaterialized: true,
      updates: [{ topic: '$admission', input: { action: 'removeMember', publicKey: stewardDev.identity.publicKey } }],
    });
    assert.equal((await removeSteward.materialized()).outcome, 'accepted');
  } finally {
    await Promise.all([admin.close(), steward.close(), writer.close()]);
  }
});
