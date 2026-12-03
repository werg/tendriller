import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSessionCommand, withSession } from '../lib/session.mjs';
import { pack } from '../lib/pack.mjs';

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'session-tools-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}


const facts = id => ({ applicationId: 'app', author: 'author', opId: 'proposal', operationId: id, stored: true, pending: null, materialized: null, retained: [], finalized: false, excluded: false });
test('batch validates every envelope before storing any command', async () => {
  let calls = 0;
  await assert.rejects(runSessionCommand({ session: { command() { calls++; } } }, 'command-batch', [JSON.stringify([{ command: 'add', input: {}, operationId: 'one' }, null])]), /Every batch/);
  assert.equal(calls, 0);
});
test('default command acknowledges local storage without waiting for materialization or peers', async () => {
  const calls = [], observation = facts('stable');
  const operation = { inspect: async () => observation, materialized: () => assert.fail('not an authoring gate') };
  const session = { command: async (...args) => { calls.push(args); return operation; } };
  assert.deepEqual(await runSessionCommand({ session }, 'command', ['post', '{"text":"offline"}'], { operation: 'stable', 'author-time': '9223372036854775807' }), observation);
  assert.deepEqual(calls, [['post', { text: 'offline' }, { operationId: 'stable', authorTimestampMs: 9223372036854775807n }]]);
});
test('an explicit materialization wait preserves original stored intent on uncertainty', async () => {
  const failure = Error('wait interrupted'), observation = facts('original'), operation = { inspect: async () => observation, materialized: async () => { throw failure; } };
  const session = { command: async () => operation, operations: { get: async () => operation } };
  await assert.rejects(runSessionCommand({ session }, 'command', ['post', '{}'], { operation: 'original', wait: 'materialized' }), error => error === failure && error.operation === observation);
});
test('retry calls only the existing operation journal, never a replacement command', async () => {
  const observation = facts('original'), ids = [], session = { operations: { retry: async id => { ids.push(id); return { inspect: async () => observation }; } } };
  assert.deepEqual(await runSessionCommand({ session }, 'retry', ['original']), observation); assert.deepEqual(ids, ['original']);
});
test('batch reports independent local facts and stops at an uncertain original', async () => {
  const calls = [], operation = id => ({ inspect: async () => facts(id) });
  const session = { command: async (_name, _input, { operationId }) => { calls.push(operationId); if (operationId === 'two') throw Error('uncertain store reply'); return operation(operationId); }, operations: { get: async id => operation(id) } };
  const result = await runSessionCommand({ session }, 'command-batch', [JSON.stringify(['one', 'two', 'three'].map(operationId => ({ operationId, command: 'post', input: {} })))]);
  assert.deepEqual(calls, ['one', 'two']); assert.equal(result.complete, false); assert.equal(result.results[0].observation.stored, true); assert.equal(result.results[1].observation.operationId, 'two');
});

test('missing application setup reports the next step before issuing session work', async () => {
  let called = false;
  await assert.rejects(withSession(undefined, () => { called = true; }), /page attachment/);
  await assert.rejects(withSession(async () => ({ session: {} }), () => { called = true; }), /detach/);
  assert.equal(called, false);
  await assert.rejects(runSessionCommand({ session: {} }, 'publication', []), /independently authorized publisher\/control port/);
});

test('coherent event reads always release their captured view, including a stale cursor failure', async () => {
  let released = 0;
  const session = { readView: async () => ({ readEvents: () => { throw Error('CURSOR_STALE'); }, release: () => { released++; } }) };
  await assert.rejects(runSessionCommand({ session }, 'events', [], { cursor: 'old-snapshot' }), /CURSOR_STALE/);
  assert.equal(released, 1);
});

test('a page attachment detaches on failed actions and cancellation', async () => {
  let detached = 0;
  const open = async () => ({ session: {}, async detach() { detached++; } });
  await assert.rejects(withSession(open, async () => { throw Error('action failed'); }), /action failed/);
  assert.equal(detached, 1);
  const controller = new AbortController();
  await withSession(open, async owned => { assert.equal(owned.mode, 'attach'); controller.abort(); await Promise.resolve(); }, { signal: controller.signal });
  assert.equal(detached, 2, 'cancellation detaches exactly once');
});

test('cancelling an event watch releases its captured view before the attachment detaches, so a clean stop has no cleanup failure', async () => {
  const { watchSession } = await import('../lib/session.mjs');
  const revision = { digest: 'a'.repeat(64), view: 'local', executionManifestDigest: 'b'.repeat(64), policyDigest: 'c'.repeat(64) };
  const order = [], stop = new AbortController();
  let detached = false;
  const session = { signal: new AbortController().signal, status: { canAuthor: true },
    async *changes({ signal }) { await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); },
    async readView() { return { revision,
      async readEvents() {
        // The deadline lands while a read is in flight; the read completes and the view is released afterwards.
        queueMicrotask(() => stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' })));
        await new Promise(resolve => setTimeout(resolve, 15));
        return { events: [], cursor: 'c', hasMore: false, revision };
      },
      // Releasing a view is an owner request: it fails if the attachment was already detached beneath it.
      async release() { await new Promise(resolve => setTimeout(resolve, 25)); if (detached) throw Object.assign(Error('OWNER_UNREACHABLE'), { code: 'OWNER_UNREACHABLE' }); order.push('release'); } }; } };
  const result = await withSession(async () => ({ session, async detach() { order.push('detach'); detached = true; } }),
    owned => watchSession(owned, () => {}, { signal: stop.signal, events: true }), { signal: stop.signal });
  assert.equal(result.reason, 'timeout', 'the deadline is a normal stop for a cooperative watch');
  assert.deepEqual(order, ['release', 'detach'], 'the view is released while the attachment is still attached');
});

test('an action that ignores cancellation is detached after the bounded grace, failing its pending owner request', async () => {
  const stop = new AbortController();
  let reject, detached = 0;
  const started = withSession(async () => ({ session: { query: () => new Promise((_, no) => { reject = no; }) }, async detach() { detached++; reject(Error('APPLICATION_SESSION_CLOSED')); } }),
    owned => owned.session.query(), { signal: stop.signal, detachGraceMs: 40 });
  await new Promise(resolve => setTimeout(resolve, 5));
  stop.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' }));
  await assert.rejects(started, error => error.code === 'invocation_timeout' && error.message === 'Invocation timed out' && error.cause?.message === 'APPLICATION_SESSION_CLOSED');
  assert.equal(detached, 1, 'detached exactly once');
});

test('cleanup failure does not overwrite the original action or operation evidence', async () => {
  const open = async () => ({ session: {}, async detach() { throw Object.assign(Error('cleanup failed'), { code: 'CLOSE_FAILED' }); } });
  const original = Object.assign(Error('publication verification failed'), { code: 'PUBLICATION_UNVERIFIED',
    publication: { operationId: 'original-release', outcome: 'committed', version: 1 } });
  await assert.rejects(withSession(open, async () => { throw original; }), error =>
    error === original && error.code === 'PUBLICATION_UNVERIFIED' && error.cleanupError.code === 'CLOSE_FAILED' && error.publication.operationId === 'original-release');
  await assert.rejects(withSession(open, async () => 'successful action'), { code: 'CLOSE_FAILED' });
});

test('deadline remains the primary error when detaching rejects the pending action', async () => {
  const open = async () => ({ session: {}, async detach() { throw Error('secondary cleanup failure'); } });
  const controller = new AbortController();
  await assert.rejects(withSession(open, async () => {
    controller.abort(Object.assign(Error('Invocation timed out'), { code: 'invocation_timeout' }));
    throw Object.assign(Error('APPLICATION_SESSION_CLOSED'), { publication: { operationId: 'release-1', outcome: 'unknown' } });
  }, { signal: controller.signal }), error => error.code === 'invocation_timeout' && error.message === 'Invocation timed out'
    && error.cause.message === 'APPLICATION_SESSION_CLOSED' && error.publication.operationId === 'release-1'
    && error.cleanupError.message === 'secondary cleanup failure');
});

test('an unreachable agent program is reported and never replaced by a second signer', async () => {
  let opened = 0;
  await assert.rejects(withSession(async () => { opened++; throw Object.assign(Error('owner offline'), { code: 'OWNER_UNREACHABLE' }); }, () => {}),
    error => error.code === 'OWNER_UNREACHABLE');
  assert.equal(opened, 1);
});

test('self and endpoint diagnostics expose the actual attachment provenance', async () => {
  const endpoint = { ownerInstanceId: 'owner', endpointId: 'endpoint', capabilities: ['queries'],
    identity: { agentBindingId: 'agent' }, context: { runId: 'review' } };
  const owned = { mode: 'attach', session: { applicationId: 'application', identity: { publicKey: 'signer' }, endpoint,
    describe: () => ({ id: 'definition' }), status: { phase: 'ready' }, endpoints: async () => [endpoint] } };
  assert.deepEqual(await runSessionCommand(owned, 'self', []), { mode: 'attach', page: null, applicationId: 'application',
    identity: { publicKey: 'signer' }, endpoint });
  const diagnostic = await runSessionCommand(owned, 'doctor', []);
  assert.deepEqual(diagnostic.identity.endpoint.identity, endpoint.identity); assert.deepEqual(diagnostic.capabilities, ['queries']);
  assert.equal(diagnostic.protocol, 'tendriller.diagnostics.v1'); assert.equal(diagnostic.assessment, 'ready');
  assert.deepEqual(await runSessionCommand(owned, 'endpoints', []), [endpoint]);
});

test('finality status, close and submit keep exact int64 author times through canonical JSON-safe records', async () => {
  const { encodeRecord, decodeRecord } = await import('@chronolog/peer-session');
  const { authorityRecordBytes } = await import('@tendriller/core/authority');
  const MAX = 9223372036854775807n, closed = MAX - 1n;
  const checkpoint = { kind: 'checkpoint', payload: { throughMs: MAX, closedThroughMs: closed, stateRoot: 'a'.repeat(64) }, data: { signatures: [] } };
  const calls = [];
  const session = { admission: {
    status: () => ({ hasActiveAdmission: true, closedThroughMs: closed, verifiedEvidence: [checkpoint], equivocations: [] }),
    createCheckpoint: async input => { calls.push(['close', input]); return { evidence: checkpoint, payload: checkpoint.payload }; },
    submitEvidence: async value => { calls.push(['submit', value]); return { admitted: true, closedThroughMs: closed, evidence: value }; },
  } };
  const decoded = wrapped => decodeRecord(authorityRecordBytes(wrapped));
  const statusResult = await runSessionCommand({ session }, 'admission', ['status'], {});
  assert.deepEqual(statusResult, { hasActiveAdmission: true, closedThroughMs: closed.toString(), evidence: 1, equivocations: [] });
  const closeResult = await runSessionCommand({ session }, 'admission', ['close'], { through: MAX.toString() });
  assert.deepEqual(calls.shift(), ['close', { throughMs: MAX }], 'the exact int64 frontier reaches the provider');
  assert.equal(closeResult.closedThroughMs, closed.toString(), 'the closed frontier is an exact decimal string');
  assert.doesNotThrow(() => JSON.stringify(closeResult), 'the result is JSON-safe after certification');
  assert.deepEqual(decoded(closeResult.checkpoint), checkpoint, 'signed checkpoints and their bigint times decode exactly from canonical bytes');
  const wrapped = closeResult.checkpoint;
  const submitted = await runSessionCommand({ session }, 'admission', ['submit', JSON.stringify(wrapped)], {});
  const [, handed] = calls.shift();
  assert.deepEqual(handed, [checkpoint]); assert.equal(handed[0].payload.throughMs, MAX);
  assert.equal(submitted.closedThroughMs, closed);
  assert.equal(encodeRecord(handed[0]).length, encodeRecord(checkpoint).length);
  await assert.rejects(runSessionCommand({ session }, 'admission', ['close'], { through: (MAX + 1n).toString() }), /exact nonnegative int64/);
  assert.equal(calls.length, 0, 'an out-of-range frontier never reaches the provider');
});

test('optional history admission is an explicit author-time provider request, not a write gate, and unknown subcommands throw', async () => {
  const calls = [], session = { admission: { createCheckpoint: async input => { calls.push(input); const payload = { closedThroughMs: input.throughMs }; return { payload, evidence: { kind: 'checkpoint', payload, data: { signatures: [] } } }; } } };
  const result = await runSessionCommand({ session }, 'admission', ['close'], { through: '123' });
  assert.equal(result.closedThroughMs, '123'); assert.deepEqual(calls, [{ throughMs: 123n }]);
  await assert.rejects(runSessionCommand({ session }, 'admission', ['close'], {}), /--through/);
  await assert.rejects(runSessionCommand({ session }, 'admission', ['elect'], {}), /Use admission status/);
});

test('publication sends a complete signed graph through the owned control participant', async t => {
  const root = await directory(t);
  await writeFile(join(root, 'index.html'), '<main>authored</main>');
  await writeFile(join(root, 'page.mjs'), 'export const revision = 1;');
  await writeFile(join(root, 'same.mjs'), 'export const revision = 1;');
  const signed = { opId: 'signed-publication', record: '00' }, calls = [];
  const control = { preparePublication: async input => { calls.push(input); return signed; },
    publish: async (publication, assets) => { calls.push({ publication, assets }); return { opId: publication.opId, revision: 0, version: 1, release: { revision: 0, opId: publication.opId }, finalized: false }; } };
  const result = await runSessionCommand({ session: {}, control }, 'publish', [root], { operation: 'release-1' });
  assert.deepEqual(result, { opId: 'signed-publication', revision: 0, version: 1, release: { revision: 0, opId: 'signed-publication' }, finalized: false });
  assert.equal(calls[0].operationId, 'release-1'); assert.equal(calls[0].entry, 'index.html');
  assert.deepEqual(calls[0].files.map(file => file.path), ['index.html', 'page.mjs', 'same.mjs']);
  assert.equal(calls[1].assets.length, 2, 'Content addressed bytes are uploaded once');
  assert.ok(calls[1].assets.every(asset => /^[a-f0-9]{64}$/u.test(asset.hash)));
  assert.equal(Buffer.from(calls[1].assets[1].bytes, 'base64').toString(), 'export const revision = 1;');
});

test('publication failure retains known receipt or unknown outcome and the original stable identity', async t => {
  const root = await directory(t);
  await writeFile(join(root, 'index.html'), '<main>exact bytes</main>');
  const signed = { opId: 'signed-publication', operationId: 'release-1', record: '00' };
  for (const committed of [true, false]) {
    const cause = Object.assign(Error(committed ? 'head read unavailable' : 'upload reply lost'), { outcome: committed ? 'committed' : 'unknown',
      phase: committed ? 'selection' : 'submission', receipt: committed ? { opId: signed.opId, revision: 0, version: 1, finalized: false } : null });
    const control = { preparePublication: async () => signed, publish: async () => { throw cause; } };
    await assert.rejects(runSessionCommand({ session: {}, control }, 'publish', [root], { operation: 'release-1' }), error => error === cause
      && error.publication.operationId === 'release-1' && error.publication.outcome === (committed ? 'committed' : 'unknown')
      && error.publication.receipt?.version === (committed ? 1 : undefined));
  }
});

test('publication operation inspection reads the existing journal without preparing or sending work', async () => {
  const saved = { op: { record: '00' }, opId: 'signed', operationId: 'original', receipt: null }, calls = [];
  const control = { publicationOperation: async id => { calls.push(id); return saved; } };
  assert.equal(await runSessionCommand({ session: {}, control }, 'publication-operation', ['original']), saved);
  assert.deepEqual(calls, ['original']);
  await assert.rejects(runSessionCommand({ session: {}, control: {} }, 'publication-operation', ['original']), { code: 'publication_inspection_unsupported' });
});

test('authored graphs retain exact bytes and reject incomplete, oversized or linked sources', async t => {
  const root = await directory(t);
  await writeFile(join(root, 'index.html'), '<title>exact</title>');
  await writeFile(join(root, '.secret'), 'private');
  await mkdir(join(root, 'images')); await writeFile(join(root, 'images', 'pixel.bin'), Buffer.from([0, 255, 127]));
  assert.deepEqual(pack(root).files.map(file => file.path), ['images/pixel.bin', 'index.html']);
  assert.deepEqual(pack(root).files[0].bytes, Buffer.from([0, 255, 127]));
  assert.throws(() => pack(root, { entry: 'missing.html' }), /complete authored graph/);
  assert.throws(() => pack(root, { maxBytes: 4 }), /upload limit|total byte/);
  await symlink(join(root, 'index.html'), join(root, 'linked.html'));
  assert.throws(() => pack(root), /symlink/);
});

test('extended sql, finality, and permissions CLI subcommands delegate to Chronolog session APIs', async () => {
  const calls = [];
  const fakeOp = id => ({ inspect: async () => facts(id) });
  const session = {
    query: async (topic, input) => { calls.push(['query', topic, input]); return { ok: true, topic, input }; },
    queryAsOf: async (topic, input, asOf) => { calls.push(['queryAsOf', topic, input, asOf]); return { rows: [['ok']] }; },
    submit: async payload => { calls.push(['submit', payload]); return fakeOp(payload.operationId); },
    admissionStatus: opId => { calls.push(['admissionStatus', opId]); return 'finalized'; },
    admission: {
      status: () => ({ hasActiveAdmission: true, closedThroughMs: 500n, verifiedEvidence: [{}], equivocations: [] }),
      submitEvidence: async cps => { calls.push(['submitEvidence', cps.length]); return { added: cps.length }; },
    },
    setupSocialRecovery: async opts => { calls.push(['setupSocialRecovery', opts]); return fakeOp('rec-setup'); },
    requestSocialRecovery: async opts => { calls.push(['requestSocialRecovery', opts]); return { requestId: 'req-1', verificationCode: '123456', operation: fakeOp('rec-req') }; },
    approveSocialRecovery: async id => { calls.push(['approveSocialRecovery', id]); return fakeOp('rec-app'); },
    completeSocialRecovery: async () => { calls.push(['completeSocialRecovery']); return { restoredEpochs: 2 }; },
    groups: {
      list: async () => ['default', 'ab'.repeat(32)],
      get: async id => ({ currentEpoch: id === 'default' ? 1 : 0, distribution: 'flat' }),
      hasKey: async () => true,
      groupOf: async topic => (topic === 'hr' ? 'ab'.repeat(32) : 'default'),
      create: async options => { calls.push(['groups.create', options]); return { groupId: 'ab'.repeat(32), epoch: 0, operation: fakeOp('grp-1') }; },
      rotate: async (id, options) => { calls.push(['groups.rotate', id, options]); return { epoch: 1, operation: fakeOp('grp-2') }; },
      addMember: async (id, pk, options) => { calls.push(['groups.addMember', id, pk, options]); return fakeOp('grp-3'); },
      removeMember: async (id, pk, options) => { calls.push(['groups.removeMember', id, pk, options]); return { epoch: 2, operation: fakeOp('grp-4') }; },
    },
    extensions: {
      call: async (name, args) => {
        calls.push([name, ...args]);
        if (name === 'groups.status') return [{ label: 'stats', id: 'ef'.repeat(32), exists: true, held: true, holders: 3, policy: { label: 'stats', members: ['owner', 'role:reader'] } }];
        return { label: args[0].label, id: 'ef'.repeat(32), status: 'updated' };
      },
    },
  };

  await runSessionCommand({ session }, 'sql', ['audit'], { topic: 'db', table: 'items', limit: '20' });
  await runSessionCommand({ session }, 'sql', ['conflicts'], { topic: 'db' });
  await runSessionCommand({ session }, 'sql', ['resolve-conflict', 'op-bad'], { topic: 'db', resolution: 'kept-mine', operation: 'res-1' });
  await runSessionCommand({ session }, 'sql', ['history', 'SELECT * FROM items'], { topic: 'db', op: 'op-123' });
  const fOp = await runSessionCommand({ session }, 'admission', ['op', 'op-123']);
  assert.equal(fOp.status, 'finalized');
  const fStatus = await runSessionCommand({ session }, 'admission', ['status']);
  assert.deepEqual(fStatus.equivocations, []);

  const [{ encodeRecord }, { authorityRecord }] = await Promise.all([import('@chronolog/peer-session'), import('@tendriller/core/authority')]);
  const notarizeRes = await runSessionCommand({
    session,
    notarizeFrontier: async input => {
      calls.push(['notarizeFrontier', input]);
      return { checkpoint: authorityRecord(encodeRecord({ kind: 'cp', n: 1 })), closedThroughMs: '900', includedCount: 1 };
    },
  }, 'admission', ['notarize']);
  assert.deepEqual(notarizeRes.submitted, { added: 1 });

  await runSessionCommand({ session }, 'admission', ['recovery-status']);
  await runSessionCommand({ session }, 'admission', ['recovery-setup', JSON.stringify({ threshold: 2, guardians: [] })]);
  const reqRes = await runSessionCommand({ session }, 'admission', ['recovery-request', JSON.stringify({ label: 'Laptop' })]);
  assert.equal(reqRes.verificationCode, '123456');
  await runSessionCommand({ session }, 'admission', ['recovery-approve', 'req-1']);
  assert.deepEqual(await runSessionCommand({ session }, 'admission', ['recovery-complete']), { restoredEpochs: 2 });
  const group = 'ab'.repeat(32), member = 'cd'.repeat(32);
  assert.deepEqual(await runSessionCommand({ session }, 'groups', ['list']), [
    { id: 'default', epoch: 1, distribution: 'flat', hasKey: true }, { id: group, epoch: 0, distribution: 'flat', hasKey: true }]);
  assert.deepEqual(await runSessionCommand({ session }, 'groups', ['of', 'hr']), { topic: 'hr', group });
  const created = await runSessionCommand({ session }, 'groups', ['create', JSON.stringify({ members: [member], topics: { hr: { module: 'app/hr' } } })], { operation: 'g-1' });
  assert.equal(created.groupId, group);
  await runSessionCommand({ session }, 'groups', ['rotate', group]);
  await runSessionCommand({ session }, 'groups', ['add-member', group, member], { admin: true, registry: 'teams' });
  assert.equal((await runSessionCommand({ session }, 'groups', ['remove-member', group, member])).epoch, 2);
  await assert.rejects(runSessionCommand({ session }, 'groups', ['rotate', 'hr']), /32\/64 lowercase hex/u);
  // Labeled groups by person and role go through the page owner.
  await runSessionCommand({ session }, 'groups', ['create', JSON.stringify({ label: 'journal', members: ['owner'], agents: false, topics: { journal: { module: 'app/journal' } } })]);
  assert.ok(calls.some(c => c[0] === 'groups.declare' && c[1].label === 'journal' && c[1].agents === false && c[1].topics[0] === 'journal' && c[2].bindings.journal.module === 'app/journal'));
  assert.equal((await runSessionCommand({ session }, 'groups', ['get', 'stats'])).holders, 3);
  await runSessionCommand({ session }, 'groups', ['add-member', 'stats', 'account:acct_bob']);
  assert.ok(calls.some(c => c[0] === 'groups.declare' && c[1].members.includes('account:acct_bob') && c[1].members.includes('role:reader')));
  await runSessionCommand({ session }, 'groups', ['remove-member', 'stats', 'role:reader'], { apply: true });
  assert.ok(calls.some(c => c[0] === 'groups.declare' && !c[1].members.includes('role:reader') && c[2].apply === true));
  await assert.rejects(runSessionCommand({ session }, 'admission', ['compartment', '{}']), /Use admission/u);
  await runSessionCommand({ session }, 'admission', ['set-antispam', JSON.stringify({ minPowBits: 8 })], { operation: 'as-1' });
  await runSessionCommand({ session }, 'admission', ['vouch-author', 'ab'.repeat(32)], { operation: 'va-1' });

  assert.ok(calls.some(c => c[0] === 'queryAsOf' && c[3].opId === 'op-123'));
  assert.ok(calls.some(c => c[0] === 'notarizeFrontier' && !Object.hasOwn(c[1], 'extraInclusions')));
  assert.ok(calls.some(c => c[0] === 'groups.create' && c[1].operationId === 'g-1' && c[1].topics.hr.module === 'app/hr'));
  assert.ok(calls.some(c => c[0] === 'groups.addMember' && c[3].admin === true && c[3].registry === 'teams'));
  assert.ok(calls.some(c => c[0] === 'groups.removeMember' && c[1] === group && c[2] === member));
  assert.ok(calls.some(c => c[0] === 'submit' && c[1].updates[0].input.action === 'vouchAuthor'));
});

test('admission member changes go through key-aware helpers: admit seals lockboxes, removal always rotates', async () => {
  const calls = [];
  const op = { inspect: () => ({ operationId: 'op-1' }) };
  const session = {
    admitMember: async input => { calls.push(['admit', input]); return op; },
    removeMember: async (pk, opts) => { calls.push(['remove', pk, opts]); return op; },
    submit: async () => { throw Error('raw $admission member actions must not be submitted'); },
  };
  const pk = 'ab'.repeat(32);
  await runSessionCommand({ session }, 'admission', ['set-member', JSON.stringify({ publicKey: pk, wrapKey: 'cd'.repeat(1184), writer: true })], { operation: 'm-1' });
  await runSessionCommand({ session }, 'admission', ['remove-member', pk], { operation: 'm-2' });
  assert.deepEqual(calls[0], ['admit', { publicKey: pk, wrapKey: 'cd'.repeat(1184), writer: true, operationId: 'm-1' }]);
  assert.deepEqual(calls[1], ['remove', pk, { rotateEpoch: true, operationId: 'm-2' }]);
});
