/** Owner-authorized UI allocation only. All state and key transfer stays between browser devices. */
import type { Tendril } from './tendril';
import type { Principal } from './access';
import { allows, currentPrincipal } from './access';
import { withAuthorityMutation } from './authority';
import { readControlState } from './control-replay';
import { HttpError, json, readJson } from './http';
import { remixExistingPage, type AllocatedOwnerPage } from './owner-pages';
import { requireWritesOpen } from './service-state';
import { validateSchema, schemas } from '../../contract/index.mjs';

interface ForkRequest {
  readonly requestId: string;
  readonly name: string;
  readonly mode: 'closed' | 'open';
  readonly announce: boolean;
  readonly keepParentWriters: boolean;
  readonly ephemeral?: boolean;
  readonly starterMode?: 'clean' | 'sample-data' | 'follow';
}
interface ForkIntent {
  readonly accountId: string;
  readonly request: ForkRequest;
  readonly applicationId: string;
  readonly handoff: {
    requestId: string; sourceOrigin: string; parentLogId: string; mode: 'closed' | 'open'; label: string;
    keepParentWriters: boolean; ephemeral?: boolean; starterMode?: 'clean' | 'sample-data' | 'follow';
  };
  readonly dispatched?: boolean;
  readonly result?: AllocatedOwnerPage;
}

async function recoverAllocation(t: Tendril, intent: ForkIntent): Promise<AllocatedOwnerPage | null> {
  const rows = await t.env.ACCOUNTS!.prepare('SELECT id FROM tendrils WHERE owner_account = ?').bind(intent.accountId).all<{ id: string }>();
  const matches: AllocatedOwnerPage[] = [];
  // Ownership and the exact retained application identity determine recovery;
  // names, list order and a newly generated id never choose another page.
  for (const { id } of rows.results ?? []) {
    const response = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(id)).fetch(new Request('https://tendril.internal/account/summary', {
      headers: { 'x-account-id': intent.accountId },
    }));
    if (!response.ok) { await response.body?.cancel(); continue; }
    const value = await response.json() as Omit<AllocatedOwnerPage, 'id'>;
    if (value.application?.id === intent.applicationId) matches.push({ ...value, id });
  }
  if (matches.length > 1) throw new HttpError(409, 'fork_allocation_ambiguous', 'More than one page has the retained application identity. No page was selected.');
  return matches[0] ?? null;
}

export async function handlePageBranches(t: Tendril, req: Request, principal: Principal): Promise<Response> {
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
  const openPublicSource = t.db.get<boolean>('open_readers', false);
  const isOwner = principal.kind === 'page' && Boolean(principal.accountId) && allows(principal, 'page.owner');
  const isSignedInVisitorOnPublic = openPublicSource && principal.kind === 'page' && Boolean(principal.accountId);
  if (openPublicSource && principal.kind === 'page' && !principal.accountId) {
    throw new HttpError(401, 'account_sign_in_required', 'Sign in to your account on this public page to create a fork.');
  }
  if (!isOwner && !isSignedInVisitorOnPublic) {
    throw new HttpError(403, 'owner_required', 'Sign in as this page’s owner (or any signed-in user on a public page) to allocate a browser fork.');
  }
  const accountId = principal.accountId!;
  const input = await readJson(req, 4096);
  if (validateSchema(schemas.pageForkRequest, input).length || typeof input.name !== 'string' || !input.name.trim() || (input.keepParentWriters && input.mode !== 'open')) throw new HttpError(400, 'fork_request_invalid');
  const starterMode = input.starterMode === 'clean' || input.starterMode === 'sample-data' || input.starterMode === 'follow' ? input.starterMode : undefined;
  const ephemeral = input.ephemeral === true ? true : undefined;
  if ((ephemeral && input.mode !== 'closed') || (starterMode === 'follow' && input.mode !== 'open') ||
      (starterMode === 'clean' && input.mode !== 'closed')) throw new HttpError(400, 'fork_request_invalid');
  const request: ForkRequest = {
    requestId: input.requestId as string,
    name: input.name.trim(),
    mode: input.mode as 'closed' | 'open',
    announce: input.announce as boolean,
    keepParentWriters: input.keepParentWriters as boolean,
    ...(ephemeral ? { ephemeral } : {}),
    ...(starterMode ? { starterMode } : {}),
  };
  return withAuthorityMutation(t, async () => {
    const authorize = () => {
      if (!currentPrincipal(t, principal)) throw new HttpError(403, 'owner_required');
      const stillOwner = t.db.get<string | null>('owner_account', null) === accountId;
      const stillPublic = t.db.get<boolean>('open_readers', false);
      if (!stillOwner && !stillPublic) throw new HttpError(403, 'owner_required');
    };
    authorize();
    await requireWritesOpen(t.env);
    const state = await readControlState(t);
    if (!state) throw new HttpError(409, 'application_uninitialized', 'Open this page’s data before forking it.');
    if (!isOwner && (state.genesis.privateLog || !state.control.roster.openRead)) throw new HttpError(403, 'owner_required');
    const key = `fork:${request.requestId}`;
    let intent = t.db.get<ForkIntent | null>(key, null);
    if (intent && (intent.accountId !== accountId || JSON.stringify(intent.request) !== JSON.stringify(request))) throw new HttpError(409, 'fork_intent_mismatch', 'Retry the original name, mode and announcement choice.');
    if (!intent) {
      const count = t.db.one<{ n: number }>("SELECT COUNT(*) AS n FROM meta WHERE k >= 'fork:' AND k < 'fork;'")?.n ?? 0;
      if (count >= 256) throw new HttpError(429, 'fork_intent_limit', 'This page has reached its retained browser-fork request limit.');
      intent = { accountId, request, applicationId: Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join(''),
        handoff: {
          requestId: request.requestId, sourceOrigin: req.headers.get('Origin')!, parentLogId: state.logId,
          mode: request.mode, label: request.name, keepParentWriters: request.keepParentWriters,
          ...(ephemeral ? { ephemeral } : {}), ...(starterMode ? { starterMode } : {}),
        } };
      t.db.set(key, intent);
    }
    if (intent.result) return json({ ...intent.result, forkHandoff: intent.handoff }, 200, { 'Cache-Control': 'no-store' });
    if (intent.dispatched) {
      const recovered = await recoverAllocation(t, intent);
      authorize();
      if (!recovered) throw new HttpError(409, 'fork_allocation_uncertain', 'Allocation may have been sent. Retry this same request after the host recovers; a second page was not created.');
      intent = { ...intent, result: recovered }; t.db.set(key, intent);
      return json({ ...recovered, forkHandoff: intent.handoff }, 200, { 'Cache-Control': 'no-store' });
    }
    intent = { ...intent, dispatched: true }; t.db.set(key, intent);
    const created = await remixExistingPage(t.env, accountId, t.tid, { name: request.name,
      applicationId: intent.applicationId, forkHandoff: intent.handoff, ...(ephemeral ? { ephemeral: true } : {}) });
    authorize();
    intent = { ...intent, result: created }; t.db.set(key, intent);
    return json({ ...created, forkHandoff: intent.handoff }, 201, { 'Cache-Control': 'no-store' });
  });
}
