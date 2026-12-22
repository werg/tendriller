// End-to-end Agentic DX integration tests against the real packed workerd host, real `tendril` CLI,
// real `tendril agent run` daemon, real SQLite-CAS Project Hub, and a real human `openLogPage` client:
// 1. Cold-start discovery (`/.well-known/tendriller.json`, `/.well-known/tendriller-capabilities.json`,
//    `/api/service`, `/api/readiness`, `/llms.txt`) and generic/duplicate `@handle` rejection (`agent_handle_required`).
// 2. Prepare-before-claim delivery, routine-update silence, multi-agent Project Hub selective `@handle`
//    wakeup (`tendril hub wait --handle` waking ONLY the addressed handle, never siblings), real
//    `tendril hub reply --handle`, and receive-route durability across agent restart with zero duplicates.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { defineApplication } from '@chronolog/peer-session';
import { createBuiltinRuntime, MemoryBytesStore, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.mjs';
import {
  createProjectHub, projectHubCommands, projectHubImports, projectHubQueries, projectHubTopics,
} from '../../docs/tutorial/shared/helpers/project-hub.mjs';
import { pageClient } from './page-log-fixture.mjs';
import {
  createLocalDispatcher, FIXTURE_OWNER, startAgentProgram as startAgentProgramImpl, startPackedHost as startPackedHostImpl, writeLocalNetworkPreload,
} from '../first-app-fixture.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';
const startAgentProgram = /** @type {(...args: any[]) => ReturnType<typeof startAgentProgramImpl>} */ (startAgentProgramImpl);
// Options without defaults are left out of the inferred type.
const startPackedHost = /** @type {(...args: any[]) => ReturnType<typeof startPackedHostImpl>} */ (startPackedHostImpl);

const root = fileURLToPath(new URL('../../', import.meta.url));
const execute = promisify(execFile);
const PORT = Number(process.env.AGENTIC_DX_PORT ?? 8793);
const jsonFile = async path => JSON.parse(await readFile(path, 'utf8'));
setGlobalDispatcher(createLocalDispatcher());

const hubDefinition = defineApplication({
  id: 'project-hub',
  version: '1',
  commands: projectHubCommands,
  queries: projectHubQueries,
});

async function createHumanFetch(serviceOrigin, pageUrl, hubId, ownerToken, accounts) {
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
  const setCookie = res2.headers.getSetCookie?.() ?? (res2.headers.get('set-cookie') ? [res2.headers.get('set-cookie')] : []);
  const pageCookie = setCookie.map(c => c.split(';')[0]).find(c => c.startsWith('__Host-tendril='));
  assert.ok(pageCookie, `expected page session cookie from exchange (${res2.status}), got: ${JSON.stringify(setCookie)}`);
  return (input, init = {}) => {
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

function spawnCliJson({ cwd, preload, cli, args, env = {} }) {
  const child = spawn(process.execPath, ['--import', preload, cli, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      resolve({
        code,
        signal,
        stdout,
        stderr,
        json: (() => { try { return JSON.parse(stdout.trim()); } catch { return null; } })(),
      });
    });
  });
  let exited = false;
  done.finally(() => { exited = true; });
  return {
    child,
    done,
    get exited() { return exited; },
    kill: () => { try { child.kill('SIGTERM'); } catch {} },
  };
}

// The CLI may print progress lines ({"progress":…}) before its one result line; the result is the
// last JSON line that is not a progress report.
function lastResult(text) {
  const lines = String(text).trim().split('\n').map(line => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value = JSON.parse(lines[i])
      if (!(value && typeof value === 'object' && 'progress' in value && Object.keys(value).length === 1)) return value
    } catch { /* not JSON */ }
  }
  return null
}

async function runCli({ cwd, preload, cli, args, expectFail = false, timeout = 120_000 }) {
  try {
    const { stdout, stderr } = await execute(process.execPath, ['--import', preload, cli, ...args], {
      cwd,
      timeout,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (expectFail) assert.fail(`Expected CLI failure for: ${args.join(' ')}, got stdout: ${stdout}`);
    return { stdout, stderr, json: lastResult(stdout) };
  } catch (error) {
    if (!expectFail) {
      throw new Error(`CLI failed (${args.join(' ')}): ${error.stderr || error.stdout || error.message}`);
    }
    const parsedErr = lastResult(String(error.stderr ?? ''));
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '', error: parsedErr };
  }
}

// One dependent scenario on the packed workerd host: two `tendril agent run` starts and some fifteen
// CLI processes, each a fresh Node start. It takes about 50 s on an idle machine and about 2.5 times
// that at gate load. The phases build on each other, and most of the cost is the host, workspace and
// hub setup they share, so splitting would repeat it. test:ci runs this file alone with a 300 s limit.
test('Agentic DX E2E: discovery, handle guardrails, prepare-before-claim, selective @handle wakeup & restart durability', { timeout: 280_000 }, async t => {
  const directory = ownedTempDir('tagent-dx-');
  const app = join(directory, 'workspace');
  const engine = join(directory, 'engine');
  const repoDir = join(directory, 'sample-repo');
  await mkdir(app, { recursive: true });
  await mkdir(engine, { recursive: true });
  await mkdir(repoDir, { recursive: true });

  const version = (await jsonFile(join(root, 'package.json'))).version;
  const engineArchive = join(root, 'dist', `tendriller-engine-${version}.tgz`);
  await execute('tar', ['-xzf', engineArchive, '-C', engine]);

  const host = await startPackedHost({ root, engine, directory, port: PORT });
  let agent = null;
  let humanApp = null;
  const spawnedWaiters = [];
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

  const readiness = await readinessRes.json();
  const service = await serviceRes.json();
  const wellKnown = await wellKnownRes.json();
  const caps = await capsRes.json();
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
  const cli = join(root, 'tools/cli/bin/tendril.mjs');

  // 2. Generic & duplicate @handle guardrails enforced by the real CLI + host registration.
  for (const badHandle of ['agent', 'default', 'personal-agent']) {
    const rejected = await runCli({
      cwd: app, preload, cli, expectFail: true,
      args: ['workspace', 'init', '--service', host.service, '--owner', FIXTURE_OWNER.email, '--handle', badHandle],
    });
    assert.equal(rejected.error?.error?.code, 'invalid_agent_handle', `generic handle "${badHandle}" must be rejected with invalid_agent_handle, got: ${rejected.stderr}`);
    assert.match(rejected.error?.error?.message ?? '', /too generic/iu);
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
  assert.ok(createdHub.json?.id, JSON.stringify(createdHub.json));
  const hubId = createdHub.json.id;

  const dupHandle = await runCli({
    cwd: app, preload, cli, expectFail: true,
    args: ['page', 'new', 'notes-dup', '--template', 'notes', '--name', 'Dup Handle'],
  });
  assert.equal(dupHandle.error?.error?.code, 'agent_handle_required', `reusing handle across a second page must fail with agent_handle_required: ${dupHandle.stderr}`);

  // 3. Prepare-before-claim: initialize & publish the Project Hub BEFORE any human opens it,
  //    then start `tendril agent run` so the agent is online to admit and key the human's first device.
  await runCli({ cwd: app, preload, cli, args: ['page', 'init', 'hub'] });
  await runCli({ cwd: app, preload, cli, args: ['page', 'publish', 'hub'] });

  const pageRecord = await jsonFile(join(app, '.tendriller/pages', hubId, 'page.json'));
  const pageUrl = pageRecord.page_url;
  const events = [];
  agent = startAgentProgram({ cwd: app, preload, cli, events });
  await agent.waitFor(value => value.page === hubId && value.canAuthor === true, 'agent online and keyed on hub', 60_000);

  // Human claims & opens the prepared page URL via real /auth/page -> /_tendril/auth/exchange;
  // the running agent admits & keys them automatically.
  const humanFetch = await createHumanFetch(host.service, pageUrl, hubId, FIXTURE_OWNER.token, host.accounts);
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
    await new Promise(r => setTimeout(r, 250));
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
  let activeHandles = [];
  const joinDeadline = Date.now() + 15_000;
  while (Date.now() < joinDeadline) {
    await humanApp.sync().catch(() => {});
    const view = await humanHub.view();
    activeHandles = view.activeSessions.map(s => s.handle).sort();
    if (activeHandles.length === 2 && activeHandles[0] === 'build-captain' && activeHandles[1] === 'review-pilot') break;
    await new Promise(r => setTimeout(r, 200));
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
  await new Promise(r => setTimeout(r, 1_500));

  // Routine non-chat update MUST NOT wake either waiter!
  const routineOp = await humanHub.event('Routine background worktree check', { kind: 'info', repoId: 'sample-repo' });
  assert.equal((await routineOp.materialized()).outcome, 'accepted');
  await new Promise(r => setTimeout(r, 1_200));
  assert.equal(waitReview.exited, false, 'routine non-chat hub event must not wake review-pilot');
  assert.equal(waitBuild.exited, false, 'routine non-chat hub event must not wake build-captain');

  // Addressed `@review-pilot` message MUST wake ONLY `review-pilot`, NEVER sibling `build-captain`!
  const askReviewOp = await humanHub.chat.post('@review-pilot Please audit the release lockfile.');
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
    const feedAfterReply = (await humanSession.query('agentFeed', null)).value;
    replyMatched = feedAfterReply.messages.some(m => m.fromHandle === 'review-pilot' && m.inReplyTo?.operationId === askedOpId && /Lockfile audit passed\./u.test(m.text));
    if (replyMatched) break;
    await new Promise(r => setTimeout(r, 200));
  }
  assert.ok(replyMatched, 'human must receive reply attributed to review-pilot linked to exact askedOpId');

  // 6. Receive-route durability across agent restart (zero lost messages, zero duplicate redelivery):
  await agent.stop();
  agent = null;

  // Human sends an addressed request to `@build-captain` while the agent daemon is completely offline!
  const offlineAsk = await humanHub.chat.post('@build-captain Run the post-restart check.');
  assert.equal((await offlineAsk.materialized()).outcome, 'accepted');

  // Restart `tendril agent run` from the retained `.tendriller/` store.
  const restartEvents = [];
  agent = startAgentProgram({ cwd: app, preload, cli, events: restartEvents });
  await agent.waitFor(value => value.page === hubId && value.canAuthor === true, 'restarted agent online on hub', 60_000);

  // `build-captain` receives the offline-queued message cleanly after restart!
  const buildAfterRestart = await runCli({
    cwd: app, preload, cli,
    args: ['hub', 'wait', '--page', 'hub', '--handle', 'build-captain', '--timeout', '15'],
  });
  assert.equal(buildAfterRestart.json?.messages?.length, 1, JSON.stringify(buildAfterRestart.json));
  assert.match(buildAfterRestart.json.messages[0].text, /@build-captain Run the post-restart check\./u);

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
