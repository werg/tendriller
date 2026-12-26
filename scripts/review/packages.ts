import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface ReviewComposition {
  build: {
    coreRelease: string;
    runtimeId: string;
    sourceCommit: string;
    compositionId: string;
  };
  sourceTree: string;
  sdk: { file: string; sha256: string };
  tools: { file: string; sha256: string };
  session: { file: string; sha256: string; sourceCommit: string; sourceTree: string };
  packagePaths: { sdk: string; tools: string; session: string };
}

export interface ReviewImportedPackages {
  core: {
    createAgentClient: (opts: { service: string; token: string }) => {
      page(id: string, opts: { applicationId: string }): {
        base: string;
        info(): Promise<{ version?: { current?: unknown }; owner_account_id?: unknown }>;
        request(path: string): Promise<{ logId?: string | null }>;
      };
    };
  };
  session: {
    deviceSubjectOf(key: string): unknown;
    principalOfSubject(subject: unknown): string;
  };
  coreAuthority: Record<string, unknown>;
  publication: Record<string, unknown>;
}

/** Resolve consumer exports with ESM's import conditions, from the fixture itself. */
export async function importReviewPackages(project: string): Promise<ReviewImportedPackages> {
  const path = resolve(project, '.review-imports-' + randomUUID() + '.mjs');
  writeFileSync(
    path,
    "export * as core from '@tendriller/core';\nexport * as session from '@chronolog/peer-session';\nexport * as coreAuthority from '@tendriller/core/authority';\nexport * as publication from '@tendriller/core/publication';\n",
    { flag: 'wx', mode: 0o600 },
  );
  try {
    return (await import(pathToFileURL(path).href)) as ReviewImportedPackages;
  } finally {
    rmSync(path, { force: true });
  }
}

/**
 * The exact public archives of the one qualified composition: SDK, tools and session. The fixture is an agent
 * workspace that imports the public @tendriller/tools/workspace helpers and @chronolog/peer-session, so every one is
 * installed from the same composition rather than resolved through a registry, a guessed path or an optional fallback.
 */
export function reviewInstallArguments(composition: Pick<ReviewComposition, 'packagePaths'>): string[] {
  const paths = composition?.packagePaths;
  for (const role of ['sdk', 'tools', 'session'] as const) {
    assert(typeof paths?.[role] === 'string' && paths[role].endsWith('.tgz'), 'The qualified composition must name its ' + role + ' archive');
  }
  return ['install', '--ignore-scripts', '--no-audit', '--no-fund', paths.sdk, paths.tools, paths.session];
}

export interface InstalledReviewPackageIdentities {
  'peer-session': { source: string; sourceTree: string };
  tools: { version: string; runtime: string };
}

/** After installation, the actual packages must come from the composition's clean Chronolog checkpoint. */
export function verifyInstalledReviewPackages(
  project: string,
  composition: Pick<ReviewComposition, 'session' | 'build'>,
): InstalledReviewPackageIdentities {
  const proof = JSON.parse(readFileSync(resolve(project, 'node_modules/@chronolog/peer-session/provenance.json'), 'utf8')) as {
    repository: string;
    dirty: boolean;
    source: string;
    sourceTree: string;
  };
  assert.equal(proof.repository, 'werg/chronolog', 'peer-session must come from the Chronolog repository');
  assert.equal(proof.dirty, false, 'peer-session must come from a clean checkpoint');
  assert.equal(proof.source, composition.session.sourceCommit, 'peer-session source differs from the qualified composition');
  assert.equal(proof.sourceTree, composition.session.sourceTree, 'peer-session source tree differs from the qualified composition');
  const identities: Partial<InstalledReviewPackageIdentities> = {
    'peer-session': { source: proof.source, sourceTree: proof.sourceTree },
  };
  // The tools archive carries the runtime it was built against; it must be this composition's, not another release's.
  const tools = JSON.parse(readFileSync(resolve(project, 'node_modules/@tendriller/tools/package.json'), 'utf8')) as {
    name: string;
    version: string;
    tendriller?: { runtime: string };
  };
  assert.equal(tools.name, '@tendriller/tools', 'The installed tools package identity differs');
  assert.equal(tools.version, composition.build.coreRelease, 'The installed tools release differs from the qualified composition');
  assert.equal(tools.tendriller?.runtime, composition.build.runtimeId, 'The installed tools runtime differs from the qualified composition');
  identities.tools = { version: tools.version, runtime: tools.tendriller!.runtime };
  return identities as InstalledReviewPackageIdentities;
}
