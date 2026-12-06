import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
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
    assert.throws(() => preparePageBlueprint(blueprint, { privateLog: true }), { code: 'UNSUPPORTED_INTERPRETATION_SCOPE' });
    await assert.rejects(createGenesisFromBlueprint({ blueprint, identity: targetDevice.identity,
      wrapKey: targetDevice.wrapKey.publicKey, admission: null, privateLog: true }), { code: 'UNSUPPORTED_INTERPRETATION_SCOPE' });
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

test('private page factory rejects custom interpretation without changing the requested privacy', async () => {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  try {
    for (const options of [{}, { privateLog: true }, { privateLog: true, privateReducers: true }]) {
      await assert.rejects(createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
        admission: null, imports: ORDER_IMPORTS, interpretation: ORDER_BINDING,
        topics: { values: { module: '@app/values' } }, ...options }), { code: 'UNSUPPORTED_INTERPRETATION_SCOPE' });
    }
    const canonical = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
      admission: null, privateLog: true, interpretation: { module: 'chronolog/interpretation', export: 'chronological' } });
    assert.equal(canonical.genesis.privateLog, true);
  } finally { await device.close(); }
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
      nativeAuthority: { format: 'chronolog-authority/v1', controllers: [device.identity.publicKey], threshold: 1 },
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
