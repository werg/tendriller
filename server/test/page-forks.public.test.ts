import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { create, inDO, ownerHeaders, req } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
import { connectLogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { publicNames } from '@chronolog/peer-session';
import { FORK_INTENT_TTL, FORK_INTENTS_PER_ACCOUNT, announceFork, announcedForks, handlePageForks } from '../src/page-forks';
import { sharedFileKey } from '../src/shared-files';

type ForkJson = {
  id: string;
  name?: string;
  description?: string;
  publicRead?: boolean;
  page_url: string;
  application: { id: string };
  forkHandoff: { requestId: string; sourceOrigin: string; parentLogId: string; parentUrl?: string; mode?: string; starter?: string; keepParentWriters?: boolean };
  forks: Array<{ id: string; name: string; description?: string; publicRead?: boolean; origin: string }>;
  error: { code: string };
};

async function json<T>(response: Response): Promise<T> {
  const body = await response.json() as T & { error?: { code?: string; message?: string } };
  if (!response.ok) throw Object.assign(Error(body.error?.message ?? 'host request failed'), { status: response.status, code: body.error?.code });
  return body;
}

/** Give a page its log, as the owner's first browser does. */
async function openPageLog(handle: { page_url: string; account?: string | null }): Promise<string> {
  const headers = ownerHeaders(handle.page_url);
  const fetcher = (input: string | URL | Request, init?: RequestInit) => req(input instanceof Request ? input.url : String(input),
    { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } });
  const host = connectLogService(`${handle.page_url}_tendril/log`, { fetch: fetcher });
  return (await createLog(host, { creator: createLogIdentity(), creatorAccountId: handle.account! })).logId;
}

it('retains one owner allocation across retries, copies public UI only and refuses changed or cross-origin requests', async () => {
  const handle = await create();
  const endpoint = `${handle.page_url}_tendril/forks`;
  const headers = { ...ownerHeaders(handle.page_url), 'Content-Type': 'application/json' };
  const send = (body: object, extra: Record<string, string> = {}) => req(endpoint, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  {
    const genesis = { logId: await openPageLog(handle) };
    const files = [['index.html', '<!doctype html><h1>Branch test</h1>', 'text/html'],
      ['configuration.json', JSON.stringify({ applicationId: handle.application.id, page_url: handle.page_url, optionalFeature: 'kept', blueprint: { removed: true }, authority: { removed: true } }), 'application/json']] as const;
    await inDO(handle.id, async t => {
      const rows = new Map();
      for (const [path, value, type] of files) {
        const bytes = new TextEncoder().encode(value), hash = await sha256Hex(bytes);
        await storeContent(t, bytes.slice().buffer, type);
        rows.set(path, { path, hash, type, size: bytes.length });
      }
      await createVersion(t, rows, null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
      t.db.run('INSERT OR REPLACE INTO mcp_store(k, v) VALUES (?, ?)', 'private-device-state', new Uint8Array([7, 8, 9]).buffer);
    });
    const request = { requestId: 'browser-fork-stable-request', name: 'Owned fork', mode: 'closed', announce: false, keepParentWriters: false };
    const createdResponse = await send(request);
    expect(createdResponse.status).toBe(201);
    const allocated = await json<ForkJson>(createdResponse);
    expect(allocated.application.id).not.toBe(handle.application.id);
    expect(allocated.forkHandoff).toMatchObject({ requestId: request.requestId, sourceOrigin: new URL(handle.page_url).origin, parentLogId: genesis.logId });
    expect(allocated.forkHandoff).not.toHaveProperty('parentUrl');
    const replayed = await json<ForkJson>(await send(request));
    expect(replayed).toEqual(allocated);
    expect((await send({ ...request, mode: 'open' })).status).toBe(409);
    expect((await send({ ...request, requestId: 'another-request' }, { Origin: 'https://attacker.example' })).status).toBe(403);
    expect((await send({ ...request, privateState: 'must-never-upload' })).status).toBe(400);
    const snapshot = await inDO(allocated.id, t => ({
      log: t.db.get('log_service_log', null), mcp: t.db.all('SELECT k FROM mcp_store'),
      config: t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'configuration.json'),
    }));
    expect(snapshot.mcp).toEqual([]);
    expect(snapshot.log).toBeNull(); // the copy's log is created by the target device
    const config = JSON.parse(await (await env.FILES.get(sharedFileKey(snapshot.config!.hash)))!.text());
    expect(config.applicationId).toBe(allocated.application.id);
    expect(config.optionalFeature).toBe('kept');
    expect(config.blueprint).toBeUndefined();
    expect(config.authority).toBeUndefined();
    expect(config.forkHandoff).toEqual(allocated.forkHandoff);
    // Simulate losing the allocation response and the response marker after the
    // target already committed. Recovery selects the exact retained app id.
    await inDO(handle.id, t => {
      const key = `fork:${request.requestId}`, retained = t.db.get<Record<string, unknown>>(key, {});
      delete retained.result; t.db.set(key, retained);
    });
    const recovered = await json<ForkJson>(await send(request));
    expect(recovered.id).toBe(allocated.id);
    expect(recovered.application.id).toBe(allocated.application.id);
    const rows = await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE owner_account = ?').bind(handle.account).all();
    expect(rows.results).toHaveLength(2);
  }
});

it('bounds fork intents per account, expires them, and only names a routed page origin as the handoff source', async () => {
  const handle = await create();
  const endpoint = `${handle.page_url}_tendril/forks`;
  const headers = { ...ownerHeaders(handle.page_url), 'Content-Type': 'application/json' };
  const send = (body: object) => req(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  {
    const genesis = { logId: await openPageLog(handle) };
    const bytes = new TextEncoder().encode('<!doctype html><h1>Bounds</h1>');
    await inDO(handle.id, async t => {
      await storeContent(t, bytes.slice().buffer, 'text/html');
      await createVersion(t, new Map([['index.html', { path: 'index.html', hash: await sha256Hex(bytes), type: 'text/html', size: bytes.length }]]),
        null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
    });
    const base = { name: 'Bounded fork', mode: 'closed', announce: false, keepParentWriters: false };
    // Policy is one rule: following is `open`, and only a shared room is ephemeral.
    expect((await send({ ...base, requestId: 'policy-follow-closed', starter: 'follow' })).status).toBe(400);
    expect((await send({ ...base, requestId: 'policy-open-tryout', mode: 'open', starter: 'follow', lifetime: 'ephemeral' })).status).toBe(400);
    expect((await send({ ...base, requestId: 'policy-owned-ephemeral', lifetime: 'ephemeral' })).status).toBe(400);

    // Sixteen retained intents of this account fill its share of the page.
    const now = await inDO(handle.id, t => t.now());
    await inDO(handle.id, t => {
      for (let i = 0; i < FORK_INTENTS_PER_ACCOUNT; i++) t.db.set(`fork:held-request-${i}`, { accountId: handle.account, createdAt: now, request: {}, applicationId: '0'.repeat(64), handoff: {} });
    });
    const limited = await send({ ...base, requestId: 'one-more-request' });
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as ForkJson).error.code).toBe('fork_intent_limit');
    // Expired intents are purged, which frees the account's share again.
    await inDO(handle.id, t => {
      for (let i = 0; i < FORK_INTENTS_PER_ACCOUNT; i++) t.db.set(`fork:held-request-${i}`, { accountId: handle.account, createdAt: now - FORK_INTENT_TTL - 1, request: {}, applicationId: '0'.repeat(64), handoff: {} });
    });
    const allowed = await send({ ...base, requestId: 'one-more-request' });
    expect(allowed.status).toBe(201);
    expect(await inDO(handle.id, t => t.db.all("SELECT k FROM meta WHERE k >= 'fork:held' AND k < 'fork:helf'"))).toEqual([]);

    // A request whose routed origin is not one of this page's origins is refused,
    // even when its Origin header matches: the handoff origin is never caller-chosen.
    const spoofed = await inDO(handle.id, async t => {
      const principal = { kind: 'page' as const, name: 'owner', role: 'owner' as const, accountId: handle.account!, linkId: 'l_main', sessionHash: null };
      try {
        await handlePageForks(t, new Request('https://tendril.internal/page', { method: 'POST',
          headers: { 'x-tendril-origin': 'https://attacker.example', Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...base, requestId: 'spoofed-origin-request' }) }), principal);
        return null;
      } catch (error) { return (error as { code?: string }).code; }
    });
    expect(spoofed).toBe('bad_origin');
  }
});

it('a browser copy follows a public parent from its page log; a private page refuses, and only its owner keeps its writers', async () => {
  const handle = await create();
  const endpoint = `${handle.page_url}_tendril/forks`;
  const headers = { ...ownerHeaders(handle.page_url), 'Content-Type': 'application/json' };
  const send = (body: object) => req(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  await openPageLog(handle);
  const follow = { name: 'Follows', mode: 'open', starter: 'follow', announce: false, keepParentWriters: true };
  // A private page's writes stay under its own keys
  const refused = await send({ ...follow, requestId: 'owner-follows-private' });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as ForkJson).error.code).toBe('fork_follow_private');
  await inDO(handle.id, async t => {
    t.db.set('open_readers', true);
    const bytes = new TextEncoder().encode('<!doctype html><h1>Follow test</h1>'), hash = await sha256Hex(bytes);
    await storeContent(t, bytes.slice().buffer, 'text/html');
    await createVersion(t, new Map([['index.html', { path: 'index.html', hash, type: 'text/html', size: bytes.length }]]), null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
  });
  const allowed = await send({ ...follow, requestId: 'owner-follows-public' });
  expect(allowed.status).toBe(201);
  const { forkHandoff } = await json<ForkJson>(allowed);
  expect(forkHandoff).toMatchObject({ mode: 'open', starter: 'follow', keepParentWriters: true });
  // The copy pulls from the parent's public address, never its keyed link
  expect(new URL(forkHandoff.parentUrl!).pathname).toBe('/');
  expect(forkHandoff.parentUrl).toContain(handle.id);
  const stateCopy = await send({ ...follow, requestId: 'public-state-copy', mode: 'closed', starter: 'state', keepParentWriters: false });
  expect(stateCopy.status).toBe(201);
  expect((await json<ForkJson>(stateCopy)).forkHandoff.parentUrl).toBe(forkHandoff.parentUrl);
  const cleanCopy = await send({ ...follow, requestId: 'public-clean-copy', mode: 'closed', starter: 'clean', keepParentWriters: false });
  expect(cleanCopy.status).toBe(201);
  expect((await json<ForkJson>(cleanCopy)).forkHandoff).not.toHaveProperty('parentUrl');
  const visitor = await inDO(handle.id, async t => {
    const principal = { kind: 'page' as const, name: 'visitor', role: 'guest' as const, accountId: 'acct_some_visitor', linkId: 'l_main', sessionHash: null };
    const origin = new URL(handle.page_url).origin;
    try {
      await handlePageForks(t, new Request('https://tendril.internal/page', { method: 'POST',
        headers: { 'x-tendril-origin': origin, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...follow, requestId: 'visitor-follows' }) }), principal as never);
      return null;
    } catch (error) { return (error as { code?: string }).code; }
  });
  expect(visitor).toBe('owner_required');
});

it('lists announced copies on their parent: id, name and origin, never the keyed link', async () => {
  const handle = await create();
  const endpoint = `${handle.page_url}_tendril/forks`;
  const headers = { ...ownerHeaders(handle.page_url), 'Content-Type': 'application/json' };
  await openPageLog(handle);
  const bytes = new TextEncoder().encode('<!doctype html><h1>Announce</h1>');
  await inDO(handle.id, async t => {
    await storeContent(t, bytes.slice().buffer, 'text/html');
    await createVersion(t, new Map([['index.html', { path: 'index.html', hash: await sha256Hex(bytes), type: 'text/html', size: bytes.length }]]),
      null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
  });
  expect(await json<ForkJson>(await req(endpoint, { headers }))).toEqual({ forks: [] });
  const quiet = await json<ForkJson>(await req(endpoint, { method: 'POST', headers, body: JSON.stringify({ requestId: 'quiet-copy-request', name: 'Quiet copy', mode: 'closed', announce: false, keepParentWriters: false }) }));
  const loud = await json<ForkJson>(await req(endpoint, { method: 'POST', headers, body: JSON.stringify({ requestId: 'loud-copy-request', name: 'Announced copy', description: 'Live fractal paint sandbox', publicRead: true, mode: 'closed', announce: true, keepParentWriters: false }) }));
  const listed = (await json<ForkJson>(await req(endpoint, { headers }))).forks;
  expect(listed.map(f => [f.id, f.name, f.description, f.publicRead])).toEqual([[loud.id, 'Announced copy', 'Live fractal paint sandbox', true]]);
  expect(listed[0]!.origin).toBe(new URL(loud.page_url).origin);
  expect(JSON.stringify(listed)).not.toContain(loud.page_url);
  expect(JSON.stringify(listed)).not.toContain(quiet.id);
  expect(await inDO(loud.id, t => t.db.get<boolean>('open_readers', false))).toBe(true);
  // An agent that manages the page announces a workspace copy the same way
  const announced = await inDO(handle.id, t => announceFork(t, { id: 'abcdefghijkl', name: 'Workspace copy', description: 'CLI fork' }));
  expect(announced.name).toBe('Workspace copy');
  expect(announced.description).toBe('CLI fork');
  expect(await inDO(handle.id, t => announcedForks(t).map(f => f.id))).toEqual([loud.id, 'abcdefghijkl']);
  await expect(inDO(handle.id, t => announceFork(t, { id: 'NOT-AN-ID', name: 'x' }))).rejects.toThrow();
});

it('a transitory fork of a public page inherits parent public CAS via holdsContent and getContent with zero child upload', async () => {
  const { connectLogService, createLog, createLogIdentity, LogSession } = await import('@chronolog/peer-session/log-service');
  const { ContentAddressedStore, MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const { env } = await import('cloudflare:workers');
  const handle = await create();
  const origin = new URL(handle.page_url).origin;
  await inDO(handle.id, async t => {
    t.db.set('open_readers', true);
    const bytes = new TextEncoder().encode('<!doctype html><h1>Lineage CAS</h1>');
    const hash = await sha256Hex(bytes);
    await storeContent(t, bytes.slice().buffer, 'text/html');
    await createVersion(t, new Map([['index.html', { path: 'index.html', hash, type: 'text/html', size: bytes.length }]]),
      null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
  });
  await env.ACCOUNTS.prepare('UPDATE tendrils SET open_readers = 1 WHERE id = ?').bind(handle.id).run();
  const parentIdentity = createLogIdentity();
  const parentHdrs = ownerHeaders(handle.page_url);
  const parentFetch = (input: string | URL | Request, init?: RequestInit) => req(input instanceof Request ? input.url : String(input),
    { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...parentHdrs } });
  const parentSvc = connectLogService(`${handle.page_url}_tendril/log`, { fetch: parentFetch, signals: false });
  const parentGenesis = await createLog(parentSvc, { creator: parentIdentity, creatorAccountId: handle.account!, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs'] }] });
  const parentCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const leafHash = await parentCas.put(new TextEncoder().encode('warm-python-heap-page'), [], 'public');
  const rootHash = await parentCas.put(new TextEncoder().encode('warm-python-ckpt'), [leafHash], 'public');
  const parentSession = await LogSession.open({ logId: parentGenesis.logId, identity: parentIdentity, host: parentSvc, domains: parentGenesis.domains, modules: { cas: parentCas, sandbox: { invoke: () => { throw new Error('unused'); } } as never } });
  await parentSession.bootFromHost();
  await parentSession.publishContent([rootHash]);
  await parentSession.close();

  const forkRes = await req(`${origin}/_tendril/forks`, {
    method: 'POST',
    anonymous: true,
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requestId: 'lineage-cas-test-room',
      name: 'Lineage Room',
      mode: 'closed',
      starter: 'state',
      announce: false,
      keepParentWriters: false,
      transitory: true,
      visibility: 'closed',
    }),
  });
  expect(forkRes.status).toBe(201);
  const forked = await json<ForkJson>(forkRes);
  const childIdentity = createLogIdentity();
  const childOrigin = new URL(forked.page_url).origin;
  const childFetch = (input: string | URL | Request, init?: RequestInit) => req(input instanceof Request ? input.url : String(input),
    { ...init, anonymous: true, headers: { ...Object.fromEntries(new Headers(init?.headers)), Origin: childOrigin } });
  const childSvc = connectLogService(`${forked.page_url}_tendril/log`, { fetch: childFetch, signals: false });
  const childGenesis = await createLog(childSvc, { creator: childIdentity, domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs'] }] });

  // Child reports parent's public CAS root as held whole and serves its closure with ZERO uploads to child!
  const missingHash = '00'.repeat(32);
  const heldRes = await childSvc.holdsContent(childGenesis.logId, publicNames([rootHash, missingHash]));
  expect(heldRes.held).toEqual([rootHash]);
  const got = await childSvc.getContent(childGenesis.logId, publicNames([rootHash]), { closure: true });
  expect(got.absent).toEqual([]);
  expect(got.nodes.map(n => n.hash).sort()).toEqual([leafHash, rootHash].sort());

  // Child can also bind a topic whose initialState references parent-only CAS (submitAuthorityFact
  // sees publicParents and accepts without CONTENT_UNAVAILABLE and without uploading rootHash/leafHash).
  const childCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const modHash = await childCas.put(new TextEncoder().encode('export default { reduce(s){return {ok:true,state:s}}, query(s){return s} }'), [], 'public');
  const childSession = await LogSession.open({ logId: childGenesis.logId, identity: childIdentity, host: childSvc, domains: childGenesis.domains, modules: { cas: childCas, sandbox: { invoke: () => { throw new Error('unused'); } } as never } });
  await childSession.bootFromHost();
  await childSession.publishContent([modHash]);
  const bound = await childSession.bindTopic({
    domain: 'os',
    topic: 'vfs',
    module: `cas:sha256-${modHash}`,
    initialState: { root: `cas:sha256-${rootHash}` },
  });
  expect(bound.ok).toBe(true);
  await childSession.close();
});

it('a private copy joining its signal room never announces itself on the parent; open transitory rooms do', async () => {
  const { handleForkStatusUpdate } = await import('../src/page-forks');
  const { syncForkStatusToParent } = await import('../src/log-service');
  const parent = await create(), child = await create();
  // An ordinary private copy (no room visibility, not publicly readable) whose creator did not announce it
  await inDO(child.id, async t => {
    t.db.set('parent_id', parent.id);
    t.db.set('name', 'Secret plans');
    t.db.set('open_readers', false);
    await syncForkStatusToParent(t, { participants: 1 });
  });
  const listed = await inDO(parent.id, t => announcedForks(t));
  expect(listed.map(f => f.id)).not.toContain(child.id);
  expect(JSON.stringify(listed)).not.toContain('Secret plans');
  await inDO(parent.id, t => {
    // A public copy not announced by its creator stays unlisted too
    handleForkStatusUpdate(t, { id: 'aaaaaaaaaaaa', name: 'Unannounced', visibility: 'open', publicRead: true, transitory: false });
    // An open transitory room (re)announces itself, and leaves the list when it closes
    handleForkStatusUpdate(t, { id: 'bbbbbbbbbbbb', name: 'Open room', visibility: 'open', publicRead: true, transitory: true, participants: 2 });
    // A private copy its creator announced keeps its listing (and stays not public) when a member joins
    announceFork(t, { id: 'cccccccccccc', name: 'Announced private' });
    handleForkStatusUpdate(t, { id: 'cccccccccccc', name: 'Announced private', visibility: 'closed', publicRead: false, transitory: false, participants: 1 });
  });
  expect(await inDO(parent.id, t => announcedForks(t).map(f => [f.id, f.publicRead === true]))).toEqual([
    ['bbbbbbbbbbbb', true], ['cccccccccccc', false],
  ]);
  await inDO(parent.id, t => { handleForkStatusUpdate(t, { id: 'bbbbbbbbbbbb', name: 'Open room', visibility: 'closed', transitory: true }); });
  expect(await inDO(parent.id, t => announcedForks(t).map(f => f.id))).toEqual(['cccccccccccc']);
});
