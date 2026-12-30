// Exercise the downloaded first-app source as an independent public-package consumer (the npm kit on Node 24+), or, with
// --tendril-binary, the release's standalone tendril executable for this platform in an empty workspace folder.
// The local host has synthetic account sessions; no OAuth provider or live service is used.
import assert from 'node:assert/strict';
import { execFile, type ExecException } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { chromium, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { measureDetailNavigation } from './harness/detail-navigation.ts';
import { TUTORIAL_FILES } from './onboarding.ts';
import { ownedTempDir } from './lib/owned-temp-dir.ts';
import {
  chooseSeparateAccess,
  createLocalDispatcher,
  fixtureCertificate,
  localCertificatePin,
  startPackedHost,
  writeLocalNetworkPreload,
  fixtureBrowserOptions,
  FIRST_APP_PAGE_SETTLEMENT,
  FIRST_APP_SETTLE_WAIT_MS,
  type Kit,
  type PackedHostFixture,
} from './first-app-fixture.ts';
import { verifyFirstAppComposition } from './first-app-composition.ts';
import { FIRST_APP_PROFILES, type ReleaseComposition, type ReleaseManifest, type ReleaseProvenance } from './release-composition.ts';
import type { HostCounters } from '../test/e2e/network-qualification/evidence.ts';
import { CLI_PLATFORMS } from '../contract/cli-install.ts';
import { prepareWorkspaceQualification, qualifyFirstAppWorkspace } from './first-app-workspace.ts';
import { CONTRACT_VERSION } from '../contract/index.ts';

interface OperationInspectResult {
  operationId?: string;
  opId?: string;
  authorTimestampMs?: string | number;
  stored?: boolean;
  status?: string;
  finalized?: boolean;
  excluded?: boolean;
  materialized?: { outcome?: string };
  [key: string]: unknown;
}

interface OperationHandle {
  inspect(): Promise<OperationInspectResult>;
  finalized(): Promise<{ outcome: string }>;
}

interface FirstAppBackend {
  applicationId?: string;
  status?: string;
  operations: {
    get(id: string): Promise<OperationHandle | null>;
  };
  submit(input: {
    operationId: string;
    authorTimeMs: number;
    updates: Array<{ topic: string; input: Record<string, unknown> }>;
  }): Promise<{ materialized(): Promise<unknown> }>;
  readView(): Promise<{ revision: { digest: unknown }; release(): Promise<void> }>;
}

interface FirstAppSession {
  extensions?: {
    call?: (name: string, args: unknown[]) => Promise<unknown>;
  };
}

interface TendrilWindowApi {
  application: { backend: FirstAppBackend };
  transport: {
    install(session: FirstAppSession): unknown;
    refresh(): Promise<unknown>;
  };
  signals: {
    subscribe(opts: { mode: string; signal: AbortSignal }): AsyncIterable<{ topic: string }>;
    send(topic: string, payload: Record<string, unknown>): Promise<void>;
  };
}

interface FirstAppWindow extends Omit<Window, 'tendril'> {
  tendril: TendrilWindowApi;
  __firstAppSession?: FirstAppSession;
  __firstAppDomainDocument?: string;
  __firstAppRtcPeers?: RTCPeerConnection[];
  __uxSignals?: string[];
  __uxSignalStop?: AbortController;
  __uxSignalTask?: Promise<void>;
}

interface SelectedKitProfile {
  profile: string;
  session: string;
  packages: string[];
}

interface NetworkNote {
  profile: string;
  type: 'http' | 'failed' | 'console';
  route?: string;
  status?: number;
  error?: string;
  message?: string;
}

interface KitContext {
  archive: string;
  release: ReleaseManifest;
  composition: ReleaseComposition;
  record: ReleaseManifest['artifacts'][number];
  profile: keyof typeof FIRST_APP_PROFILES;
}

interface SqlOperationSummary {
  operationId?: string;
  opId?: string;
  authorTimestampMs?: string | number;
  materialized?: string;
  outcome?: string;
}

interface SqlRetrySummary {
  original: SqlOperationSummary;
  retried: SqlOperationSummary;
}

interface SelectedOperationSummary {
  operationId: string | null;
  actual: {
    authorTimestampMs?: string | number;
    opId?: string;
    stored?: boolean;
    materialized?: string;
    finalized?: boolean;
    excluded?: boolean;
  };
  visible: string;
}

interface CoreReportSummary {
  source?: string;
  dirty?: boolean;
  version: string;
  artifacts: Record<string, string>;
}

interface CliReportSummary {
  route: 'binary' | 'npm';
  platform?: string;
  file?: string;
  sha256?: string;
  node?: string;
}

interface WorkspaceReportSummary {
  agentId: string;
  pages: string[];
  oneSharedPublisher: boolean;
  nativeProcessBeforeBrowser: boolean;
}

interface OperationFactsSummary {
  stored?: boolean;
  materialized?: string;
  finalized?: boolean;
  excluded?: boolean;
}

interface SettleDiagnosticsResult {
  operation?: unknown;
  checkpoints?: unknown;
  viewError?: string | null;
  now?: number;
  error?: string;
}

interface BrowserProfileDiagnostics {
  profile: string;
  text?: Record<string, string | null>;
  owner?: {
    applicationId?: string;
    status?: string;
    selectedOperation?: OperationInspectResult;
    error?: string;
  };
  transport?: unknown;
  error?: string;
}

interface FirstAppReport {
  status: string;
  qualification: string;
  native_checks: string;
  browser_checks: string;
  qualified: boolean;
  limits: string[];
  steps: string[];
  ux_second_pass?: {
    freshProfiles: boolean;
    viewports: number[];
    checks: string[];
    limits: string[];
    sql_grant?: SqlOperationSummary;
    sql_original_retry?: SqlRetrySummary;
    selected_operation?: SelectedOperationSummary;
    sql_new_transfer?: SqlOperationSummary;
  };
  core?: CoreReportSummary;
  tutorial_sha256?: string;
  composition?: { id: string; first_app_sha256: string };
  chronolog?: { source: string; dirty: boolean | undefined; sha256: string };
  profile?: string;
  cli?: CliReportSummary;
  workspace?: WorkspaceReportSummary;
  release_tree_root?: string;
  browser?: string;
  screenshots?: Record<string, string>;
  browser_errors?: string[];
  owner_route?: string;
  late_earlier_note?: { submittedAfterMs: number; final?: string };
  detail_navigation?: unknown;
  second_device?: { admission: string; copiedArtifacts: number };
  transport?: { sync: string; counters: unknown };
  settle_failure?: SettleDiagnosticsResult;
  operation_facts?: OperationFactsSummary;
  failed_stage?: string;
  error?: string;
  browser_network?: NetworkNote[];
  host_transport?: unknown;
  browser_profiles?: BrowserProfileDiagnostics[];
  browser_diagnostics?: Record<string, string | null> | null;
  [key: string]: unknown;
}

/**
 * Catch the page session the app registers with `tendril.transport.install` (window.tendril is
 * frozen, so a copy with a wrapped `transport` is defined in its place, as the bench does), so a
 * failure can read the page log's own state. Diagnostics only.
 */
function captureSession(): void {
  const win = window as unknown as FirstAppWindow;
  const define = Object.defineProperty;
  Object.defineProperty = function <T>(target: T, key: PropertyKey, descriptor: PropertyDescriptor): T {
    if (target === (window as object) && key === 'tendril' && descriptor?.value?.transport?.install) {
      Object.defineProperty = define;
      const api = descriptor.value as TendrilWindowApi;
      const transport = api.transport;
      const wrapped = Object.freeze({
        ...transport,
        install(session: FirstAppSession) {
          win.__firstAppSession = session;
          return transport.install(session);
        },
      });
      const copy = Object.create(Object.getPrototypeOf(api), {
        ...Object.getOwnPropertyDescriptors(api),
        transport: { value: wrapped, enumerable: true },
      }) as TendrilWindowApi;
      descriptor = { ...descriptor, value: Object.freeze(copy) };
    }
    return define.call(Object, target, key, descriptor) as T;
  };
}

/** A write's record (`inspect()`) and the page log's checkpoint status (cut, final facts, a stopped fold) on `target`. */
function settleDiagnostics(target: Page, operationId: string): Promise<SettleDiagnosticsResult> {
  return target.evaluate(async id => {
    const win = window as unknown as FirstAppWindow;
    const call = (name: string) =>
      win.__firstAppSession?.extensions?.call?.(name, []).catch(error => ({ error: String(error?.message ?? error) })) ?? null;
    const operation = await Promise.resolve(win.tendril.application.backend.operations.get(id)).catch(error => ({
      error: String(error?.message ?? error),
    }));
    const inspected = operation && 'inspect' in operation && typeof operation.inspect === 'function'
      ? await Promise.resolve(operation.inspect()).catch(error => ({ error: String(error?.message ?? error) }))
      : operation;
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null, (_, v: unknown) => typeof v === 'bigint' ? String(v) : v)) as unknown;
    return {
      operation: plain(inspected),
      checkpoints: plain(await call('log.checkpointStatus')),
      viewError: document.querySelector('#view-error')?.textContent?.trim().slice(0, 300) || null,
      now: Date.now(),
    };
  }, operationId).catch(error => ({ error: String(error instanceof Error ? error.message : error) }));
}

const root = resolve(import.meta.dirname, '..');
const execute = promisify(execFile);
const { values } = parseArgs({ options: {
  'session-archive': { type: 'string' }, 'first-app-archive': { type: 'string' },
  profile: { type: 'string' }, 'ux-second-pass': { type: 'boolean' }, diagnostic: { type: 'boolean' },
  'native-workspace': { type: 'boolean' }, 'native-only': { type: 'boolean' }, 'feedback-qualification': { type: 'boolean' }, 'network-lab-profile': { type: 'string' },
  report: { type: 'string' }, keep: { type: 'boolean' }, transport: { type: 'string', default: 'direct' }, 'tendril-binary': { type: 'boolean' },
} });
if (!values['session-archive'] && !values['first-app-archive']) throw Error('Use --first-app-archive FILE or explicit --session-archive FILE. Select --profile events|sql for the app to qualify.');
if (values['session-archive'] && values['first-app-archive']) throw Error('Do not override the session in an immutable first-app kit');
if (!['direct', 'relay'].includes(values.transport)) throw Error('Choose --transport direct or relay');
const selectedKitProfile = values['first-app-archive']
  ? JSON.parse((await execute('tar', ['-xOf', resolve(values['first-app-archive']), 'first-app-profile.json'], { maxBuffer: 16 * 1024 })).stdout) as SelectedKitProfile
  : null;
if (selectedKitProfile && selectedKitProfile.profile !== 'universal') throw Error('The first-app kit must be the universal kit (first-app-profile.json profile universal)');
const selectedProfile = (values.profile ?? 'events') as keyof typeof FIRST_APP_PROFILES;
const profileSpec = FIRST_APP_PROFILES[selectedProfile];
assert.ok(profileSpec, 'Select the supported events or sql profile');
if (selectedKitProfile) assert.deepEqual({ session: selectedKitProfile.session, packages: selectedKitProfile.packages }, profileSpec, 'The kit profile must name the exact selected package roles');
const sqlBrowser = selectedProfile === 'sql';
const feedbackQualification = Boolean(values['feedback-qualification']);
const networkLab = values['network-lab-profile'];
const nativeWorkspace = Boolean(values['native-workspace'] || values['native-only'] || feedbackQualification || networkLab);
if (nativeWorkspace && sqlBrowser) throw Error('Native workspace, feedback and network qualification use the events profile; the sql profile qualifies the browser journey');
if (networkLab && (process.env.TENDRILLER_NETWORK_LAB !== '1' || values.transport !== 'direct' || !values['first-app-archive'])) throw Error('Network lab requires an isolated container, real RTC and an immutable first-app kit');
// The binary route: the release's own executable runs every CLI step; the kit only proves the release graph.
const binaryRoute = Boolean(values['tendril-binary']);
if (binaryRoute && (nativeWorkspace || !values['first-app-archive'])) throw Error('--tendril-binary qualifies the release executable on the browser journey: use it with --first-app-archive and without native workspace options');
let sessionArchive = values['session-archive'] ? resolve(values['session-archive']) : undefined;
const reportPath = resolve(values.report ?? join(root, `.results/${sqlBrowser ? 'first-app-sql-browser' : 'first-app'}.json`));
// Removed however the run ends, unless --keep (a run killed outright is swept by the next one)
const directory = ownedTempDir('tfa-', { keep: values.keep });
const app = join(directory, 'application');
const npmCache = process.env.FIRST_APP_NPM_CACHE ? resolve(process.env.FIRST_APP_NPM_CACHE) : join(directory, 'npm-cache');
const portInput = process.env.FIRST_APP_PORT ?? '8790';
if (!/^[0-9]{1,5}$/.test(portInput) || Number(portInput) < 1 || Number(portInput) > 65535) throw Error('FIRST_APP_PORT must be an integer from 1 through 65535');
const PORT = Number(portInput), SERVICE = `https://service.localhost:${PORT}`;
// The executable resolves the service and page origins through this machine, as on a user's desktop: systemd-resolved
// answers every *.localhost name with loopback (RFC 6761). A container that only forwards DNS needs a resolver that does
// the same (CI runs dnsmasq --address=/localhost/127.0.0.1); a hosts-file line cannot cover the per-page names.
if (binaryRoute) for (const name of ['service.localhost', 'first-app-preflight.pages.localhost']) {
  const addresses = await lookup(name, { all: true }).catch(() => []);
  if (!addresses.length || addresses.some(({ address }) => !/^127\./.test(address) && address !== '::1'))
    throw Error(`--tendril-binary needs every *.localhost name to resolve to loopback on this machine; ${name} resolves to ${addresses.map(item => item.address).join(', ') || 'nothing'}. Run a resolver that answers *.localhost with 127.0.0.1 (systemd-resolved, or dnsmasq --address=/localhost/127.0.0.1).`);
}
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const jsonFile = async <T = Record<string, unknown>>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8')) as T;
const report: FirstAppReport = {
  status: 'running',
  qualification: sqlBrowser ? 'isolated-browser-first-sql' : 'isolated-browser-first-events',
  native_checks: 'not-required',
  browser_checks: 'not-run',
  qualified: false,
  limits: [
    'Synthetic local owner sessions; no live OAuth provider tested.',
    'Two separate Chromium profiles, real browser RTC/forced relay; no Internet NAT or physical mobile qualification.',
    'Scripted desktop/320px tutorial; not an unaided fresh-agent usability result.',
    nativeWorkspace
      ? 'Optional native workspace is explicitly qualified after the complete browser-first baseline; physical inputs/external providers remain unqualified.'
      : 'Optional agent/inference and native process features are not exercised by this browser-first journey.',
    ...(values.diagnostic ? ['DIRTY DIAGNOSTIC ONLY: not release or finality qualification.'] : []),
    'A test-only WebSocket forwarding boundary isolates workerd close-handshake behavior; packed host code is unchanged.',
  ],
  steps: [],
};
if (values['ux-second-pass']) {
  report.ux_second_pass = {
    freshProfiles: true,
    viewports: [1280, 320],
    checks: [],
    limits: [sqlBrowser
      ? 'SQL has no photo workflow; local file preview/consent/removal is exercised in the separate events UX run.'
      : 'Local file-picker preview/removal is tested; no physical camera/microphone or real inference provider.'],
  };
}
const uxPassed = (text: string): void => {
  report.ux_second_pass!.checks.push(text);
  passed('SECOND UX: ' + text);
};
let host: PackedHostFixture | undefined;
let browser: Browser | undefined;
let labBrowser: { browser: Browser; context: BrowserContext; close(): Promise<void> } | undefined;
let page: Page | undefined;
let stage = 'preflight';
const browserProfiles: Array<{ label: string; page: Page }> = [];
const browserNetwork: NetworkNote[] = [];
const noteNetwork = (value: NetworkNote): void => {
  if (browserNetwork.length === 96) browserNetwork.shift();
  browserNetwork.push(value);
};

// Every request is restricted to loopback hosts (scripts/first-app-fixture.ts);
// the same factory is copied into the child-process preload below.
const dispatcher = createLocalDispatcher();
setGlobalDispatcher(dispatcher);

async function run(command: string, args: string[], options: Parameters<typeof execute>[2] = {}): Promise<string> {
  const result = await execute(command, args, {
    cwd: app,
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  });
  return String(result.stdout);
}
async function transportCounters(): Promise<unknown> {
  const response = await fetch(SERVICE + '/__first_app_transport', { cache: 'no-store' });
  if (!response.ok) throw Error('TRANSPORT_MEASUREMENT_UNAVAILABLE');
  return response.json();
}
function checkpoint(name: string): void { stage = name; console.log(`First app: ${name}`); }
function passed(name: string): void { report.steps.push(name); }
async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory()
    ? files(join(dir, entry.name)) : [join(dir, entry.name)]))).flat();
}

try {
  await mkdir(app);
  await mkdir(dirname(reportPath), { recursive: true });
  const version = (await jsonFile<{ version: string }>(join(root, 'package.json'))).version;
  const proof = await jsonFile<ReleaseProvenance>(join(root, 'dist/provenance.json'));
  const toolsProof = await jsonFile<ReleaseProvenance>(join(root, 'dist/tools-manifest.json'));
  const archives: Record<string, string> = Object.fromEntries(['sdk', 'kit', 'tools', 'engine', 'runtime'].map(name =>
    [name, join(root, 'dist', `tendriller-${name}-${version}.tgz`)]));
  if (sessionArchive) archives[profileSpec.session] = sessionArchive;
  if (!values.diagnostic) assert.equal(proof.dirty, false, 'A release qualification requires clean core artifacts');
  for (const artifact of [...(proof.artifacts ?? []), ...(toolsProof.artifacts ?? [])]) {
    assert.equal(sha256(await readFile(join(root, 'dist', artifact.file))), artifact.sha256, `Archive changed: ${artifact.file}`);
  }
  report.core = {
    source: proof.source,
    dirty: proof.dirty,
    version,
    artifacts: Object.fromEntries(await Promise.all(Object.entries(archives).map(async ([name, path]) => [name, sha256(await readFile(path))]))),
  };
  let kit: KitContext | undefined;
  if (values['first-app-archive']) {
    const archive = resolve(values['first-app-archive']);
    const release = await jsonFile<ReleaseManifest>(join(root, 'dist/manifest.json'));
    const manifestKit = release.first_app;
    const record = release.artifacts.find(item => item.role === 'first-app' && item.file === manifestKit?.file);
    assert.ok(record, 'The release manifest must bind the first-app archive');
    assert.equal(manifestKit.profile, 'universal');
    assert.deepEqual(manifestKit.packages, profileSpec.packages);
    assert.equal(sha256(await readFile(archive)), record.sha256, 'The selected first-app archive must match the release manifest');
    const composition = JSON.parse(await run('tar', ['-xOf', archive, 'composition.json'])) as ReleaseComposition;
    assert.deepEqual(composition.profiles?.[selectedProfile], profileSpec);
    const selectedPackages = join(directory, 'selected-packages');
    await mkdir(selectedPackages);
    for (const role of profileSpec.packages) {
      const matches = composition.components.filter(item => item.role === role);
      assert.equal(matches.length, 1, `Exactly one ${role} package`);
      const item = matches[0];
      assert.ok(item, `Missing ${role} package`);
      assert.equal(item.file, basename(item.file));
      assert.ok(Number.isSafeInteger(item.size) && item.size > 0 && item.size <= 32 * 1024 * 1024);
      const extracted = await execute('tar', ['-xOf', archive, 'packages/' + item.file], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
      assert.equal(extracted.stdout.length, item.size);
      assert.equal(sha256(extracted.stdout), item.sha256);
      const existingArchive = archives[role];
      if (existingArchive) assert.equal(sha256(await readFile(existingArchive)), item.sha256, `The selected kit ${role} must match the local qualification graph`);
      const path = join(selectedPackages, item.file);
      await writeFile(path, extracted.stdout);
      archives[role] = path;
      if (role === profileSpec.session) sessionArchive = path;
    }
    await verifyFirstAppComposition({
      release,
      composition,
      coreProof: proof,
      toolsProof,
      archives,
      version,
      contract: CONTRACT_VERSION,
      profile: selectedProfile,
    });
    kit = { archive, release, composition, record, profile: selectedProfile };
    passed('complete exact-kit SDK/runtime/engine/tools identities before isolated host startup');
  }
  const engine = join(directory, 'engine');
  await mkdir(engine);
  const engineArchive = archives.engine;
  assert.ok(engineArchive, 'Missing engine archive');
  await run('tar', ['-xzf', engineArchive, '-C', engine]);
  const engineProof = await jsonFile<ReleaseProvenance>(join(engine, 'package/provenance.json'));
  if (kit) {
    assert.equal(engineProof.dirty, false);
    assert.equal(engineProof.source, kit.composition.core.source, 'The packed host must have the exact composition source.');
    assert.equal(engineProof.sourceTree, kit.composition.core.sourceTree, 'The packed host must have the exact composition tree.');
  }
  for (const [path, hash] of Object.entries(engineProof.files ?? {}))
    assert.equal(sha256(await readFile(join(engine, 'package', path))), hash, `Packed engine changed: ${path}`);

  // Decode only the actual canonical publication envelope in this private
  // qualifier. Bundle the exact selected PUBLIC Chronolog session archive, not host or
  // kernel sources. The raw/dev proxy remains dependency-free and gate-inert.
  checkpoint('start isolated packed host');
  let existing: Response | undefined;
  try { existing = await fetch(`${SERVICE}/health`, { signal: AbortSignal.timeout(1_000) }); } catch {}
  if (existing) { await existing.body?.cancel(); throw Error(`Port ${PORT} already serves a host. Choose an unused FIRST_APP_PORT for this isolated test; do not stop another session’s process.`); }
  // The executable takes no preload (a single executable application ignores NODE_OPTIONS), so it verifies TLS as
  // usual: the host serves a certificate naming the service and page origins, trusted through NODE_EXTRA_CA_CERTS.
  const certificate = binaryRoute ? await fixtureCertificate(directory) : undefined;
  const hostKit: Kit | undefined = kit ? { composition: { id: kit.composition.id, core: { source: kit.composition.core.source } } } : undefined;
  host = await startPackedHost({
    root,
    engine,
    directory,
    kit: hostKit,
    port: PORT,
    pageSettlement: FIRST_APP_PAGE_SETTLEMENT,
    certificate,
  });
  const { ownerToken, oauthToken } = host;
  if (kit) {
    const readiness = await (await fetch(SERVICE + '/api/readiness')).json() as {
      serviceOrigin: string;
      build: { sourceCommit: string; compositionId: string };
      creation: { available: boolean };
    };
    assert.equal(readiness.serviceOrigin, SERVICE);
    assert.equal(readiness.build.sourceCommit, kit.composition.core.source);
    assert.equal(readiness.build.compositionId, kit.composition.id);
    assert.equal(readiness.creation.available, true);
    passed('actual isolated service readiness advertises the same source and composition');
  }
  passed('packed host with isolated storage');

  checkpoint('download first-app source and install exact public packages');
  const source = await fetch(`${SERVICE}/downloads/tendriller-first-app.tgz`, { signal: AbortSignal.timeout(15_000) });
  assert.equal(source.status, 200, 'The domain must serve the first-app archive.');
  const sourceBytes = new Uint8Array(await source.arrayBuffer());
  report.tutorial_sha256 = sha256(sourceBytes);
  const sourceArchive = join(directory, 'first-app.tgz');
  await writeFile(sourceArchive, sourceBytes);
  if (kit) {
    const { archive: firstAppArchive, composition, record } = kit;
    assert.equal(sha256(await readFile(firstAppArchive)), record.sha256, 'The first-app archive changed after preflight.');
    // The binary route keeps the kit out of the workspace: the executable carries its own templates and packages.
    const kitRoot = binaryRoute ? join(directory, 'kit') : app;
    if (binaryRoute) await mkdir(kitRoot);
    await run('tar', ['-xzf', firstAppArchive, '-C', kitRoot]);
    assert.deepEqual(await jsonFile(join(kitRoot, 'composition.json')), composition, 'Extracted first-app identity changed after preflight.');
    assert.equal(composition.components.find(item => item.role === 'starter')?.sha256, report.tutorial_sha256,
      'The isolated host must serve the starter bound by the release composition.');
    // Compare every extracted source file with the actual served archive, then
    // install the archives carried by the release kit, not checkout dependencies.
    for (const file of TUTORIAL_FILES) {
      const original = await execute('tar', ['-xOf', sourceArchive, file], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
      assert.equal(sha256(await readFile(join(kitRoot, file))), sha256(original.stdout), `First-app source changed: ${file}`);
    }
    for (const item of composition.components.filter(item => profileSpec.packages.includes(item.role))) {
      const path = join(kitRoot, 'packages', item.file);
      assert.equal(sha256(await readFile(path)), item.sha256, `First-app package changed: ${item.role}`);
      if (item.role === profileSpec.session) { sessionArchive = path; archives[item.role] = path; }
      else {
        const existingArchive = archives[roleKey(item.role)];
        if (existingArchive) assert.equal(sha256(await readFile(existingArchive)), item.sha256);
        archives[item.role] = path;
      }
    }
    assert.ok(sessionArchive, 'The first-app archive must carry its pinned session package.');
    report.composition = { id: composition.id, first_app_sha256: record.sha256 };
  } else await run('tar', ['-xzf', sourceArchive, '-C', app]);
  const sdkArchive = archives.sdk;
  const kitArchive = archives.kit;
  const toolsArchive = archives.tools;
  assert.ok(sdkArchive && kitArchive && toolsArchive && sessionArchive, 'Missing required package archives');
  if (!binaryRoute) await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund',
    '--cache', npmCache, sdkArchive, kitArchive, toolsArchive, sessionArchive]);
  const sessionProof = binaryRoute
    ? JSON.parse(await run('tar', ['-xzOf', sessionArchive!, 'package/provenance.json'])) as ReleaseProvenance
    : await jsonFile<ReleaseProvenance>(join(app, 'node_modules/@chronolog/peer-session/provenance.json'));
  if (!values.diagnostic) assert.equal(sessionProof.dirty, false, 'Use a clean, explicitly selected public Chronolog archive.');
  report.chronolog = { source: sessionProof.source ?? '', dirty: sessionProof.dirty, sha256: sha256(await readFile(sessionArchive!)) };
  report.profile = selectedProfile;

  const preload = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
  const slug = sqlBrowser ? 'stock' : 'notes', mainSlug = slug, project = join(app, 'pages', slug);
  const node = async (args: string[], options: Parameters<typeof execute>[2] = {}) => run(process.execPath, ['--import', preload, ...args], { cwd: app, ...options });
  const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');
  let tendril: (args: string[], options?: Parameters<typeof execute>[2]) => Promise<Record<string, unknown>> =
    async (args, options) => JSON.parse(await node([cli, ...args], options)) as Record<string, unknown>;
  let setup: (args: string[]) => Promise<Record<string, unknown>> =
    async args => JSON.parse(await node([join(app, 'setup.ts'), ...args])) as Record<string, unknown>;
  if (binaryRoute) {
    // The release's executable for this platform, verified against the release manifest. It resolves the service and
    // page origins through this machine (checked in preflight) and trusts only the fixture's certificate beyond the
    // system roots. A dead proxy for every other origin (NODE_USE_ENV_PROXY) keeps it on loopback .localhost names.
    const platform = `${process.platform}-${process.arch}`;
    assert.ok(Object.hasOwn(CLI_PLATFORMS, platform), `The release must carry the ${platform} executable`);
    const platformKey = platform as keyof typeof CLI_PLATFORMS;
    const record = kit!.release.artifacts.find(item => item.role === `sea-${platform}`);
    assert.ok(record, `The release must carry the ${platform} executable`);
    const asset = join(root, 'dist', record.file);
    assert.equal(sha256(await readFile(asset)), record.sha256, 'The executable asset must match the release manifest');
    const bin = join(directory, 'bin');
    await mkdir(bin);
    await run('tar', ['-xzf', asset, '-C', bin, CLI_PLATFORMS[platformKey]]);
    const executable = join(bin, CLI_PLATFORMS[platformKey]);
    const proxy = 'http://127.0.0.1:9';
    const fence = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: 'localhost,.localhost', no_proxy: 'localhost,.localhost' };
    const env = {
      ...process.env, ...fence, NODE_OPTIONS: '', NODE_EXTRA_CA_CERTS: certificate!.certPath,
      TENDRIL_SEA_CACHE_DIR: join(directory, 'sea-cache'), TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '',
      // This gate starts the native agent itself, after the browser-first page exists.
      TENDRIL_NO_AUTO_AGENT: '1',
    };
    tendril = async (args, options = {}) => JSON.parse(await run(executable, args, { env, timeout: 600_000, ...options })) as Record<string, unknown>;
    // setup.ts's new/init/deploy, as the binary does them: `page new --no-publish` creates and initializes, `page publish` deploys.
    const creators = new Map<string, unknown>();
    setup = async ([action, targetSlug, ...args]) => {
      if (!targetSlug) throw Error(`setup ${action ?? 'command'} requires a target slug`);
      if (action === 'new') {
        const made = await tendril(['page', 'new', targetSlug, ...args, '--no-publish', ...(targetSlug === mainSlug ? ['--browser-first'] : [])]);
        if (!made.resumed) creators.set(targetSlug, made.creator);
        return made;
      }
      if (action === 'init') { assert.ok(creators.has(targetSlug), `page new initialized ${targetSlug}`); return { slug: targetSlug, creator: creators.get(targetSlug) }; }
      if (action === 'deploy') return tendril(['page', 'publish', targetSlug]);
      throw Error(`No binary step for setup ${action}`);
    };
    report.cli = { route: 'binary', platform, file: record.file, sha256: record.sha256 };
  } else report.cli = { route: 'npm', node: process.versions.node };
  const cliVersion = await tendril(['--version']);
  assert.equal(cliVersion.tendril, version, 'The CLI reports the release version');
  assert.equal(cliVersion.contract, CONTRACT_VERSION);
  passed(`tendril --version from the ${binaryRoute ? 'release executable' : 'npm kit on Node ' + process.versions.node}`);
  passed('domain-served workspace templates/shared helpers and independently installed exact public packages');
  checkpoint('register one workspace agent, grant pages, prepare and publish before browser roots or native agent');
  const enrolled = await tendril(['workspace', 'init', '--service', SERVICE, '--owner', 'owner@example.test', '--handle', 'first-app']);
  if (sqlBrowser) await cp(join(root, 'test/fixtures/templates/inventory'), join(app, 'templates/inventory'), { recursive: true });
  const workspaceFile = await jsonFile<{ agent: { id: string } }>(join(app, 'tendriller.json'));
  const credential = await jsonFile<{ token: string }>(join(app, '.tendriller/agent/credential.json'));
  assert.match(credential.token, /^ta_[a-z2-7]{32}$/);
  assert.equal(JSON.stringify(enrolled).includes(credential.token), false);
  assert.equal(JSON.stringify(workspaceFile).includes(credential.token), false);
  // The exact same call again resumes the page (`page new` refuses a retry whose creation intent, such as the name, differs).
  const pageNew = ['new', slug, '--template', sqlBrowser ? 'inventory' : 'notes', '--name', sqlBrowser ? 'SQL browser qualification' : 'Browser qualification', '--agent-handle', `first-app-${slug}`];
  const created = await setup(pageNew) as { id: string };
  const resumed = await setup(pageNew) as { id: string };
  assert.equal(resumed.id, created.id);
  const journal = await setup(['new', 'journal', '--template', 'notes', '--name', 'Second explicitly granted workspace page', '--agent-handle', 'first-app-journal']);
  const journalInit = await setup(['init', 'journal']);
  assert.equal(journalInit.creator, 'agent');
  const journalPublication = await setup(['deploy', 'journal']);
  assert.match(String(journalPublication.treeRoot), /^(?:cas|tree):sha256-[a-f0-9]{64}$/);
  const pageRecord = await jsonFile<{ id: string; application: string; page_url: string }>(join(app, '.tendriller/pages', created.id, 'page.json'));
  const handle = { id: pageRecord.id, application: pageRecord.application, page_url: pageRecord.page_url };
  const requestHost = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(SERVICE + '/api/agent/pages/' + handle.id + '/' + path, { ...init, headers: { Authorization: 'Bearer ' + credential.token, ...init.headers } });
    const value = await response.json() as Record<string, unknown>;
    assert.ok(response.ok, JSON.stringify(value));
    return value;
  };
  if (nativeWorkspace && !sqlBrowser) await prepareWorkspaceQualification({ app, slug, feedback: feedbackQualification, network: networkLab });
  // The browser baseline lets the owner's first browser create the page data; the journal page is agent-first.
  await setup(['init', slug, '--browser-first']);
  assert.equal((await requestHost('log/page')).logId, null, 'A browser-first page has no log until its first browser creates it');
  const prepared = await jsonFile<{ publisherKey: string }>(join(app, '.tendriller/pages', created.id, 'prepared.json'));
  const secondPrepared = await jsonFile<{ publisherKey: string }>(join(app, '.tendriller/pages', String(journal.id), 'prepared.json'));
  assert.equal(prepared.publisherKey, secondPrepared.publisherKey, 'Every page uses the SAME registered workspace signer, never per-page signing keys');
  const publication = await setup(['deploy', slug]);
  assert.match(String(publication.treeRoot), /^(?:cas|tree):sha256-[a-f0-9]{64}$/);
  assert.equal((await requestHost('log/page')).logId, null, 'Publication precedes the log the first browser creates');
  assert.equal((await setup(['deploy', slug])).treeRoot, publication.treeRoot, 'A repeated deploy of the same build names the same release tree');
  for (const path of await files(join(project, 'dist'))) assert.doesNotMatch(path, /\.tendriller|device\.sqlite|identity\.sqlite|publisher\.json/);
  report.workspace = { agentId: workspaceFile.agent.id, pages: [created.id, String(journal.id)], oneSharedPublisher: true, nativeProcessBeforeBrowser: false };
  passed('one account-agent credential, explicit page grants, shared opaque signer and signed pages without running native agent');
  // Independently qualify the current linked-account registration route, never
  // fall back to removed per-page credentials or copy an OAuth token into assets.
  const linked = join(directory, 'linked-workspace');
  await mkdir(linked);
  const key = await tendril(['workspace', 'key', '--service', SERVICE, '--handle', 'linked-agent'], { cwd: linked });
  const response = await fetch(SERVICE + '/mcp', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: 'Bearer ' + oauthToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'manage', arguments: { command: key.command } } }),
  });
  assert.equal(response.status, 200);
  const reply = await response.json() as { result?: { isError?: boolean; structuredContent?: unknown } };
  assert.ok(reply.result && !reply.result.isError);
  const registered = JSON.parse((reply.result.structuredContent as { stdout: string }).stdout) as unknown;
  const record = join(linked, 'registration.json');
  await writeFile(record, JSON.stringify(registered), { mode: 0o600, flag: 'wx', flush: true });
  await tendril(['workspace', 'adopt', '--service', SERVICE, '--credential', record], { cwd: linked });
  passed('account-linked agent registration and private workspace adoption preserve the selected service and shared signer');
  report.release_tree_root = String(publication.treeRoot);
  passed('independent signed code publication and exact retry before first data root');

  checkpoint('launch real fresh browser profiles with no native data process');
  const certificatePin = await localCertificatePin(PORT);
  const browserOptions = fixtureBrowserOptions({ certificatePin, port: PORT });
  if (networkLab) {
    const { launchNetworkBrowser } = await import('../test/e2e/network-qualification/browser-launch.ts');
    labBrowser = await launchNetworkBrowser(browserOptions);
    browser = labBrowser.browser;
  } else browser = await chromium.launch(browserOptions);
  report.browser = browser.version();
  report.browser_checks = 'running';
  report.screenshots = {};
  async function profile(viewport: { width: number; height: number }): Promise<{ context: BrowserContext; page: Page }> {
    const context = labBrowser && browserProfiles.length === 0 ? labBrowser.context : await browser!.newContext({ viewport });
    await context.addCookies([{ name: '__Host-tendriller', value: ownerToken, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
    await context.addInitScript(({ relay }: { relay: boolean }) => {
      const win = window as unknown as FirstAppWindow;
      const Native = globalThis.RTCPeerConnection;
      win.__firstAppRtcPeers = [];
      globalThis.RTCPeerConnection = class extends Native {
        constructor(...args: ConstructorParameters<typeof RTCPeerConnection>) {
          if (relay) throw Error('QUALIFICATION_RTC_UNAVAILABLE');
          super(...args);
          win.__firstAppRtcPeers!.push(this);
        }
      };
    }, { relay: values.transport === 'relay' });
    if (process.env.FIRST_APP_NO_SHARED_WORKER === '1') await context.addInitScript(() => { delete (globalThis as { SharedWorker?: unknown }).SharedWorker; });
    // The page session the app installs (`tendril.transport.install`), for failure diagnostics only
    await context.addInitScript(captureSession);
    const label = browserProfiles.length ? 'second' : 'first';
    context.on('response', res => {
      const url = new URL(res.url());
      if (res.status() >= 400 && url.pathname.includes('/peers/')) noteNetwork({ profile: label, type: 'http', route: url.pathname.split('/peers/').at(-1)!.split('/').slice(0, 2).join('/'), status: res.status() });
    });
    context.on('requestfailed', request => {
      const url = new URL(request.url());
      if (url.pathname.includes('/peers/')) noteNetwork({ profile: label, type: 'failed', route: url.pathname.split('/peers/').at(-1)!.split('/').slice(0, 2).join('/'), error: request.failure()?.errorText?.slice(0, 160) });
    });
    context.on('console', message => {
      if (message.type() === 'warning' || message.type() === 'error') noteNetwork({ profile: label, type: 'console', message: message.text().slice(0, 240) });
    });
    const target = await context.newPage();
    await target.setViewportSize(viewport);
    target.on('pageerror', error => { report.browser_errors ??= []; if (report.browser_errors.length < 12) report.browser_errors.push(error.message.slice(0, 300)); });
    browserProfiles.push({ label, page: target });
    await target.goto(handle.page_url);
    await chooseSeparateAccess(target);
    return { context, page: target };
  }
  const first = await profile({ width: 1280, height: 960 });
  page = first.page;
  const saveButton = (target: Page) => target.locator(sqlBrowser ? '#bin-form button[value=add]' : '#submit');
  // Inventory: exact change lookup, replay author time, schema and grants live in ⋯ → Developer tools (#/system/developer).
  const devTools = async (target: Page) => { await target.evaluate(() => { location.hash = '#/system/developer'; }); await expect(target.locator('#result')).toBeVisible({ timeout: 30_000 }); };
  const closeSheet = async (target: Page, returnUrl?: string) => {
    await target.keyboard.press('Escape');
    await expect(target.locator('dialog[open]')).toHaveCount(0);
    // A sheet may disappear before the same-document history traversal finishes.
    if (returnUrl !== undefined) await target.waitForURL(url => url.href === returnUrl);
  };
  await expect(saveButton(page)).toBeEnabled({ timeout: 60_000 });
  // The device key shows once the admission state reaches the page, which may follow the save button.
  await expect(page.locator('#public-key')).toHaveValue(/^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/, { timeout: 60_000 });
  const firstKey = await page.locator('#public-key').inputValue();
  // A write may not be dated before the log's creation (AUTHOR_TIME_BEFORE_GENESIS). The late, earlier
  // writes below are dated from this moment: the page is open (its log created, this device admitted)
  // and nothing is written yet, so they precede every ordinary write that follows.
  const openedAtMs = await page.evaluate(() => Date.now());
  await page.waitForTimeout(5);
  report.owner_route = process.env.FIRST_APP_NO_SHARED_WORKER === '1' || sqlBrowser ? 'elected' : 'shared-or-elected';
  const screenshot = async (target: Page, label: string) => {
    const file = `first-app-${sqlBrowser ? 'sql-' : ''}${label}.png`;
    await target.screenshot({ path: join(dirname(reportPath), file), fullPage: true });
    report.screenshots![label] = file;
  };
  await screenshot(page, 'desktop-before');
  // A note's operation is read where a person finds it: open the note, read its receipt, go back.
  async function noteOperation(target: Page, text: string, step = 'stored'): Promise<string | null> {
    const listUrl = target.url();
    await target.locator('#notes a.ds-item').filter({ hasText: text }).first().click();
    await expect(target.locator(`#receipt [data-step="${step}"][data-done="true"]`)).toBeVisible({ timeout: 30_000 });
    const id = await target.locator('#receipt').getAttribute('data-operation-id');
    await closeSheet(target, listUrl);
    await expect(target.locator('#receipt')).toHaveCount(0);
    return id;
  }
  async function selectDomainWithoutNavigation(selector: string): Promise<string> {
    const beforeHash = new URL(page!.url()).hash;
    const identity = await page!.evaluate(() => {
      const win = window as unknown as FirstAppWindow;
      win.__firstAppDomainDocument = crypto.randomUUID();
      return { marker: win.__firstAppDomainDocument, timeOrigin: performance.timeOrigin };
    });
    const sameDocument = async () => {
      assert.deepEqual(await page!.evaluate(() => {
        const win = window as unknown as FirstAppWindow;
        return { marker: win.__firstAppDomainDocument ?? null, timeOrigin: performance.timeOrigin };
      }), identity,
        'Domain selection and browser history must not reload or replace the document under the publication base URL');
      assert.equal(await page!.evaluate(() => Boolean((window as unknown as FirstAppWindow).tendril.application.backend)), true, 'The installed local backend survives fragment navigation');
    };
    if (values['ux-second-pass']) { await page!.locator(selector).first().focus(); await page!.keyboard.press('Enter'); }
    else await page!.locator(selector).first().click();
    await expect.poll(() => new URL(page!.url()).hash).not.toBe(beforeHash);
    const selectedHash = new URL(page!.url()).hash;
    await sameDocument();
    await page!.goBack();
    await expect.poll(() => new URL(page!.url()).hash).toBe(beforeHash);
    await sameDocument();
    await page!.goForward();
    await expect.poll(() => new URL(page!.url()).hash).toBe(selectedHash);
    await sameDocument();
    passed('domain selection, Back and Forward preserve document identity, performance.timeOrigin and the installed backend');
    return selectedHash;
  }
  let originalOperation: string | null = null;
  if (sqlBrowser) {
    await devTools(page);
    await page.locator('#author-time').fill(String(openedAtMs + 2));
    await page.locator('#initialize').click();
    await expect(page.locator('#stock a.ds-item')).toHaveCount(2, { timeout: 60_000 });
    originalOperation = await page.locator('#op-id').inputValue();
    await closeSheet(page);
    await selectDomainWithoutNavigation('#stock a.ds-item');
    await page.locator('#move').click();
    await page.locator('#from').fill('source');
    await page.locator('#to').fill('destination');
    await page.locator('#units').fill('2');
    await page.locator('#review-balances').click();
    await closeSheet(page);
    await page.locator('#bin-id').fill('unsent-bin-draft');
    await devTools(page);
    await page.locator('#author-time').fill(String(openedAtMs));
    await page.locator('#initialize').click();
    await page.locator('#op-id').fill(originalOperation);
    await page.locator('#inspect').click();
    await expect(page.locator('#result')).toContainText('rejected', { timeout: 60_000 });
    await expect(page.locator('#bin-id')).toHaveValue('unsent-bin-draft');
    await page.locator('#author-time').fill(String(openedAtMs + 4));
    await page.locator('#add-labels').click();
    await expect(page.locator('#label-editor')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('#schema')).toContainText('label');
    await page.locator('#author-time').fill('');
    await closeSheet(page);
    passed('ordinary late earlier DDL revises a previous SQL outcome, invalidates catalog/forms and preserves draft');
  } else {
    await page.locator('#note').fill('first durable note');
    await page.locator('#submit').click();
    await expect(page.locator('#notes')).toContainText('first durable note', { timeout: 30_000 });
    originalOperation = await noteOperation(page, 'first durable note');
    const notesListUrl = page.url();
    await selectDomainWithoutNavigation('#notes a.ds-item');
    await closeSheet(page, notesListUrl);
    const beforeLateHash = new URL(page.url()).hash;
    await page.locator('#note').fill('unsent draft survives earlier operation');
    if (values['ux-second-pass']) { await page.keyboard.press('Home'); await page.keyboard.press('ArrowRight'); }
    const selectedCaret = values['ux-second-pass']
      ? await page.locator('#note').evaluate((node: HTMLTextAreaElement | HTMLInputElement) => [node.selectionStart, node.selectionEnd])
      : null;
    // How long after its author time the late note reached the log: the host's window must outlast it
    report.late_earlier_note = {
      submittedAfterMs: await page.evaluate(async authorTimeMs => {
        const win = window as unknown as FirstAppWindow;
        const operation = await win.tendril.application.backend.submit({
          operationId: 'late-earlier-note',
          authorTimeMs,
          updates: [{ topic: 'notes', input: { command: 'putNote', arguments: { noteId: 'earlier-stable-id', text: 'late earlier note' } } }],
        });
        await operation.materialized();
        return Date.now() - authorTimeMs;
      }, openedAtMs),
    };
    await expect(page.locator('#notes a.ds-item')).toHaveCount(2);
    // Newest first: the late, earlier-authored note slots in below, by its author time.
    await expect(page.locator('#notes a.ds-item').last()).toContainText('late earlier note');
    await expect(page.locator('#note')).toHaveValue('unsent draft survives earlier operation');
    assert.equal(new URL(page.url()).hash, beforeLateHash);
    if (values['ux-second-pass']) {
      await expect(page.locator('#note')).toBeFocused();
      assert.deepEqual(await page.locator('#note').evaluate((node: HTMLTextAreaElement | HTMLInputElement) => [node.selectionStart, node.selectionEnd]), selectedCaret);
      uxPassed('desktop keyboard selection, Back/deep link and caret/focus survive earlier incoming work');
    }
    passed('late earlier authored operation reorders the domain without replacing draft or deep link');
  }
  if (values['ux-second-pass']) {
    await screenshot(page, 'ux-desktop-before');
    if (sqlBrowser) {
      const id = 'long-bin-' + 'b'.repeat(40), label = 'Long label ' + 'L'.repeat(100);
      await page.locator('#bin-id').fill(id);
      await page.locator('#bin-units').fill('4');
      await page.locator('#bin-label').fill(label);
      await page.locator('#bin-form button[value=add]').click();
      await expect(page.locator('#stock')).toContainText(id);
      await expect(page.locator('#stock')).toContainText(label);
      await page.locator('#stock a.ds-item').filter({ hasText: id }).focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('dialog[open]')).toContainText(id);
      await closeSheet(page);
      await page.locator('#bin-id').fill('unsent-bin-draft');
    } else {
      const max = await page.locator('#note').evaluate((node: HTMLTextAreaElement | HTMLInputElement) => node.maxLength);
      const text = ('Long allowed note ' + 'Unbroken'.repeat(300)).slice(0, max > 0 ? Math.min(max, 2000) : 1800);
      if (await page.locator('#new').isVisible()) await page.locator('#new').click();
      await page.locator('#note').fill(text);
      await page.keyboard.press('Tab');
      await expect(page.locator('#submit')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(page.locator('#note')).toBeFocused();
      await page.locator('#submit').click();
      await expect(page.locator('#notes')).toContainText('Long allowed note');
      await page.locator('#notes a.ds-item').filter({ hasText: 'Long allowed note' }).focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#detail-text')).toContainText((text.split('\n')[0] ?? '').slice(0, 40));
      await page.keyboard.press('Escape');
      await page.locator('#note').fill('unsent draft survives earlier operation');
      // A link to a note that is not in the notebook explains itself and leaves the draft alone.
      await page.goto(new URL('#/notes/ux-unavailable-original', page.url()).href);
      await expect(page.locator('#detail-text')).toContainText('isn’t in the notebook right now');
      await page.keyboard.press('Escape');
      await expect(page.locator('#note')).toHaveValue('unsent draft survives earlier operation');
      await expect(page.locator('#submit')).toBeEnabled();
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'Desktop long content must wrap without page overflow');
    uxPassed(sqlBrowser ? 'desktop long SQL bin/label content and keyboard domain selection' : 'desktop long allowed note, keyboard activation and retained draft after an unavailable inspector action');
    await screenshot(page, 'ux-desktop-after');
  }
  await screenshot(page, 'desktop-after');
  checkpoint('save complete graph, disconnect and reload before offline CRUD');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: /Use it offline/ }).click();
  await expect(page.locator('.ds-toast')).toContainText('Ready offline', { timeout: 60_000 });
  await first.context.setOffline(true);
  await page.reload();
  await expect(saveButton(page)).toBeEnabled({ timeout: 60_000 });
  await expect(page.locator('#public-key')).toHaveValue(firstKey);
  if (sqlBrowser) {
    await expect(page.locator('#stock a.ds-item')).toHaveCount(values['ux-second-pass'] ? 3 : 2, { timeout: 60_000 });
    await expect(page.locator('#bin-id')).toHaveValue('unsent-bin-draft');
    await page.locator('#bin-id').fill('offline-bin');
    await page.locator('#bin-units').fill('3');
    await page.locator('#bin-form button[value=add]').click();
    await expect(page.locator('#stock')).toContainText('offline-bin', { timeout: 60_000 });
  } else {
    await expect(page.locator('#note')).toHaveValue('unsent draft survives earlier operation');
    if (await page.locator('#new').isVisible()) await page.locator('#new').click();
    await page.locator('#note').fill('offline durable note');
    await page.locator('#submit').click();
    await expect(page.locator('#notes')).toContainText('offline durable note', { timeout: 30_000 });
  }
  await page.reload();
  await expect(saveButton(page)).toBeEnabled({ timeout: 60_000 });
  await expect(page.locator(sqlBrowser ? '#stock' : '#notes')).toContainText(sqlBrowser ? 'offline-bin' : 'offline durable note', { timeout: 60_000 });
  if (!sqlBrowser) report.detail_navigation = await measureDetailNavigation(page);
  passed('complete immutable graph acknowledgment, offline local CRUD and reload with the same signing identity');
  await first.context.setOffline(false);

  checkpoint('second profile signs in and is admitted automatically by the first browser');
  const second = await profile({ width: 320, height: 800 });
  await expect(second.page.locator('#public-key')).toHaveValue(/^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/, { timeout: 60_000 });
  const secondKey = await second.page.locator('#public-key').inputValue();
  assert.notEqual(secondKey, firstKey);
  await screenshot(second.page, 'phone-before-admission');
  // Plain sign-in only: the online first browser verifies the host attestation against the pinned key
  // and owner account, signs the admission and wraps the keys. No code, request or package is copied.
  await expect(saveButton(second.page)).toBeEnabled({ timeout: 60_000 });
  // A device of the owner's own account: the notice says which, how it came in, and asks whether that was them
  const arrival = page.locator('#devices .admission-notices li[data-kind=own-device]').filter({ hasText: `${secondKey.slice(0, 8)}…${secondKey.slice(-4)}` });
  await expect(arrival).toContainText(/^New device: .+ signed in with your account on .+\. Was that you\?/u, { timeout: 30_000 });
  await expect(arrival.getByRole('button', { name: 'That was me', includeHidden: true })).toHaveCount(1);
  await expect(arrival.getByRole('button', { name: 'Remove', includeHidden: true })).toHaveCount(1);
  await expect(second.page.locator(sqlBrowser ? '#stock' : '#notes')).toContainText(sqlBrowser ? 'offline-bin' : 'offline durable note', { timeout: 60_000 });
  // Answered, as somebody who has the page open does: unanswered, the next opening brings it forward over the page
  await arrival.getByRole('button', { name: 'That was me', includeHidden: true }).dispatchEvent('click');
  await expect(arrival).toHaveCount(0, { timeout: 30_000 });
  // Both replicas list both devices from the signed membership; the phone marks itself.
  for (const target of [page, second.page]) {
    for (const key of [firstKey, secondKey]) {
      await expect(target.locator('#devices .admission-members')).toContainText(`key ${key.slice(0, 8)}…${key.slice(-4)}`, { timeout: 30_000 });
    }
  }
  await expect(second.page.locator('#devices .admission-members')).toContainText('this device');
  report.second_device = { admission: 'attested', copiedArtifacts: 0 };
  let uxDeniedOperation: string | undefined;
  if (sqlBrowser) {
    if (values['ux-second-pass']) {
      await second.page.locator('#stock a.ds-item[data-ds-item="source"]').click();
      await second.page.locator('#bin-new-units').fill('11');
      await second.page.locator('#bin-save').click();
      await closeSheet(second.page);
      await expect(second.page.locator('#outbox li[data-state="rejected"]')).toBeVisible({ timeout: 30000 });
      uxDeniedOperation = await second.page.locator('#op-id').inputValue();
      await expect(second.page.locator('#result')).toContainText('rejected');
      await expect(saveButton(second.page)).toBeEnabled();
      uxPassed("phone crypto writer without SQL grants stores a visibly rejected update to a different author’s bin without losing its draft or disabling unrelated authoring");
      await page.locator('#bin-id').fill('ux peer-arrival draft');
      await page.locator('#bin-id').focus();
    }
    const previousGrantSelection = await page.locator('#op-id').inputValue();
    await devTools(page);
    await page.locator('#sql-grantee').fill(secondKey);
    await page.locator('#sql-grant').click();
    await expect(page.locator('#op-id')).not.toHaveValue(previousGrantSelection);
    const grantOperation = await page.locator('#op-id').inputValue();
    await expect(page.locator('#result')).toContainText(grantOperation, { timeout: 30000 });
    await expect(page.locator('#result')).toContainText('accepted', { timeout: 30_000 });
    if (values['ux-second-pass']) {
      report.ux_second_pass!.sql_grant = await page.evaluate(async id => {
        const win = window as unknown as FirstAppWindow;
        const op = await win.tendril.application.backend.operations.get(id);
        const value = await op!.inspect();
        return { operationId: value.operationId, opId: value.opId, authorTimestampMs: value.authorTimestampMs, materialized: value.materialized?.outcome };
      }, grantOperation);
    }
    if (values['ux-second-pass'] && uxDeniedOperation) {
      const before = await second.page.evaluate(async id => {
        const win = window as unknown as FirstAppWindow;
        const op = await win.tendril.application.backend.operations.get(id);
        return op!.inspect();
      }, uxDeniedOperation);
      await devTools(second.page);
      await second.page.locator('#retry').click();
      await expect(second.page.locator('#result')).toContainText('rejected');
      await closeSheet(second.page);
      const after = await second.page.evaluate(async id => {
        const win = window as unknown as FirstAppWindow;
        const op = await win.tendril.application.backend.operations.get(id);
        return op!.inspect();
      }, uxDeniedOperation);
      assert.equal(after.opId, before.opId);
      assert.equal(after.authorTimestampMs, before.authorTimestampMs);
      report.ux_second_pass!.sql_original_retry = {
        original: { operationId: before.operationId, opId: before.opId, authorTimestampMs: before.authorTimestampMs, outcome: before.materialized?.outcome },
        retried: { operationId: after.operationId, opId: after.opId, authorTimestampMs: after.authorTimestampMs, outcome: after.materialized?.outcome },
      };
      await expect(second.page.locator('#bin-id')).toHaveValue('source');
      uxPassed('retry retains the exact rejected proposal/time/ID and reviewed draft after a later SQL grant; no silent retimestamp');
    }
    await closeSheet(page);
    await second.page.locator('#move').click();
    await second.page.locator('#from').fill('source');
    await second.page.locator('#to').fill('destination');
    await second.page.locator('#units').fill('2');
    await second.page.locator('#review-balances').click();
    if (values['ux-second-pass']) await page.locator('#bin-id').focus();
    await second.page.locator('#transfer button[type=submit]').click();
    await expect(second.page.locator('#result')).toContainText('accepted', { timeout: 60_000 });
    await expect(page.locator('#receipts')).toContainText('2 units', { timeout: 60_000 });
    if (values['ux-second-pass']) {
      await expect(page.locator('#bin-id')).toBeFocused();
      await expect(page.locator('#bin-id')).toHaveValue('ux peer-arrival draft');
      uxPassed('SQL peer transfer invalidates rows/receipts without replacing focused local draft');
    }
    passed('separate ordinary SQL column/insert grants, browser-to-browser guarded transfer and materialized remote read');
  } else {
    if (values['ux-second-pass']) { await page.locator('#note').fill('ux peer-arrival draft'); await page.locator('#note').focus(); }
    await second.page.locator('#note').fill('second-profile note');
    await second.page.locator('#submit').click();
    await expect(page.locator('#notes')).toContainText('second-profile note', { timeout: 60_000 });
    const note = second.page.locator('#notes a.ds-item').filter({ hasText: 'second-profile note' });
    await note.click();
    await second.page.locator('#edit').click();
    await second.page.locator('#note').fill('second-profile edited');
    await second.page.locator('#submit').click();
    await expect(page.locator('#notes')).toContainText('second-profile edited', { timeout: 60_000 });
    // Edit closed the note; reopen it, then delete and confirm in place.
    await second.page.locator('#notes a.ds-item').filter({ hasText: 'second-profile edited' }).first().click();
    await second.page.locator('#delete').click();
    await second.page.getByRole('button', { name: 'Delete', exact: true }).last().click();
    await expect(page.locator('#notes')).not.toContainText('second-profile edited', { timeout: 60_000 });
    if (values['ux-second-pass']) {
      await expect(page.locator('#note')).toBeFocused();
      await expect(page.locator('#note')).toHaveValue('ux peer-arrival draft');
      uxPassed('phone create/edit/delete converges while the desktop focused draft survives incoming work');
    }
    passed('two automatically admitted browser authors converge across create/edit/delete without native process');
  }
  if (values['ux-second-pass']) {
    checkpoint('separate second UX pass: phone long content, selected facts and optional local media');
    await screenshot(second.page, 'ux-phone-before');
    if (sqlBrowser) await second.page.locator('#move').click();
    const phoneField = second.page.locator(sqlBrowser ? '#units' : '#note');
    await phoneField.focus();
    await second.page.keyboard.press('Tab');
    await expect(sqlBrowser ? second.page.getByRole('button', { name: 'More units' }) : second.page.locator('#submit')).toBeFocused();
    await second.page.keyboard.press('Shift+Tab');
    await expect(phoneField).toBeFocused();
    if (sqlBrowser) await closeSheet(second.page);
    const phoneLong = second.page.locator(sqlBrowser ? '#stock a.ds-item' : '#notes a.ds-item').filter({ hasText: sqlBrowser ? 'long-bin-' : 'Long allowed note' });
    const phoneDocument = await second.page.evaluate(() => performance.timeOrigin);
    await phoneLong.focus();
    await second.page.keyboard.press('Enter');
    assert.equal(await second.page.evaluate(() => performance.timeOrigin), phoneDocument);
    await expect(second.page.locator(sqlBrowser ? 'dialog[open]' : '#detail-text')).toContainText(sqlBrowser ? 'long-bin-' : 'Long allowed note');
    uxPassed('320px keyboard Tab/Shift+Tab, Enter deep link and long domain detail remain in the same document');
    if (!sqlBrowser) {
      const observer = page;
      await observer.evaluate(() => {
        const win = window as unknown as FirstAppWindow;
        win.__uxSignals = [];
        win.__uxSignalStop = new AbortController();
        win.__uxSignalTask = (async () => {
          try {
            for await (const value of win.tendril.signals.subscribe({ mode: 'all', signal: win.__uxSignalStop!.signal })) {
              win.__uxSignals!.push(value.topic);
            }
          } catch (error) {
            if (!win.__uxSignalStop!.signal.aborted) throw error;
          }
        })();
      });
      await expect.poll(async () => {
        await second.page.evaluate(() => (window as unknown as FirstAppWindow).tendril.signals.send('ux/media-boundary-probe', { ready: true }));
        return observer.evaluate(() => (window as unknown as FirstAppWindow).__uxSignals!.includes('ux/media-boundary-probe'));
      }, { timeout: 15000 }).toBe(true);
      const eventCount = async () => second.page.evaluate(async () => {
        const win = window as unknown as FirstAppWindow;
        const view = await win.tendril.application.backend.readView();
        try { return view.revision.digest; } finally { await view.release(); }
      });
      const before = await eventCount();
      await second.page.locator('#note').fill('UX media cancellation draft');
      await second.page.getByRole('button', { name: /Photo/ }).first().click();
      await expect(second.page.locator('#media-file')).toBeAttached();
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=', 'base64');
      await second.page.locator('#media-file').setInputFiles({ name: 'ux-local-a.png', mimeType: 'image/png', buffer: png });
      await expect(second.page.locator('#media-preview')).toBeVisible();
      await expect(second.page.locator('#media-share')).not.toBeChecked();
      assert.match(await second.page.locator('#media-preview').getAttribute('src') ?? '', /^blob:/);
      if (await second.page.locator('#media-share').isVisible()) await second.page.locator('#media-share').check();
      await second.page.locator('#media-file').setInputFiles({ name: 'ux-local-b.png', mimeType: 'image/png', buffer: png });
      await expect(second.page.locator('#media-share')).not.toBeChecked();
      await second.page.locator('#media-cancel').click();
      await expect(second.page.locator('#media-preview')).toBeHidden();
      await expect(second.page.locator('#media-share')).not.toBeChecked();
      await second.page.keyboard.press('Escape');
      await expect(second.page.locator('#note')).toHaveValue('UX media cancellation draft');
      await expect(saveButton(second.page)).toBeEnabled();
      assert.equal(await eventCount(), before, 'A local preview/consent/removal cannot silently create durable media operations');
      await second.page.evaluate(() => (window as unknown as FirstAppWindow).tendril.signals.send('ux/media-boundary-probe', { finished: true }));
      await observer.evaluate(async () => {
        const win = window as unknown as FirstAppWindow;
        win.__uxSignalStop!.abort();
        await win.__uxSignalTask;
      });
      assert.deepEqual(await observer.evaluate(() => (window as unknown as FirstAppWindow).__uxSignals!.filter(topic => !topic.startsWith('ux/'))), [], 'No photo or inference signal may be shared implicitly');
      uxPassed('phone local image preview is blob-local; each replacement resets consent, removal/cancellation retains draft, no durable operation or peer media signal appears');
    }
    const operationId = sqlBrowser ? await second.page.locator('#op-id').inputValue() : await noteOperation(second.page, 'Long allowed note');
    if (!sqlBrowser) {
      await second.page.locator('#notes a.ds-item').filter({ hasText: 'Long allowed note' }).first().click();
      await expect(second.page.locator('#receipt')).toHaveAttribute('data-operation-id', operationId ?? '');
    }
    const actual = await second.page.evaluate(async id => {
      const win = window as unknown as FirstAppWindow;
      const op = await win.tendril.application.backend.operations.get(id);
      return op!.inspect();
    }, operationId ?? '');
    const visible = await second.page.locator(sqlBrowser ? '#result' : '#receipt').innerText();
    report.ux_second_pass!.selected_operation = {
      operationId,
      actual: { authorTimestampMs: actual.authorTimestampMs, opId: actual.opId, stored: actual.stored, materialized: actual.materialized?.outcome, finalized: actual.finalized, excluded: actual.excluded },
      visible,
    };
    if (sqlBrowser) {
      report.ux_second_pass!.sql_new_transfer = { operationId: actual.operationId, opId: actual.opId, authorTimestampMs: actual.authorTimestampMs, outcome: actual.materialized?.outcome };
      assert(BigInt(actual.authorTimestampMs ?? 0) >= BigInt(report.ux_second_pass!.sql_grant!.authorTimestampMs as string | number | bigint), 'The genuinely new transfer is authored after the actual grant; the original retry keeps its earlier time');
    }
    await screenshot(second.page, 'ux-phone-facts-before');
    if (sqlBrowser) await expect(second.page.locator('#result')).toContainText(actual.materialized?.outcome ?? '');
    else {
      await expect(second.page.locator('#receipt [data-step="shared"]')).toHaveAttribute('data-done', String(actual.finalized === true || ['accepted', 'final'].includes(actual.status ?? '')), { timeout: 3000 });
      await expect(second.page.locator('#receipt')).toHaveAttribute('data-outcome', actual.materialized?.outcome ?? '');
    }
    assert.equal(await second.page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'Phone long content must not horizontally overflow');
    uxPassed('selected operation visible independent facts agree with its authenticated inspection without pressing Inspect');
    await screenshot(second.page, 'ux-phone-after');
  }
  // Page data syncs through the page's log service (no browser-to-browser data path): both
  // browsers hold the write, and the service settles it
  report.transport = { sync: 'page log service', counters: await transportCounters() };
  await expect.poll(() => page!.evaluate(async id => {
    const win = window as unknown as FirstAppWindow;
    const operation = await win.tendril.application.backend.operations.get(id);
    return operation ? (await operation.inspect()).finalized : false;
  }, originalOperation ?? ''), { timeout: FIRST_APP_SETTLE_WAIT_MS }).toBe(true).catch(async error => {
    // Why the write never settled: its own record, and per domain the cut, the final facts and a
    // fold stopped (`interrupted`: the reason and what it lacked)
    report.settle_failure = await settleDiagnostics(page!, originalOperation ?? '');
    console.error(`First app: the original operation never settled; diagnostics ${JSON.stringify(report.settle_failure)}`);
    throw error;
  });
  passed("the second browser holds the first browser's write, which the page log service settled");
  const selectedOperation = await page.evaluate(async id => {
    const win = window as unknown as FirstAppWindow;
    const operation = await win.tendril.application.backend.operations.get(id);
    return operation ? operation.inspect() : null;
  }, originalOperation ?? '');
  assert.ok(selectedOperation?.stored);
  report.operation_facts = { stored: selectedOperation.stored, materialized: selectedOperation.materialized?.outcome, finalized: selectedOperation.finalized, excluded: selectedOperation.excluded };
  // The page's log service settles every write: the final wait resolves with the settled outcome
  const settled = await page.evaluate(async id => {
    const win = window as unknown as FirstAppWindow;
    const op = await win.tendril.application.backend.operations.get(id);
    return (await op!.finalized()).outcome;
  }, originalOperation ?? '');
  assert.equal(settled, 'accepted');
  passed("the page log settles the browser's write: its final wait resolves with the settled outcome");
  if (!sqlBrowser) {
    // The late, earlier note reached the host inside its window, so the host settles it as accepted (not late)
    report.late_earlier_note!.final = await page.evaluate(async id => {
      const win = window as unknown as FirstAppWindow;
      const op = await win.tendril.application.backend.operations.get(id);
      return (await op!.finalized()).outcome;
    }, 'late-earlier-note');
    assert.equal(report.late_earlier_note!.final, 'accepted', `The late, earlier note was refused once final (${report.late_earlier_note!.submittedAfterMs} ms after its author time): the host's window is shorter than the run's late writes`);
  }
  await screenshot(second.page, 'phone-after');
  assert.equal(await second.page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, '320px must not horizontally scroll');
  await second.page.reload();
  await expect(saveButton(second.page)).toBeEnabled({ timeout: 60_000 });
  await expect(page.locator('#public-key')).toHaveValue(firstKey);
  await expect(second.page.locator('#public-key')).toHaveValue(secondKey);
  passed('fresh desktop/320px profiles, long-lived identity and materialized state after second-device reload');
  if (nativeWorkspace) {
    const primary = { ...handle, application: pageRecord.application };
    await qualifyFirstAppWorkspace({
      app,
      slug,
      primary,
      journal: { id: String(journal.id), page_url: String(journal.page_url) },
      publicKey: prepared.publisherKey,
      first,
      second,
      profile,
      setup: async args => {
        const res = await setup(args);
        return { id: String(res.id), page_url: String(res.page_url) };
      },
      tendril,
      node,
      cli,
      preload,
      expect,
      report,
      transportCounters: async () => await transportCounters() as HostCounters,
      feedback: feedbackQualification,
      network: networkLab,
      checkpoint,
      passed,
      sha256,
    });
  }
  report.native_checks = nativeWorkspace ? 'passed' : 'not-required';
  report.browser_checks = 'passed';
  report.status = values.diagnostic ? 'diagnostic-passed' : 'passed';
  report.qualified = !values.diagnostic;
  console.log(nativeWorkspace
    ? 'Browser-first baseline plus explicitly requested optional workspace qualification completed. Exact evidence and process lifetimes are recorded.'
    : 'Browser-first journey completed without a native data process. Exact evidence and explicit limits are in the report.');
} catch (error) {
  report.status = 'failed';
  report.failed_stage = stage;
  report.error = error instanceof Error ? error.message : String(error);
  if (report.browser_checks === 'running') report.browser_checks = 'failed';
  report.browser_network = browserNetwork;
  report.host_transport = await transportCounters().catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }));
  report.browser_profiles = [];
  for (const prof of browserProfiles) {
    if (prof.page.isClosed()) continue;
    const details = await Promise.race([
      prof.page.evaluate(async (): Promise<Omit<BrowserProfileDiagnostics, 'profile'>> => {
        const win = window as unknown as FirstAppWindow;
        const text = Object.fromEntries(['connection-status', 'session-status', 'submission-status', 'result', 'operation-status', 'view-error', 'provision-status'].map(id => [id, document.getElementById(id)?.textContent ?? null]));
        let owner: BrowserProfileDiagnostics['owner'], transport: unknown;
        try {
          const backend = win.tendril.application.backend;
          owner = { applicationId: backend.applicationId, status: backend.status };
          const id = (document.getElementById('op-id') as HTMLInputElement | null)?.value ?? (document.getElementById('operation-id') as HTMLInputElement | null)?.value;
          if (id) {
            const op = await backend.operations.get(id);
            if (op) owner.selectedOperation = await op.inspect();
          }
        } catch (err) { owner = { error: err instanceof Error ? err.message : String(err) }; }
        try { transport = await win.tendril.transport.refresh(); } catch (err) { transport = { error: err instanceof Error ? err.message : String(err) }; }
        return { text, owner, transport };
      }).catch((err: unknown): Omit<BrowserProfileDiagnostics, 'profile'> => ({ error: err instanceof Error ? err.message : String(err) })),
      new Promise<Omit<BrowserProfileDiagnostics, 'profile'>>(r => setTimeout(() => r({ error: 'DIAGNOSTICS_DEADLINE' }), 6000)),
    ]);
    report.browser_profiles.push({ profile: prof.label, ...details });
    try {
      const file = `first-app-${prof.label}-failure.png`;
      await prof.page.screenshot({ path: join(dirname(reportPath), file), fullPage: true, timeout: 10000 });
      report.screenshots ??= {};
      report.screenshots[prof.label + '-failure'] = file;
    } catch {}
  }
  if (page && !page.isClosed()) {
    report.browser_diagnostics = await page.evaluate(() => Object.fromEntries(['connection-status', 'session-status', 'submission-status', 'result', 'operation-status', 'view-error'].map(id => [id, document.getElementById(id)?.textContent ?? null]))).catch(() => null);
    try {
      await page.screenshot({ path: join(dirname(reportPath), 'first-app-failure.png'), fullPage: true, timeout: 10_000 });
      report.screenshots ??= {};
      report.screenshots.failure = 'first-app-failure.png';
    } catch {}
  }
  const execErr = error as ExecException | null;
  if (execErr?.stdout) process.stderr.write(String(execErr.stdout));
  if (execErr?.stderr) process.stderr.write(String(execErr.stderr));
  throw error;
} finally {
  await (labBrowser ? labBrowser.close() : browser?.close())?.catch(() => {});
  await host?.dispose().catch(() => {});
  await dispatcher.close().catch(() => {});
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  if (values.keep) console.log(`Private test directory retained: ${directory}`);
}

function roleKey(role: string): string {
  return role;
}
