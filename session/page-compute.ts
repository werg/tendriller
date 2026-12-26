// SPDX-License-Identifier: MIT
// Verify detached builder attestations separately from authority to publish.
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import type { SignedClaim, evaluateDerivation } from '@chronolog/peer-session/kernel';
import { domainLabel, type LogApplicationSession } from './log-primitives.ts';
import {
  preparePublication,
  releaseFileRecord,
  uploadReleaseAssets,
  type PageHostRequest,
} from './publication.ts';

export type { LogApplicationSession, SignedClaim };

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
const ref = /^cas:sha256-[0-9a-f]{64}$/u;

/**
 * Full independent replay for a verifiable derivation. Never sign or submit
 * evidence automatically. The reviewer decides whether to open a challenge.
 */
export async function auditPageBuild(
  app: LogApplicationSession,
  claim: SignedClaim,
  { runners }: { runners?: Parameters<typeof evaluateDerivation>[0]['runners'] } = {},
) {
  if (!app.genesis?.domains?.length || app.genesis.domains.some((d) => domainLabel(d) !== 'public')) {
    fail('PAGE_COMPUTE_PRIVATE');
  }
  const copy = structuredClone(claim) as SignedClaim<'build'>; // Checked below
  const { verifyClaim, QuickJsSandbox, evaluateDerivation: runDerivation, createDerivationChallenge } =
    await import('@chronolog/peer-session/kernel');
  if (!verifyClaim(copy, 'build') || !copy.payload.drvRef) return fail('COMPUTE_INVALID_CLAIM');
  const sandbox = new QuickJsSandbox();
  try {
    const { outputRef } = await runDerivation({
      cas: app.cas,
      sandbox,
      drvRefOrHash: copy.payload.drvRef,
      partition: 'public',
      skipMemo: true,
      runners,
    });
    const challenge =
      outputRef === copy.payload.outputRef
        ? null
        : { ...createDerivationChallenge(copy, outputRef, app.publicKeyHex), challenger: app.id };
    return { outputRef, challenge };
  } finally {
    sandbox.dispose();
  }
}

/**
 * Check that enough of the page's trusted builders (and auditors, where its policy asks) signed
 * `evidence`, and that none of it is disputed.
 */
export async function verifyPageBuild(
  app: LogApplicationSession,
  { drvRef, outputRef, claims, runtime }: BuildEvidence,
): Promise<{ outputRef: string; builders: string[]; auditors: string[] }> {
  if (
    typeof drvRef !== 'string' ||
    !ref.test(drvRef) ||
    typeof outputRef !== 'string' ||
    !ref.test(outputRef) ||
    !Array.isArray(claims) ||
    !claims.length ||
    claims.length > 64 ||
    typeof runtime !== 'string' ||
    !runtime
  ) {
    fail('COMPUTE_INVALID_BUILD');
  }
  const copy = structuredClone(claims);
  const [{ verifyClaim, claimId }, { readPageBuilderPolicy }] = await Promise.all([
    import('@chronolog/peer-session/kernel'),
    import('./log-page.ts'),
  ]);
  const policy = await readPageBuilderPolicy(app);
  const accepted = new Set<string>();
  const auditors = new Set<string>();
  for (const claim of copy) {
    if (!verifyClaim(claim)) fail('COMPUTE_INVALID_CLAIM');
    const { payload, signer } = claim;
    const signerId = principalOfSubject(deviceSubjectOf(signer));
    if (payload.outputRef !== outputRef || payload.drvRef !== drvRef || payload.runtime !== runtime) {
      fail('COMPUTE_BUILD_MISMATCH');
    }
    if (policy.disputed.has(claimId(claim))) fail('COMPUTE_DISPUTED');
    if (payload.kind === 'build' && policy.trustedSigners.has(signerId)) accepted.add(signerId);
    if (payload.kind === 'audit' && policy.trustedAuditors.has(signerId)) {
      if (payload.verdict === 'revoked') fail('COMPUTE_REVOKED');
      auditors.add(signerId);
    }
  }
  if (accepted.size < policy.threshold) fail('COMPUTE_THRESHOLD_UNMET');
  if (policy.requireAudit && ![...auditors].some((k) => !accepted.has(k))) fail('COMPUTE_AUDIT_REQUIRED');
  return { outputRef, builders: [...accepted].sort(), auditors: [...auditors].sort() };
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
