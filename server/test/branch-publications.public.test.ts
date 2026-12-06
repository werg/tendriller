import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  bytesToHex, createLogGenesis, createSigningIdentity, encodeLogGenesis, encodeSignedOperation, genesisLogId, hexToBytes, signOperationCore,
  type SigningIdentity, type TopicUpdate,
} from '@chronolog/peer-session';
import { ContentAddressedStore, MemoryBytesStore, putTreeDag } from '@chronolog/peer-session/kernel';
import { createCasMirrorClient } from '@chronolog/peer-session/mirror';
import { authorityRecord } from '../../contract/authority.mjs';
import { preparePublication } from '../../session/publication.mjs';
import { pruneOldestNonCurrentVersion, servedVersion } from '../src/files';
import { inviteEmailDigest } from '../src/attestation-issuer';
import { sha256Hex } from '../src/ids';
import { createTestPage } from './public-fixture';
import { inDO, ownerHeaders, req, testWrapKey } from './helpers';
import { syncRequest } from './sync-v3';

const hostKey = JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey as string;
const encoder = new TextEncoder();

async function body(response: Response): Promise<any> {
  const value = await response.json();
  if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(value)}`);
  return value;
}

function parseInjectedConfig(html: string): any {
  const match = /window\.__TENDRIL__\s*=\s*(\{[\s\S]*?\})\s*;/.exec(html);
  if (!match) throw new Error('Missing window.__TENDRIL__ in served HTML');
  return JSON.parse(match[1]!);
}

async function signControlOp(
  logId: Uint8Array,
  signer: SigningIdentity,
  operationId: string,
  updates: readonly TopicUpdate[],
  timestampMs = Date.now(),
) {
  const signed = await signOperationCore({
    version: 1,
    logId,
    author: hexToBytes(signer.publicKey),
    operationId,
    authorTimestampMs: BigInt(timestampMs),
    nonce: crypto.getRandomValues(new Uint8Array(16)),
    visibility: 'public',
    updates,
  }, signer.privateKey);
  return encodeSignedOperation(signed);
}

async function setupMultiBranchPage() {
  const page = await createTestPage();
  const pageId = new URL(page.pageUrl).hostname.split('.')[0]!;
  const ownerSigner = await createSigningIdentity();
  const metadata = await body(await page.ownerApi('GET', 'application'));
  const created = await createLogGenesis({
    creator: { publicKey: ownerSigner.publicKey, wrapKey: testWrapKey(), reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true,
    hostPublicKey: hostKey,
  });
  const genesis = structuredClone(created.genesis);
  (genesis.initialTopics.$admission as any).admission = {
    mode: 'attested',
    hostKey,
    accounts: [...metadata.admissionAccounts],
    grant: { reader: true, writer: true, administrator: true },
    invites: [],
  };
  const genesisBytes = encodeLogGenesis(genesis);
  const logId = genesisLogId(genesisBytes);
  await body(await page.ownerApi('POST', 'peers/enrollment', {
    action: 'initialize',
    genesis: authorityRecord(genesisBytes),
    casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
  }));
  let opSeq = 1;
  const nextTs = () => Date.now() + opSeq++ * 10;

  async function publishBranch(
    branch: string,
    html: string,
    extraAssets: Array<{ path: string; bytes: Uint8Array }> = [],
    signer = ownerSigner,
    apiCaller = page.ownerApi,
  ) {
    const release = await preparePublication([
      { path: 'index.html', bytes: encoder.encode(html) },
      ...extraAssets,
    ]);
    const opBytes = await signControlOp(logId, signer, `pub-${branch}-${opSeq}`, [{
      topic: '$publications',
      input: { action: 'publish', branch, entry: 'index.html', files: release.files, treeRoot: release.treeRoot },
    }], nextTs());
    const response = await apiCaller('POST', 'peers/publication', {
      action: 'publish',
      op: authorityRecord(opBytes),
      assets: release.assets,
    });
    return { response, release };
  }

  async function submitControl(updates: readonly TopicUpdate[], signer = ownerSigner) {
    const opBytes = await signControlOp(logId, signer, `ctrl-${opSeq}`, updates, nextTs());
    const result = await body(await page.ownerApi('POST', 'peers/enrollment', {
      action: 'admit',
      op: authorityRecord(opBytes),
    }).catch(async () => {
      // Fallback: sync-v3 control push via inDO or enrollment; use sync-v3 control directly.
      throw new Error('use_sync');
    }));
    return result;
  }

  // Push any public control op cleanly via sync-v3 (`POST _tendril/sync/control`).
  async function syncControlOp(updates: readonly TopicUpdate[], signer = ownerSigner) {
    const opBytes = await signControlOp(logId, signer, `ctrl-${opSeq}`, updates, nextTs());
    const exchange = await syncRequest(page.ownerSync, 'control', [opBytes]);
    expect(exchange.status).toBe(200);
    expect(exchange.reply?.accepted ?? 0).toBe(1);
    return exchange;
  }

  async function createGuestWithLink(options: { email?: string } = {}) {
    const account = crypto.randomUUID();
    const secret = crypto.randomUUID();
    const email = options.email ?? `${account}@example.test`;
    await env.ACCOUNTS.prepare('INSERT INTO accounts(id,created_at,email) VALUES(?,?,?)').bind(account, Date.now(), email).run();
    const createdLink = await body(await page.ownerApi('POST', 'links', {
      role: 'guest',
      label: `guest-${account.slice(0, 6)}`,
      ...(options.email ? { email } : {}),
    }));
    // Redeem the guest link through the real `/claim/guest` endpoint.
    const linkKey = new URL(createdLink.url).pathname.split('/')[2]!;
    await inDO(pageId, async t => {
      const claimRes = await t.fetch(new Request('https://tendril.internal/claim/guest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tendril-key': linkKey },
        body: JSON.stringify({ account_id: account, identities: [{ provider: 'email', login: email, emails: [email] }] }),
      }));
      if (!claimRes.ok) throw new Error(`claim/guest failed: ${claimRes.status} ${await claimRes.text()}`);
      t.db.run('INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES(?,?,?,?)',
        await sha256Hex(secret), account, 'guest', t.now() + 86400_000);
    });
    const headers = { Cookie: `__Host-tendril=${secret}`, Origin: new URL(createdLink.url).origin };
    return {
      account,
      linkId: createdLink.id as string,
      url: createdLink.url as string,
      headers,
      get: (sub = '') => req(`${createdLink.url}${sub}`, { method: 'GET', headers }),
      api: (method: string, path: string, payload?: unknown) => req(`${createdLink.url}_tendril/${path}`, {
        method,
        headers: { ...headers, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      }),
    };
  }

  return { page, pageId, ownerSigner, logId, publishBranch, syncControlOp, createGuestWithLink, submitControl };
}

describe('published branch views, participant routing, and branch ACLs', () => {
  it('serves multiple published branches at P~<branch>/, routes participants by invite/personal/explicit route, and enforces read & write ACLs', async () => {
    const { page, pageId, logId, publishBranch, syncControlOp, createGuestWithLink } = await setupMultiBranchPage();

    // 1. Publish default `main` branch.
    const mainApp = encoder.encode('export const view = "main";\n');
    const mainPub = await publishBranch('main', '<!doctype html><head><title>Main</title></head><body>Main View</body>', [
      { path: 'app.js', bytes: mainApp },
    ]);
    const mainReceipt = await body(mainPub.response);
    expect(mainReceipt.branch).toBe('main');

    //    - supervisor: its link is routed to `supervisor` by a signed `setRoute link:<id>` below (Prepare & Invite!)
    //    - supervisor: invited with `branch: 'supervisor'` (Prepare & Invite!)
    //    - alice: will own a hidden personal branch `alice` + have writer/personal-branch publish rights
    //    - bob: ordinary guest with no special branch access
    const supervisor = await createGuestWithLink({ email: 'boss@example.test' });
    const alice = await createGuestWithLink({ email: 'alice@example.test' });
    const bob = await createGuestWithLink({ email: 'bob@example.test' });
    const aliceSigner = await createSigningIdentity();

    // Admit Alice's signing key as a `writer` (NOT a `publisher`), and record her member_accounts mapping.
    await syncControlOp([{
      topic: '$admission',
      input: {
        action: 'setMember',
        member: {
          publicKey: aliceSigner.publicKey,
          wrapKey: testWrapKey(),
          reader: true,
          writer: true,
          administrator: false,
          publisher: false,
        },
      },
    }]);
    await inDO(pageId, t => {
      t.db.run('INSERT OR REPLACE INTO member_accounts(public_key, account_id, recorded_at) VALUES(?, ?, ?)',
        aliceSigner.publicKey, alice.account, t.now());
    });

    // 3. Configure `supervisor` (restricted to supervisor's invite link & account, visible 403 to others)
    //    and `alice` (personal branch owned by Alice's account & key, hidden 404 to others, writable by Alice).
    await syncControlOp([
      {
        topic: '$publications',
        input: {
          action: 'configureBranch',
          branch: 'supervisor',
          policy: {
            kind: 'shared',
            write: { mode: 'publishers' },
            read: { mode: 'restricted', accounts: [supervisor.account], links: [supervisor.linkId], hidden: false },
          },
        },
      },
      {
        topic: '$publications',
        input: {
          action: 'configureBranch',
          branch: 'alice',
          policy: {
            kind: 'personal',
            owner: { accountId: alice.account, publicKey: aliceSigner.publicKey },
            write: { mode: 'restricted', keys: [aliceSigner.publicKey], allowOwnerAccount: true },
            read: { mode: 'restricted', accounts: [alice.account], keys: [aliceSigner.publicKey], hidden: true },
          },
        },
      },
      {
        topic: '$publications',
        input: { action: 'setRoute', target: `link:${supervisor.linkId}`, branch: 'supervisor' },
      },
    ]);

    // 4. Owner publishes `supervisor` branch.
    const supAsset = encoder.encode('export const view = "supervisor";\n');
    const supPub = await publishBranch('supervisor', '<!doctype html><head><title>Supervisor</title></head><body>Executive Summary</body>', [
      { path: 'summary.js', bytes: supAsset },
    ]);
    const supReceipt = await body(supPub.response);
    expect(supReceipt.branch).toBe('supervisor');
    expect(supReceipt.version).not.toBe(mainReceipt.version);

    // 5. Alice (writer, NOT global publisher) uploads her branch's tree CAS subgraph and publishes her personal branch `alice` -> SUCCEEDS!
    const localCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    const aliceTree = await putTreeDag(localCas, {
      'index.html': '<!doctype html><head><title>Alice</title></head><body>Alice Workspace</body>',
    }, 'public');
    const aliceTreeNodes = await localCas.collectSubgraph([aliceTree.hash], { allowedPartition: 'public' });
    const aliceMirror = createCasMirrorClient(`${alice.url}_tendril`, {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => req(String(input), {
        ...init,
        headers: { ...alice.headers, ...(init?.headers ? Object.fromEntries(new Headers(init.headers).entries()) : {}) },
      }),
    });
    expect(await aliceMirror.pushSubgraph(aliceTree.hash, aliceTreeNodes.map(n => ({ hash: n.hash, bytes: n.bytes })))).toBe(true);

    const aliceSecretAsset = encoder.encode('export const personalNotes = "alice-private-view";\n');
    const aliceRelease = await preparePublication([
      { path: 'index.html', bytes: encoder.encode('<!doctype html><head><title>Alice</title></head><body>Alice Workspace</body>') },
      { path: 'alice.js', bytes: aliceSecretAsset },
    ]);
    const alicePubOp = await signControlOp(logId, aliceSigner, 'pub-alice-tree', [{
      topic: '$publications',
      input: {
        action: 'publish',
        branch: 'alice',
        entry: 'index.html',
        files: aliceRelease.files,
        treeRoot: `cas:sha256-${aliceTree.hash}`,
      },
    }], Date.now() + 5000);
    const alicePub = {
      release: aliceRelease,
      response: await alice.api('POST', 'peers/publication', {
        action: 'publish',
        op: authorityRecord(alicePubOp),
        assets: aliceRelease.assets,
      }),
    };
    const aliceReceipt = await body(alicePub.response);
    expect(aliceReceipt.branch).toBe('alice');

    // 6. Alice tries to publish to `main` -> FORBIDDEN (403 publisher_required)!
    const aliceMainAttempt = await publishBranch('main', '<!doctype html><head><title>Hijack</title></head><body>Nope</body>', [], aliceSigner, alice.api);
    expect(aliceMainAttempt.response.status).toBe(403);

    // 7. Verify explicit branch URLs & trailing-slash 302 redirect.
    const bareSup = await req(`${page.pageUrl}~supervisor`, { headers: ownerHeaders(page.pageUrl), redirect: 'manual' });
    expect(bareSup.status).toBe(302);
    expect(bareSup.headers.get('Location')).toMatch(/~supervisor\/$/);

    const ownerMain = await page.asset('');
    expect(ownerMain.status).toBe(200);
    expect(ownerMain.headers.get('X-Tendril-Branch')).toBe('main');
    const ownerMainHtml = await ownerMain.text();
    expect(ownerMainHtml).toContain('Main View');
    const ownerMainCfg = parseInjectedConfig(ownerMainHtml);
    expect(ownerMainCfg.branch.id).toBe('main');
    expect(ownerMainCfg.branch.readable).toEqual(expect.arrayContaining(['main', 'supervisor', 'alice']));

    const ownerSup = await page.asset('~supervisor/');
    expect(ownerSup.status).toBe(200);
    expect(ownerSup.headers.get('X-Tendril-Branch')).toBe('supervisor');
    const ownerSupHtml = await ownerSup.text();
    expect(ownerSupHtml).toContain('Executive Summary');
    const ownerSupCfg = parseInjectedConfig(ownerSupHtml);
    expect(ownerSupCfg.branch.id).toBe('supervisor');
    expect(ownerSupCfg.branch.base).toBe(`${ownerSupCfg.base}~supervisor/`);
    // `_tendril/` anchor (`cfg.base`) stays at page root `P`, NOT `P~supervisor/`.
    expect(ownerSupCfg.base).toBe(ownerMainCfg.base);

    // 8. Verify participant default routing at root `P`!
    // Supervisor opened their invite link -> automatically routed to `supervisor` with `Vary: Cookie`.
    const supRoot = await supervisor.get('');
    expect(supRoot.status).toBe(200);
    expect(supRoot.headers.get('X-Tendril-Branch')).toBe('supervisor');
    expect(supRoot.headers.get('Vary')).toContain('Cookie');
    const supRootHtml = await supRoot.text();
    expect(supRootHtml).toContain('Executive Summary');
    const supCfg = parseInjectedConfig(supRootHtml);
    expect(supCfg.branch.id).toBe('supervisor');
    expect(supCfg.branch.readable).toEqual(expect.arrayContaining(['main', 'supervisor']));
    expect(supCfg.branch.readable).not.toContain('alice');

    // Alice opens root `P` -> automatically routed to her personal branch `alice`!
    const aliceRoot = await alice.get('');
    expect(aliceRoot.status).toBe(200);
    expect(aliceRoot.headers.get('X-Tendril-Branch')).toBe('alice');
    const aliceRootHtml = await aliceRoot.text();
    expect(aliceRootHtml).toContain('Alice Workspace');
    const aliceCfg = parseInjectedConfig(aliceRootHtml);
    expect(aliceCfg.branch.id).toBe('alice');
    expect(aliceCfg.branch.isPersonal).toBe(true);
    expect(aliceCfg.branch.readable).toEqual(expect.arrayContaining(['main', 'alice']));
    expect(aliceCfg.branch.readable).not.toContain('supervisor');

    // Bob opens root `P` -> falls back to defaultBranch `main`.
    const bobRoot = await bob.get('');
    expect(bobRoot.status).toBe(200);
    expect(bobRoot.headers.get('X-Tendril-Branch')).toBe('main');
    expect(await bobRoot.text()).toContain('Main View');

    // 9. Verify explicit `$publications.setRoute` overrides default routing for Bob.
    await syncControlOp([{
      topic: '$publications',
      input: {
        action: 'configureBranch',
        branch: 'supervisor',
        policy: {
          kind: 'shared',
          write: { mode: 'publishers' },
          read: { mode: 'restricted', accounts: [supervisor.account, bob.account], links: [supervisor.linkId], hidden: false },
        },
      },
    }]);
    await syncControlOp([{
      topic: '$publications',
      input: { action: 'setRoute', target: `account:${bob.account}`, branch: 'supervisor' },
    }]);
    const bobRouted = await bob.get('');
    expect(bobRouted.status).toBe(200);
    expect(bobRouted.headers.get('X-Tendril-Branch')).toBe('supervisor');

    // Revert Bob's access to `supervisor` to verify ACL denials across all surfaces.
    await syncControlOp([{
      topic: '$publications',
      input: {
        action: 'configureBranch',
        branch: 'supervisor',
        policy: {
          kind: 'shared',
          write: { mode: 'publishers' },
          read: { mode: 'restricted', accounts: [supervisor.account], links: [supervisor.linkId], hidden: false },
        },
      },
    }]);

    // 10. Branch read ACL enforcement across ALL surfaces:
    // a) Explicit branch URL: visible restricted (`supervisor`) -> 403; hidden restricted (`alice`) -> 404.
    expect((await bob.get('~supervisor/')).status).toBe(403);
    expect((await bob.get('~alice/')).status).toBe(404);
    expect((await req(`${bob.url}~alice`, { headers: bob.headers, redirect: 'manual' })).status).toBe(404);

    // b) Pinned `_publications/<v>/` asset URLs enforce branch ACL too!
    expect((await bob.get(`_publications/${supReceipt.version}/summary.js`)).status).toBe(403);
    expect((await bob.get(`_publications/${aliceReceipt.version}/alice.js`)).status).toBe(404);
    // Supervisor CAN fetch supervisor's pinned asset; Alice CAN fetch alice's pinned asset.
    expect((await supervisor.get(`_publications/${supReceipt.version}/summary.js`)).status).toBe(200);
    expect((await alice.get(`_publications/${aliceReceipt.version}/alice.js`)).status).toBe(200);

    // c) `/_tendril/info` returns only readable branches and rejects forbidden `?branch=`.
    const bobInfo = await body(await bob.api('GET', 'info'));
    expect(bobInfo.branch).toBe('main');
    expect(Object.keys(bobInfo.branches)).toEqual(['main']);
    expect((await bob.api('GET', 'info?branch=supervisor')).status).toBe(403);
    expect((await bob.api('GET', 'info?branch=alice')).status).toBe(404);

    // d) `/_tendril/cas/*` denies blobs belonging only to unreadable branches, and `/_tendril/trees/*`
    //    serves Alice's release tree as HTML only to authorized readers (inert download to Bob).
    const aliceBlobHash = alicePub.release.files.find(f => f.path === 'alice.js')!.hash;
    expect((await bob.api('HEAD', `cas/sha256-${aliceBlobHash}`)).status).toBe(404);
    const aliceTreeRes = await alice.api('GET', `trees/sha256-${aliceTree.hash}/index.html`);
    expect(aliceTreeRes.status).toBe(200);
    expect(aliceTreeRes.headers.get('Content-Type')).toMatch(/^text\/html/u);
    const bobTreeRes = await bob.api('GET', `trees/sha256-${aliceTree.hash}/index.html`);
    expect(bobTreeRes.status).toBe(200);
    expect(bobTreeRes.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(bobTreeRes.headers.get('Content-Disposition')).toMatch(/^attachment/u);

    // e) `peers/publication` read & `HEAD _tendril/publication-ready?branch=` also enforce branch ACLs!
    expect((await bob.api('POST', 'peers/publication', { action: 'read', branch: 'supervisor' })).status).toBe(403);
    expect((await bob.api('POST', 'peers/publication', { action: 'read', branch: 'alice' })).status).toBe(404);
    expect((await bob.api('POST', 'peers/publication', { action: 'read', id: supReceipt.opId })).status).toBe(403);
    expect((await bob.api('POST', 'peers/publication', { action: 'read', id: aliceReceipt.opId })).status).toBe(404);
    expect((await supervisor.api('POST', 'peers/publication', { action: 'read', branch: 'supervisor' })).status).toBe(200);
    expect((await alice.api('POST', 'peers/publication', { action: 'read', branch: 'alice' })).status).toBe(200);

    expect((await bob.api('HEAD', 'publication-ready?branch=supervisor')).status).toBe(403);
    expect((await bob.api('HEAD', 'publication-ready?branch=alice')).status).toBe(404);
    const supHead = await supervisor.api('HEAD', 'publication-ready?branch=supervisor');
    expect(supHead.status).toBe(204);
    expect(supHead.headers.get('Tendril-Publication-Version')).toBe(String(supReceipt.version));

    // f) `_tendril/manage` displays the Branches & Views panel with all published branches.
    const manageRes = await page.ownerApi('GET', 'manage');
    expect(manageRes.status).toBe(200);
    const manageHtml = await manageRes.text();
    expect(manageHtml).toContain('Branches &amp; Views');
    expect(manageHtml).toContain('~supervisor/');
    expect(manageHtml).toContain('~alice/');

    // g) The `$publications` reducer is the only judge of branch writes: staging assets for a
    //    branch the author may not publish is refused with the reducer's own code, and a key named in
    //    a branch policy grants nothing once it is no longer a writer.
    const stageFor = async (branch: string, signer: typeof aliceSigner, api: typeof alice.api) => {
      const release = await preparePublication([{ path: 'index.html', bytes: encoder.encode(`<!doctype html><title>${branch}</title>`) }]);
      const op = await signControlOp(logId, signer, `stage-${branch}-${crypto.randomUUID()}`, [{
        topic: '$publications', input: { action: 'publish', branch, entry: 'index.html', files: release.files, treeRoot: release.treeRoot },
      }], Date.now() + 5_000);
      return api('POST', 'peers/publication', { action: 'stage', op: authorityRecord(op), assets: release.assets });
    };
    const stageMain = await stageFor('main', aliceSigner, alice.api);
    expect(stageMain.status).toBe(403);
    expect((await stageMain.json() as { error?: { code?: string } }).error?.code).toBe('publisher_required');
    expect((await stageFor('alice', aliceSigner, alice.api)).status).toBe(200);
    await syncControlOp([{
      topic: '$admission',
      input: { action: 'setMember', member: { publicKey: aliceSigner.publicKey, wrapKey: testWrapKey(), reader: true, writer: false, administrator: false, publisher: false } },
    }]);
    expect((await stageFor('alice', aliceSigner, alice.api)).status).toBe(403);
    const demotedPub = await publishBranch('alice', '<!doctype html><title>Demoted</title>', [], aliceSigner, alice.api);
    expect(demotedPub.response.status).toBe(403);
  });

  it('preserves all live branch heads during version GC while pruning superseded versions', async () => {
    const { pageId, publishBranch, syncControlOp } = await setupMultiBranchPage();

    const v1 = await body((await publishBranch('main', '<!doctype html><title>Main 1</title>')).response);
    await syncControlOp([{
      topic: '$publications',
      input: { action: 'configureBranch', branch: 'preview', policy: { kind: 'shared', write: { mode: 'publishers' }, read: { mode: 'all' } } },
    }]);
    const vPreview = await body((await publishBranch('preview', '<!doctype html><title>Preview</title>')).response);
    const v2 = await body((await publishBranch('main', '<!doctype html><title>Main 2</title>')).response);

    // Prune non-current versions: v1 (superseded main) should be pruned, while vPreview and v2 stay intact!
    const pruned = await inDO(pageId, async t => {
      const first = await pruneOldestNonCurrentVersion(t);
      const second = await pruneOldestNonCurrentVersion(t);
      return {
        first,
        second,
        mainVersion: servedVersion(t, 'main'),
        previewVersion: servedVersion(t, 'preview'),
      };
    });

    expect(pruned.first.prunedVersion).toBe(v1.version);
    expect(pruned.second.prunedVersion).toBeNull();
    expect(pruned.mainVersion).toBe(v2.version);
    expect(pruned.previewVersion).toBe(vPreview.version);
  });

  it('supports Prepare & Invite by email with auto-admitted signed invites and pre-redemption restricted branch ACLs', async () => {
    const { page, pageId, publishBranch, syncControlOp, createGuestWithLink } = await setupMultiBranchPage();

    // 1. Publish `main` and prepare a `supervisor` companion branch.
    await body((await publishBranch('main', '<!doctype html><title>Main</title><body>Worker UI</body>')).response);
    await body((await publishBranch('supervisor', '<!doctype html><title>Supervisor</title><body>Prepared Supervisor UI</body>')).response);

    // 2. Create a signed on-log email invite for `boss@acme.test` (before they ever have an account!).
    const inviteId = '11223344556677889900aabbccddeeff';
    const secret = 'aa'.repeat(32);
    const secretDigest = await sha256Hex(hexToBytes(secret));
    const emailDigest = await inviteEmailDigest(secret, 'boss@acme.test');
    const expiresAtMs = Date.now() + 7 * 86_400_000;
    await syncControlOp([{
      topic: '$admission',
      input: {
        action: 'createInvite',
        invite: {
          inviteId,
          secretDigest,
          binding: { kind: 'email', email: emailDigest },
          role: 'writer',
          maxUses: 1,
          expiresAtMs,
        },
      },
    }]);

    // 3. Configure `supervisor` restricted to `invite:<inviteId>` + hidden AND route `invite:<inviteId>` -> `supervisor`
    //    purely on-log in `$publications` (zero host-side branch permission or route tables!).
    await syncControlOp([
      {
        topic: '$publications',
        input: {
          action: 'configureBranch',
          branch: 'supervisor',
          policy: {
            kind: 'shared',
            write: { mode: 'publishers' },
            read: { mode: 'restricted', links: [`invite:${inviteId}`], hidden: true },
          },
        },
      },
      {
        topic: '$publications',
        input: { action: 'setRoute', target: `invite:${inviteId}`, branch: 'supervisor' },
      },
    ]);

    // Unrelated guest `bob` cannot see `supervisor` (hidden 404) and lands on `main`.
    const bob = await createGuestWithLink({ email: 'bob@example.test' });
    expect((await bob.get('~supervisor/')).status).toBe(404);
    expect((await bob.get('')).headers.get('X-Tendril-Branch')).toBe('main');

    // 4. Wrong-email account cannot redeem the invite (403 invite_email_mismatch).
    const wrongAccount = crypto.randomUUID();
    await env.ACCOUNTS.prepare('INSERT INTO accounts(id, created_at, email) VALUES(?, ?, ?)').bind(wrongAccount, Date.now(), 'intruder@evil.test').run();
    const wrongRedeem = await inDO(pageId, t => t.fetch(new Request('https://tendril.internal/claim/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: wrongAccount, invite_id: inviteId, secret }),
    })));
    expect(wrongRedeem.status).toBe(403);

    // 5. Brand-new `boss@acme.test` account signs up & redeems `/claim/invite` -> receives branch-bound guest link!
    const bossAccount = crypto.randomUUID();
    await env.ACCOUNTS.prepare('INSERT INTO accounts(id, created_at, email) VALUES(?, ?, ?)').bind(bossAccount, Date.now(), 'boss@acme.test').run();
    const bossRedeemRes = await inDO(pageId, t => t.fetch(new Request('https://tendril.internal/claim/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: bossAccount, invite_id: inviteId, secret }),
    })));
    expect(bossRedeemRes.status).toBe(200);
    const bossRedeem = await body(bossRedeemRes);
    expect(bossRedeem.role).toBe('guest');
    expect(bossRedeem.branch).toBe('supervisor');

    // Create page session cookie for boss@acme.test and open root `P` -> immediately served `supervisor` UI!
    const bossSessionToken = `boss_sess_${crypto.randomUUID()}`;
    const bossSessionHash = await sha256Hex(bossSessionToken);
    await inDO(pageId, t => {
      t.db.run('INSERT INTO page_sessions(hash, account_id, role, expires_at) VALUES(?, ?, ?, ?)',
        bossSessionHash, bossAccount, 'guest', t.now() + 86_400_000);
    });
    const bossUrl = `${new URL(page.pageUrl).origin}/s/${bossRedeem.key}/`;
    const bossPageRes = await req(bossUrl, {
      headers: { Origin: new URL(bossUrl).origin, Cookie: `__Host-tendril=${bossSessionToken}` },
    });
    expect(bossPageRes.status).toBe(200);
    expect(bossPageRes.headers.get('X-Tendril-Branch')).toBe('supervisor');
    expect(bossPageRes.headers.get('Vary')).toContain('Cookie');
    const bossHtml = await bossPageRes.text();
    expect(bossHtml).toContain('Prepared Supervisor UI');
    const bossCfg = parseInjectedConfig(bossHtml);
    expect(bossCfg.branch.id).toBe('supervisor');
    expect(bossCfg.branch.readable).toEqual(expect.arrayContaining(['main', 'supervisor']));
  });

  it('keeps pre-genesis bootstrap publication assets readable after initialize before $publications takes over', async () => {
    const page = await createTestPage();
    const publisher = await createSigningIdentity();
    const owner = await createSigningIdentity();
    const prepared = await body(await page.ownerApi('POST', 'application', {
      executionProfile: 'chronolog-v2',
      publisherKeys: [publisher.publicKey],
    }));
    const assetBytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const release = await preparePublication([
      { path: 'index.html', bytes: encoder.encode('<!doctype html><h1>Bootstrap</h1>') },
      { path: 'assets/engine.wasm', bytes: assetBytes },
    ]);
    const preOp = await signControlOp(hexToBytes(prepared.selection.id), publisher, `pre-${crypto.randomUUID()}`, [{
      topic: '$publications',
      input: { action: 'publish', entry: 'index.html', files: release.files, treeRoot: release.treeRoot },
    }]);
    await body(await page.ownerApi('POST', 'peers/publication', {
      action: 'publish',
      op: authorityRecord(preOp),
      assets: release.assets,
    }));

    // Initialize genesis (browser-first): $publications.branches is empty until an on-log release is published.
    const metadata = await body(await page.ownerApi('GET', 'application'));
    const created = await createLogGenesis({
      creator: { publicKey: owner.publicKey, wrapKey: testWrapKey(), reader: true, writer: true, administrator: true, publisher: true },
      privateLog: true,
      hostPublicKey: hostKey,
    });
    const genesis = structuredClone(created.genesis);
    (genesis.initialTopics.$admission as any).admission = {
      mode: 'attested',
      hostKey,
      accounts: [...metadata.admissionAccounts],
      grant: { reader: true, writer: true, administrator: true },
      invites: [],
    };
    const genesisBytes = encodeLogGenesis(genesis);
    await body(await page.ownerApi('POST', 'peers/enrollment', {
      action: 'initialize',
      genesis: authorityRecord(genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }));

    // Pinned bootstrap assets must remain readable via _publications/1/ even after initialize.
    const assetRes = await req(new URL('_publications/1/assets/engine.wasm', page.pageUrl).href, {
      headers: ownerHeaders(page.pageUrl),
    });
    expect(assetRes.status).toBe(200);
    expect(new Uint8Array(await assetRes.arrayBuffer())).toEqual(assetBytes);

    // Unknown non-default branch still returns 404.
    const missingBranch = await req(new URL('~nonexistent/', page.pageUrl).href, {
      headers: ownerHeaders(page.pageUrl),
    });
    expect(missingBranch.status).toBe(404);
  });

  it('hands the bootstrap publication\'s signed treeRoot to the browser that creates genesis', async () => {
    const page = await createTestPage();
    const publisher = await createSigningIdentity();
    const prepared = await body(await page.ownerApi('POST', 'application', { executionProfile: 'chronolog-v2', publisherKeys: [publisher.publicKey] }));
    const release = await preparePublication([{ path: 'index.html', bytes: encoder.encode('<!doctype html><h1>Seeded</h1>') }]);
    const preOp = await signControlOp(hexToBytes(prepared.selection.id), publisher, `pre-${crypto.randomUUID()}`, [{
      topic: '$publications',
      input: { action: 'publish', entry: 'index.html', files: release.files, treeRoot: release.treeRoot },
    }]);
    await body(await page.ownerApi('POST', 'peers/publication', { action: 'publish', op: authorityRecord(preOp), assets: release.assets }));
    // Without it the seeded on-log release names no tree, and no peer can retain or recover its files.
    const bare = await signControlOp(hexToBytes(prepared.selection.id), publisher, `pre-${crypto.randomUUID()}`, [{
      topic: '$publications', input: { action: 'publish', entry: 'index.html', files: release.files },
    }]);
    const refused = await page.ownerApi('POST', 'peers/publication', { action: 'publish', op: authorityRecord(bare), assets: release.assets });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: { code: string } }).error.code).toBe('publication_tree_root_required');
    const metadata = await body(await page.ownerApi('GET', 'application'));
    expect(metadata.seededVersion?.treeRoot).toBe(release.treeRoot);
    expect(metadata.seededVersion?.files.map((f: { path: string }) => f.path)).toEqual(['index.html']);
  });

  it('denies a restricted hidden default branch at root, _tendril/info, _tendril/publication-ready, and remix-source', async () => {
    const { page, pageId, publishBranch, syncControlOp, createGuestWithLink } = await setupMultiBranchPage();
    await body((await publishBranch('main', '<!doctype html><title>Restricted Main</title><body>Owner Only</body>')).response);
    const ownerAccount = await inDO(pageId, t => t.db.get<string>('owner_account', ''));
    await syncControlOp([
      {
        topic: '$publications',
        input: {
          action: 'configureBranch',
          branch: 'main',
          policy: {
            kind: 'shared',
            write: { mode: 'admins' },
            read: { mode: 'restricted', accounts: [ownerAccount], hidden: true },
          },
        },
      },
    ]);

    const guest = await createGuestWithLink({ email: 'denied-guest@example.com' });
    // Root navigation must NOT serve the restricted default branch.
    const rootRes = await guest.get('');
    expect(rootRes.status).toBe(404);
    // Metadata endpoints must use the same decision.
    const infoRes = await guest.get('_tendril/info');
    expect(infoRes.status).toBe(404);
    const readyRes = await req(`${guest.url}_tendril/publication-ready`, { method: 'HEAD', headers: guest.headers });
    expect(readyRes.status).toBe(404);
    // Remix-source must deny the same viewer even if open_readers is flipped on.
    await inDO(pageId, t => { t.db.set('open_readers', true); });
    const remixRes = await inDO(pageId, t => t.fetch(new Request('https://tendril.internal/remix-source', {
      method: 'GET',
      headers: { 'x-account-id': guest.account },
    })));
    expect(remixRes.status).toBe(404);

    // Owner still reads root & _tendril/info normally.
    const ownerRoot = await page.asset('');
    expect(ownerRoot.status).toBe(200);
    expect(await ownerRoot.text()).toContain('Owner Only');
  });
});
