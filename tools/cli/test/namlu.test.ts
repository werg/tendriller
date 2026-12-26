// test-cache: never (signed statements carry the clock)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogIdentity } from '@chronolog/peer-session/log-service';
import type { Flags } from '../lib/args.ts';
import { formatResults, identityFromSeed, namluCommand } from '../lib/namlu.ts';
import { workspacePaths } from '../lib/workspace.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { SERVICE, TRIPS, fakeNamlu, readStatement } from '../../../scripts/test/helpers/fake-namlu.ts';
import type { Thrown } from '../../../scripts/test/helpers/present.ts';

/** The members of `tendril namlu`'s answers these tests read. */
interface Answer {
  status: string;
  name: string;
  approveUrl: string;
  spaces: { name: string }[];
  results: { rows: unknown[] }[];
  url: string;
  passfile: string;
  statement: string;
  kid: string;
  components: { name: string }[];
  cursor: string;
}

/** A workspace holding only what `tendril namlu` reads: its signing key and agent handle. */
function workspaceAt() {
  const root = ownedTempDir('namlu-agent-');
  const paths = workspacePaths(root);
  const seed = randomBytes(32);
  mkdirSync(paths.agent, { recursive: true });
  writeFileSync(paths.signingKey, JSON.stringify({ publicKey: createLogIdentity({ signingSeed: seed }).publicKeyHex, privateKey: seed.toString('hex') }));
  return { workspace: { root, paths, config: { agent: { handle: 'trip-planner' } } }, seed };
}

function setup() {
  const server = fakeNamlu();
  const { workspace, seed } = workspaceAt();
  const written: string[] = [];
  const sourceVersion = async (address: string, { commit = 'a'.repeat(40) }: { commit?: string } = {}) =>
    ({ from: address, log: '1'.repeat(64), commit, tree: `cas:sha256-${'b'.repeat(64)}` });
  const run = (args: string[], flags: Flags = {}, env: Record<string, string | undefined> = {}): Promise<Answer> =>
    namluCommand(fake(workspace), args, flags, {
      fetch: (url, init) => server.fetch(url instanceof Request ? url.url : url, init as Parameters<typeof server.fetch>[1]),
      write: (text) => written.push(text),
      env,
      sourceVersion: fake(sourceVersion),
    }) as Promise<Answer>;
  return { server, workspace, seed, written, run };
}

test('the workspace key signs with an empty context, under the public key Chronolog derives', () => {
  const { seed } = workspaceAt();
  const identity = identityFromSeed(seed);
  assert.equal(Buffer.from(identity.publicKey, 'base64url').toString('hex'), createLogIdentity({ signingSeed: seed }).publicKeyHex);
  const iat = Math.floor(Date.now() / 1000);
  assert.ok(readStatement(identity.statement('namlu-agent+jwt', { iss: identity.kid, iat, exp: iat + 60 }), 'namlu-agent+jwt', identity.publicKey));
});

test('introduce, status, sql and url; no secret reaches the output', async () => {
  const { server, written, run } = setup();
  assert.equal((await run(['status'])).status, 'not_introduced');
  const introduced = await run(['introduce'], { namlu: SERVICE });
  assert.equal(introduced.status, 'pending');
  assert.equal(introduced.name, 'trip-planner');
  assert.match(introduced.approveUrl, /\/approve\/i_/);
  assert.equal((await run(['status'])).status, 'pending');
  server.approveAgents();
  const status = await run(['status']);
  assert.equal(status.status, 'approved');
  assert.deepEqual(status.spaces.map((space) => space.name), ['Trips', 'Home']);
  assert.equal((await run(['introduce'])).status, 'approved');

  assert.equal(await run(['sql', 'trips', 'select 1']), undefined);
  assert.equal(written.at(-1), 'id\n--\n1\n(1 row)\n');
  assert.equal((await run(['sql', TRIPS, 'select 1'], { json: true })).results[0].rows.length, 1);
  assert.deepEqual(server.log.at(-1)?.body, { statements: [{ sql: 'select 1', params: [] }] });
  await assert.rejects(run(['sql', 'Nowhere', 'select 1']), { code: 'unknown_space' });

  const connection = await run(['url', 'Trips']);
  assert.doesNotMatch(JSON.stringify(connection), /secret-password/);
  const url = new URL(connection.url);
  assert.equal(url.password, '');
  assert.equal(url.searchParams.get('sslmode'), 'verify-full');
  assert.equal(url.searchParams.get('passfile'), connection.passfile);
  assert.equal(statSync(connection.passfile).mode & 0o777, 0o600);
  assert.equal(readFileSync(connection.passfile, 'utf8'), `db.namlu.test:6432:${TRIPS}:*:pw\\:\\\\secret-password\n`);
});

test('helpers sign with their own key under the parent, without approval', async () => {
  const { server, workspace, run } = setup();
  await run(['introduce'], { namlu: SERVICE, name: 'planner' });
  server.approveAgents('work');
  const helper = await run(['helper'], { name: 'scout', access: 'look' });
  assert.match(helper.statement, /^[\w-]+\.[\w-]+\.[\w-]+$/);
  await run(['sql', 'Trips', 'select 1'], { helper: 'scout', json: true });
  assert.deepEqual(server.signIns.at(-1), { name: 'scout', access: 'look', chain: 1 });
  await run(['helper'], { name: 'runner', helper: 'scout', spaces: 'Trips' });
  await run(['sql', 'Trips', 'select 1'], { json: true }, { NAMLU_HELPER: 'runner' });
  assert.deepEqual(server.signIns.at(-1), { name: 'runner', access: 'look', chain: 2 });
  const file = join(workspace.paths.agent, 'namlu-helpers', 'scout.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal((await run(['helper'], { name: 'scout' })).kid, helper.kid, 'the same name keeps its key');
  assert.ok(!existsSync(join(workspace.paths.agent, 'namlu-helpers', 'nobody.json')));
  await assert.rejects(run(['status'], { helper: 'nobody' }), { code: 'namlu_helper_unknown' });
});

test('publish needs the person\'s leave and the page\'s own word; anyone can search', async () => {
  const { server, run } = setup();
  const page = 'https://stars.test/';
  const wanted = { name: 'star-rating', title: 'Star rating', release: '1.0.0', apps: 'trips, food' };
  await run(['introduce'], { namlu: SERVICE, name: 'planner' });
  server.approveAgents('look');
  await assert.rejects(run(['publish', page], wanted), { code: 'namlu_publish_not_allowed' });
  server.publisher = undefined;
  await assert.rejects(run(['publish', page], wanted), { code: 'no_handle' });
  server.publisher = '@dara';
  await assert.rejects(
    run(['publish', page], wanted),
    (error: Thrown) => error.code === 'component_proof_missing' && error.message.includes('{"name":"star-rating","publisher":"@dara"}'),
  );
  server.pageFiles.set(`${page}namlu-component.json`, { name: 'star-rating', publisher: '@eve' });
  await assert.rejects(run(['publish', page], wanted), { code: 'component_proof_missing' });
  assert.equal(server.components.size, 0);
  server.pageFiles.set(`${page}namlu-component.json`, { name: 'star-rating', publisher: '@dara' });
  await run(['publish', page], wanted);
  assert.deepEqual(server.log.at(-1)?.body, {
    title: 'Star rating',
    description: '',
    kind: 'component',
    address: page,
    version: '1.0.0',
    commit: 'a'.repeat(40),
    tree: `cas:sha256-${'b'.repeat(64)}`,
    apps: ['trips', 'food'],
  });
  await assert.rejects(run(['publish', page], { ...wanted, name: 'Star Rating' }), { code: 'invalid_arguments' });
  await run(['helper'], { name: 'scout' });
  await assert.rejects(run(['publish', page], { ...wanted, helper: 'scout' }), { code: 'namlu_publish_not_allowed' });

  const found = await run(['components', 'Star'], { kind: 'component' });
  assert.deepEqual([found.components[0].name, found.cursor], ['star-rating', 'more']);
  assert.equal(server.log.at(-1)?.bearer, undefined);
});

test('tables are plain text without control characters', () => {
  assert.equal(formatResults({ results: [{ command: 'UPDATE', rowCount: 2, rows: [] }] }), 'UPDATE 2');
  assert.equal(formatResults({ results: [{ rows: [{ a: 'x\u001b[2J', b: { c: null } }] }] }), 'a      b\n-----  ----------\nx [2J  {"c":null}\n(1 row)');
});
