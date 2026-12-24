import { describe, expect, it } from 'vitest';
import { LogSession, admitPrincipal, connectLogService, createLog, createLogIdentity, createPseudonym, generateEpochKey, groupEpoch, sealGroupLockbox } from '@chronolog/peer-session/log-service';
import { createAuthorityEntry } from '@chronolog/peer-session';
import { bytesToBase64, gitObjectSha } from '../../contract/source.mjs';
import { create, req, type Handle } from './helpers';

const source = { hash: 's'.repeat(64), reduce: (state: unknown) => ({ state: state ?? {} }) };
const base = (h: Handle) => `${h.page_url.replace(/\/*$/u, '')}/_tendril/log`;
const client = (h: Handle) => connectLogService(base(h), { fetch: (input, init) => req(input, init) });
const commit = (message: string) => {
  const raw = new TextEncoder().encode(`tree ${'4b825dc642cb6eb9a060e54bf8d69288fbee4904'}\nauthor A <a@example.com> 0 +0000\ncommitter A <a@example.com> 0 +0000\n\n${message}\n`);
  return { sha: gitObjectSha('commit', raw), raw: bytesToBase64(raw) };
};

async function page(visibility: 'public' | 'private', commits: { sha: string; raw: string }[]) {
  const h = await create(), owner = createLogIdentity(), group = 'e'.repeat(64), key = generateEpochKey();
  const content = visibility === 'public' ? 'public' as const : { group };
  const pseudonym = createPseudonym();
  const genesis = await createLog(client(h), {
    creator: owner, creatorAccountId: h.account!, domains: [{ domain: 'app', privacy: { content }, isDefaultDomain: true, topics: ['source'] }],
    ...(visibility === 'private' ? { initialGroups: [groupEpoch(group, key, [pseudonym.publicKey])] } : {}),
  });
  if (visibility === 'private') {
    const lockbox = await sealGroupLockbox({ logId: genesis.logId, group, epochKey: key, recipientHex: owner.id, recipientWrapPublicKey: owner.wrapPublicKey, pseudonymSeed: pseudonym.seed });
    await admitPrincipal(client(h), genesis.logId, { admitter: owner, principalHex: owner.id, role: 'owner', lockboxes: [lockbox] });
  }
  const session = new LogSession({ logId: genesis.logId, identity: owner, host: client(h), domains: genesis.domains, programs: [source],
    initialBindings: [{ domain: 'app', topic: 'source', programHash: source.hash, initialState: {} }] });
  await session.bootFromHost();
  let at = Date.now();
  for (const one of commits) await session.authorCommand({ domain: 'app', topic: 'source', command: 'update', input: { action: 'push', commits: [one] }, authorTimeMs: ++at });
  expect((await session.syncWithHost()).pushedCount).toBe(commits.length);
  const open = async () => {
    const { entry, keys } = createAuthorityEntry({ logId: genesis.logId, author: owner, authorTimeMs: Date.now(), assertions: [{ relation: 'grant', subject: '@anyone', role: 'reader', target: 'page' }] });
    expect((await client(h).submitEntries(genesis.logId, { domain: 'authority', items: [{ entry, keys }] }))[0]).toMatchObject({ ok: true });
  };
  const ask = (sha: string, init: Parameters<typeof req>[1] = {}) => req(`${base(h)}/source-commit?sha=${sha}`, { anonymous: true, ...init });
  return { logId: genesis.logId, open, ask };
}

describe('GET _tendril/log/source-commit', () => {
  it('serves a commit object of a public page to anyone, by the SHA it has', async () => {
    const [first, second] = [commit('one'), commit('two')];
    // A commit under another's SHA is not that commit, nor does malformed input stop the search
    const h = await page('public', [{ sha: second.sha, raw: first.raw }, { sha: first.sha, raw: '%%%' }, first, second]);
    // Not before the page is open to every reader
    expect((await h.ask(first.sha)).status).toBe(404);
    await h.open();
    for (const one of [first, second]) {
      const res = await h.ask(one.sha, { headers: { Origin: 'https://elsewhere.example' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://elsewhere.example');
      expect(await res.json()).toEqual({ logId: h.logId, ...one });
    }
    expect((await h.ask('0'.repeat(40))).status).toBe(404);
    expect((await h.ask('main')).status).toBe(400);
    expect((await h.ask(first.sha, { method: 'POST' })).status).toBe(405);
  });

  it('never serves a private page\'s, even one with an open role', async () => {
    const one = commit('secret'), h = await page('private', [one]);
    expect((await h.ask(one.sha)).status).toBe(404);
    await h.open();
    expect((await h.ask(one.sha)).status).toBe(404);
  });
});
