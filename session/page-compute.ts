// SPDX-License-Identifier: MIT
// Verify detached builder attestations separately from authority to publish.
import type { evaluateDerivation } from '@chronolog/peer-session/kernel';
import {
  preparePublication,
  releaseFileRecord,
  uploadReleaseAssets,
  type PageHostRequest,
} from './publication.ts';
import type { LogApplicationSession } from './log-primitives.ts';

export type { LogApplicationSession };
/** Retired detached claim shape (`chronolog-attestation/v1` moved to on-log `$builders` commands). */
export type SignedClaim = Record<string, unknown>;

/** Signed claims that `drvRef` builds `outputRef` under `runtime`. */
export interface BuildEvidence {
  readonly drvRef: string;
  readonly outputRef: string;
  readonly claims: readonly SignedClaim[];
  readonly runtime: string;
}

/**
 * A built tree to publish: its files by path and SHA-256, and their bytes (base64) by SHA-256.
 */
export interface VerifiedBuild {
  readonly treeRoot: string;
  readonly assets: readonly { readonly hash: string; readonly bytes: string }[];
  readonly files: readonly { readonly path: string; readonly hash: string }[];
  readonly html?: string;
}

const fail = (code: string): never => {
  throw Object.assign(Error(code), { code });
};

/**
 * Full independent replay for a verifiable derivation. Never sign or submit
 * evidence automatically. The reviewer decides whether to open a challenge.
 */
export async function auditPageBuild(
  _app: LogApplicationSession,
  _claim: SignedClaim,
  _options: { runners?: Parameters<typeof evaluateDerivation>[0]['runners'] } = {},
): Promise<never> {
  return fail('COMPUTE_CLAIMS_ON_LOG');
}

/**
 * Detached `chronolog-attestation/v1` claims were retired in Chronolog 0.9.0 in favor of on-log
 * `$builders` `claim`/`challenge`/`vote` commands.
 */
export async function verifyPageBuild(
  _app: LogApplicationSession,
  _evidence: BuildEvidence,
): Promise<never> {
  return fail('COMPUTE_CLAIMS_ON_LOG');
}

/**
 * A governed publication never takes the bootstrap path. Rebuild its exact
 * tree from bytes and re-read the settled sanctions after network uploads.
 */
export async function publishVerifiedBuild({
  request,
  session,
  built,
  branch,
  verification,
}: {
  request: PageHostRequest;
  session: LogApplicationSession;
  built: VerifiedBuild;
  branch: string;
  verification: Omit<BuildEvidence, 'outputRef'>;
}): Promise<{ branch: string; treeRoot: string; uploaded: Awaited<ReturnType<typeof uploadReleaseAssets>> }> {
  const { treeRoot, assets, files, html = 'index.html' } = structuredClone(built);
  const evidence: BuildEvidence = { ...structuredClone(verification), outputRef: treeRoot };
  const byHash = new Map(assets.map(({ hash, bytes }) => [hash, bytes]));
  const paths = new Set<string>();
  const publication = await preparePublication(
    files.map(({ path, hash }) => {
      if (
        typeof path !== 'string' ||
        paths.has(path) ||
        !byHash.has(hash) ||
        path.split('/').some((part) => !part || part === '.' || part === '..' || Object.hasOwn(Object.prototype, part))
      ) {
        fail('COMPUTE_INVALID_FILES');
      }
      paths.add(path);
      return { path, bytes: Uint8Array.from(atob(byHash.get(hash) ?? ''), (c) => c.charCodeAt(0)) };
    }),
  );
  if (!paths.has(html) || publication.treeRoot !== treeRoot) fail('COMPUTE_TREE_MISMATCH');
  await verifyPageBuild(session, evidence);
  const page = (await request('/log/page')) as { readonly logId?: string | null } | null;
  if (!session.logId || page?.logId !== session.logId) fail('COMPUTE_LOG_MISMATCH');
  const uploaded = await uploadReleaseAssets(request, publication.files, publication.assets);
  await verifyPageBuild(session, evidence);
  await session.publishRelease({ branch, treeRoot, entry: html, files: releaseFileRecord(publication.files) });
  return { branch, treeRoot, uploaded };
}
