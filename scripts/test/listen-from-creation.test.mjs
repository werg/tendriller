// Creating a page includes listening to it, end to end: the packed workerd host, the real CLI and
// agent program, and a person's `openLogPage` client. The agent runs behind a network that refuses
// every page host and reaches the service origin alone, which is where an agent used to create a
// page and then never hear anyone on it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { createBuiltinRuntime, MemoryBytesStore, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.mjs';
import * as notes from '../../docs/tutorial/templates/notes/domain.mjs';
import { createLocalDispatcher, FIXTURE_OWNER, startPackedHost as startPackedHostImpl } from '../first-app-fixture.mjs';
import { freePort } from '../lib/free-port.mjs';
import { confinedPreload, lastJson, personFetch, wholeJson } from './helpers/confined-agent.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';

const startPackedHost = /** @type {(...args: any[]) => ReturnType<typeof startPackedHostImpl>} */ (startPackedHostImpl);
const root = fileURLToPath(new URL('../../', import.meta.url));
const execute = promisify(execFile);
const PORT = await freePort();
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));
setGlobalDispatcher(createLocalDispatcher());

test('an agent hears its page from creation, through the service when its network refuses the page host', { timeout: 900_000 }, async t => {
  const directory = ownedTempDir('tlisten-'), app = join(directory, 'workspace'), engine = join(directory, 'engine');
  await mkdir(join(app, 'node_modules/@tendriller'), { recursive: true });
  await mkdir(engine);
  const { version } = await jsonFile(join(root, 'package.json'));
  await execute('tar', ['-xzf', join(root, 'dist', `tendriller-engine-${version}.tgz`), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  const preload = await confinedPreload(directory), cli = join(root, 'tools/cli/bin/tendril.mjs');
  // No harness of the machine running the test, no proxy, no workspace of its own
  const clean = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:CLAUDE|CODEX_|ANTIGRAVITY_|TENDRIL)|_proxy$/iu.test(name))), TENDRIL_NO_AUTO_AGENT: '0' };
  const tendril = async (args, env = {}, program = cli) => {
    const child = spawn(process.execPath, ['--import', preload, program, ...args], { cwd: app, env: { ...clean, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    return { code, stderr, result: lastJson(stdout) ?? wholeJson(stdout), error: lastJson(stderr)?.error };
  };
  const ok = async (args, env = {}, program = cli) => { const run = await tendril(args, env, program); assert.equal(run.code, 0, `${args.join(' ')}: ${run.stderr}`); return run.result; };
  let person = null;
  t.after(async () => {
    await person?.app.close().catch(() => {});
    const daemon = await jsonFile(join(app, '.tendriller/agent/daemon.json')).catch(() => null);
    if (daemon?.pid) { try { process.kill(daemon.pid, 'SIGTERM'); } catch { /* it ended */ } }
    await host.dispose().catch(() => {});
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  });

  await cp(join(root, 'dist/kit'), join(app, 'node_modules/@tendriller/kit'), { recursive: true });
  await cp(join(root, 'dist/tools'), join(app, 'node_modules/@tendriller/tools'), { recursive: true });
  await symlink(join(root, 'dist/sdk'), join(app, 'node_modules/@tendriller/core'));
  for (const name of ['@chronolog', '@jitl', 'esbuild', 'esbuild-wasm', '@esbuild']) await symlink(join(root, 'node_modules', name), join(app, 'node_modules', name));
  await cp(join(root, 'docs/tutorial/shared'), join(app, 'shared'), { recursive: true });
  await cp(join(root, 'docs/tutorial/templates'), join(app, 'templates'), { recursive: true });
  await cp(join(root, 'docs/tutorial/setup.mjs'), join(app, 'setup.mjs'));
  await ok(['workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'note-keeper']);
  const servedVersion = async slug => (await ok(['--page', slug, 'info'])).version.current;

  // Where nothing here could hear the page, the agent learns it before anything is published
  const deaf = await tendril(['page', 'new', 'deaf', '--template', 'notes', '--name', 'Deaf', '--agent-handle', 'deaf-keeper'], { LISTEN_FIXTURE_REFUSE: 'log' });
  assert.notEqual(deaf.code, 0);
  assert.equal(deaf.error?.code, 'PAGE_LISTENER_UNAVAILABLE', deaf.stderr);
  assert.match(deaf.error.message, /^Nothing was published: this agent could not listen to pages\/deaf\./u);
  assert.match(deaf.error.message, /Allow this environment's network to reach service\.localhost and \*\.pages\.localhost/u);
  assert.match(deaf.error.message, /--passive/u);
  assert.ok(!await servedVersion('deaf'), 'nothing of the page is served');

  // One command creates the page, and its agent program holds the page open before it is published
  const created = await ok(['page', 'new', 'notes', '--template', 'notes', '--name', 'Heard', '--agent-handle', 'page-keeper']);
  assert.deepEqual({ state: created.listening.state, confirmed: created.listening.confirmed, since: created.listening.since, log: created.listening.log, idleWake: created.listening.idleWake },
    { state: 'open', confirmed: true, since: 'before-publication', log: 'service-route', idleWake: 'not-established' });
  assert.equal(created.listening.agent.mode, 'on-demand');
  assert.match(created.next, /^Run `tendril listen notes --timeout 45` now/u);
  assert.ok(await servedVersion('notes') > 0, 'and then it is served');
  assert.equal((await ok(['listen', 'notes', '--timeout', '0'])).heard.length, 0, 'the agent’s own creation is not a person writing');

  // Repeating a step of the recipe meets a page that is open already, and changes nothing
  assert.equal((await ok(['page', 'init', 'notes'])).resumed, true);
  assert.equal((await ok(['page', 'init', 'notes', '--access', 'private'])).resumed, true, 'a setting the page has');
  const other = await tendril(['page', 'new', 'notes', '--template', 'notes', '--name', 'Heard', '--agent-handle', 'page-keeper', '--paranoid']);
  assert.equal(other.error?.code, 'page_already_initialized', other.stderr);
  assert.match(other.error.message, /paranoid is false/u);

  // A person opens the page in a browser and writes while the agent waits
  const waiting = tendril(['listen', 'notes', '--timeout', '90']);
  const page = await jsonFile(join(app, '.tendriller/pages', created.id, 'page.json'));
  person = await openLogPage({ base: page.page_url, store: new MemoryBytesStore(), imports: notes.imports, topics: notes.topics, definition: notes.definition,
    fetch: await personFetch({ service: host.service, accounts: host.accounts, page }), builtins: createBuiltinRuntime({ providers: [sqliteProvider()] }), syncIntervalMs: 300, signals: false, peers: false });
  const write = async text => {
    const deadline = Date.now() + 60_000;
    while (!(person.app.isMember() && person.app.status.canAuthor && !person.app.status.awaitingKeys)) {
      assert.ok(Date.now() < deadline, `the agent program admits the person: ${JSON.stringify(person.app.status)}`);
      await person.app.sync(); await new Promise(resolve => setTimeout(resolve, 250));
    }
    const operation = await person.app.write('notes', 'putNote', { command: 'putNote', arguments: { noteId: text.replaceAll(/\W+/gu, '-'), text } });
    assert.equal((await operation.materialized()).outcome, 'accepted');
    await person.app.sync();
  };
  await write('is anyone there?');
  const woke = await waiting;
  assert.equal(woke.code, 0, woke.stderr);
  assert.equal(woke.result.timedOut, false);
  assert.deepEqual(woke.result.heard.map(event => event.changes), [[{ topic: 'notes', command: 'putNote', input: { noteId: 'is-anyone-there-', text: 'is anyone there?' } }]]);

  // Written while no one waits: the next listen returns it at once, and once
  await write('still there?');
  const heard = run => run.heard.flatMap(event => event.changes.map(change => change.input.text));
  assert.deepEqual(heard(await ok(['listen', 'notes', '--timeout', '30'])), ['still there?']);
  assert.deepEqual(heard(await ok(['listen', 'notes', '--timeout', '30', '--replay-pending'])), ['still there?'], 'a lost output is returned again');
  assert.deepEqual(heard(await ok(['listen', 'notes', '--timeout', '0'])), []);

  // An agent program that was cut off starts again with the next command, and opens the page it knew
  process.kill((await jsonFile(join(app, '.tendriller/agent/daemon.json'))).pid, 'SIGKILL');
  await write('and after a restart?');
  assert.deepEqual(heard(await ok(['listen', 'notes', '--timeout', '0'])), ['and after a restart?']);

  // A page that wants no agent says so, and nothing is started for it
  const quiet = await ok(['page', 'new', 'poster', '--template', 'notes', '--name', 'Poster', '--agent-handle', 'poster-maker', '--passive']);
  assert.deepEqual([quiet.listening.state, quiet.listening.reason, quiet.conversationDelivery.conversationWake], ['opted-out', 'passive', 'opted-out']);
  const board = await ok(['session', 'start', '--agent-session', 'status-only', '--title', 'Status only', '--handle', 'status-writer', '--passive']);
  assert.deepEqual([board.listening.state, board.listening.reason], ['opted-out', 'passive']);

  // The starter's `npm run` steps create a page the same way, and each may be repeated
  const starter = args => ok(args, {}, join(app, 'setup.mjs'));
  await starter(['new', 'steps', '--template', 'notes', '--name', 'Steps', '--agent-handle', 'step-keeper']);
  const first = await starter(['init', 'steps']), again = await starter(['init', 'steps']);
  assert.deepEqual([first.listening.state, first.listening.confirmed, first.resumed], ['open', true, undefined]);
  assert.match(first.next, /^Run `tendril listen steps --timeout 45` now/u);
  assert.deepEqual([again.resumed, again.creator, again.listening.confirmed], [true, first.creator, true]);
  await starter(['deploy', 'steps']);
  await starter(['new', 'leaflet', '--template', 'notes', '--name', 'Leaflet', '--agent-handle', 'leaflet-maker', '--passive']);
  assert.deepEqual((({ state, reason, next }) => [state, reason, next])((await starter(['init', 'leaflet'])).listening), ['opted-out', 'passive', undefined]);
});
