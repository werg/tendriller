// The native supervisor (`tendril agent run`'s attach socket) over page owners on the log: one
// process owns the signer and the page's store; authenticated terminals attach to it, each in its
// own operation namespace; crashes release the fence to a successor that resumes the same signer
// and stored writes; bindings are revoked and rotated independently.
import { fake } from '../../scripts/test/helpers/fake.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { lstat, readFile, chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { BoundApplicationSession } from '@chronolog/peer-session';
import { createLogIdentity } from '@chronolog/peer-session/log-service';
import {
  attachNativeSession,
  createNativeAttachmentKey,
  createNativeSessionSupervisor,
  createNativeWorkspaceSupervisor,
  type NativeSessionOwner,
  type PageOwnerSession,
} from '../../session/native.ts';
import { openLogOwner, preparePage, type definition as fixtureDefinition } from './native-fixture.ts';
import { tempDir } from '../../scripts/test/helpers/temp-dir.ts';

// native.d.mts does not declare the module's own connector
const { connectPageOwner } = await import('../../session/native.ts') as {
  connectPageOwner: Parameters<typeof attachNativeSession>[0]['connect'];
};

const nativeModule = new URL('../../session/native.ts', import.meta.url).href;
const fixtureModule = new URL('./native-fixture.ts', import.meta.url).href;

type Bound = BoundApplicationSession<PageOwnerSession, typeof fixtureDefinition>;
type CodedError = Error & { code?: string; status?: number };

/** The attachment, its session asserted to have the page definition bound: the session type also covers a page without one. */
const bound = <A extends { session: object }>(attached: A): A & { session: Bound } => {
  // The binding is a proxy, which answers reads but not `in`.
  for (const key of ['command', 'query']) assert.equal(typeof Reflect.get(attached.session, key), 'function', `the session is bound: ${key}`);
  return attached as A & { session: Bound };
};

async function fixture(t: TestContext) {
  const root = tempDir(t, 'native-owner-');
  const pageDir = join(root, 'page');
  const ownerDirectory = join(root, 'owner');
  await mkdir(pageDir);
  const { applicationId, publicKeyHex } = await preparePage(pageDir);
  let opened = 0;
  const openOwner = async () => { opened++; return openLogOwner(pageDir); };
  const attach = async (token: string, options: Partial<Parameters<typeof attachNativeSession>[0]> = {}) =>
    bound(await attachNativeSession({ directory: ownerDirectory, token, applicationId, connect: connectPageOwner, timeoutMs: 3000, ...options }));
  return { root, pageDir, ownerDirectory, deviceId: publicKeyHex, applicationId, openOwner, attach, opened: () => opened };
}

const notes = async (session: { query(name: string, input: null): PromiseLike<unknown> }): Promise<Array<{ text: string }>> =>
  ((await session.query('notes', null)) as { value: Array<{ text: string }> }).value;

test('two authenticated native clients share one signer, isolate identical local operation IDs, detach and reopen', { timeout: 30_000 }, async t => {
  const f = await fixture(t), firstKey = createNativeAttachmentKey(), secondKey = createNativeAttachmentKey();
  let supervisor = await createNativeSessionSupervisor({
    directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner,
    bindings: [{ id: 'reviewer', token: firstKey }, { id: 'planner', token: secondKey }],
  });
  t.after(() => supervisor.close());
  assert.equal((await lstat(f.ownerDirectory)).mode & 0o777, 0o700);
  assert.equal((await lstat(supervisor.socketPath)).mode & 0o777, 0o600);
  await assert.rejects(createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner }),
    (error: CodedError) => error.code === 'OWNER_BUSY');
  assert.equal(f.opened(), 1, 'the profile fence precedes signer/store opening');
  assert.equal(supervisor.profile.publicKey, f.deviceId);
  const [first, second] = await Promise.all([f.attach(firstKey), f.attach(secondKey)]);
  t.after(() => Promise.allSettled([first.detach(), second.detach()]));
  const [left, right] = await Promise.all([
    first.session.command('add', 'reviewed', { operationId: 'same-local-id' }),
    second.session.command('add', 'planned', { operationId: 'same-local-id' }),
  ]);
  const [a, b] = await Promise.all([left.materialized(), right.materialized()]).then(() => Promise.all([left.inspect(), right.inspect()]));
  assert.notEqual(a.operationId, b.operationId, 'each binding has its own operation namespace');
  assert.equal(first.session.scopeOperationId('same-local-id'), a.operationId);
  assert.equal(second.session.scopeOperationId('same-local-id'), b.operationId);
  assert.equal(first.session.scopeOperationId(a.operationId), a.operationId);
  assert.throws(() => first.session.scopeOperationId(b.operationId), { code: 'OPERATION_BINDING_MISMATCH' });
  assert.equal(Reflect.set(first.session, 'scopeOperationId', (id: string) => id), false);
  assert.equal(a.materialized?.outcome, 'accepted'); assert.equal(b.materialized?.outcome, 'accepted');
  assert.deepEqual((await notes(second.session)).map(n => n.text).sort(), ['planned', 'reviewed']);
  await first.detach();
  assert.equal((await (await second.session.operations.get('same-local-id'))!.inspect()).operationId, b.operationId);
  // A command of a batch goes by the same names, so its write is found again
  const batch = await (second.session as unknown as { extensions: { call(name: string, args: unknown[]): Promise<{ results: { operationId: string }[] }> } }).extensions
    .call('tendril.write', ['call_application_commands_batch', { commands: [{ command: 'add', input: 'in a batch', operationId: 'of-a-batch' }] }]);
  assert.equal(batch.results[0]?.operationId, second.session.scopeOperationId('of-a-batch'));
  assert.equal((await (await second.session.operations.get('of-a-batch'))!.inspect()).stored, true);
  // A scoped id is longer than the caller's own, and the tools of the source take it too
  const policy = { read: { mode: 'restricted', hidden: true } };
  const set = await (second.session as unknown as { extensions: { call(name: string, args: unknown[]): Promise<{ policy: unknown }> } }).extensions
    .call('tendril.write', ['source_branch_policy', { branch: 'inside', policy, operationId: 'of-a-branch' }]);
  assert.deepEqual(set.policy, policy);
  await second.detach(); await supervisor.close();
  supervisor = await createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner });
  const returning = await f.attach(firstKey); t.after(() => returning.detach());
  assert.equal((await (await returning.session.operations.get('same-local-id'))!.inspect()).operationId, a.operationId);
  assert.equal((await notes(returning.session)).length, 3);
});

test('two actual terminal processes attach without reopening storage and retain independent operation namespaces', { timeout: 30_000 }, async t => {
  const f = await fixture(t), firstKey = createNativeAttachmentKey(), secondKey = createNativeAttachmentKey();
  const supervisor = await createNativeSessionSupervisor({
    directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner,
    bindings: [{ id: 'terminal-one', token: firstKey }, { id: 'terminal-two', token: secondKey }],
  });
  t.after(() => supervisor.close());
  const bootstrap = join(f.root, 'attachment.mjs');
  await writeFile(bootstrap, `import {attachNativeSession,connectPageOwner} from ${JSON.stringify(nativeModule)};
export function attach({signal}){return attachNativeSession({directory:${JSON.stringify(f.ownerDirectory)},
token:process.env.TENDRILLER_NATIVE_ATTACHMENT_KEY,connect:connectPageOwner,signal,applicationId:${JSON.stringify(f.applicationId)}});}`);
  const cli = fileURLToPath(new URL('../../tools/cli/test/support/run-cli.ts', import.meta.url));
  const run = (token: string, text: string): Promise<{ stored: boolean; operationId: string }> => {
    const child = spawn(process.execPath, [cli, '--fixture', bootstrap, '--page', 'retained-main',
      'data', 'run', 'add', JSON.stringify(text), '--operation-id', 'same-terminal-id'], {
      env: { ...process.env, TENDRILLER_NATIVE_ATTACHMENT_KEY: token }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    let output = '', error = '';
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { error += chunk; });
    return once(child, 'close').then(([code]) => { assert.equal(code, 0, error); return JSON.parse(output) as { stored: boolean; operationId: string }; });
  };
  const [one, two] = await Promise.all([run(firstKey, 'first terminal'), run(secondKey, 'second terminal')]);
  assert.equal(one.stored, true); assert.equal(two.stored, true);
  assert.notEqual(one.operationId, two.operationId); assert.equal(f.opened(), 1);
  const surviving = await f.attach(firstKey); t.after(() => surviving.detach());
  assert.equal((await notes(surviving.session)).length, 2);
});

test('process crash releases the fence and a successor resumes the same signer and stored write', { timeout: 30_000 }, async t => {
  const f = await fixture(t), token = createNativeAttachmentKey();
  const script = `import {createNativeSessionSupervisor} from ${JSON.stringify(nativeModule)};
import {openLogOwner} from ${JSON.stringify(fixtureModule)};
const supervisor=await createNativeSessionSupervisor({directory:${JSON.stringify(f.ownerDirectory)},profileId:'retained-main',
openOwner:()=>openLogOwner(${JSON.stringify(f.pageDir)}),bindings:[{id:'retained-agent',token:${JSON.stringify(token)}}]});
process.stdout.write(JSON.stringify({deviceId:supervisor.profile.publicKey})+'\\n');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const previous = await new Promise<{ deviceId: string }>((resolve, reject) => {
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; if (out.includes('\n')) resolve(JSON.parse(out.split('\n')[0]) as { deviceId: string }); });
    closed.then(() => reject(Error(`owner process exited: ${stderr}`)));
  });
  assert.equal(previous.deviceId, f.deviceId);
  await assert.rejects(createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner }),
    (error: CodedError) => error.code === 'OWNER_BUSY');
  assert.equal(f.opened(), 0);
  const first = await f.attach(token); t.after(() => first.detach().catch(() => {}));
  const operation = await first.session.command('add', 'before process loss', { operationId: 'retained-across-crash' });
  await operation.materialized();
  const accepted = await operation.inspect();
  child.kill('SIGKILL'); assert.equal((await closed)[1], 'SIGKILL');
  const supervisor = await createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner });
  t.after(() => supervisor.close());
  assert.equal(supervisor.profile.publicKey, previous.deviceId);
  const returning = await f.attach(token); t.after(() => returning.detach());
  const original = await (await returning.session.operations.get('retained-across-crash'))!.inspect();
  assert.equal(original.operationId, accepted.operationId);
  assert.equal(original.stored, true);
  await returning.session.operations.retry('retained-across-crash');
  assert.deepEqual((await notes(returning.session)).map(n => n.text), ['before process loss'], 'a retry is the same write');
});

test('revocation and key rotation persist independently; malformed clients do not stop healthy clients', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  let supervisor = await createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner });
  t.after(() => supervisor.close());
  const observer = await supervisor.createBinding({ id: 'observer', policy: { capabilities: ['queries'], queries: ['notes'] } });
  const writer = await supervisor.createBinding({ id: 'writer' });
  const observed = await f.attach(observer.token), writing = await f.attach(writer.token);
  t.after(() => Promise.allSettled([observed.detach(), writing.detach()]));
  await assert.rejects(observed.session.command('add', 'forbidden', { operationId: 'denied' }), /LOG_OWNER_METHOD_REFUSED|not available/u);
  await assert.rejects(f.attach(createNativeAttachmentKey()), { code: 'SUPERVISOR_BINDING_REVOKED' });
  const malformed = createConnection(supervisor.socketPath); await once(malformed, 'connect');
  // Consume the bounded terminal error so this deliberately raw client observes EOF
  malformed.resume();
  malformed.write(Buffer.from([0x7f, 0xff, 0xff, 0xff])); await once(malformed, 'close');
  assert.equal((await notes(writing.session)).length, 0);
  const rotated = await supervisor.rotateBinding('writer');
  await assert.rejects(f.attach(writer.token));
  const replacement = await f.attach(rotated.token); t.after(() => replacement.detach());
  await supervisor.revokeBinding('observer');
  await assert.rejects(f.attach(observer.token));
  const accepted = await replacement.session.command('add', 'retained after revocation', { operationId: 'retained' });
  assert.equal((await accepted.materialized()).outcome, 'accepted');
  const persisted = await readFile(join(f.ownerDirectory, 'bindings.json'), 'utf8');
  assert.ok(!persisted.includes(rotated.token)); assert.ok(!persisted.includes(observer.token));
  await replacement.detach(); await supervisor.close();
  supervisor = await createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner });
  await assert.rejects(f.attach(observer.token));
  const resumed = await f.attach(rotated.token); t.after(() => resumed.detach());
  assert.equal((await (await resumed.session.operations.get('retained'))!.inspect()).materialized?.outcome, 'accepted');
});

test('private directory and immutable profile identity are enforced before exposing a socket', async t => {
  const f = await fixture(t); await mkdir(f.ownerDirectory); await chmod(f.ownerDirectory, 0o755);
  await assert.rejects(createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner }),
    (error: CodedError) => error.code === 'SUPERVISOR_PRIVATE_PATH_REQUIRED');
  assert.equal(f.opened(), 0);
  await chmod(f.ownerDirectory, 0o700);
  await writeFile(join(f.ownerDirectory, 'profile.json'), JSON.stringify({ version: 1, profileId: 'retained-main', applicationId: f.applicationId, publicKey: 'ab'.repeat(32) }), { mode: 0o600 });
  await assert.rejects(createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner }),
    (error: CodedError) => error.code === 'SUPERVISOR_PROFILE_CHANGED');
});

test('concurrent admissions of the same page admit exactly one owner', async t => {
  const root = tempDir(t, 'native-admission-');
  const supervisor = await createNativeWorkspaceSupervisor({ directory: join(root, 'owner'), workspaceId: 'workspace' });
  t.after(() => supervisor.close());
  const owner = (): NativeSessionOwner => fake({
    attach() { return () => {}; },
    session: { applicationId: 'a'.repeat(64), identity: { publicKey: 'b'.repeat(64) }, signal: new AbortController().signal },
    async close() {},
  }) as NativeSessionOwner;
  const results = await Promise.allSettled([1, 2, 3].map(() => supervisor.addPage('aaaaaaaaaaaa', owner())));
  assert.deepEqual(
    results.map(result => result.status === 'fulfilled' ? 'admitted' : (result.reason as CodedError).code).sort(),
    ['SUPERVISOR_PAGE_EXISTS', 'SUPERVISOR_PAGE_EXISTS', 'admitted'],
  );
});

test('one workspace socket attaches to pages that share one agent signer but keep separate logs and stores', { timeout: 30_000 }, async t => {
  const root = tempDir(t, 'native-workspace-');
  const identity = createLogIdentity();
  const pages: Record<string, { dir: string; applicationId: string }> = {};
  for (const [page, dirName] of [['aaaaaaaaaaaa', 'p1'], ['bbbbbbbbbbbb', 'p2']] as const) {
    const dir = join(root, dirName); await mkdir(dir);
    const prepared = await preparePage(dir, { identity });
    assert.equal(prepared.publicKeyHex, identity.publicKeyHex);
    pages[page] = { dir, applicationId: prepared.applicationId };
  }
  assert.notEqual(pages.aaaaaaaaaaaa.applicationId, pages.bbbbbbbbbbbb.applicationId);
  const token = createNativeAttachmentKey(), directory = join(root, 'owner');
  const supervisor = await createNativeWorkspaceSupervisor({ directory, workspaceId: 'workspace', bindings: [{ id: 'terminal', token }] });
  t.after(() => supervisor.close());
  for (const [page, { dir }] of Object.entries(pages)) {
    const profile = await supervisor.addPage(page, await openLogOwner(dir, { identity }));
    assert.equal(profile.publicKey, identity.publicKeyHex);
  }
  assert.deepEqual(supervisor.pages().map(entry => entry.page), ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
  const attach = async (page: string) => bound(await attachNativeSession({ directory, token, page, applicationId: pages[page].applicationId, connect: connectPageOwner, timeoutMs: 3000 }));
  const first = await attach('aaaaaaaaaaaa'), second = await attach('bbbbbbbbbbbb');
  await (await first.session.command('add', 'first page', { operationId: 'same' })).materialized();
  assert.equal((await notes(second.session)).length, 0, 'pages never share application history');
  assert.deepEqual(await notes(first.session), [{ text: 'first page' }]);
  await assert.rejects(attachNativeSession({ directory, token, applicationId: pages.aaaaaaaaaaaa.applicationId, connect: connectPageOwner, timeoutMs: 3000 }), { code: 'SUPERVISOR_PAGE_REQUIRED' });
  await assert.rejects(attachNativeSession({ directory, token, page: 'cccccccccccc', applicationId: pages.aaaaaaaaaaaa.applicationId, connect: connectPageOwner, timeoutMs: 3000 }), { code: 'SUPERVISOR_PAGE_UNAVAILABLE' });
  await second.detach();
  assert.equal(await supervisor.removePage('bbbbbbbbbbbb'), true);
  assert.deepEqual(supervisor.pages().map(entry => entry.page), ['aaaaaaaaaaaa']);
  // The signer both pages share survives the sibling's removal: the remaining page still authors.
  assert.equal((await (await first.session.command('add', 'after sibling close', { operationId: 'after-sibling' })).materialized()).outcome, 'accepted',
    'closing a page does not destroy the signer its sibling shares');
  assert.deepEqual(await notes(first.session), [{ text: 'first page' }, { text: 'after sibling close' }]);
  await first.detach();
});

test('an attached read larger than one frame streams under flow control instead of closing the connection', { timeout: 120_000 }, async t => {
  const f = await fixture(t), token = createNativeAttachmentKey();
  const supervisor = await createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner, bindings: [{ id: 'reader', token }] });
  t.after(() => supervisor.close());
  const attached = await f.attach(token); t.after(() => attached.detach());
  // 130 notes of 16,000 characters: the allNotes reply (the last 128) is ~2 MB, past one 1.1 MB frame.
  for (let i = 0; i < 130; i++) await (await attached.session.command('add', String(i % 10).repeat(16_000), { operationId: `big-${i}` })).materialized();
  const all = async () => (await attached.session.query('allNotes', null)) as { value: unknown[] };
  const result = await all();
  assert.equal(result.value.length, 128);
  assert.ok(JSON.stringify(result.value).length > 2_000_000, 'the reply is larger than one frame');
  // The connection is still healthy: a second large read works, and a small read interleaves behind it
  const [again, small] = await Promise.all([all(), attached.session.describe()]);
  assert.equal(again.value.length, 128); assert.ok(small);
});

test('a supervisor limit the operator sets is enforced per binding and frees on detach', { timeout: 60_000 }, async t => {
  const f = await fixture(t), token = createNativeAttachmentKey();
  const supervisor = await createNativeSessionSupervisor({ directory: f.ownerDirectory, profileId: 'retained-main', openOwner: f.openOwner, maxClientsPerBinding: 2, bindings: [{ id: 'terminal', token }] });
  t.after(() => supervisor.close());
  const first = await f.attach(token), second = await f.attach(token);
  await assert.rejects(f.attach(token), { code: 'SUPERVISOR_BINDING_CAPACITY' });
  await first.detach();
  const third = await f.attach(token);
  await Promise.all([second.detach(), third.detach()]);
});
