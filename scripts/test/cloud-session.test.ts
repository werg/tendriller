// A cloud session end to end: a page made with `tendril session start` in one container, whose machine
// then goes away, and taken up in the next one with `tendril listen`. The packed workerd host, the real CLI and agent
// program, a person's `openLogPage` client, and a network that refuses every page host.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { createBuiltinRuntime, MemoryBytesStore, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.ts';
import * as notes from '../../docs/tutorial/templates/notes/domain.ts';
import { createLocalDispatcher, FIXTURE_OWNER, startPackedHost as startPackedHostImpl } from '../first-app-fixture.ts';
import { freePort } from '../lib/free-port.ts';
import { confinedPreload, lastJson, personFetch, wholeJson } from './helpers/confined-agent.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { present } from './helpers/present.ts';

type StartPackedHost = (options: { root: string; engine: string; directory: string; port: number }) => ReturnType<typeof startPackedHostImpl>;
const startPackedHost = startPackedHostImpl as unknown as StartPackedHost;
const root = fileURLToPath(new URL('../../', import.meta.url));
const execute = promisify(execFile);
const PORT = await freePort();
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

interface HeardEvent {
  changes: Array<{ input: { text: string } }>;
}

interface CommandResult {
  code: number | null;
  stderr: string;
  result: Record<string, unknown> | null;
  error: { code?: string } | undefined;
}

interface StartResult {
  agent: { state: string; id: string };
  kept: { state: string };
  page: { state: string; id: string; open_url?: string; source?: string };
  listening: { state: string; confirmed: boolean; log: string; idleWake: string };
  workspace: string;
  next: string;
  heard: HeardEvent[];
  mayBeAnswered?: boolean;
}

test('a cloud session sets a page up, and the next container takes it up again', { timeout: 900_000 }, async t => {
  const directory = ownedTempDir('tcloud-'), engine = join(directory, 'engine'), kit = join(directory, 'cli'), folder = join(directory, 'project-files', 'tendriller');
  await mkdir(engine);
  const { version } = await jsonFile<{ version: string }>(join(root, 'package.json'));
  await execute('tar', ['-xzf', join(root, 'dist', `tendriller-engine-${version}.tgz`), '-C', engine]);
  // Cleanup is registered before the host starts: a host left running keeps the test file from ever ending
  let person: Awaited<ReturnType<typeof openLogPage>> | null = null;
  let host: Awaited<ReturnType<typeof startPackedHost>> | null = null;
  const workspaceOf = (name: string): string => join(directory, name, '.local/share/tendriller/workspace');
  const daemon = (name: string): Promise<{ pid?: number } | null> =>
    jsonFile<{ pid?: number }>(join(workspaceOf(name), '.tendriller/agent/daemon.json')).catch(() => null);
  t.after(async () => {
    await person?.app.close().catch(() => {});
    for (const name of ['first', 'second']) {
      const { pid } = await daemon(name) ?? {};
      if (pid) { try { process.kill(pid, 'SIGTERM'); } catch { /* it ended */ } }
    }
    await host?.dispose().catch(() => {});
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  });
  host = await startPackedHost({ root, engine, directory, port: PORT });
  const preload = await confinedPreload(directory);
  // The CLI with its kit beside it, as an installation has them: the workspaces hold neither
  const modules = join(kit, 'node_modules'), cli = join(modules, '@tendriller/tools/bin/tendril.mjs');
  await mkdir(join(modules, '@tendriller'), { recursive: true });
  await cp(join(root, 'dist/kit'), join(modules, '@tendriller/kit'), { recursive: true });
  await cp(join(root, 'dist/tools'), join(modules, '@tendriller/tools'), { recursive: true });
  await symlink(join(root, 'dist/sdk'), join(modules, '@tendriller/core'));
  for (const name of ['@chronolog', 'esbuild', 'esbuild-wasm', '@esbuild']) await symlink(join(root, 'node_modules', name), join(modules, name));

  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:CLAUDE|CODEX_|ANTIGRAVITY_|TENDRIL|XDG_)|_proxy$/iu.test(name)));
  /** One container: its own home folder, nothing else of the last one's. */
  const container = (name: string) => async (...args: string[]): Promise<CommandResult> => {
    const home = join(directory, name);
    await mkdir(home, { recursive: true });
    const child = spawn(process.execPath, ['--import', preload, cli, ...args], {
      cwd: home,
      stdio: ['ignore', 'pipe', 'pipe'],
      // A command that never ends fails the step that ran it, with its output, not the whole file much later
      timeout: 120_000, killSignal: 'SIGKILL',
      env: { ...clean, HOME: home, TENDRIL_NO_AUTO_AGENT: '0', CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_SESSION_ID: name },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk: Buffer | string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: Buffer | string) => { stderr += chunk; });
    const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    const errObj = lastJson(stderr) as { error?: { code?: string } } | null;
    return { code, stderr, result: (lastJson(stdout) ?? wholeJson(stdout)) as Record<string, unknown> | null, error: errObj?.error };
  };
  const ok = async <T = StartResult>(run: (...args: string[]) => Promise<CommandResult>, ...args: string[]): Promise<T> => {
    const done = await run(...args);
    assert.equal(done.code, 0, `${args.join(' ')}: ${done.stderr}`);
    return done.result as T;
  };
  const first = container('first'), second = container('second');

  const needs = await first('session', 'start', 'notes', '--folder', folder);
  assert.equal(needs.error?.code, 'setup_needed', needs.stderr);
  assert.equal(existsSync(folder), false, 'nothing is made before it can be finished');

  const made = await ok(first, 'session', 'start', 'notes', '--template', 'notes', '--name', 'Shared notes', '--folder', folder,
    '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'note-keeper');
  assert.deepEqual([made.agent.state, made.kept.state, made.page.state, made.listening.state, made.listening.confirmed, made.listening.log, made.listening.idleWake],
    ['registered', 'saved', 'created', 'open', true, 'service-route', 'not-established']);
  assert.equal(made.workspace, workspaceOf('first'));
  assert.ok(made.page.open_url);
  assert.match(made.next, /^\(1\) Give the person open_url/u);
  assert.match(made.next, new RegExp(`wait_for_messages\\(\\{"page":"${made.page.id}"\\}\\)`, 'u'));
  assert.ok(made.next.includes(`add ${host.service}/mcp as a custom connector`), made.next);
  assert.match(made.next, /That is not established for Claude Duet/u);

  const page = await jsonFile<{ page_url: string }>(join(workspaceOf('first'), '.tendriller/pages', made.page.id, 'page.json'));
  person = await openLogPage({
    base: page.page_url, store: new MemoryBytesStore(), imports: notes.imports, topics: notes.topics, definition: notes.definition,
    fetch: await personFetch({ service: host.service, accounts: present(host.accounts) as unknown as Parameters<typeof personFetch>[0]['accounts'], page: { id: made.page.id, ...page } }),
    builtins: createBuiltinRuntime({ providers: [sqliteProvider()] }), syncIntervalMs: 300, signals: false, peers: false,
  });
  const write = async (text: string): Promise<void> => {
    assert.ok(person);
    const deadline = Date.now() + 60_000;
    while (!(person.app.isMember() && person.app.status.canAuthor && !person.app.status.awaitingKeys)) {
      assert.ok(Date.now() < deadline, `the agent program admits the person: ${JSON.stringify(person.app.status)}`);
      await person.app.sync();
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    const operation = await person.app.write('notes', 'putNote', { command: 'putNote', arguments: { noteId: text.replaceAll(/\W+/gu, '-'), text } });
    assert.equal((await operation.materialized()).outcome, 'accepted');
    await person.app.sync();
  };
  const heard = (run: { heard: HeardEvent[] }): string[] => run.heard.flatMap(event => event.changes.map(change => change.input.text));

  // The same command in a later turn: what was written meanwhile
  await write('one');
  const resumed = await ok(first, 'session', 'start', 'notes');
  assert.deepEqual([resumed.agent.state, resumed.page.state, heard(resumed), resumed.mayBeAnswered], ['resumed', 'open', ['one'], undefined], 'the folder is remembered');
  assert.match(resumed.next, /^\(1\) Act on `heard` and answer on the page\./u);

  // The container is gone, with a message heard and perhaps not answered, and another nobody heard
  const { address } = await jsonFile<{ address?: unknown }>(join(workspaceOf('first'), '.tendriller/agent/owner/endpoint.json'));
  const firstDaemon = await daemon('first');
  assert.ok(firstDaemon?.pid);
  process.kill(firstDaemon.pid, 'SIGKILL');
  if (typeof address === 'string') await rm(address, { force: true });
  await rm(workspaceOf('first'), { recursive: true });
  await write('two');
  const restored = await ok<{ restored?: boolean; id: string; heard: HeardEvent[]; mayBeAnswered?: boolean; next: string }>(second, 'listen', 'notes', '--folder', folder, '--timeout', '0');
  assert.deepEqual([restored.restored, restored.id], [true, made.page.id]);
  assert.deepEqual([heard(restored), restored.mayBeAnswered], [['one', 'two'], true]);
  assert.match(restored.next, /An earlier session may have answered some of this/u);
  // The new conversation takes the page as its own; ending it leaves the page as it is
  const taken = await ok(second, 'session', 'start', 'notes');
  assert.deepEqual([taken.agent.state, taken.agent.id, taken.page.id, taken.page.state], ['resumed', made.agent.id, made.page.id, 'open']);
  const ended = await ok<{ slug: string; action: string }>(second, 'session', 'end');
  assert.deepEqual([ended.slug, ended.action], ['notes', 'kept']);
  // It is the same agent, with the page's keys, and any later command saves to the copy
  await writeFile(join(workspaceOf('second'), 'pages/notes/plan.md'), 'next: a heading\n');
  const answer = await ok<Record<string, unknown>>(second, '--page', 'notes', 'command', 'putNote', JSON.stringify({ noteId: 'answer', text: 'three' }), '--operation', 'answer-1', '--wait', 'materialized');
  assert.equal(JSON.stringify(answer).includes('accepted'), true, JSON.stringify(answer));
  assert.equal(await readFile(join(folder, 'pages/notes/plan.md'), 'utf8'), 'next: a heading\n', 'a command on a page saves too');
  await write('four');
  assert.deepEqual(heard(await ok(second, 'listen', 'notes', '--timeout', '30')), ['four']);
  const place = `.tendriller/agent/listening/${made.page.id}.json`;
  assert.deepEqual(await jsonFile(join(folder, place)), await jsonFile(join(workspaceOf('second'), place)));

  // A page of the agent's own source takes the same command twice, before and after the source is there
  const empty = await ok(second, 'session', 'start', 'list', '--name', 'List', '--handle', 'list-keeper', '--access', 'read');
  assert.equal(empty.page.state, 'awaiting-source');
  assert.match(empty.next, /Then run `tendril session start list` again/u);
  assert.ok(empty.page.source);
  await cp(join(root, 'docs/tutorial/templates/notes'), empty.page.source, { recursive: true, filter: from => !/template\.json$|\/dist(?:\/|$)/u.test(from) });
  // The standalone binary finds the kit for a page's modules by itself; plain Node looks above them
  await symlink(modules, join(workspaceOf('second'), 'node_modules'));
  const finished = await ok(second, 'session', 'start', 'list');
  assert.deepEqual([finished.page.id, finished.page.state, finished.listening.confirmed], [empty.page.id, 'created', true]);
  const access = await ok<{ access: string }>(second, 'page', 'access', 'list');
  assert.equal(access.access, 'read', `made as first asked: ${JSON.stringify(access)}`);
  assert.deepEqual([existsSync(join(folder, 'pages/list/page.ts')), existsSync(join(folder, 'node_modules'))], [true, false], 'its source is kept, installed packages are not');

  // Without a page: every page of the agent, and what is new on each
  const all = await ok<{ pages: Array<{ slug: string; listening: { state: string }; heard: unknown[] }> }>(second, 'listen', '--all');
  assert.deepEqual(all.pages.map(item => [item.slug, item.listening.state, item.heard.length]), [['list', 'open', 0], ['notes', 'open', 0]]);
});
