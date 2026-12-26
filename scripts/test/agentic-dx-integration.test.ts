// End-to-end Agentic DX integration tests against the real packed workerd host, real `tendril` CLI,
// real `tendril agent run` daemon, real SQLite-CAS Project Hub, and a real human `openLogPage` client:
// 1. Cold-start discovery (`/.well-known/tendriller.json`, `/.well-known/tendriller-capabilities.json`,
//    `/api/service`, `/api/readiness`, `/llms.txt`) and generic/duplicate `@handle` rejection (`agent_handle_required`).
// 2. Prepare-before-claim delivery, routine-update silence, multi-agent Project Hub selective `@handle`
//    wakeup (`tendril hub wait --handle` waking ONLY the addressed handle, never siblings), real
//    `tendril hub reply --handle`, and receive-route durability across agent restart with zero duplicates.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn, type ChildProcess, type ExecFileException } from 'node:child_process';
import { cp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { defineApplication } from '@chronolog/peer-session';
import { createBuiltinRuntime, MemoryBytesStore, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.ts';
import {
  createProjectHub, projectHubCommands, projectHubImports, projectHubQueries, projectHubTopics,
  type AgentFeed,
} from '../../docs/tutorial/shared/helpers/project-hub.ts';
import { pageClient } from './page-log-fixture.ts';
import {
  createLocalDispatcher, FIXTURE_OWNER, startAgentProgram, startPackedHost, writeLocalNetworkPreload,
  type AgentLine,
} from '../first-app-fixture.ts';
import { freePort } from '../lib/free-port.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { present } from './helpers/present.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const execute = promisify(execFile);
const PORT = await freePort();
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
setGlobalDispatcher(createLocalDispatcher());

const hubDefinition = defineApplication({
  id: 'project-hub',
  version: '1',
  commands: projectHubCommands,
  queries: projectHubQueries,
});

interface AccountsDbLike {
  prepare(sql: string): { run(): Promise<unknown> };
}

async function createHumanFetch(
  serviceOrigin: string,
  pageUrl: string,
  hubId: string,
  ownerToken: string,
  accounts: AccountsDbLike,
): Promise<typeof fetch> {
  await accounts.prepare("UPDATE accounts SET access_mode = 'separate' WHERE id = 'e2e-owner'").run();
  const parsedPage = new URL(pageUrl);
  const keyMatch = /\/s\/([a-z0-9]+)\//u.exec(parsedPage.pathname);
  assert.ok(keyMatch, `expected keyed owner URL, got ${pageUrl}`);
  const authUrl = `${serviceOrigin}/auth/page?tendril=${encodeURIComponent(hubId)}&key=${keyMatch[1]}`;
  const res1 = await fetch(authUrl, {
    redirect: 'manual',
    headers: { cookie: `__Host-tendriller=${ownerToken}` },
  });
  const loc1 = res1.headers.get('location');
  assert.ok((res1.status === 302 || res1.status === 303) && loc1, `expected /auth/page 302/303 redirect, got ${res1.status} ${await res1.text().catch(() => '')}`);
  const res2 = await fetch(new URL(loc1, serviceOrigin).href, { redirect: 'manual' });
  const headerWithList = res2.headers as Headers & { getSetCookie?: () => string[] };
  const singleCookie = res2.headers.get('set-cookie');
  const setCookie = headerWithList.getSetCookie?.() ?? (singleCookie ? [singleCookie] : []);
  const pageCookie = setCookie.map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-tendril='));
  assert.ok(pageCookie, `expected page session cookie from exchange (${res2.status}), got: ${JSON.stringify(setCookie)}`);
  return (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init.headers ?? {});
    if (new URL(url).hostname === parsedPage.hostname) {
      headers.set('cookie', pageCookie);
      headers.set('origin', parsedPage.origin);
      headers.set('sec-fetch-site', 'same-origin');
    }
    return fetch(input, { ...init, headers });
  };
}

interface CliJsonProcessOptions {
  cwd: string;
  preload: string;
  cli: string;
  args: string[];
  env?: Record<string, string | undefined>;
}

interface WaitResultJson {
  handle?: string;
  timedOut?: boolean;
  messages?: Array<{ text: string; operationId: string }>;
}

interface SpawnedCliDone {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  json: WaitResultJson | null;
}

interface SpawnedCli {
  child: ChildProcess;
  done: Promise<SpawnedCliDone>;
  readonly exited: boolean;
  kill(): void;
}

function spawnCliJson({ cwd, preload, cli, args, env = {} }: CliJsonProcessOptions): SpawnedCli {
  const child = spawn(process.execPath, ['--import', preload, cli, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const done = new Promise<SpawnedCliDone>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      let json: WaitResultJson | null = null;
      try { json = JSON.parse(stdout.trim()) as WaitResultJson; } catch { json = null; }
      resolve({ code, signal, stdout, stderr, json });
    });
  });
  let exited = false;
  void done.finally(() => { exited = true; });
  return {
    child,
    done,
    get exited() { return exited; },
    kill: () => { try { child.kill('SIGTERM'); } catch { /* already exited */ } },
  };
}

// The CLI may print progress lines ({"progress":…}) before its one result line; the result is the
// last JSON line that is not a progress report.
function lastResult(text: string): Record<string, unknown> | null {
  const lines = String(text).trim().split('\n').map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value: unknown = JSON.parse(lines[i]);
      if (!(value && typeof value === 'object' && 'progress' in value && Object.keys(value).length === 1)) {
        return value as Record<string, unknown>;
      }
    } catch { /* not JSON */ }
  }
  return null;
}

interface Op {
  materialized(): Promise<{ outcome: string }>;
}

interface RunCliOptions {
  cwd: string;
  preload: string;
  cli: string;
  args: string[];
  expectFail?: boolean;
  timeout?: number;
}

interface RunCliResult {
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
  code?: number | string | null;
  error?: Record<string, unknown> | null;
}

interface CliErrorPayload {
  error?: { code?: string; message?: string };
}

async function runCli({ cwd, preload, cli, args, expectFail = false, timeout = 120_000 }: RunCliOptions): Promise<RunCliResult> {
  try {
    const { stdout, stderr } = await execute(process.execPath, ['--import', preload, cli, ...args], {
      cwd,
      timeout,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (expectFail) assert.fail(`Expected CLI failure for: ${args.join(' ')}, got stdout: ${stdout}`);
    return { stdout, stderr, json: lastResult(stdout) };
  } catch (caught) {
    const error = caught as ExecFileException & { stdout?: string; stderr?: string };
    if (!expectFail) {
      throw new Error(`CLI failed (${args.join(' ')}): ${error.stderr || error.stdout || error.message}`);
    }
    const parsedErr = lastResult(String(error.stderr ?? ''));
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '', json: null, error: parsedErr };
  }
}

// One dependent scenario on the packed workerd host: two `tendril agent run` starts and some fifteen
// CLI processes, each a fresh Node start. It takes about 50 s on an idle machine and about 2.5 times
// that at gate load. The phases build on each other, and most of the cost is the host, workspace and
// hub setup they share, so splitting would repeat it. test:ci runs this file alone with a 300 s limit.
test('Agentic DX E2E: discovery, handle guardrails, prepare-before-claim, selective @handle wakeup & restart durability', { timeout: 280_000 }, async (t) => {
  const directory = ownedTempDir('tagent-dx-');
  const app = join(directory, 'workspace');
  const engine = join(directory, 'engine');
  const repoDir = join(directory, 'sample-repo');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const version = (await jsonFile<{ version: string }>(join(root, 'package.json'))).version;
  const engineArchive = join(root, 'dist', `tendriller-engine-${version}.tgz`);
  await execute('tar', ['-xzf', engineArchive, '-C', engine]);

  const host = await startPackedHost({ root, engine, directory, port: PORT });
  let agent: ReturnType<typeof startAgentProgram> | null = null;
  let humanApp: Awaited<ReturnType<typeof openLogPage>>['app'] | null = null;
  const spawnedWaiters: SpawnedCli[] = [];
  t.after(async () => {
    for (const w of spawnedWaiters) w.kill();
    await humanApp?.close().catch(() => {});
    await agent?.stop().catch(() => {});
    await host.dispose().catch(() => {});
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  });

  // 1. Cold-start discovery & readiness contract on the real packed host.
  const [readinessRes, serviceRes, wellKnownRes, capsRes, llmsRes] = await Promise.all([
    fetch(`${host.service}/api/readiness`),
    fetch(`${host.service}/api/service`),
    fetch(`${host.service}/.well-known/tendriller.json`),
    fetch(`${host.service}/.well-known/tendriller-capabilities.json`),
    fetch(`${host.service}/llms.txt`),
  ]);
  assert.equal(readinessRes.status, 200);
  assert.equal(serviceRes.status, 200);
  assert.equal(wellKnownRes.status, 200);
  assert.equal(capsRes.status, 200);
  assert.equal(llmsRes.status, 200);

  const readiness = await readinessRes.json() as { mode?: string; creation?: { available?: boolean } };
  const service = await serviceRes.json() as { serviceOrigin?: string; origin?: string };
  const wellKnown = await wellKnownRes.json() as { starter?: unknown };
  const caps = await capsRes.json() as { capabilities?: unknown[] };
  const llms = await llmsRes.text();

  assert.equal(readiness.mode, 'open', 'host readiness must advertise open creation');
  assert.equal(readiness.creation?.available, true);
  assert.equal(service.serviceOrigin ?? service.origin ?? host.service, host.service);
  assert.ok(typeof wellKnown.starter === 'string' && wellKnown.starter.includes('/downloads/tendriller-first-app.tgz'), JSON.stringify(wellKnown));
  assert.ok(Array.isArray(caps.capabilities) && caps.capabilities.length > 0, 'capability catalog must list capabilities');
  assert.match(llms, /\/api\/readiness|\/\.well-known\/tendriller\.json/u, '/llms.txt must direct agents to discovery');

  // Wire lightweight workspace directly to built packages & templates (zero npm install overhead).
  await mkdir(join(app, 'node_modules/@tendriller'), { recursive: true });
  await cp(join(root, 'dist/kit'), join(app, 'node_modules/@tendriller/kit'), { recursive: true });
  await symlink(join(root, 'dist/sdk'), join(app, 'node_modules/@tendriller/core'));
  await symlink(join(root, 'node_modules/@chronolog'), join(app, 'node_modules/@chronolog'));
  await symlink(join(root, 'node_modules/@jitl'), join(app, 'node_modules/@jitl'));
  await symlink(join(root, 'node_modules/esbuild'), join(app, 'node_modules/esbuild'));
  await symlink(join(root, 'node_modules/@esbuild'), join(app, 'node_modules/@esbuild'));
  await cp(join(root, 'docs/tutorial/shared'), join(app, 'shared'), { recursive: true });
  await cp(join(root, 'docs/tutorial/templates'), join(app, 'templates'), { recursive: true });
  await execute('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execute('git', ['config', 'user.email', 'dev@example.test'], { cwd: repoDir });
  await execute('git', ['config', 'user.name', 'Dev'], { cwd: repoDir });
  await execute('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repoDir });

  const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
  const cli = join(root, 'tools/cli/bin/tendril.ts');

  // 2. Generic & duplicate @handle guardrails enforced by the real CLI + host registration.
  for (const badHandle of ['agent', 'default', 'personal-agent']) {
    const rejected = await runCli({
      cwd: app, preload, cli, expectFail: true,
      args: ['workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', badHandle],
    });
    const payload = rejected.error as CliErrorPayload | null;
    assert.equal(payload?.error?.code, 'invalid_agent_handle', `generic handle "${badHandle}" must be rejected with invalid_agent_handle, got: ${rejected.stderr}`);
    assert.match(payload?.error?.message ?? '', /too generic/iu);
  }

  const initWs = await runCli({
    cwd: app, preload, cli,
    args: ['workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', 'hub-coordinator'],
  });
  assert.ok(initWs.json, 'workspace init must return JSON');

  // Create primary Project Hub page with distinct handle; verify duplicate handle on a 2nd page is refused!
  const createdHub = await runCli({
    cwd: app, preload, cli,
    args: ['page', 'new', 'hub', '--template', 'project-hub', '--name', 'DX Command Center', '--agent-handle', 'hub-coordinator'],
  });
  assert.ok(typeof createdHub.json?.id === 'string', JSON.stringify(createdHub.json));
  const hubId = createdHub.json.id;

  const dupHandle = await runCli({
    cwd: app, preload, cli, expectFail: true,
    args: ['page', 'new', 'notes-dup', '--template', 'notes', '--name', 'Dup Handle'],
  });
  const dupPayload = dupHandle.error as CliErrorPayload | null;
  assert.equal(dupPayload?.error?.code, 'agent_handle_required', `reusing handle across a second page must fail with agent_handle_required: ${dupHandle.stderr}`);

  // 3. Prepare-before-claim: initialize & publish the Project Hub BEFORE any human opens it,
  //    then start `tendril agent run` so the agent is online to admit and key the human's first device.
  await runCli({ cwd: app, preload, cli, args: ['page', 'init', 'hub'] });
  await runCli({ cwd: app, preload, cli, args: ['page', 'publish', 'hub'] });

  const pageRecord = await jsonFile<{ page_url: string }>(join(app, '.tendriller/pages', hubId, 'page.json'));
  const pageUrl = pageRecord.page_url;
  const events: AgentLine[] = [];
  agent = startAgentProgram({ cwd: app, preload, cli, events });
  await agent.waitFor((value: AgentLine) => value.page === hubId && value.canAuthor === true, 'agent online and keyed on hub', 60_000);

  // Human claims & opens the prepared page URL via real /auth/page -> /_tendril/auth/exchange;
  // the running agent admits & keys them automatically.
  const humanFetch = await createHumanFetch(host.service, pageUrl, hubId, FIXTURE_OWNER.token, present(host.accounts) as unknown as AccountsDbLike);
  const builtins = createBuiltinRuntime({ providers: [sqliteProvider()] });
  const humanOpened = await openLogPage({
    base: pageUrl.endsWith('/') ? pageUrl : `${pageUrl}/`,
    store: new MemoryBytesStore(),
    imports: projectHubImports,
    topics: projectHubTopics,
    definition: hubDefinition,
    fetch: humanFetch,
    builtins,
    syncIntervalMs: 300,
    signals: false,
  });
  humanApp = humanOpened.app;
  const humanSession = pageClient(humanOpened, hubDefinition);
  const humanHub = createProjectHub(humanSession);

  // Wait until the running agent finishes admitting & delivering the private group key to the human.
  const keyDeadline = Date.now() + 30_000;
  while (!humanSession.status?.canAuthor && Date.now() < keyDeadline) {
    await humanApp.sync().catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(humanSession.status?.canAuthor, true, 'human opening prepared page must be admitted & keyed automatically by running agent');

  // 4. Register two distinct agent sessions sharing the hub (`review-pilot` and `build-captain`).
  await runCli({
    cwd: app, preload, cli,
    args: ['hub', 'join', '--page', 'hub', '--repo', repoDir, '--agent-session', 's-review', '--handle', 'review-pilot', '--harness', 'codex', '--title', 'Lockfile review', '--channel', 'main'],
  });
  await runCli({
    cwd: app, preload, cli,
    args: ['hub', 'join', '--page', 'hub', '--repo', repoDir, '--agent-session', 's-build', '--handle', 'build-captain', '--harness', 'antigravity', '--title', 'Release build', '--channel', 'main'],
  });
  // Wait for both hub-join commands to sync from the daemon to the log service and materialize in humanApp.
  let activeHandles: string[] = [];
  const joinDeadline = Date.now() + 15_000;
  while (Date.now() < joinDeadline) {
    await humanApp.sync().catch(() => {});
    const view = await humanHub.view();
    activeHandles = view.activeSessions.map((s: { handle: string }) => s.handle).sort();
    if (activeHandles.length === 2 && activeHandles[0] === 'build-captain' && activeHandles[1] === 'review-pilot') break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.deepEqual(activeHandles, ['build-captain', 'review-pilot'], 'both distinct agent sessions must be active in hub');

  // 5. Selective `@handle` wakeup & routine-update silence:
  //    Spawn TWO real concurrent `tendril hub wait --handle` processes against the same daemon.
  const waitReview = spawnCliJson({
    cwd: app, preload, cli,
    args: ['hub', 'wait', '--page', 'hub', '--handle', 'review-pilot', '--timeout', '60'],
  });
  const waitBuild = spawnCliJson({
    cwd: app, preload, cli,
    // Long enough to outlast its own start and the routine-update check under load, short enough
    // to prove it stays asleep through the addressed message
    args: ['hub', 'wait', '--page', 'hub', '--handle', 'build-captain', '--timeout', '15'],
  });
  spawnedWaiters.push(waitReview, waitBuild);
  await new Promise((r) => setTimeout(r, 1_500));

  // Routine non-chat update MUST NOT wake either waiter!
  const routineOp = await humanHub.event('Routine background worktree check', { kind: 'info', repoId: 'sample-repo' }) as Op;
  assert.equal((await routineOp.materialized()).outcome, 'accepted');
  await new Promise((r) => setTimeout(r, 1_200));
  assert.equal(waitReview.exited, false, 'routine non-chat hub event must not wake review-pilot');
  assert.equal(waitBuild.exited, false, 'routine non-chat hub event must not wake build-captain');

  // Addressed `@review-pilot` message MUST wake ONLY `review-pilot`, NEVER sibling `build-captain`!
  const askReviewOp = await humanHub.chat.post('@review-pilot Please audit the release lockfile.') as Op;
  assert.equal((await askReviewOp.materialized()).outcome, 'accepted');

  const reviewWoke = await waitReview.done;
  assert.equal(reviewWoke.code, 0, `review-pilot wait failed: ${reviewWoke.stderr}`);
  assert.equal(reviewWoke.json?.handle, 'review-pilot');
  assert.equal(reviewWoke.json?.messages?.length, 1, JSON.stringify(reviewWoke.json));
  assert.match(reviewWoke.json.messages[0].text, /@review-pilot Please audit the release lockfile\./u);
  const askedOpId = reviewWoke.json.messages[0].operationId;

  // Sibling `build-captain` MUST time out cleanly with zero messages!
  const buildTimedOut = await waitBuild.done;
  assert.equal(buildTimedOut.code, 0, `build-captain wait errored: ${buildTimedOut.stderr}`);
  assert.equal(buildTimedOut.json?.timedOut, true, `sibling build-captain must NOT wake on @review-pilot: ${JSON.stringify(buildTimedOut.json)}`);
  assert.deepEqual(buildTimedOut.json?.messages ?? [], []);

  // `review-pilot` replies via real `tendril hub reply --handle review-pilot`.
  const replyReview = await runCli({
    cwd: app, preload, cli,
    args: ['hub', 'reply', '--page', 'hub', '--handle', 'review-pilot', 'Lockfile audit passed.'],
  });
  assert.equal(replyReview.json?.inReplyTo, askedOpId);

  let replyMatched = false;
  const replyDeadline = Date.now() + 15_000;
  while (Date.now() < replyDeadline) {
    await humanApp.sync().catch(() => {});
    const feedAfterReply = (await humanSession.query('agentFeed', null)).value as AgentFeed;
    replyMatched = feedAfterReply.messages.some((m) => m.fromHandle === 'review-pilot' && m.inReplyTo?.operationId === askedOpId && /Lockfile audit passed\./u.test(m.text));
    if (replyMatched) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(replyMatched, 'human must receive reply attributed to review-pilot linked to exact askedOpId');

  // 6. Receive-route durability across agent restart (zero lost messages, zero duplicate redelivery):
  await agent.stop();
  agent = null;

  // Human sends an addressed request to `@build-captain` while the agent daemon is completely offline!
  const offlineAsk = await humanHub.chat.post('@build-captain Run the post-restart check.') as Op;
  assert.equal((await offlineAsk.materialized()).outcome, 'accepted');

  // Restart `tendril agent run` from the retained `.tendriller/` store.
  const restartEvents: AgentLine[] = [];
  agent = startAgentProgram({ cwd: app, preload, cli, events: restartEvents });
  await agent.waitFor((value: AgentLine) => value.page === hubId && value.canAuthor === true, 'restarted agent online on hub', 60_000);

  // `build-captain` receives the offline-queued message cleanly after restart!
  const buildAfterRestart = await runCli({
    cwd: app, preload, cli,
    args: ['hub', 'wait', '--page', 'hub', '--handle', 'build-captain', '--timeout', '15'],
  });
  const afterMsgs = buildAfterRestart.json?.messages as Array<{ text: string }> | undefined;
  assert.equal(afterMsgs?.length, 1, JSON.stringify(buildAfterRestart.json));
  assert.match(afterMsgs[0].text, /@build-captain Run the post-restart check\./u);

  // Reply, then verify BOTH handles have empty inboxes (zero duplicate redelivery across restarts).
  await runCli({
    cwd: app, preload, cli,
    args: ['hub', 'reply', '--page', 'hub', '--handle', 'build-captain', 'Post-restart check green.'],
  });

  const [noDupBuild, noDupReview] = await Promise.all([
    runCli({ cwd: app, preload, cli, args: ['hub', 'wait', '--page', 'hub', '--handle', 'build-captain', '--timeout', '2'] }),
    runCli({ cwd: app, preload, cli, args: ['hub', 'wait', '--page', 'hub', '--handle', 'review-pilot', '--timeout', '2'] }),
  ]);
  assert.equal(noDupBuild.json?.timedOut, true, 'answered message must not redeliver to build-captain');
  assert.deepEqual(noDupBuild.json?.messages ?? [], []);
  assert.equal(noDupReview.json?.timedOut, true, 'answered message must not redeliver to review-pilot');
  assert.deepEqual(noDupReview.json?.messages ?? [], []);
});
