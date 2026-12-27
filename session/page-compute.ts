// SPDX-License-Identifier: MIT
// What builders claim in the page's `$builders`, checked separately from authority to publish.
import type { evaluateDerivation } from '@chronolog/peer-session/kernel';
import { domainLabel, type LogApplicationSession } from './log-primitives.ts';
import type { PageBuildClaim } from './log-page.ts';
import {
  preparePublication,
  releaseFileRecord,
  uploadReleaseAssets,
  type PageHostRequest,
} from './publication.ts';

export type { LogApplicationSession };

/** That `drvRef` builds `outputRef` under `runtime`: what the page's builders have to have claimed. */
export interface BuildEvidence {
  readonly drvRef: string;
  readonly outputRef: string;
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
 * Say in the page's `$builders` that this device built `drvRef` itself and got `outputRef`. Counts
 * as the word of the member who writes it, and can't be taken back. The log keeps the recipe and
 * the output with all they name, so that others can check: what `app` lacks of it comes from `from`.
 */
export async function claimPageBuild(
  app: LogApplicationSession,
  { drvRef, outputRef, runtime }: BuildEvidence,
  { from }: { from?: LogApplicationSession['cas'] } = {},
): Promise<void> {
  if (from) {
    const { parseCasRef } = await import('@chronolog/peer-session/kernel');
    await app.cas.putManyVerified(
      await from.collectSubgraph([drvRef, outputRef].map(parseCasRef), { allowedPartition: 'public' }),
    );
  }
  const input = { action: 'claim', kind: 'build', drvRef, outputRef, runtime };
  const op = await app.submit({ updates: [{ topic: '$builders', input }] });
  const { outcome, rejectionCode } = await op.materialized();
  if (outcome !== 'accepted') fail(rejectionCode ?? 'COMPUTE_CLAIM_REFUSED');
}

/**
 * Full independent replay of what the claim `claimId` in `$builders` says. Never submits anything
 * by itself: the reviewer decides whether to write the `challenge` to `$builders`.
 */
export async function auditPageBuild(
  app: LogApplicationSession,
  claimId: string,
  { runners }: { runners?: Parameters<typeof evaluateDerivation>[0]['runners'] } = {},
) {
  if (!app.genesis?.domains?.length || app.genesis.domains.some((d) => domainLabel(d) !== 'public')) {
    fail('PAGE_COMPUTE_PRIVATE');
  }
  const claim = (await app.query('$builders', { kind: 'claim', id: claimId })) as Omit<PageBuildClaim, 'id'> | null;
  if (!claim) return fail('COMPUTE_CLAIM_NOT_FOUND');
  const { QuickJsSandbox, evaluateDerivation: runDerivation } = await import('@chronolog/peer-session/kernel');
  const sandbox = new QuickJsSandbox();
  try {
    const { outputRef } = await runDerivation({
      cas: app.cas,
      sandbox,
      drvRefOrHash: claim.drvRef,
      partition: 'public',
      skipMemo: true,
      runners,
    });
    const challenge =
      outputRef === claim.outputRef ? null : { action: 'challenge' as const, claim: claimId, recomputedOutput: outputRef };
    return { outputRef, challenge };
  } finally {
    sandbox.dispose();
  }
}

/**
 * Check that enough of the page's trusted builders claimed this build in `$builders`, and that no
 * claim of it is disputed. Where the policy asks for an audit, an auditor who is not one of these
 * builders has to have built it too and claimed the same.
 */
export async function verifyPageBuild(
  app: LogApplicationSession,
  { drvRef, outputRef, runtime }: BuildEvidence,
): Promise<{ outputRef: string; builders: string[]; auditors: string[] }> {
  if (
    typeof drvRef !== 'string' ||
    !ref.test(drvRef) ||
    typeof outputRef !== 'string' ||
    !ref.test(outputRef) ||
    typeof runtime !== 'string' ||
    !runtime
  ) {
    fail('COMPUTE_INVALID_BUILD');
  }
  const { readPageBuilderPolicy } = await import('./log-page.ts');
  const policy = await readPageBuilderPolicy(app);
  const claims = policy.claims.filter(
    (c) => c.kind === 'build' && c.drvRef === drvRef && c.outputRef === outputRef && c.runtime === runtime,
  );
  if (claims.some((c) => policy.disputed.has(c.id))) fail('COMPUTE_DISPUTED');
  const signers = [...new Set(claims.map((c) => c.signer))].sort();
  const builders = signers.filter((k) => policy.trustedSigners.has(k));
  const auditors = signers.filter((k) => policy.trustedAuditors.has(k));
  if (builders.length < policy.threshold) fail('COMPUTE_THRESHOLD_UNMET');
  if (policy.requireAudit && !auditors.some((k) => !builders.includes(k))) fail('COMPUTE_AUDIT_REQUIRED');
  return { outputRef, builders, auditors };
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
