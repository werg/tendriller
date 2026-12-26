import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, writeFileSync, mkdirSync, rmSync, openSync, closeSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { importReviewPackages, reviewInstallArguments, verifyInstalledReviewPackages } from './packages.ts';
import type { InstalledReviewPackageIdentities } from './packages.ts';
import { readWithAdmissionRetry } from './read.ts';
import { readReviewAccess, authorizeReview, renewReviewToken } from './access.ts';
import { recordReview } from './record.ts';
import { preflightReviewDeployment, reviewComposition, reviewProvenance } from './preflight.ts';
import { cleanupFixturePage, installReviewFixtureSources, readFixtureHandle } from './fixture.ts';
import type { FixtureHandle } from './fixture.ts';
import { connectHostedReview, readHostedGrants, reviewGrantId } from './hosted.ts';
import { sourceIdentity } from '../release-composition.ts';
import { createReviewDiagnostics, reviewError, reviewNativeError } from './diagnostics.ts';
import type { ReviewDiagnostics } from './diagnostics.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

const { values } = parseArgs({
  options: {
    access: { type: 'string' },
    config: { type: 'string' },
    output: { type: 'string' },
    'artifact-root': { type: 'string' },
    'no-video': { type: 'boolean', default: false },
  },
});
if (!values.access || !values.config || !values.output) {
  throw Error('Pass --access PRIVATE_JSON --config WRANGLER_CONFIG --output REPORT_DIRECTORY [--no-video] [--artifact-root EXACT_CLEAN_DEPLOYED_CHECKOUT]');
}
const consumerRoot = resolve(import.meta.dirname, '../..');
const artifactRoot = resolve(values['artifact-root'] ?? consumerRoot);
const accessPath = resolve(values.access);
const config = resolve(values.config);
const output = resolve(values.output);
const access = readReviewAccess(accessPath);
const composition = reviewComposition(artifactRoot);
const consumerSource = sourceIdentity(consumerRoot) as { source: string; sourceTree: string; dirty: boolean };
assert.equal(consumerSource.dirty, false, 'Diagnostic consumer source must be a clean checkpoint');
const req = createRequire(import.meta.url);
const wrangler = req('wrangler') as {
  experimental_readRawConfig(opts: { config: string }): { rawConfig: { vars: { PUBLIC_BASE: string } } };
};
const { rawConfig } = wrangler.experimental_readRawConfig({ config });
assert.equal(rawConfig.vars.PUBLIC_BASE, access.origin, 'Private account must match the selected deployment before any remote mutation');
const readiness = await preflightReviewDeployment(access.origin, composition);
const project = ownedTempDir('tendriller-review-fixture-');
let installedPackages: InstalledReviewPackageIdentities | undefined;
let child: ChildProcess | undefined;
let handle: FixtureHandle | undefined;
let creationAttempted = false;
let phase = 'install public packages';
let diagnostics: ReviewDiagnostics | undefined;
let fixtureSources: Record<string, string> | undefined;
let browser: Browser | undefined;
let context: BrowserContext | undefined;
let page: Page | undefined;

const run = (args: string[], env: Record<string, string> = {}): string => {
  try {
    return execFileSync(process.execPath, ['review-app.mjs', ...args], {
      cwd: project,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
  } catch {
    throw Object.assign(Error('Synthetic fixture step failed: ' + args[0] + '. Private child diagnostics were withheld.'), { code: 'fixture_step_' + args[0] });
  }
};
const delay = (): Promise<void> => new Promise((done) => setTimeout(done, 250));
mkdirSync(output, { recursive: true, mode: 0o700 });
try {
  writeFileSync(join(output, 'preflight.json'), JSON.stringify({ ...reviewProvenance(composition, readiness), consumerSource }, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(project, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  fixtureSources = Object.fromEntries(
    installReviewFixtureSources(consumerRoot, project).map((file) => [
      file,
      createHash('sha256').update(readFileSync(join(project, file))).digest('hex'),
    ]),
  );
  execFileSync('npm', reviewInstallArguments(composition), { cwd: project, stdio: ['ignore', 'pipe', 'pipe'] });
  installedPackages = verifyInstalledReviewPackages(project, composition);
  const { core: { createAgentClient }, session: { deviceSubjectOf, principalOfSubject } } = await importReviewPackages(project);
  // Admission may change during package installation. Observe it again without
  // overriding a pause; the setup request still enforces any subsequent race.
  await preflightReviewDeployment(access.origin, composition);
  phase = 'authorize linked account';
  // Account-linked setup names the owner from the real OAuth grant (tendrils:create). No owner identity is invented here.
  browser = await chromium.launch();
  context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    ...(!values['no-video'] ? { recordVideo: { dir: join(output, 'video'), size: { width: 1440, height: 1000 } } } : {}),
  });
  const authorized = await authorizeReview(context, access, { step: (value) => { phase = value; } });
  page = authorized.page;
  await page.unrouteAll({ behavior: 'wait' });
  await page.goto('about:blank');
  phase = 'create fixture';
  creationAttempted = true;
  run(['setup', access.origin, 'Qualification checklist'], { REVIEW_ACCESS_TOKEN: authorized.token });
  handle = readFixtureHandle(project);
  assert(handle.id && handle.page_url && handle.application?.id, 'Setup must retain one granted page in the workspace');
  phase = 'prepare and publish before browser key';
  run(['init']);
  run(['build'], { REVIEW_ESBUILD_MODULE: pathToFileURL(req.resolve('esbuild')).href });
  run(['publish']);
  const host = createAgentClient({ service: access.origin, token: handle.token }).page(handle.id, { applicationId: handle.application.id });
  // Before any browser, the agent's release is the page's bootstrap release: served, with no page log yet.
  const served = async (): Promise<unknown> => (await readWithAdmissionRetry(() => host.info())).version?.current ?? null;
  const publication = await served();
  assert(publication, 'Verify the published release on the actual host');
  assert.equal((await readWithAdmissionRetry(() => host.request('/log/page'))).logId, null, 'No page log may exist before the published page is opened');
  assert.notEqual((await host.info()).owner_account_id, null, 'An account-linked agent creates a page already owned by that account');
  diagnostics = createReviewDiagnostics({ origin: access.origin, pageUrl: handle.page_url, apiUrl: host.base });
  diagnostics.attach(context, page);
  phase = 'initialize browser';
  try {
    diagnostics.step('initialize-browser');
    const opened = await page.goto(handle.page_url);
    if ((opened?.status() ?? 0) >= 400) throw Object.assign(Error('REVIEW_PAGE_NAVIGATION_FAILED'), { status: opened?.status() });
    diagnostics.step('wait-signed-page');
    await page.getByRole('heading', { name: 'Review checklist' }).waitFor();
    // The browser creates its own identity, root and data key locally; no native process exists yet.
    await page.locator('#connection-status[data-ready="author"]').waitFor({ state: 'attached', timeout: 60000 });
    diagnostics.step('verify-publication');
    assert.equal(await served(), publication, 'Opening the page serves the same release');
    assert.equal(typeof (await readWithAdmissionRetry(() => host.request('/log/page'))).logId, 'string', 'The signed-in browser created the page log');
    phase = 'start optional participant';
    diagnostics.step('start-participant');
    const state = openSync(join(project, 'participant-state-private.log'), 'w', 0o600);
    const diagnostic = openSync(join(project, 'participant-private.log'), 'w', 0o600);
    // The one long-running local program is the installed tools archive's agent: it opens this initialized page's optional native owner.
    try {
      child = spawn(
        process.execPath,
        [join(project, 'node_modules/@tendriller/tools/bin/tendril.mjs'), 'agent', 'run'],
        { cwd: project, env: { ...process.env, TENDRIL_WORKSPACE: project }, stdio: ['ignore', state, diagnostic] },
      );
    } finally {
      closeSync(state);
      closeSync(diagnostic);
    }
    let participantError = false;
    child.once('error', () => { participantError = true; });
    // No copied request or package: the online browser admits the agent from the host's signed attestation for its
    // creator grant and wraps the page keys to it; the agent reports authoring once it holds them.
    diagnostics.step('admit-agent');
    const deadline = Date.now() + 90000;
    let agentKey: string | null = null;
    for (;;) {
      assert(Date.now() < deadline, 'Agent admission deadline');
      assert(!participantError && child.exitCode === null, 'Optional participant must remain running');
      const states = readFileSync(join(project, 'participant-state-private.log'), 'utf8')
        .split('\n')
        .flatMap((line) => {
          try {
            const value = JSON.parse(line) as { page?: string; publicKey?: unknown; canAuthor?: boolean };
            return value?.page === handle?.id ? [value] : [];
          } catch {
            return [];
          }
        });
      agentKey ??= states.find((value): value is { publicKey: string } => typeof value.publicKey === 'string')?.publicKey ?? null;
      if (agentKey && states.some((value) => value.canAuthor === true)) break;
      await delay();
    }
    // The signed member list keys each row by its member's public key (devices-view `data-key`), whatever name or
    // label the row shows (docs/MEMBERSHIP.md, Names): the agent is the row of the key it reported running.
    assert(/^[0-9a-f]{3904}$/.test(agentKey), 'The participant reports its ML-DSA-65 public key as lowercase hex');
    const agentPrincipal = principalOfSubject(deviceSubjectOf(agentKey));
    await page.locator(`#devices .admission-members li[data-key="${agentPrincipal}"], #devices .admission-members li[data-key="${agentKey}"]`).waitFor({ timeout: 30000 });
    phase = 'connect hosted MCP';
    // The owner opts this page into hosted MCP for exactly this run's OAuth grant. The hosted participant uses its own
    // enrolled key and wrapped epoch keys; the optional native participant above is not its provider.
    const grantId = reviewGrantId(authorized.token);
    await connectHostedReview({ page, grantId, handle: 'reviewer', step: (value) => diagnostics!.step(value) });
    diagnostics.step('verify-connection-after-reload');
    await page.reload();
    await page.locator('#connection-status[data-ready="author"]').waitFor({ state: 'attached', timeout: 60000 });
    const retained = await readHostedGrants(page);
    assert(retained.connections.some((row) => row.grant === grantId && row.handle === 'reviewer'), "The owner's hosted MCP opt-in survives reload");
    await diagnostics.capture(page);
  } catch (error) {
    await diagnostics.capture(page);
    throw error;
  }
  phase = 'native MCP qualification';
  // The grant's first access token is minutes old after setup, publication and admission: the MCP phase starts from a new one.
  const token = await renewReviewToken(context, access, authorized);
  const report = await recordReview({ project, accessPath, output, composition, video: !values['no-video'], browser, context, page, token });
  report.publishedBeforeBrowserKey = true;
  report.browserWithoutNativeProcess = true;
  report.hostedConnectionSurvivesReload = true;
  report.workspace = {
    credential: 'account-level register_agent through the linked account',
    signer: 'one shared workspace key',
    pageAccess: 'creator grant',
    admission: 'agent admitted from its signed host grant by the online browser',
    publisher: 'the shared key',
    participant: 'tendril agent run, optional',
    hostedMcp: "owner opt-in for this run's OAuth grant",
  };
  report.fixtureSources = fixtureSources;
  report.installedPackages = installedPackages;
  report.consumerSource = consumerSource;
  report.browserReview = diagnostics?.snapshot();
  writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log('Native MCP qualification passed all packaged cases; recording and sanitized report saved.');
} catch (error) {
  // A failed run never publishes its raw browser recording; only a completed qualification saves one.
  try { await context?.close(); } catch {}
  rmSync(join(output, 'video'), { recursive: true, force: true });
  let nativeErrorCode: string | undefined;
  try { nativeErrorCode = reviewNativeError(readFileSync(join(project, 'participant-private.log'), 'utf8'), child?.exitCode); } catch {}
  if (!nativeErrorCode) nativeErrorCode = child?.exitCode != null ? 'EXIT_' + child.exitCode : undefined;
  writeFileSync(
    join(output, 'fixture-failure.json'),
    JSON.stringify({
      passed: false,
      phase,
      consumerSource,
      fixtureSources,
      nativeErrorCode,
      error: reviewError(error),
      nativeProcess: {
        started: Number.isInteger(child?.pid),
        running: Number.isInteger(child?.pid) && child?.exitCode === null,
        exitCode: Number.isInteger(child?.exitCode) ? child?.exitCode : null,
      },
      browser: diagnostics?.snapshot(),
    }, null, 2),
    { mode: 0o600 },
  );
  throw Error('Live qualification failed. See the sanitized reports' + (nativeErrorCode ? ' (native ' + nativeErrorCode + ')' : '') + '. No private child diagnostics were printed.');
} finally {
  const failures: string[] = [];
  try { await context?.close(); } catch {}
  try { await browser?.close(); } catch {}
  if (child?.pid && child.exitCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child?.kill('SIGKILL'), 5000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  failures.push(...await cleanupFixturePage({ project, origin: access.origin, creationAttempted, handle }));
  for (const file of ['report.json', 'fixture-failure.json']) {
    const reportPath = join(output, file);
    try {
      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
      report.fixtureCleanup = failures.length === 0;
      report.consumerSource = consumerSource;
      report.fixtureSources = fixtureSources;
      if (failures.length) {
        report.passed = false;
        report.cleanupErrors = failures;
      }
      writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (failures.length) throw Error(failures.join('; ') + '. Private recovery files retained at ' + project);
  rmSync(project, { recursive: true, force: true });
}
