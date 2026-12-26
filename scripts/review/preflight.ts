import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { describeReadiness, describeService, requireCreationReady, requireService, requireServiceOrigin } from '../../contract/client.ts';
import { CORE_RELEASE, CONTRACT_VERSION } from '../../contract/index.ts';
import { packedArchive, sourceIdentity, verifyFirstAppProfiles } from '../release-composition.ts';
import type { ReleaseArtifact, ReleaseComposition, ReleaseManifest } from '../release-composition.ts';
import { readSessionPin } from '../session-pin.ts';
import { readReviewAccess } from './access.ts';
import type { ReviewComposition } from './packages.ts';

type ReadinessResult = Awaited<ReturnType<typeof describeReadiness>>;

interface SourceIdentity {
  source: string;
  sourceTree: string;
  dirty: boolean;
}

interface ReviewSourceInfo {
  build: { coreRelease: string; sourceCommit: string };
  contract: string;
  sourceTree: string;
}

interface PreflightOptions {
  fetch?: typeof globalThis.fetch;
  allowStagingCreationPause?: boolean;
}

const hash = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const json = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;

/** Cheap source/readiness gate for CI before restoring the release and preparing fixtures. */
export function reviewSource(
  root: string,
  { source = sourceIdentity(root) as SourceIdentity }: { source?: SourceIdentity } = {},
): ReviewSourceInfo {
  const pkg = json<{ version: string }>(resolve(root, 'package.json'));
  assert.equal(source.dirty, false, 'Live qualification needs a clean source checkpoint');
  assert(sha.test(source.source) && sha.test(source.sourceTree), 'Exact source identity is required');
  assert.equal(pkg.version, CORE_RELEASE, 'Source release differs from the public contract');
  // The exact source commit determines the runtime; its ID is a build output, not checked in.
  return {
    build: { coreRelease: pkg.version, sourceCommit: source.source },
    contract: String(CONTRACT_VERSION),
    sourceTree: source.sourceTree,
  };
}

/** Qualify the actual release bytes, including the currently pinned session. */
export function reviewComposition(
  root: string,
  { source = sourceIdentity(root) as SourceIdentity }: { source?: SourceIdentity } = {},
): ReviewComposition {
  const pkg = json<{ version: string; devDependencies?: Record<string, string> }>(resolve(root, 'package.json'));
  const manifest = json<ReleaseManifest>(resolve(root, 'dist/manifest.json'));
  const composition = json<ReleaseComposition>(resolve(root, 'dist/composition.json'));
  const { id, ...body } = composition;
  assert.equal(source.dirty, false, 'Live qualification needs a clean source checkpoint');
  assert(sha.test(source.source) && sha.test(source.sourceTree), 'Exact source identity is required');
  assert.equal(manifest.format, 'tendriller-core-release');
  assert.equal(composition.format, 'tendriller-release-composition-v1');
  assert.equal(id, hash(JSON.stringify(body)), 'Composition digest mismatch');
  assert.equal(manifest.composition?.id, id, 'Release composition mismatch');
  assert.equal(manifest.composition?.file, 'composition.json');
  assert.equal(manifest.version, pkg.version, 'Release version differs from the checkout');
  assert.equal(composition.version, manifest.version);
  assert.equal(composition.contract, manifest.contract);
  assert.equal(composition.core?.repository, 'werg/tendriller');
  assert.equal(composition.core?.dirty, false);
  assert.equal(composition.core?.source, source.source, 'Rebuild artifacts from this source checkpoint');
  assert.equal(composition.core?.sourceTree, source.sourceTree);
  assert.equal(manifest.source_commit, source.source);
  assert.equal(manifest.source_tree, source.sourceTree);
  assert.equal(manifest.runtime, composition.runtime);
  assert(digest.test(manifest.runtime), 'Runtime identity is required');

  const artifacts = new Map<string, ReleaseArtifact>();
  for (const item of manifest.artifacts ?? []) {
    assert(typeof item.file === 'string' && item.file === basename(item.file) && !['.', '..'].includes(item.file), 'Unsafe release artifact path');
    assert(!artifacts.has(item.file), 'Duplicate release artifact');
    assert(digest.test(item.sha256) && Number.isSafeInteger(item.size) && item.size > 0, 'Invalid artifact identity');
    const bytes = readFileSync(resolve(root, 'dist', item.file));
    assert.equal(bytes.length, item.size, 'Release artifact size mismatch: ' + item.file);
    assert.equal(hash(bytes), item.sha256, 'Release artifact digest mismatch: ' + item.file);
    artifacts.set(item.file, item);
  }
  assert(artifacts.has('composition.json'), 'Release must retain its composition artifact');
  assert(manifest.first_app?.file && artifacts.has(manifest.first_app.file), 'Release must retain its first-app archive');
  const components = new Map<string, { role: string; file: string; sha256: string; size: number }>();
  for (const item of composition.components ?? []) {
    assert(!components.has(item.role), 'Duplicate composition role');
    const recorded = artifacts.get(item.file);
    assert(recorded && recorded.role === item.role && recorded.sha256 === item.sha256 && recorded.size === item.size, 'Component differs from release manifest');
    components.set(item.role, item);
  }
  for (const role of ['sdk', 'runtime', 'engine', 'tools', 'kit', 'session', 'starter']) {
    assert(components.has(role), 'Missing composition role: ' + role);
  }
  verifyFirstAppProfiles(composition, manifest);
  const sdk = components.get('sdk')!;
  const tools = components.get('tools')!;
  const session = components.get('session')!;
  const sessionSource = composition.chronolog?.session;
  assert.equal(sessionSource?.repository, 'werg/chronolog');
  assert.equal(sessionSource?.dirty, false);
  assert(sha.test(sessionSource.source!) && sha.test(sessionSource.sourceTree!), 'Exact Chronolog session provenance is required');
  const pin = pkg.devDependencies?.['@chronolog/peer-session'];
  if (typeof pin === 'string' && pin.startsWith('file:')) {
    const pinnedPath = resolve(root, pin.slice(5));
    const scoped = relative(root, pinnedPath);
    assert(scoped && !isAbsolute(scoped) && scoped !== '..' && !scoped.startsWith('..' + sep), 'Session pin escapes the source checkout');
    assert.equal(hash(readFileSync(pinnedPath)), session.sha256, 'Composition uses a different session than the source pin');
  } else {
    assert(typeof pin === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(pin), 'Use the pinned public session archive');
    const pinned = readSessionPin(root) as { source: string };
    assert.equal(sessionSource.source, pinned.source, 'Composition uses a different session than the source pin');
    const installedProof = readFileSync(resolve(root, 'node_modules/@chronolog/peer-session/provenance.json'));
    const sessionArchive = packedArchive(resolve(root, 'dist', session.file)) as { read: (file: string) => Buffer };
    assert.equal(hash(sessionArchive.read('provenance.json')), hash(installedProof), 'Composition session archive differs from the pinned npm package');
    const proof = JSON.parse(installedProof.toString('utf8')) as { sha256?: Record<string, string> };
    for (const [file, expectedDigest] of Object.entries(proof.sha256 ?? {})) {
      assert.equal(hash(sessionArchive.read(file)), expectedDigest, `Composition session archive file mismatch: ${file}`);
    }
  }
  return {
    build: { coreRelease: manifest.version, runtimeId: manifest.runtime, sourceCommit: source.source, compositionId: id },
    sourceTree: source.sourceTree,
    sdk: { file: sdk.file, sha256: sdk.sha256 },
    tools: { file: tools.file, sha256: tools.sha256 },
    session: { file: session.file, sha256: session.sha256, sourceCommit: sessionSource.source, sourceTree: sessionSource.sourceTree },
    packagePaths: { sdk: resolve(root, 'dist', sdk.file), tools: resolve(root, 'dist', tools.file), session: resolve(root, 'dist', session.file) },
  };
}

/** Public, read-only checks run before renewing credentials or creating fixtures. */
async function preflight(
  origin: string,
  composition: { build: Record<string, string> },
  keys: string[],
  { fetch: fetcher = globalThis.fetch }: PreflightOptions = {},
): Promise<ReadinessResult> {
  assert.equal(requireServiceOrigin(origin), origin, 'Use the exact configured service origin');
  const fetchFn = (url: string | URL | Request, options?: RequestInit): Promise<Response> =>
    fetcher(url, { ...options, credentials: 'omit', referrerPolicy: 'no-referrer' });
  const readiness = await describeReadiness(origin, { fetch: fetchFn, signal: AbortSignal.timeout(15_000) });
  requireCreationReady(readiness, { service: origin });
  const build = readiness.build as unknown as Record<string, string>;
  for (const key of keys) {
    assert.equal(build[key], composition.build[key], 'Live deployment identity mismatch: ' + key);
  }
  const service = requireService(await describeService(origin, { fetch: fetchFn, signal: AbortSignal.timeout(15_000) })) as { core_release: string };
  assert.equal(service.core_release, composition.build.coreRelease, 'Live service descriptor release mismatch');
  return readiness;
}

export function preflightReviewSource(origin: string, source: ReviewSourceInfo, options?: PreflightOptions): Promise<ReadinessResult> {
  return preflight(origin, source, ['coreRelease', 'sourceCommit'], options);
}

export function preflightReviewDeployment(origin: string, composition: ReviewComposition, options?: PreflightOptions): Promise<ReadinessResult> {
  return preflight(origin, composition, ['coreRelease', 'runtimeId', 'sourceCommit', 'compositionId'], options);
}

export interface ReviewProvenance {
  sourceRevision: string;
  sourceTree: string;
  sdkVersion: string;
  compositionId: string;
  runtimeId: string;
  sdkArtifact: { file: string; sha256: string };
  sessionArtifact: { file: string; sha256: string; sourceCommit: string; sourceTree: string };
  deployment: Pick<ReadinessResult, 'serviceOrigin' | 'build' | 'mode' | 'checkedAt'>;
}

export function reviewProvenance(composition: ReviewComposition, readiness: ReadinessResult): ReviewProvenance {
  return {
    sourceRevision: composition.build.sourceCommit,
    sourceTree: composition.sourceTree,
    sdkVersion: composition.build.coreRelease,
    compositionId: composition.build.compositionId,
    runtimeId: composition.build.runtimeId,
    sdkArtifact: composition.sdk,
    sessionArtifact: composition.session,
    deployment: { serviceOrigin: readiness.serviceOrigin, build: readiness.build, mode: readiness.mode, checkedAt: readiness.checkedAt },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      access: { type: 'string' },
      origin: { type: 'string' },
      'source-only': { type: 'boolean', default: false },
    },
  });
  const root = resolve(import.meta.dirname, '../..');
  if (values['source-only']) {
    if (!values.origin || values.config || values.access) {
      throw Error('Source preflight requires --source-only --origin EXACT_SERVICE_ORIGIN and no private account.');
    }
    const source = reviewSource(root);
    const readiness = await preflightReviewSource(values.origin, source);
    console.log(JSON.stringify({
      qualification: 'source-only',
      build: source.build,
      serviceOrigin: readiness.serviceOrigin,
      mode: readiness.mode,
      checkedAt: readiness.checkedAt,
    }, null, 2));
  } else {
    if (!values.config || !values.access || values.origin) {
      throw Error('Full preflight requires --config WRANGLER_CONFIG --access PRIVATE_JSON.');
    }
    const wrangler = createRequire(import.meta.url)('wrangler') as {
      experimental_readRawConfig(opts: { config: string }): { rawConfig: { vars?: { PUBLIC_BASE?: string } } };
    };
    const { rawConfig } = wrangler.experimental_readRawConfig({ config: resolve(values.config) });
    const origin = rawConfig.vars?.PUBLIC_BASE;
    const access = readReviewAccess(resolve(values.access));
    assert.equal(origin, access.origin, 'Private account must match the explicit deployment configuration');
    const composition = reviewComposition(root);
    const readiness = await preflightReviewDeployment(origin!, composition);
    console.log(JSON.stringify(reviewProvenance(composition, readiness), null, 2));
  }
}
