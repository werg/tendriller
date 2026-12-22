// test-cache: never (signed statements carry the clock)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogIdentity } from '@chronolog/peer-session/log-service';
import { formatResults, identityFromSeed, namluCommand } from '../lib/namlu.mjs';
import { workspacePaths } from '../lib/workspace.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { SERVICE, TRIPS, fakeNamlu, readStatement } from '../../../scripts/test/helpers/fake-namlu.mjs';

/** A workspace holding only what `tendril namlu` reads: its signing key and agent handle. */
function workspaceAt() {
  const root = ownedTempDir('namlu-agent-');
  const paths = workspacePaths(root), seed = randomBytes(32);
  mkdirSync(paths.agent, { recursive: true });
  writeFileSync(paths.signingKey, JSON.stringify({ publicKey: createLogIdentity({ signingSeed: seed }).publicKeyHex, privateKey: seed.toString('hex') }));
  return { workspace: { root, paths, config: { agent: { handle: 'trip-planner' } } }, seed };
}
function setup() {
  const server = fakeNamlu(), { workspace, seed } = workspaceAt(), written = [];
  const run = (args, flags = {}, env = {}) => namluCommand(workspace, args, flags, { fetch: (url, init) => server.fetch(url, init), write: text => written.push(text), env });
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
  assert.deepEqual(status.spaces.map(space => space.name), ['Trips', 'Home']);
  assert.equal((await run(['introduce'])).status, 'approved');

  assert.equal(await run(['sql', 'trips', 'select 1']), undefined);
  assert.equal(written.at(-1), 'id\n--\n1\n(1 row)\n');
  assert.equal((await run(['sql', TRIPS, 'select 1'], { json: true })).results[0].rows.length, 1);
  assert.deepEqual(server.log.at(-1).body, { statements: [{ sql: 'select 1', params: [] }] });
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

test('tables are plain text without control characters', () => {
  assert.equal(formatResults({ results: [{ command: 'UPDATE', rowCount: 2, rows: [] }] }), 'UPDATE 2');
  assert.equal(formatResults({ results: [{ rows: [{ a: 'x\u001b[2J', b: { c: null } }] }] }), 'a      b\n-----  ----------\nx [2J  {"c":null}\n(1 row)');
});
