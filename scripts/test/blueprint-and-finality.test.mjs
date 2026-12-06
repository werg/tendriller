import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore, computeCasHash } from '@chronolog/peer-session/kernel';
import { signSettlementStatement } from '@chronolog/peer-session/settlement';
import { createSessionEffects, effectPayloadDigest, effectReleaseProgram } from '@chronolog/peer-session/effects';
import { certifiedEffect } from '../../collaboration/test/effects-fixture.mjs';
import { createPageGenesis, installPrivateReducers } from '../../session/admission.mjs';
import {
  BLUEPRINT_FORMAT,
  createBlueprintOwnerExtensions,
  createGenesisFromBlueprint,
  exportPageBlueprint,
  preparePageBlueprint,
  validatePageBlueprint,
} from '../../session/blueprint.mjs';
import { runSessionCommand } from '../../tools/cli/lib/session.mjs';

test('PageBlueprint exports reducers + SQL DDL/RLS with ZERO private rows/keys and instantiates a fresh isolated log', async () => {
  const devA = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devB = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const wrapA = devA.wrapKey;
  const wrapB = devB.wrapKey;

  const customMod = `export default { reduce(s, tx) { return { ok: true, state: { last: tx.payload?.v ?? null } }; }, query(s) { return s ?? { last: null }; } };`;
  const created = await createPageGenesis({
    identity: devA.identity,
    wrapKey: wrapA.publicKey,
    privateLog: true,
    admission: null,
    imports: { '@app/custom': customMod },
    topics: {
      sql: { module: 'chronolog/sql' },
      custom: { module: '@app/custom' },
    },
  });

  const srcSession = await createApplicationSession({
    device: devA,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]),
  });

  const scratch = mkdtempSync(join(tmpdir(), 'tendril-bp-'));
  let remixedSession;
  try {
    // Populate schema + RLS + SECRET PRIVATE DATA on source log
    await srcSession.submit({
      operationId: 'mig-1',
      updates: [{
        topic: 'sql',
        input: { command: 'migrate', arguments: { statements: ['CREATE TABLE secrets (id TEXT PRIMARY KEY, body TEXT NOT NULL, owner TEXT NOT NULL)'], policies: { secrets: { insert: 'NEW.owner = actor()', update: 'OLD.owner = actor()' } } } },
      }],
    });
    await srcSession.submit({
      operationId: 'sec-1',
      updates: [{
        topic: 'sql',
        input: { command: 'exec', arguments: { statements: [{ sql: 'INSERT INTO secrets(id, body, owner) VALUES (?, ?, actor())', params: ['s1', 'TOP_SECRET_PASSWORD_999'] }] } },
      }],
    });
    await srcSession.submit({
      operationId: 'cust-1',
      updates: [{ topic: 'custom', input: { v: 'PRIVATE_CUSTOM_VALUE' } }],
    });

    // Export blueprint — must contain ZERO private data!
    const bp = await exportPageBlueprint(srcSession, { title: 'Vault Template' });
    assert.equal(bp.format, BLUEPRINT_FORMAT);
    const serialized = JSON.stringify(bp);
    assert.ok(!serialized.includes('TOP_SECRET_PASSWORD_999'), 'Blueprint must never leak SQL rows');
    assert.ok(!serialized.includes('PRIVATE_CUSTOM_VALUE'), 'Blueprint must never leak custom topic state');
    assert.equal(bp.schemas.length, 1);
    assert.ok(bp.schemas[0].statements.some(s => /CREATE TABLE secrets/i.test(s)));
    assert.equal(bp.schemas[0].policies.secrets.insert, 'NEW.owner = actor()');
    assert.ok(bp.reducers.casModules.length > 1, 'Blueprint retains reached standard programs and the pinned interpreter');
    assert.deepEqual(bp.interpretation, created.genesis.interpretation);
    assert.deepEqual(bp.reducers.runtime, created.genesis.initialTopics.$reducers.runtime);

    // Tampered CAS module hash must fail validation
    const tampered = structuredClone(bp);
    tampered.reducers.casModules[0].bytesBase64 = Buffer.from('export default {}').toString('base64');
    assert.throws(() => validatePageBlueprint(tampered), err => err?.code === 'BLUEPRINT_HASH_MISMATCH');

    // Instantiate brand-new isolated log on Device B from blueprint
    const forked = await createGenesisFromBlueprint({
      blueprint: bp,
      identity: devB.identity,
      wrapKey: wrapB.publicKey,
      admission: null,
    });
    assert.notEqual(forked.logId, created.logId);
    assert.ok(forked.epoch0Key instanceof Uint8Array);
    assert.equal(forked.initialMigrations.length, 1);

    remixedSession = await createApplicationSession({
      device: devB,
      genesis: forked.genesisBytes,
      casNodes: forked.casNodes,
      epochKeys: new Map([[0, forked.epoch0Key]]),
    });
    for (const mig of forked.initialMigrations) {
      const op = await remixedSession.submit({ operationId: `init-${mig.topic}`, updates: [mig] });
      assert.equal((await op.materialized()).outcome, 'accepted');
    }
    const rows = (await remixedSession.query('sql:sql', { sql: 'SELECT * FROM secrets' })).value.rows;
    assert.equal(rows.length, 0);
    const ins = await remixedSession.submit({
      operationId: 'new-row',
      updates: [{ topic: 'sql', input: { command: 'exec', arguments: { statements: [{ sql: 'INSERT INTO secrets(id, body, owner) VALUES (?, ?, actor())', params: ['r1', 'Fresh data'] }] } } }],
    });
    assert.equal((await ins.materialized()).outcome, 'accepted');

    // Test CLI `admission schedule` transitioning open -> signed-frontier
    const sched = await runSessionCommand(
      { session: remixedSession },
      'admission',
      ['schedule'],
      {
        kind: 'signed-frontier',
        signer: devB.identity.publicKey,
        'effective-after': String(Date.now() + 10_000),
        operation: 'fin-sched-1',
        wait: 'materialized',
      },
    );
    assert.equal(sched.materialized?.outcome, 'accepted');
    const finTopic = remixedSession.topic('$admission');
    assert.equal(finTopic.schedule[finTopic.schedule.length - 1].policy.kind, 'signed-frontier');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    if (remixedSession) await remixedSession.close();
    await srcSession.close();
    await devA.close();
    await devB.close();
  }
});


const ORDER_IMPORTS = {
  '@app/interpreter': `import { arrange, suffix } from '@app/order-entry';
    export const customOrder = { derive(input, ctx) {
      return { commands: arrange(input.facts, ctx.config.direction), context: { label: ctx.config.label + suffix } };
    } };`,
  '@app/order-entry': `export { arrange, suffix } from '@app/order-leaf';`,
  '@app/order-leaf': `export const suffix = ':pinned';
    export function arrange(facts, direction) {
      return facts.slice().sort((a,b) => direction * (Number(a.authorTimestampMs) - Number(b.authorTimestampMs)) || (a.id < b.id ? -1 : 1)).map(f => f.id);
    }`,
  '@app/values': `export default {
    reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload.arguments.value] }; },
    query(state, request, ctx) { return { values: state ?? [], label: ctx.views.label }; }
  };`,
  '@app/unreachable': `export const unused = 'must not enter blueprint';`,
};
const ORDER_BINDING = { module: '@app/interpreter', export: 'customOrder', config: { direction: -1, label: 'custom' } };

test('public blueprint preserves interpreter export, config, transitive reexports, and actual execution on a fresh page', async () => {
  const sourceDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const targetDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  let source, target;
  try {
    const original = await createPageGenesis({ identity: sourceDevice.identity, wrapKey: sourceDevice.wrapKey.publicKey,
      privateLog: false, admission: null, interpretation: ORDER_BINDING, imports: ORDER_IMPORTS,
      topics: { values: { module: '@app/values' } } });
    assert.equal(original.genesis.privateLog, false);
    assert.equal(original.genesis.interpretation.export, 'customOrder');
    assert.deepEqual(original.genesis.interpretation.config, ORDER_BINDING.config);
    source = await createApplicationSession({ device: sourceDevice, genesis: original.genesisBytes, casNodes: original.casNodes });
    const exercise = async session => {
      for (const [value, authorTimestampMs] of [[1, 10n], [2, 20n]]) {
        const operation = await session.submit({ operationId: `value-${value}`, authorTimestampMs,
          updates: [{ topic: 'values', input: { command: 'append', arguments: { value } } }] });
        assert.equal((await operation.materialized()).outcome, 'accepted');
      }
      assert.deepEqual((await session.query('values', {})).value, { values: [2, 1], label: 'custom:pinned' });
    };
    await exercise(source);
    const blueprint = await exportPageBlueprint(source, { title: 'Pinned order' });
    assert.deepEqual(blueprint.interpretation, original.genesis.interpretation);
    for (const alias of ['@app/order-entry', '@app/order-leaf', '@app/values']) {
      assert.equal(blueprint.reducers.imports[alias], original.genesis.initialTopics.$reducers.imports[alias]);
    }
    assert.equal(Object.hasOwn(blueprint.reducers.imports, '@app/unreachable'), false);
    assert.equal(JSON.stringify(blueprint).includes('must not enter blueprint'), false);
    const omitted = structuredClone(blueprint);
    const dependency = blueprint.reducers.imports['@app/order-leaf'].slice('cas:sha256-'.length);
    omitted.reducers.casModules = omitted.reducers.casModules.filter(node => node.hash !== dependency);
    assert.throws(() => validatePageBlueprint(omitted), { code: 'BLUEPRINT_DEPENDENCY_MISSING' });
    assert.doesNotThrow(() => preparePageBlueprint(blueprint, { privateLog: true }));
    const privateCopy = await createGenesisFromBlueprint({ blueprint, identity: targetDevice.identity,
      wrapKey: targetDevice.wrapKey.publicKey, admission: null, privateLog: true });
    assert.equal(privateCopy.genesis.privateLog, true);
    assert.deepEqual(privateCopy.genesis.interpretation, original.genesis.interpretation);
    const copied = await createGenesisFromBlueprint({ blueprint, identity: targetDevice.identity,
      wrapKey: targetDevice.wrapKey.publicKey, admission: null });
    assert.notEqual(copied.logId, original.logId);
    assert.equal(copied.genesis.privateLog, false);
    assert.deepEqual(copied.genesis.interpretation, original.genesis.interpretation);
    assert.deepEqual(copied.genesis.limits, original.genesis.limits);
    target = await createApplicationSession({ device: targetDevice, genesis: copied.genesisBytes, casNodes: copied.casNodes });
    assert.deepEqual((await target.query('values', {})).value, { values: [], label: 'custom:pinned' });
    await exercise(target);
  } finally {
    await target?.close(); await source?.close(); await targetDevice.close(); await sourceDevice.close();
  }
});

test('private custom interpretation keeps its application scope private and round-trips exact executable source', async () => {
  const author = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const recipient = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const hostDevice = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  let source, target, blind;
  try {
    const original = await createPageGenesis({ identity: author.identity, wrapKey: author.wrapKey.publicKey,
      privateReducers: true, admission: null, imports: ORDER_IMPORTS, interpretation: ORDER_BINDING,
      topics: { values: { module: '@app/values' } } });
    assert.equal(original.genesis.privateLog, true);
    source = await createApplicationSession({ device: author, genesis: original.genesisBytes,
      casNodes: original.casNodes, epochKeys: new Map([[0, original.epoch0Key]]) });
    await installPrivateReducers(source, original.privateReducerSeed);
    const exercise = async session => {
      for (const [value, authorTimestampMs] of [[1, 10n], [2, 20n]]) {
        const operation = await session.submit({ operationId: `value-${value}`, authorTimestampMs,
          updates: [{ topic: 'values', input: { command: 'append', arguments: { value } } }] });
        assert.equal((await operation.materialized()).outcome, 'accepted');
      }
      assert.deepEqual((await session.query('values', {})).value, { values: [2, 1], label: 'custom:pinned' });
    };
    await exercise(source);
    blind = await createApplicationSession({ device: hostDevice, genesis: original.genesisBytes,
      casNodes: original.casNodes.filter(node => node.partition === 'public'), blindHostMode: true });
    await blind.mergeFacts(await source.exportFacts({ includePrivateCas: false }));
    assert.equal(blind.topic('values'), null);
    await assert.rejects(exportPageBlueprint(source), { code: 'BLUEPRINT_PRIVATE_PROGRAMS' });
    const blueprint = await exportPageBlueprint(source, { includePrivatePrograms: true });
    assert.deepEqual(blueprint.interpretation, original.genesis.interpretation);
    assert.equal(blueprint.meta.privateLog, true);
    const copied = await createGenesisFromBlueprint({ blueprint, identity: recipient.identity,
      wrapKey: recipient.wrapKey.publicKey, admission: null });
    assert.equal(copied.genesis.privateLog, true);
    assert.deepEqual(copied.genesis.interpretation, original.genesis.interpretation);
    target = await createApplicationSession({ device: recipient, genesis: copied.genesisBytes,
      casNodes: copied.casNodes, epochKeys: new Map([[0, copied.epoch0Key]]) });
    await installPrivateReducers(target, copied.privateReducerSeed);
    await exercise(target);
  } finally { await blind?.close(); await target?.close(); await source?.close(); await hostDevice.close(); await recipient.close(); await author.close(); }
});


test('private program export requires an explicit source-sharing choice and preserves encrypted placement on import', async () => {
  const author = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const recipient = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  let originalSession, copiedSession;
  try {
    const original = await createPageGenesis({ identity: author.identity, wrapKey: author.wrapKey.publicKey,
      privateLog: true, privateReducers: true, admission: null,
      imports: { 'app/private': `// INTENTIONALLY_SHARED_SOURCE\nexport default {
        reduce(state, tx) { return { ok: true, state: { text: tx.payload.arguments.text } }; },
        query(state, request, ctx) { return { text: state?.text ?? '', label: ctx.config.label }; }
      };` },
      topics: { secret: { module: 'app/private', config: { label: 'INTENTIONALLY_SHARED_CONFIGURATION' } } },
    });
    originalSession = await createApplicationSession({ device: author, genesis: original.genesisBytes,
      casNodes: original.casNodes, epochKeys: new Map([[0, original.epoch0Key]]) });
    await installPrivateReducers(originalSession, original.privateReducerSeed);
    const written = await originalSession.submit({ operationId: 'private-data',
      updates: [{ topic: 'secret', input: { command: 'set', arguments: { text: 'DO_NOT_EXPORT_THIS_ROW' } } }] });
    assert.equal((await written.materialized()).outcome, 'accepted');
    await assert.rejects(exportPageBlueprint(originalSession), { code: 'BLUEPRINT_PRIVATE_PROGRAMS' });
    const extensions = createBlueprintOwnerExtensions(originalSession);
    await assert.rejects(exportPageBlueprint({ extensions }), { code: 'BLUEPRINT_PRIVATE_PROGRAMS' });
    const blueprint = await exportPageBlueprint({ extensions }, { includePrivatePrograms: true });
    assert.deepEqual(blueprint.reducers.privateTopics, ['secret']);
    assert.deepEqual(blueprint.reducers.privateImports, ['app/private']);
    assert.equal(blueprint.reducers.topics.secret.config.label, 'INTENTIONALLY_SHARED_CONFIGURATION');
    const decoded = validatePageBlueprint(blueprint);
    const ref = blueprint.reducers.imports['app/private'].slice('cas:sha256-'.length);
    assert.ok(new TextDecoder().decode(decoded.moduleBytesByHash.get(ref)).includes('INTENTIONALLY_SHARED_SOURCE'));
    assert.equal(blueprint.reducers.casModules.find(node => node.hash === ref).partition, 'private');
    assert.equal(JSON.stringify(blueprint).includes('DO_NOT_EXPORT_THIS_ROW'), false);
    assert.equal(JSON.stringify(blueprint).includes(Buffer.from(original.epoch0Key).toString('hex')), false);
    assert.throws(() => preparePageBlueprint(blueprint, { privateLog: false }), { code: 'BLUEPRINT_PRIVATE_PLACEMENT' });
    const copied = await createGenesisFromBlueprint({ blueprint, identity: recipient.identity, wrapKey: recipient.wrapKey.publicKey, admission: null });
    assert.equal(copied.genesis.privateLog, true);
    assert.equal(copied.genesis.initialTopics.$reducers.topics.secret, undefined);
    assert.equal(copied.genesis.initialTopics.$reducers.imports['app/private'], undefined);
    assert.equal(copied.casNodes.some(node => node.hash === ref && node.partition === 'public'), false);
    copiedSession = await createApplicationSession({ device: recipient, genesis: copied.genesisBytes,
      casNodes: copied.casNodes, epochKeys: new Map([[0, copied.epoch0Key]]) });
    await installPrivateReducers(copiedSession, copied.privateReducerSeed);
    assert.deepEqual((await copiedSession.query('secret', {})).value, { text: '', label: 'INTENTIONALLY_SHARED_CONFIGURATION' });
    const fresh = await copiedSession.submit({ operationId: 'fresh-private-data',
      updates: [{ topic: 'secret', input: { command: 'set', arguments: { text: 'fresh' } } }] });
    assert.equal((await fresh.materialized()).outcome, 'accepted');
    assert.equal((await copiedSession.query('secret', {})).value.text, 'fresh');
  } finally { await copiedSession?.close(); await originalSession?.close(); await recipient.close(); await author.close(); }
});


test('authority-enabled pages require an explicit governance composition instead of exporting an incomplete template', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  let session;
  try {
    const created = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
      privateLog: true, admission: null,
      authorityPolicy: { format: 'chronolog-authority/v1', controllers: [device.identity.publicKey], threshold: 1 },
    });
    session = await createApplicationSession({ device, genesis: created.genesisBytes,
      casNodes: created.casNodes, epochKeys: new Map([[0, created.epoch0Key]]) });
    for (const includePrivatePrograms of [false, true]) {
      await assert.rejects(exportPageBlueprint(session, { includePrivatePrograms }), {
        code: 'BLUEPRINT_AUTHORITY_COMPOSITION', message: /participant fork.*new governance/u,
      });
    }
  } finally { await session?.close(); await device.close(); }
});


test('a blueprint recreates the current source settlement policy on a fresh owner without inheriting evidence', async () => {
  const devices=await Promise.all([0,1].map(()=>openApplicationDevice({store:new MemoryBytesStore(),create:true})));
  let source,target;
  try {
    const created=await createPageGenesis({identity:devices[0].identity,wrapKey:devices[0].wrapKey.publicKey,privateLog:false,executionEnvironment:'on-log',admission:null,
      consensus:{partition:'log',members:[devices[0].identity.publicKey],threshold:1},
      imports:{'app/value':'export default {reduce(state,tx){return {ok:true,state:tx.payload.value}},query(state){return state}}'},
      topics:{value:{module:'app/value'}}});
    source=await createApplicationSession({device:devices[0],genesis:created.genesisBytes,casNodes:created.casNodes});
    await (await source.submit({authorTimestampMs:10n,updates:[{topic:'value',input:{value:7}}]})).materialized();
    const prepared=await source.admission.prepareSettlement({throughMs:10});assert.equal(prepared.kind,'prepared');
    const signature=await signSettlementStatement(prepared.statement,devices[0].identity.privateKey);
    const evidence={kind:'settlement',payload:prepared.statement,data:{commit:{signatures:[signature]},readiness:null}};
    await source.admission.submitEvidence([evidence]);
    const bp=await exportPageBlueprint(source,{includeSchema:false,includePublication:false});
    assert.deepEqual(bp.consensus,source.admission.consensus().contract);
    assert.equal(bp.executionEnvironment,'on-log');
    assert.ok(!JSON.stringify(bp).includes(signature.signature),'a policy blueprint never copies old settlement signatures');
    const fresh=await createGenesisFromBlueprint({blueprint:bp,identity:devices[1].identity,wrapKey:devices[1].wrapKey.publicKey,admission:null});
    assert.notEqual(fresh.logId,created.logId);
    target=await createApplicationSession({device:devices[1],genesis:fresh.genesisBytes,casNodes:fresh.casNodes});
    assert.equal(target.admission.consensus().contract.epoch,0);
    assert.deepEqual(target.admission.consensus().contract.config,bp.consensus.config);
    assert.equal(target.admission.consensus().frontier,null);
    await target.admission.submitEvidence([evidence]);
    assert.equal(target.admission.consensus().frontier,null,'an old-owner certificate cannot settle the new page');
    assert.equal((await target.query('value',null)).value,null);
    const changed=preparePageBlueprint(bp,{consensus:{partition:'log',members:[devices[1].identity.publicKey],threshold:1}});
    assert.deepEqual(changed.options.consensus.members,[devices[1].identity.publicKey]);
  } finally {await source?.close();await target?.close();await Promise.all(devices.map(device=>device.close()));}
});

test('custom public consensus code retains its exact transitive closure beside private programs and requires an explicit new-owner policy', async () => {
  const device=await openApplicationDevice({store:new MemoryBytesStore(),create:true});let source;
  try {
    const verifier="export { default } from '@verify/check';";
    const check="import {verifyMLDSA65,canonicalJson} from 'chronolog:crypto'; export default {query(config,input){ const s=input.proof?.signatures?.[0];return {valid:!!s&&s.signer===config.key&&verifyMLDSA65(s.signer,canonicalJson(['chronolog/input-settlement-signature/v1',input.phase,input.statement]),s.signature)};}};";
    const policyBytes=new TextEncoder().encode('DECLARED_PUBLIC_POLICY_RESOURCE'),policyHash=computeCasHash(policyBytes);
    const contract={format:'chronolog-consensus-contract/v1',epoch:0,partition:'log',verifier:{module:'cas:sha256-'+computeCasHash(new TextEncoder().encode(verifier)),export:'default'},config:{key:device.identity.publicKey,externalPolicy:'retained-origin',resource:'cas:sha256-'+policyHash}};
    const created=await createPageGenesis({identity:device.identity,wrapKey:device.wrapKey.publicKey,privateLog:true,privateReducers:true,admission:null,
      consensus:contract,bundle:{imports:{},casNodes:[{hash:policyHash,bytes:policyBytes,partition:'public'}]},imports:{'@verify/root':verifier,'@verify/check':check,'@private/app':'export default {reduce(s){return {ok:true,state:s}},query(s){return s}}'},
      topics:{privateValue:{module:'@private/app'}}});
    assert.ok(created.genesis.initialTopics.$reducers.imports['@verify/check']);
    assert.equal(created.genesis.initialTopics.$reducers.imports['@private/app'],undefined);
    source=await createApplicationSession({device,genesis:created.genesisBytes,casNodes:created.casNodes,epochKeys:new Map([[0,created.epoch0Key]])});
    await installPrivateReducers(source,created.privateReducerSeed);
    const bp=await exportPageBlueprint(source,{includePrivatePrograms:true,includeSchema:false,includePublication:false});
    assert.deepEqual(bp.consensus,contract);
    assert.equal(new TextDecoder().decode(validatePageBlueprint(bp).moduleBytesByHash.get(policyHash)),'DECLARED_PUBLIC_POLICY_RESOURCE');
    assert.ok(bp.reducers.imports['@verify/check']);
    assert.throws(()=>preparePageBlueprint(bp),error=>error.code==='BLUEPRINT_CONSENSUS_POLICY_REQUIRED');
    const explicit=preparePageBlueprint(bp,{consensus:{partition:'log',members:[device.identity.publicKey],threshold:1}});
    assert.equal(explicit.options.consensus.threshold,1);
    const missing=structuredClone(bp);missing.reducers.casModules=missing.reducers.casModules.filter(node=>node.hash!==contract.verifier.module.slice(11));
    assert.throws(()=>validatePageBlueprint(missing),error=>error.code==='BLUEPRINT_DEPENDENCY_MISSING');
    const missingPolicy=structuredClone(bp);missingPolicy.reducers.casModules=missingPolicy.reducers.casModules.filter(node=>node.hash!==policyHash);
    assert.throws(()=>validatePageBlueprint(missingPolicy),{code:'BLUEPRINT_DEPENDENCY_MISSING'});
  } finally {await source?.close();await device.close();}
});


test('a blueprint preserves sealed release code and empty initialization while starting a fresh effect history',async t=>{
  const original=await certifiedEffect(t),device=await openApplicationDevice({store:new MemoryBytesStore(),create:true});let target;
  t.after(async()=>{await target?.close();await device.close();});
  const bp=await exportPageBlueprint(original.session,{includeSchema:false,includePublication:false});
  assert.deepEqual(bp.seals,{reducers:['effects'],paths:[{topic:'$reducers',path:'runtime',mode:'frozen'}]});
  assert.equal(bp.executionEnvironment,'on-log');
  const fresh=await createGenesisFromBlueprint({blueprint:bp,identity:device.identity,wrapKey:device.wrapKey.publicKey,admission:null,
    consensus:{partition:'log',members:[device.identity.publicKey],threshold:1}});
  assert.equal(fresh.genesis.initialTopics.$seals.reducers.effects,true);
  assert.equal(fresh.genesis.initialTopics.$seals.paths.$reducers.runtime,'frozen');
  assert.equal(fresh.genesis.executionEnvironment,'on-log');
  target=await createApplicationSession({device,genesis:fresh.genesisBytes,casNodes:fresh.casNodes});
  assert.equal((await target.query('effects:release',{effectId:original.release.record.effectId})).value,null);
  await (await target.command('payment:pay',{amount:23},{authorTimestampMs:10n})).materialized();
  const intention=target.readEvents({topics:['payment']}).events.at(-1),effects=createSessionEffects(target);
  assert.equal((await (await effects.request({effectId:intention.id,payloadDigest:effectPayloadDigest(intention.payload),destination:'provider'},{authorTimestampMs:20n})).materialized()).outcome,'accepted');
  const prepared=await target.admission.prepareSettlement({throughMs:20});assert.equal(prepared.kind,'prepared');
  const signature=await signSettlementStatement(prepared.statement,device.identity.privateKey);
  await target.admission.submitEvidence([{kind:'settlement',payload:prepared.statement,data:{commit:{signatures:[signature]},readiness:null}}]);
  const released=await effects.release(intention.id);assert.equal(released.kind,'released');assert.deepEqual(released.release.record.payload,{amount:23});
  const altered=structuredClone(bp);altered.seals.paths.push({topic:'payment',path:'amount',mode:'frozen'});
  assert.throws(()=>validatePageBlueprint(altered),{code:'BLUEPRINT_INVALID'});
});

test('a state-dependent public seal cannot silently disappear from an empty blueprint',async()=>{
  const device=await openApplicationDevice({store:new MemoryBytesStore(),create:true});let session;
  try{
    const created=await createPageGenesis({identity:device.identity,wrapKey:device.wrapKey.publicKey,privateLog:false,admission:null,
      imports:{'app/value':'export default {reduce(state){return {ok:true,state}},query(state){return state}}'},
      topics:{value:{module:'app/value',initialState:{limit:7}}},seals:{reducers:['value'],paths:[{topic:'value',path:'limit',mode:'frozen'}]}});
    session=await createApplicationSession({device,genesis:created.genesisBytes,casNodes:created.casNodes});
    await assert.rejects(exportPageBlueprint(session,{includeSchema:false,includePublication:false}),{code:'BLUEPRINT_POLICIES_UNSUPPORTED'});
  }finally{await session?.close();await device.close();}
});

test('createPageGenesis with privateLog and privateReducers keeps sealed effectReleaseProgram public and operational', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  let session;
  try {
    const paymentSource = [
      "import { defineReducer } from 'chronolog/reducer';",
      'export default defineReducer({initialState:null,',
      "commands:{pay:{input:{type:'object',properties:{amount:{type:'integer'}},required:['amount']},",
      "run(state,args,tx,ctx){return{state:{id:ctx.effectId('payment'),topic:'payment',payload:args},",
      "events:[{slot:'payment',topic:'payment',payload:args}]};}}},",
      "queries:{intention:{input:{type:'object',properties:{effectId:{type:'string'}},required:['effectId']},run(state,input){return state?.id===input.effectId?state:null;}}}});",
    ].join('\n');
    const fx = effectReleaseProgram({
      format: 'chronolog-effect-program/v1',
      source: { topic: 'payment', query: 'intention' },
      capability: 'administrator',
      destinations: ['provider'],
    });
    const created = await createPageGenesis({
      identity: device.identity,
      wrapKey: device.wrapKey.publicKey,
      privateLog: true,
      privateReducers: true,
      executionEnvironment: 'on-log',
      admission: null,
      consensus: { partition: 'log', members: [device.identity.publicKey], threshold: 1 },
      imports: { 'app/payment': paymentSource, ...fx.imports },
      topics: { payment: { module: 'app/payment' }, ...fx.topics },
      seals: fx.seals,
    });
    assert.ok(created.genesis.initialTopics.$reducers.topics.effects, 'effectReleaseProgram topic stays in public genesis');
    assert.equal(created.genesis.initialTopics.$reducers.topics.payment, undefined, 'app topic stays private');
    assert.equal(created.genesis.initialTopics.$seals.reducers.effects, true, 'effectReleaseProgram seal stays public');
    assert.equal(created.genesis.initialTopics.$seals.paths.$reducers.runtime, 'frozen');
    session = await createApplicationSession({
      device,
      genesis: created.genesisBytes,
      casNodes: created.casNodes,
      epochKeys: new Map([[0, created.epoch0Key]]),
    });
    await installPrivateReducers(session, created.privateReducerSeed);
    const base = BigInt(Date.now()) + 1000n;
    const payOp = await session.command('payment:pay', { amount: 42 }, { authorTimestampMs: base });
    assert.equal((await payOp.materialized()).outcome, 'accepted');
    const intention = session.readEvents({ topics: ['payment'] }).events.at(-1);
    const effects = createSessionEffects(session);
    const reqOp = await effects.request(
      { effectId: intention.id, payloadDigest: effectPayloadDigest(intention.payload), destination: 'provider' },
      { authorTimestampMs: base + 10n },
    );
    assert.equal((await reqOp.materialized()).outcome, 'accepted');
    const prepared = await session.admission.prepareSettlement({ throughMs: Number(base + 10n) });
    assert.equal(prepared.kind, 'prepared');
    const signature = await signSettlementStatement(prepared.statement, device.identity.privateKey);
    await session.admission.submitEvidence([{
      kind: 'settlement',
      payload: prepared.statement,
      data: { commit: { signatures: [signature] }, readiness: null },
    }]);
    const released = await effects.release(intention.id);
    assert.equal(released.kind, 'released');
    assert.deepEqual(released.release.record.payload, { amount: 42 });
    // Verify effect release operations on a private log are strictly encrypted (never in publicOps).
    const exported = await session.exportFacts({ includePrivateCas: false });
    assert.equal(exported.publicOps.length, 0, 'non-$* effects ops must remain encrypted on private logs');
    assert.ok(exported.encryptedEnvelopes.length >= 2, 'app and effects ops are encrypted envelopes');

    // Verify a spoofed topic with export: 'effects' & closedImports: true (wrong module hash) NEVER leaks into public $reducers!
    const spoofSrc = 'export const effects = { reduce(s) { return { ok: true, state: s }; }, query(s) { return s; } };';
    const spoofHash = computeCasHash(new TextEncoder().encode(spoofSrc));
    const spoofCreated = await createPageGenesis({
      identity: device.identity,
      wrapKey: device.wrapKey.publicKey,
      privateLog: true,
      privateReducers: true,
      admission: null,
      bundle: { imports: {}, casNodes: [{ hash: spoofHash, bytes: new TextEncoder().encode(spoofSrc), partition: 'private' }] },
      topics: { secretEffects: { module: 'cas:sha256-' + spoofHash, export: 'effects', closedImports: true } },
    });
    assert.equal(spoofCreated.genesis.initialTopics.$reducers.topics.secretEffects, undefined, 'spoofed export:"effects" topic must NOT leak into public $reducers');
    assert.ok(spoofCreated.privateReducerSeed?.topics?.secretEffects, 'spoofed topic stays in privateReducerSeed');
  } finally {
    await session?.close();
    await device.close();
  }
});
