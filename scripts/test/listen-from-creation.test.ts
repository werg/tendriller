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
import { openLogPage, type OpenedLogPage } from '../../session/log-page.ts';
import * as notes from '../../docs/tutorial/templates/notes/domain.ts';
import { createLocalDispatcher, FIXTURE_OWNER, startPackedHost as startPackedHostImpl } from '../first-app-fixture.ts';
import { freePort } from '../lib/free-port.ts';
import { confinedPreload, lastJson, personFetch, wholeJson } from './helpers/confined-agent.ts';
import { present } from './helpers/present.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

interface PackedHostOptions {
  root: string;
  engine: string;
  directory: string;
  port: number;
}

interface TendrilError {
  code?: string;
  message?: string;
}

interface TendrilResult {
  code: number | null;
  stderr: string;
  result: Record<string, unknown> | null;
  error: TendrilError | undefined;
}

interface HeardChange {
  topic: string;
  command: string;
  input: { noteId?: string; text: string };
}

interface HeardEvent {
  changes: HeardChange[];
}

interface ListenResult {
  timedOut?: boolean;
  heard: HeardEvent[];
}

interface CreatedPageResult {
  id: string;
  next: string;
  listening: {
    state: string;
    confirmed?: boolean;
    since?: string;
    log?: string;
    idleWake?: string;
    reason?: string;
    next?: string;
    agent?: { mode: string };
  };
  conversationDelivery: { conversationWake: string };
  resumed?: boolean;
  creator?: unknown;
}

const startPackedHost = startPackedHostImpl as unknown as (options: PackedHostOptions) => ReturnType<typeof startPackedHostImpl>;
const root = fileURLToPath(new URL('../../', import.meta.url));
const execute = promisify(execFile);
const PORT = await freePort();
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

test('an agent hears its page from creation, through the service when its network refuses the page host', { timeout: 900_000 }, async t => {
  const directory = ownedTempDir('tlisten-');
  const app = join(directory, 'workspace');
  const engine = join(directory, 'engine');
  await mkdir(join(app, 'node_modules/@tendriller'), { recursive: true });
  await mkdir(engine);
  const { version } = await jsonFile<{ version: string }>(join(root, 'package.json'));
  await execute('tar', ['-xzf', join(root, 'dist', `tendriller-engine-${version}.tgz`), '-C', engine]);
  const host = await startPackedHost({ root, engine, directory, port: PORT });
  const preload = await confinedPreload(directory);
  const cli = join(root, 'tools/cli/bin/tendril.ts');
  // No harness of the machine running the test, no proxy, no workspace of its own
  const clean: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:CLAUDE|CODEX_|ANTIGRAVITY_|TENDRIL)|_proxy$/iu.test(name))),
    TENDRIL_NO_AUTO_AGENT: '0',
  };
  const tendril = async (args: string[], env: NodeJS.ProcessEnv = {}, program = cli): Promise<TendrilResult> => {
    const child = spawn(process.execPath, ['--import', preload, program, ...args], {
      cwd: app,
      env: { ...clean, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk; });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk; });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const parsedErr = lastJson(stderr) as { error?: TendrilError } | null;
    return { code, stderr, result: (lastJson(stdout) ?? wholeJson(stdout)) as Record<string, unknown> | null, error: parsedErr?.error };
  };
  const ok = async <T = Record<string, unknown>>(args: string[], env: NodeJS.ProcessEnv = {}, program = cli): Promise<T> => {
    const run = await tendril(args, env, program);
    assert.equal(run.code, 0, `${args.join(' ')}: ${run.stderr}`);
    return run.result as T;
  };
  const people: OpenedLogPage[] = [];
  t.after(async () => {
    for (const person of people) await person.app.close().catch(() => {});
    const daemon = await jsonFile<{ pid?: number }>(join(app, '.tendriller/agent/daemon.json')).catch(() => null);
    if (daemon?.pid) {
      try { process.kill(daemon.pid, 'SIGTERM'); process.kill(daemon.pid, 'SIGCONT'); } catch { /* it ended */ }
    }
    await host.dispose().catch(() => {});
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  });

  await cp(join(root, 'dist/kit'), join(app, 'node_modules/@tendriller/kit'), { recursive: true });
  await cp(join(root, 'dist/tools'), join(app, 'node_modules/@tendriller/tools'), { recursive: true });
  await symlink(join(root, 'dist/sdk'), join(app, 'node_modules/@tendriller/core'));
  for (const name of ['@chronolog', 'esbuild', 'esbuild-wasm', '@esbuild']) {
    await symlink(join(root, 'node_modules', name), join(app, 'node_modules', name));
  }
  await cp(join(root, 'docs/tutorial/shared'), join(app, 'shared'), { recursive: true });
  await cp(join(root, 'docs/tutorial/templates'), join(app, 'templates'), { recursive: true });
  await cp(join(root, 'docs/tutorial/setup.ts'), join(app, 'setup.ts'));
  await ok(['workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'note-keeper']);
  const servedVersion = async (slug: string): Promise<number | undefined> =>
    (await ok<{ version: { current?: number } }>(['--page', slug, 'info'])).version.current;

  // Where nothing here could hear the page, the agent learns it before anything is published
  const deaf = await tendril(['page', 'new', 'deaf', '--template', 'notes', '--name', 'Deaf', '--agent-handle', 'deaf-keeper'], { LISTEN_FIXTURE_REFUSE: 'log' });
  assert.notEqual(deaf.code, 0);
  assert.equal(deaf.error?.code, 'PAGE_LISTENER_UNAVAILABLE', deaf.stderr);
  assert.match(deaf.error?.message ?? '', /^Nothing was published: this agent could not listen to pages\/deaf\./u);
  assert.match(deaf.error?.message ?? '', /Allow this environment's network to reach service\.localhost and \*\.pages\.localhost/u);
  assert.match(deaf.error?.message ?? '', /--passive/u);
  assert.ok(!(await servedVersion('deaf')), 'nothing of the page is served');

  // One command creates the page, and returns once its agent program holds the page open
  const created = await ok<CreatedPageResult>(['page', 'new', 'notes', '--template', 'notes', '--name', 'Heard', '--agent-handle', 'page-keeper']);
  assert.deepEqual(
    {
      state: created.listening.state,
      confirmed: created.listening.confirmed,
      since: created.listening.since,
      log: created.listening.log,
      idleWake: created.listening.idleWake,
    },
    { state: 'open', confirmed: true, since: 'creation', log: 'service-route', idleWake: 'not-established' },
  );
  assert.equal(created.listening.agent?.mode, 'on-demand');
  assert.match(created.next, /^Run `tendril listen notes --stay` now/u);
  assert.ok(((await servedVersion('notes')) ?? 0) > 0, 'and then it is served');
  assert.equal((await ok<ListenResult>(['listen', 'notes', '--timeout', '0'])).heard.length, 0, 'the agent’s own creation is not a person writing');

  // A person opens the page in a browser and writes, once the agent program has let them in
  const visit = async (id: string): Promise<(text: string) => Promise<void>> => {
    const page = await jsonFile<{ id: string; page_url: string }>(join(app, '.tendriller/pages', id, 'page.json'));
    const person = await openLogPage({
      base: page.page_url,
      store: new MemoryBytesStore(),
      imports: notes.imports,
      topics: notes.topics,
      definition: notes.definition,
      fetch: await personFetch({ service: host.service, accounts: present(host.accounts) as unknown as Parameters<typeof personFetch>[0]['accounts'], page }),
      builtins: createBuiltinRuntime({ providers: [sqliteProvider()] }),
      syncIntervalMs: 300,
      signals: false,
      peers: false,
    });
    people.push(person);
    return async text => {
      const deadline = Date.now() + 60_000;
      while (!(person.app.isMember() && person.app.status.canAuthor && !person.app.status.awaitingKeys)) {
        assert.ok(Date.now() < deadline, `the agent program admits the person: ${JSON.stringify(person.app.status)}`);
        await person.app.sync();
        await new Promise<void>(resolve => setTimeout(resolve, 250));
      }
      const operation = await person.app.write('notes', 'putNote', { command: 'putNote', arguments: { noteId: text.replaceAll(/\W+/gu, '-'), text } });
      assert.equal((await operation.materialized()).outcome, 'accepted');
      await person.app.sync();
    };
  };
  const heard = (run: ListenResult): string[] => run.heard.flatMap(event => event.changes.map(change => change.input.text));

  // A page shows before the agent program has opened it. Who is there first is heard all the same
  const record = join(app, '.tendriller/agent/daemon.json'), agentProgram = (await jsonFile<{ pid: number }>(record)).pid;
  let finished = false;
  const creating = ok<CreatedPageResult>(['page', 'new', 'early', '--template', 'notes', '--name', 'Early', '--agent-handle', 'early-keeper'], { LISTEN_FIXTURE_STOP: record }).finally(() => { finished = true; });
  creating.catch(() => {}); // awaited below
  const shownBy = Date.now() + 120_000;
  while (!await servedVersion('early').catch(() => 0)) {
    assert.ok(!finished && Date.now() < shownBy, 'the page is served before the agent program holds it');
    await new Promise<void>(resolve => setTimeout(resolve, 500));
  }
  const early = JSON.parse(await readFile(join(app, 'tendriller.json'), 'utf8')) as { pages: Record<string, { id: string }> };
  const firstWords = (await visit(early.pages.early.id))('am I the first?');
  assert.equal(finished, false, 'the command waits for the agent program');
  process.kill(agentProgram, 'SIGCONT');
  assert.equal((await creating).listening.confirmed, true);
  await firstWords;
  assert.deepEqual(heard(await ok<ListenResult>(['listen', 'early', '--timeout', '30'])), ['am I the first?']);

  // Repeating a step of the recipe meets a page that is open already, and changes nothing
  assert.equal((await ok<CreatedPageResult>(['page', 'init', 'notes'])).resumed, true);
  assert.equal((await ok<CreatedPageResult>(['page', 'init', 'notes', '--access', 'private'])).resumed, true, 'a setting the page has');
  const other = await tendril(['page', 'new', 'notes', '--template', 'notes', '--name', 'Heard', '--agent-handle', 'page-keeper', '--paranoid']);
  assert.equal(other.error?.code, 'page_already_initialized', other.stderr);
  assert.match(other.error?.message ?? '', /paranoid is false/u);

  // A person writes while the agent waits
  const waiting = tendril(['listen', 'notes', '--timeout', '90']);
  const write = await visit(created.id);
  await write('is anyone there?');
  const woke = await waiting;
  assert.equal(woke.code, 0, woke.stderr);
  const wokeResult = woke.result as unknown as ListenResult;
  assert.equal(wokeResult.timedOut, false);
  assert.deepEqual(
    wokeResult.heard.map(event => event.changes),
    [[{ topic: 'notes', command: 'putNote', input: { noteId: 'is-anyone-there-', text: 'is anyone there?' } }]],
  );

  // Written while no one waits: the next listen returns it at once, and once
  await write('still there?');
  assert.deepEqual(heard(await ok<ListenResult>(['listen', 'notes', '--timeout', '30'])), ['still there?']);
  assert.deepEqual(heard(await ok<ListenResult>(['listen', 'notes', '--timeout', '30', '--replay-pending'])), ['still there?'], 'a lost output is returned again');
  assert.deepEqual(heard(await ok<ListenResult>(['listen', 'notes', '--timeout', '0'])), []);

  // Where nothing wakes the agent it stays on the page, round after round
  type Round = ListenResult & { repeated?: boolean; stay: { state: string; reason?: string; round?: number } };
  const stay = (...more: string[]) => ok<Round>(['listen', 'notes', '--stay', '--agent-session', 'staying', ...more]);
  const staying = stay('--timeout', '60');
  await write('do you stay?');
  const round = await staying;
  assert.deepEqual([heard(round), round.stay.state, round.stay.round], [['do you stay?'], 'on', 2]);
  const lost = await stay('--round', '1', '--timeout', '30');
  assert.deepEqual([heard(lost), lost.repeated], [['do you stay?'], true], 'a round whose output was lost');
  const empty = await stay('--round', '2', '--timeout', '2');
  assert.deepEqual([heard(empty), empty.timedOut, empty.stay.round], [[], true, 3]);
  const left = await ok<Round>(['listen', 'notes', '--leave', '--agent-session', 'staying']);
  assert.deepEqual([left.stay.state, left.stay.reason], ['ended', 'left']);

  // An agent program that was cut off starts again with the next command, and opens the page it knew
  const daemon = await jsonFile<{ pid: number }>(join(app, '.tendriller/agent/daemon.json'));
  process.kill(daemon.pid, 'SIGKILL');
  await write('and after a restart?');
  assert.deepEqual(heard(await ok<ListenResult>(['listen', 'notes', '--timeout', '0'])), ['and after a restart?']);

  // A page that wants no agent says so, and nothing is started for it
  const quiet = await ok<CreatedPageResult>(['page', 'new', 'poster', '--template', 'notes', '--name', 'Poster', '--agent-handle', 'poster-maker', '--passive']);
  assert.deepEqual([quiet.listening.state, quiet.listening.reason, quiet.conversationDelivery.conversationWake], ['opted-out', 'passive', 'opted-out']);
  const board = await ok<CreatedPageResult>(['session', 'start', '--agent-session', 'status-only', '--title', 'Status only', '--handle', 'status-writer', '--passive']);
  assert.deepEqual([board.listening.state, board.listening.reason], ['opted-out', 'passive']);

  // The starter's `npm run` steps create a page the same way, and each may be repeated
  const starter = <T = CreatedPageResult>(args: string[]) => ok<T>(args, {}, join(app, 'setup.ts'));
  await starter(['new', 'steps', '--template', 'notes', '--name', 'Steps', '--agent-handle', 'step-keeper']);
  const first = await starter<CreatedPageResult>(['init', 'steps']);
  const again = await starter<CreatedPageResult>(['init', 'steps']);
  assert.deepEqual([first.listening.state, first.listening.confirmed, first.resumed], ['open', true, undefined]);
  assert.match(first.next, /^Run `tendril listen steps --stay` now/u);
  assert.deepEqual([again.resumed, again.creator, again.listening.confirmed], [true, first.creator, true]);
  await starter(['deploy', 'steps']);
  await starter(['new', 'leaflet', '--template', 'notes', '--name', 'Leaflet', '--agent-handle', 'leaflet-maker', '--passive']);
  assert.deepEqual(
    (({ state, reason, next }) => [state, reason, next])((await starter<CreatedPageResult>(['init', 'leaflet'])).listening),
    ['opted-out', 'passive', undefined],
  );
});
