// Publishing a page build: packaging it for a public or an encrypted page, storing its files and
// stating the release on the page log. One implementation for every publisher: a page in the
// browser, an agent program, and the host's own hosted MCP (`server/src/mcp-build.ts`).
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { createSlsaBuildProvenance } from './build-provenance.ts';
import type { verifySlsaBuildProvenance } from './build-provenance.ts';
import type { PublishedPrivateRelease } from './private-publication.ts';
import { preparePublication, publishPageRelease } from './publication.ts';
import type { PageHostRequest, PublicationEntry, PublishedPageRelease, PublishingSession } from './publication.ts';
import { createBuildAttestation, defaultRuntimeImportmap, packageEncryptedSandboxBuild } from './sandbox-package.ts';
import type { BuildAttestation, PackageSandboxBuildOptions } from './sandbox-package.ts';
import type { SandboxBuildResult, SandboxSession } from './sandbox-tools-types.d.mts';
import type { SourceQueryAnswers } from './source-types.d.mts';
import { allPublic } from './topic-readers.ts';

const encoder = new TextEncoder();

/** The page session a build publishes through: its log session, or an owner's client of it. */
export type PageBuildSession = SandboxSession & PublishingSession & {
  readonly identity?: { readonly publicKeyHex?: string; readonly publicKey?: string | Uint8Array };
  readonly extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
  releases?(): unknown;
};

/** What a release says it was built from (`createBuildAttestation`), as a verifier reads it. */
export interface VerifiedBuildAttestation extends Partial<BuildAttestation> {
  readonly slsaProvenance?: Parameters<typeof verifySlsaBuildProvenance>[0];
}

export interface PublishedEncryptedBuild {
  encrypted: true;
  branch: string;
  group: string;
  treeRoot: string;
  revision: number;
  buildAttestation: VerifiedBuildAttestation;
  publicShellUpdated: boolean;
  publicRelease?: PublishedPageRelease;
  privateRelease: PublishedPrivateRelease;
}

export type PublishedPublicBuild = PublishedPageRelease & {
  buildAttestation?: VerifiedBuildAttestation;
  encrypted?: undefined;
};

export interface PublishSandboxBuildOptions {
  /** Required for a public release or shell. */
  request?: PageHostRequest;
  session?: PageBuildSession | null;
  built: Omit<Partial<SandboxBuildResult>, 'entries'> & {
    readonly entries?: readonly PublicationEntry[];
    readonly compilerRef?: string;
  };
  branch?: string;
  group?: string;
  encrypted?: boolean;
  configuration?: PackageSandboxBuildOptions['configuration'];
  params?: Exclude<PackageSandboxBuildOptions['params'], null>;
  pageName?: string;
  publication?: Exclude<PackageSandboxBuildOptions['publication'], null>;
  skipPublicShell?: boolean;
  sourceCommit?: string | null;
  sourceTreeHash?: string | null;
  lockfile?: string | object | null;
  testReceipt?: object | null;
  compilerRef?: string | null;
  /** Publishes a public release another way (a verified build); everything else about the publication stays as it is. */
  publishPublic?: (request: PageHostRequest) => Promise<PublishedPublicBuild>;
}

export type PublicReleasesMap = Readonly<
  Record<string, { readonly treeRoot?: string; readonly files?: Readonly<Record<string, { readonly hash?: string }>> }>
>;

/** Without owner extensions the caller holds the log session itself. */
export const asLogSession = (session: PageBuildSession | null | undefined): LogApplicationSession =>
  session as unknown as LogApplicationSession;

/**
 * The page's public releases by branch, or null when the session cannot tell.
 */
export async function readReleases(session: PageBuildSession): Promise<PublicReleasesMap | null> {
  if (typeof session.releases !== 'function') return null;
  try {
    return (await session.releases()) as PublicReleasesMap | null;
  } catch {
    return null;
  }
}

/** Whether some of the page is not for everybody. */
export const isPrivateSession = (session: Pick<SandboxSession, 'genesis'> | null | undefined): boolean => !allPublic(session?.genesis);

/** One query of the page's source topic, answered as that kind is. */
export const querySource = async <K extends keyof SourceQueryAnswers>(
  session: Pick<SandboxSession, 'query'>,
  input: { readonly kind: K; readonly [field: string]: unknown },
): Promise<SourceQueryAnswers[K] | null> => (await session.query('source', input)) as SourceQueryAnswers[K] | null;

export async function resolveSourceCommitMeta(
  session: Pick<SandboxSession, 'query'> | null | undefined,
  ref: string | null = null,
): Promise<{ sourceCommit: string | null; sourceTreeHash: string | null }> {
  try {
    if (!session) return { sourceCommit: null, sourceTreeHash: null };
    const summary = await querySource(session, { kind: 'summary' });
    if (!summary || typeof summary !== 'object') return { sourceCommit: null, sourceTreeHash: null };
    let sha: string | null = null;
    if (typeof ref === 'string' && ref.trim()) {
      const resolved = await querySource(session, { kind: 'resolve', ref: ref.startsWith('refs/') ? ref : `refs/heads/${ref}`, peel: true });
      sha = typeof resolved?.sha === 'string' ? resolved.sha : null;
    } else if (typeof summary.head === 'string') {
      sha = summary.head;
    }
    if (!sha) return { sourceCommit: null, sourceTreeHash: null };
    const commits = await querySource(session, { kind: 'commits', shas: [sha] });
    const head = commits?.commits?.[0] ?? null;
    return {
      sourceCommit: sha,
      sourceTreeHash: typeof head?.treeHash === 'string' ? head.treeHash : null,
    };
  } catch {
    return { sourceCommit: null, sourceTreeHash: null };
  }
}

/**
 * Publish an on-sandbox build result (`buildPageOnSandbox`) to a Tendriller page branch (`main`
 * or `preview` -> `P~preview/`) directly from a browser tab, Web Worker, or Node client.
 * On private pages (`encrypted !== false`), automatically seals and publishes a two-layer
 * encrypted release (static public boot shell + group-encrypted app release).
 */
export async function publishSandboxBuild({
  request,
  session,
  built,
  branch = 'main',
  group = 'default',
  encrypted = undefined,
  configuration = {},
  params = {},
  pageName = '',
  publication = {},
  skipPublicShell = false,
  sourceCommit = null,
  sourceTreeHash = null,
  lockfile = null,
  testReceipt = null,
  compilerRef = null,
  publishPublic,
}: PublishSandboxBuildOptions): Promise<PublishedEncryptedBuild | PublishedPublicBuild> {
  if (!built?.ok || !built.treeRoot || !Array.isArray(built.files) || !Array.isArray(built.assets)) {
    throw Object.assign(new Error('publishSandboxBuild requires a successful buildPageOnSandbox result.'), { code: 'invalid_sandbox_build' });
  }
  const sourceMeta = sourceCommit ? { sourceCommit, sourceTreeHash } : await resolveSourceCommitMeta(session, branch === 'main' ? null : branch);
  const builderKeyHex = typeof session?.publicKeyHex === 'string'
    ? session.publicKeyHex
    : (typeof session?.identity?.publicKeyHex === 'string'
      ? session.identity.publicKeyHex
      : (typeof session?.identity?.publicKey === 'string' ? session.identity.publicKey : null));
  const baseAttestation = createBuildAttestation(built, {
    branch,
    sourceCommit: sourceMeta.sourceCommit,
    sourceTreeHash: sourceMeta.sourceTreeHash,
    builderKey: builderKeyHex,
  });
  const slsaProvenance = await createSlsaBuildProvenance({
    sourceCommit: sourceMeta.sourceCommit,
    lockfile,
    compilerRef: compilerRef ?? (built.report as { readonly compilerRef?: string } | undefined)?.compilerRef ?? null,
    sdkImportmap: defaultRuntimeImportmap(),
    testReceipt,
    buildResult: built,
    builderKeyHex,
  }).catch(() => null);
  const buildAttestation = slsaProvenance ? { ...baseAttestation, slsaProvenance } : baseAttestation;
  const meta = (
    encrypted !== false && typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.meta', []).catch(() => null)
      : null
  ) as { readonly privateLog?: boolean; readonly paranoid?: boolean; readonly hasPublicShell?: boolean } | null;
  const shouldEncrypt = encrypted === true || (encrypted !== false && (meta?.privateLog === true || isPrivateSession(session)));
  if (shouldEncrypt) {
    if (!session) throw Object.assign(new Error('An encrypted release needs the page session.'), { code: 'publish_session_required' });
    const paranoid = Boolean(meta?.paranoid);
    const packaged = await packageEncryptedSandboxBuild(built, {
      configuration,
      params,
      pageName,
      publication,
      branch,
      paranoid,
      buildAttestation,
    });
    const existingReleases = await readReleases(session);
    const hasPublicShell = meta?.hasPublicShell ?? Boolean(existingReleases?.main?.files?.['shell.mjs']);
    const publishPublicShell = !skipPublicShell && typeof request === 'function' && (branch === 'main' || !hasPublicShell);
    let publicRelease: PublishedPageRelease | null = null;
    if (publishPublicShell) {
      const pub = await preparePublication([...packaged.publicFiles].map(([path, bytes]) => ({ path, bytes })));
      publicRelease = await publishPageRelease({
        request,
        session,
        files: pub.files,
        assets: pub.assets,
        treeRoot: pub.treeRoot,
        entry: 'index.html',
        branch: 'main',
        unlessCurrent: true,
      });
    }
    const privateRelease = (typeof session?.extensions?.call === 'function'
      ? await session.extensions.call('privatePub.publish', [{
          files: packaged.encryptedFiles,
          entry: packaged.entry,
          css: packaged.css,
          params: packaged.encryptedParams,
          buildAttestation,
          group,
          branch,
        }])
      : await (await import('./private-publication.ts')).publishPrivateRelease(asLogSession(session), {
          files: packaged.encryptedFiles,
          entry: packaged.entry,
          css: packaged.css,
          params: packaged.encryptedParams,
          buildAttestation,
          group,
          branch,
        })) as PublishedPrivateRelease;
    return {
      encrypted: true,
      branch,
      group,
      treeRoot: privateRelease.treeRoot,
      revision: privateRelease.revision,
      buildAttestation,
      publicShellUpdated: publicRelease !== null && !publicRelease.unchanged,
      ...(publicRelease ? { publicRelease } : {}),
      privateRelease,
    };
  }
  if (typeof request !== 'function') {
    throw Object.assign(new Error('A public release needs the page host request.'), { code: 'publish_request_required' });
  }
  if (publishPublic) return publishPublic(request);
  // Attach `tendriller-build.json` attestation alongside public sandbox releases when absent.
  let pubFiles = built.files;
  let pubAssets = built.assets;
  let pubTreeRoot = built.treeRoot;
  if (!built.files.some((f) => f.path === 'tendriller-build.json') && Array.isArray(built.entries)) {
    const withAttestation = await preparePublication([
      ...built.entries,
      { path: 'tendriller-build.json', bytes: encoder.encode(JSON.stringify({ format: 'tendriller/bundle-receipt/v1', buildAttestation }, null, 2) + '\n') },
    ]);
    pubFiles = withAttestation.files;
    pubAssets = withAttestation.assets;
    pubTreeRoot = withAttestation.treeRoot;
  }
  const published = await publishPageRelease({
    request,
    session,
    files: pubFiles,
    assets: pubAssets,
    treeRoot: pubTreeRoot,
    entry: built.html ?? 'index.html',
    branch,
  });
  return { ...published, buildAttestation };
}

