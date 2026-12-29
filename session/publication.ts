// A page log's branches as an owner's device serves them (`branches.*`). What a publication is,
// and how a release is stored and stated, is `contract/publication.ts`, which the host's own
// publishing (hosted MCP) shares.
import type { AuthorityAssertion, BranchPolicy as LogBranchPolicy } from '@chronolog/peer-session/log-service';
import {
  BRANCH_NAME,
  branchFailure,
  logBranchPolicy,
  logReleaseHistory,
  normalizeRouteKey,
  preparePublication,
  publishPageRelease,
  readLogBranches,
  mayPublishBranch,
  submitBranchFacts,
} from '../contract/publication.ts';
import type { BranchPolicyInput, PageHostRequest, PublicationEntry, ReleaseEntryInput } from '../contract/publication.ts';
import type { LogApplicationSession, OwnerAccess } from './log-primitives.ts';

export * from '../contract/publication.ts';

function createPageRequest(base: string | URL): PageHostRequest {
  return async (path: string, init: { readonly method?: string; readonly body?: unknown; readonly headers?: Record<string, string> } = {}) => {
    const clean = String(path || '').replace(/^\/+/u, '');
    const url = new URL(`_tendril/${clean}`, base);
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    let body = init.body;
    if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array)) {
      headers['content-type'] ??= 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers,
      body: body as string | Uint8Array<ArrayBuffer> | undefined,
      credentials: 'include',
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    if (!res.ok) {
      const err = (parsed as { readonly error?: { readonly code?: string; readonly message?: string } } | null)?.error;
      throw branchFailure(err?.code ?? `http_${res.status}`, err?.message ?? `HTTP ${res.status}`);
    }
    return parsed;
  };
}

function normalizeReleaseEntries(files: readonly (ReleaseEntryInput | null | undefined)[] | null | undefined): PublicationEntry[] {
  const entries: PublicationEntry[] = [];
  const enc = new TextEncoder();
  for (const item of Array.isArray(files) ? files : []) {
    if (!item || typeof item.path !== 'string') continue;
    const cleanPath = item.path.replace(/^\/+/u, '');
    if (!cleanPath || cleanPath.split('/').includes('..')) {
      throw branchFailure('publication_path_invalid', `Invalid release path: ${item.path}`);
    }
    const bytes = item.bytes instanceof Uint8Array
      ? item.bytes
      : item.bytes instanceof ArrayBuffer
        ? new Uint8Array(item.bytes)
        : typeof item.text === 'string'
          ? enc.encode(item.text)
          : null;
    if (bytes) entries.push({ path: cleanPath, bytes });
  }
  if (!entries.length) throw branchFailure('publication_empty', 'No built files to publish.');
  return entries;
}

/**
 * Owner extensions for a page log's branches (`branches.*`), served by the page Worker and the
 * agent program: list them and a branch's release history, set a read policy, route a participant or the default, and restrict a
 * branch to one invite while routing it there in the same authority fact.
 */
export function branchExtensions(
  app: LogApplicationSession,
  { base = null, request = null }: { readonly base?: string | URL | null; readonly request?: PageHostRequest | null } = {},
) {
  const name = (branch: string | null | undefined): string => {
    if (typeof branch !== 'string' || !BRANCH_NAME.test(branch)) throw branchFailure('branch_name_invalid');
    return branch;
  };
  const pageRequest = request ?? (base ? createPageRequest(base) : null);
  const methods = {
    'branches.list': async () => readLogBranches(app),
    'branches.history': async (branch?: string | null) => logReleaseHistory(app, name(branch ?? 'main')),
    'branches.setPolicy': async (branch: string, policy: BranchPolicyInput | null) => {
      const value = logBranchPolicy(policy);
      await submitBranchFacts(app, [{ relation: 'branch_policy', branch: name(branch), policy: value }]);
      return { branch, policy: value };
    },
    'branches.route': async (key: string, branch: string | null) => {
      const normalized = key === 'default' ? key : normalizeRouteKey(key);
      if (normalized === null) {
        throw branchFailure('route_key_invalid', 'Route acct:<id>, pid:<id>, invite:<id>, link:<id> or default.');
      }
      await submitBranchFacts(app, [{ relation: 'route', key: normalized, branch: branch === null ? null : name(branch) }]);
      return { key: normalized, branch };
    },
    /** `{ branch, inviteId, restricted?, hidden? }`: route the invite to the branch, and restrict the branch's reads to it. */
    'branches.inviteRoute': async ({
      branch,
      inviteId,
      restricted = false,
      hidden = false,
    }: { branch?: string; inviteId?: string; restricted?: boolean; hidden?: boolean } = {}) => {
      if (typeof inviteId !== 'string' || !/^[0-9a-f]{32,64}$/u.test(inviteId)) throw branchFailure('invite_id_invalid');
      const token = `invite:${inviteId}`;
      const routed = name(branch);
      const assertions: AuthorityAssertion[] = [{ relation: 'route', key: token, branch: routed }];
      if (restricted || hidden) {
        const current = ((app.branchPolicies?.() ?? {})[routed]?.read ?? { mode: 'all' }) as LogBranchPolicy['read'];
        const read: LogBranchPolicy['read'] = {
          ...current,
          mode: 'restricted',
          links: [...new Set([...(current.links ?? []), token])],
          ...(hidden ? { hidden: true } : {}),
        };
        const prior = (app.branchPolicies?.() ?? {})[routed] ?? {};
        assertions.unshift({ relation: 'branch_policy', branch: routed, policy: { ...prior, read } });
      }
      await submitBranchFacts(app, assertions);
      return { branch, readLinkToken: token, ...(restricted || hidden ? { restricted: true, hidden: Boolean(hidden) } : {}) };
    },
    /**
     * Publish an in-browser compiled tree (e.g. `/src` built with Oxc Wasm) to a named branch
     * (`preview` or `main`). Verifies `bind` capability and optional `expectedTreeRoot` before
     * uploading assets and recording the signed release fact on the page log.
     */
    'branches.publish': async ({
      branch = 'preview',
      files = [],
      entry = 'index.html',
      expectedTreeRoot = null,
    }: { branch?: string; files?: readonly ReleaseEntryInput[]; entry?: string; expectedTreeRoot?: string | null } = {}) => {
      if (!pageRequest) throw branchFailure('publication_host_unavailable', 'No host base URL configured for release uploads.');
      const targetBranch = name(branch);
      if (!mayPublishBranch(app, targetBranch)) throw branchFailure('branch_admin_required', 'Only a page administrator, or an assistant that may publish it, can publish a release branch.');
      const prepared = await preparePublication(normalizeReleaseEntries(files));
      if (expectedTreeRoot && prepared.treeRoot !== expectedTreeRoot) {
        throw branchFailure('publication_tree_mismatch', `Built tree ${prepared.treeRoot} does not match reviewed ${expectedTreeRoot}.`);
      }
      const res = await publishPageRelease({
        request: pageRequest,
        session: app,
        files: prepared.files,
        assets: prepared.assets,
        treeRoot: prepared.treeRoot,
        entry,
        branch: targetBranch,
      });
      return {
        branch: res.branch,
        treeRoot: res.treeRoot,
        uploaded: res.uploaded,
        fileCount: prepared.files.length,
        previewPath: targetBranch === 'main' ? './' : `~${encodeURIComponent(targetBranch)}/`,
      };
    },
  };
  const access: OwnerAccess = {
    'branches.list': 'read',
    'branches.history': 'read',
    'branches.setPolicy': 'write',
    'branches.route': 'write',
    'branches.inviteRoute': 'write',
    'branches.publish': 'write',
  };
  return { methods, access };
}
