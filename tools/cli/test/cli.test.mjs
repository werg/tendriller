import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseArgs, intFlag } from '../lib/args.mjs';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { cp, mkdir, rm, access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { onboardingDescriptor } from '@tendriller/core/onboarding';
import { onboardingGuide } from '../lib/guide.mjs';
import { ownedTempDir, tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

const run = promisify(execFile), cli = fileURLToPath(new URL('../bin/tendril.mjs', import.meta.url));
const runner = fileURLToPath(new URL('./support/run-cli.mjs', import.meta.url));
test('CLI accepts explicit stable operation flags and refuses missing values', () => {
  assert.deepEqual(parseArgs(['command', 'claim', '{}', '--operation', 'claim-1', '--wait', 'materialized']), {
    cmd: 'command', args: ['claim', '{}'], flags: { operation: 'claim-1', wait: 'materialized' },
  });
  assert.throws(() => parseArgs(['command', 'claim', '{}', '--operation']), /needs a value/);
  assert.throws(() => intFlag('1.5', 'timeout', 30), /safe integer/);
  assert.deepEqual(parseArgs(['self', '--page', 'notes']), { cmd: 'self', args: [], flags: { page: 'notes' } });
});
test('public CLI advertises the workspace, one agent program and page-scoped commands', async () => {
  const result = await run(process.execPath, [cli, '--help']);
  for (const text of ['workspace init --service', 'page new <slug>', 'page passkey <slug> [status|account|page|off|remove]', 'agent run', 'mcp-stdio', '--page <slug|id>', 'reducers publish <spec>'])
    assert(result.stdout.includes(text), text);
  assert.doesNotMatch(result.stdout, /--session|--mode|--tendril|token create|TENDRIL_TOKEN|\bnew \[name\]/);
  // Commands the page log replaced or does not have are plain unknown commands
  for (const command of ['state', 'stream', 'workflow', 'ack', 'rollback', 'new', 'token', 'peer', 'serve', 'checkpoint', 'registry', 'mount', 'builders', 'derive', 'publish', 'publication-history']) {
    await assert.rejects(run(process.execPath, [cli, command]), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && /Unknown command/.test(error.stderr));
  }
  for (const flag of ['--session', '--mode', '--tendril', '--profile'])
    await assert.rejects(run(process.execPath, [cli, 'self', flag, 'x']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && /does not accept/.test(error.stderr));
});
test('genesis settings the page log does not take are unknown flags, and help does not list them', async () => {
  const { stdout } = await run(process.execPath, [cli, '--help']);
  assert.doesNotMatch(stdout, /--admission-schedule|--signal-policy|--fuel|--consensus|--execution-environment|--seals|--authority|--open-read|--open-write|page signals|page agent-grant|page group /);
  for (const flag of ['admission-schedule', 'seals', 'signal-policy', 'fuel', 'consensus', 'execution-environment', 'authority', 'open-read', 'open-write'])
    await assert.rejects(run(process.execPath, [cli, 'page', 'new', 'notes', '--template', 'notes', `--${flag}`, '{}']),
      (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && error.stderr.includes(`page does not accept --${flag}.`), flag);
});
test('session waiter help and invalid session IDs point to the working selectors', async () => {
  const { stdout } = await run(process.execPath, [cli, 'session', 'wait', '--help']);
  assert.match(stdout, /session wait \[--page SLUG\] \[--agent-session ID\]/);
  await assert.rejects(run(process.execPath, [cli, 'session', 'wait', '--session-id', 'test-session']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) =>
    error.code === 64 && /Use --agent-session ID.*--page SLUG/.test(error.stderr));
});

test('feedback, os and source --repo are registered: the executable accepts the flags its usage documents', async t => {
  const dir = tempDir(t, 'tendril-registered-');
  const env = { ...process.env, TENDRILLER_FEEDBACK_DIR: dir, TENDRIL_WORKSPACE: '' };
  // feedback needs no workspace: it stashes the report locally, and `feedback list` reads it back
  const stored = JSON.parse((await run(process.execPath, [cli, 'feedback', '--title', 'Search is slow',
    '--description', 'The first page of results takes ten seconds.', '--kind', 'performance', '--severity', 'medium'], { env, cwd: dir })).stdout);
  assert.equal(stored.ok, true);
  assert.equal(stored.forwarded, false);
  const listed = JSON.parse((await run(process.execPath, [cli, 'feedback', 'list', '--limit', '5'], { env, cwd: dir })).stdout);
  assert.equal(listed.reports[0].title, 'Search is slow');
  // os and source --repo pass argument validation and then stop for want of a workspace; they are not
  // unknown commands, unknown flags or boolean switches that swallow the next argument
  const refusals = /Unknown command|does not accept|Invalid arguments/;
  for (const argv of [
    ['os', 'env', 'inspect', '--page', 'desktop'],
    ['os', 'pkg', 'add', 'tool.wasm', '--page', 'desktop', '--cargo', '--install', '--preview', '--force', '--kind', 'gui', '--name', 'tool'],
    ['os', 'app', 'open', 'chess', '--page', 'desktop', '--id', 'w1', '--seed', 'x'],
    ['os', 'snapshot', '--context', 'vm'],
    ['os', 'chat', 'send', 'Hello!', '--page', 'desktop', '--handle', 'antigravity', '--channel', 'chat', '--reply-to', `${'a'.repeat(3904)}:op-1`],
    ['os', 'chat', 'receipt', '--page', 'desktop', '--reply-to', `${'a'.repeat(3904)}:op-1`, '--state', 'thinking'],
    ['os', 'chat', 'wait', '--page', 'desktop', '--label', 'Antigravity', '--handle', 'antigravity', '--after', '0', '--timeout', '5'],
    ['os', 'presence', 'announce', '--page', 'desktop', '--label', 'Antigravity', '--phase', 'inspecting', '--summary', 'Connected'],
    ['os', 'fs', 'list', '/shared', '--page', 'desktop'],
    ['source', 'status', 'pages/notes', '--repo', 'repo.docs'],
  ]) await assert.rejects(run(process.execPath, [cli, ...argv], { env, cwd: dir }), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => !refusals.test(error.stderr), argv.join(' '));
  assert.deepEqual(parseArgs(['os', 'pkg', 'build-nix', '.', '--install', '--page', 'desktop']),
    { cmd: 'os', args: ['pkg', 'build-nix', '.'], flags: { install: true, page: 'desktop' } });
  assert.deepEqual(parseArgs(['os', 'snapshot', '--url', 'https://demo.tendriller.site/']),
    { cmd: 'os', args: ['snapshot'], flags: { url: 'https://demo.tendriller.site/' } });
  assert.deepEqual(parseArgs(['context', 'add', 'vm', '--url', 'https://demo.tendriller.site/', '--use', '--force']),
    { cmd: 'context', args: ['add', 'vm'], flags: { url: 'https://demo.tendriller.site/', use: true, force: true } });
  assert.deepEqual(parseArgs(['query', 'desktopSnapshot', '--url', 'https://demo.tendriller.site/']),
    { cmd: 'query', args: ['desktopSnapshot'], flags: { url: 'https://demo.tendriller.site/' } });
  assert.deepEqual(parseArgs(['watch', '--events', '--topics', '["agent/message"]', '--context', 'vm']),
    { cmd: 'watch', args: [], flags: { events: true, topics: '["agent/message"]', context: 'vm' } });
  const osHelp = (await run(process.execPath, [cli, 'os', '--help'], { env, cwd: dir })).stdout;
  assert.match(osHelp, /tendril os chat wait/u);

  // Unified `tendril join <public-url>` works with zero workspace setup and selects the room immediately
  const joined = JSON.parse((await run(process.execPath, [cli, 'join', 'https://demo.tendriller.site/', '--handle', 'antigravity'], {
    env: { ...env, TENDRIL_DESKTOP_HOME: join(dir, 'desktop-home') },
    cwd: dir,
  })).stdout);
  assert.equal(joined.mode, 'public-url');
  assert.equal(joined.name, 'demo');
  assert.equal(joined.current, 'demo');
  assert.equal(joined.url, 'https://demo.tendriller.site/');
});

test('removed ordering commands are not accepted as aliases', async () => {
  for (const command of ['reapply', 'recovery']) await assert.rejects(run(process.execPath, [cli, command]), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && /Unknown command/.test(error.stderr));
});

test('CLI deadline remains explicit when cancellation closes an in-flight session', async t => {
  const root = ownedTempDir('tendril-timeout-'), path = join(root, 'session.mjs');
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path, `export async function attach(){let reject;return {session:{query(){return new Promise((_,r)=>{reject=r})}},detach(){reject(Error('APPLICATION_SESSION_CLOSED'))}}}`);
  await assert.rejects(run(process.execPath, [runner, '--fixture', path, '--page', 'notes', 'query', 'notes', 'null', '--timeout', '1']), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => {
    const result = JSON.parse(error.stderr);
    return result.error.code === 'invocation_timeout' && /Invocation timed out/.test(result.error.message);
  });
});

/**
 * @param {import('node:test').TestContext} t
 * @param {(request: import('node:http').IncomingMessage, origin: string) => { status?: number, body?: unknown } | undefined} [respond]
 */
async function fixture(t, respond = () => undefined) {
  const root = ownedTempDir('tendril-guide-');
  const calls = [];
  const server = createServer((request, response) => {
    calls.push({ path: request.url, authorization: request.headers.authorization, method: request.method });
    response.setHeader('Content-Type', 'application/json');
    const result = respond(request, origin);
    response.statusCode = result?.status ?? 200;
    response.end(JSON.stringify(result?.body ?? { contract: 3, path: request.url }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '' };
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  return { origin, calls, env, root };
}

test('guide starts from a domain offline and does not open or create a workspace', async t => {
  const { origin, calls, env, root } = await fixture(t);
  const result = await run(process.execPath, [cli, 'guide', '--server', origin, '--pretty'], { env, cwd: root });
  const guide = JSON.parse(result.stdout);
  assert.equal(guide.service, origin);
  assert.equal(guide.network_checked, false);
  assert.equal(guide.start_here, `${origin}/docs/BUILD_AN_APP.md`);
  assert.equal(guide.troubleshooting, `${origin}/docs/TROUBLESHOOTING.md`);
  assert.equal(guide.service_descriptor, `${origin}/api/service`);
  assert.equal(guide.conversation_guide, `${origin}/docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup`);
  assert.deepEqual(guide.workflow.map(item => item.id), ['route', 'create', 'define', 'configure', 'publish', 'claim', 'connect', 'listen', 'verify']);
  assert.deepEqual(guide.workflow, guide.onboarding.workflow);
  const listen = guide.workflow.find(item => item.id === 'listen');
  assert.match(listen.action, /by default for interactive pages/);
  assert.match(listen.action, /verify a fresh event/);
  assert.match(guide.prerequisites.join(' '), /agent page access alone does not grant/);
  assert.match(guide.prerequisites.join(' '), /tendril workspace init/);
  assert.deepEqual(calls, []);
  await assert.rejects(access(join(root, 'tendriller.json')), { code: 'ENOENT' });
});

function readiness(origin, mode = 'open') {
  return { schemaVersion: 1, serviceOrigin: origin, mode,
    environment: { id: origin, kind: 'local', label: 'Local test' },
    build: { coreRelease: 'test', runtimeId: 'a'.repeat(64), sourceCommit: null },
    creation: { available: mode === 'open', code: mode === 'open' ? null : 'creation_paused',
      message: mode === 'open' ? 'Creation is open.' : 'Creation is paused.', nextAction: 'Inspect this service; keep the selected origin.' },
    writes: { available: mode !== 'read_only', code: mode === 'read_only' ? 'read_only' : null },
    readinessUrl: origin + '/api/readiness', statusUrl: origin + '/status', checkedAt: new Date().toISOString() };
}

test('readiness reports current mode anonymously', async t => {
  const { origin, calls, env } = await fixture(t, (_request, origin) => ({ body: readiness(origin, 'read_only') }));
  const result = await run(process.execPath, [cli, 'readiness', '--server', origin], { env });
  assert.equal(JSON.parse(result.stdout).creation.available, false);
  assert.deepEqual(calls, [{ path: '/api/readiness', method: 'GET', authorization: undefined }]);
  await assert.rejects(run(process.execPath, [cli, 'readiness'], { env }), (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && /selected connector service origin/.test(error.stderr));
});

test('public service discovery is anonymous and rejects unsafe origins without echoing them', async t => {
  const { origin, calls, env } = await fixture(t, () => ({ body: { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) } }));
  for (const args of [['service', '--server', origin]]) {
    const result = await run(process.execPath, [cli, ...args], { env });
    assert.equal(JSON.parse(result.stdout).contract, 3);
  }
  const ambient = await run(process.execPath, [cli, 'service'], { env: { ...env, TENDRIL_SERVER: origin } });
  assert.equal(JSON.parse(ambient.stdout).core_release, 'test');
  assert.deepEqual(calls, [
    { path: '/api/service', authorization: undefined, method: 'GET' },
    { path: '/api/service', authorization: undefined, method: 'GET' },
  ]);
  await assert.rejects(run(process.execPath, [cli, 'guide', '--page', 'notes'], { env }),
    (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && /does not accept --page/.test(error.stderr));
  await assert.rejects(run(process.execPath, [cli, 'guide', '--server', 'https://user:secret@example.com'], { env }),
    (/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error) => error.code === 64 && !/secret/.test(error.stderr));
  assert.equal(calls.length, 2);
});

test('guide uses the chosen service origin for all hosted links and validates public origins', () => {
  const guide = onboardingGuide({}, { TENDRIL_SERVER: 'https://staging.example.com/' });
  assert.deepEqual(guide.onboarding, onboardingDescriptor('https://staging.example.com'));
  assert.equal(guide.mcp_guide, guide.onboarding.documentation.mcp);
  assert.deepEqual(guide.workflow, guide.onboarding.workflow);
  for (const key of ['start_here', 'agent_guide', 'troubleshooting', 'service_descriptor', 'conversation_guide'])
    assert.equal(new URL(guide[key]).origin, 'https://staging.example.com');
  assert.equal(onboardingGuide({ server: 'https://branch.example.com' }, { TENDRIL_SERVER: 'https://ignored.example.com' }).service,
    'https://branch.example.com');
  for (const server of ['http://example.com', 'https://example.com/page', 'https://example.com/?token=secret', 'https://example.com/#page', 'file:///tmp/service'])
    assert.throws(() => onboardingGuide({ server }, {}), /service origin/);
});

test('command output serializes BigInt author times and admission records as decimal strings', async () => {
  const { jsonText } = await import('../lib/cli.mjs');
  const devices = { page: 'notes', members: [{ publicKey: 'a'.repeat(3904), admittedAtMs: 1795636455530n, reader: true }], pending: [] };
  assert.deepEqual(JSON.parse(jsonText(devices)), { page: 'notes', members: [{ publicKey: 'a'.repeat(3904), admittedAtMs: '1795636455530', reader: true }], pending: [] });
  assert.equal(jsonText({ at: 2n ** 64n }, true), '{\n  "at": "18446744073709551616"\n}');
});

test('documented upstream flags reach workspace validation through the real executable',async()=>{
  for(const args of [
    ['source','merge-upstream','home','--upstream','https://templates.example/','--preview-branch','upgrade-home','--dry-run','--publish-preview'],
    ['source','upstream','home','--set','https://templates.example/','--log-id','a'.repeat(64),'--policy','manual','--check'],
    ['source','propagate','home'],
  ])await assert.rejects(run(process.execPath,[cli,...args,'--workspace','/nonexistent-upstream-test-workspace']),(/** @type {import('node:child_process').ExecFileException & { stdout: string, stderr: string }} */ error)=>{
    assert.doesNotMatch(error.stderr,/does not accept|needs a value|Invalid arguments/);return true;
  });
});


test('template list discovers only kit built-ins from a nested directory before workspace init', async t => {
  const root = tempDir(t, 'tendril-template-discover-');
  const starter = fileURLToPath(new URL('../../../dist/kit/templates', import.meta.url));
  await cp(starter, join(root, 'node_modules', '@tendriller', 'kit', 'templates'), { recursive: true });
  const cwd = join(root, 'nested');
  await mkdir(cwd);
  // A local templates directory isn't a configured workspace and cannot shadow the built-ins.
  await cp(join(starter, 'notes'), join(cwd, 'templates', 'notes'), { recursive: true });
  const result = await run(process.execPath, [cli, 'template', 'list'], {
    cwd, env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, '.config'), TENDRIL_WORKSPACE: '', TENDRIL_SEA_RUNTIME_DIR: '' },
  });
  assert.deepEqual(JSON.parse(result.stdout).templates.map(({ name, scope }) => [name, scope]),
    ['commons', 'desktop', 'home', 'notes', 'project-hub', 'session', 'verified-poll'].map(name => [name, 'builtin']));
});
