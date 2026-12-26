/**
 * What the host does while a person removes one of their devices from Home (home-account-api.ts,
 * accounts/browsers.ts, device-browsers.ts): it names the browser behind each of their keys, ends that
 * browser's sign-ins, and takes nothing from its keys on Home and their pages until the logs follow.
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { LogApplicationSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { openAccountSession } from '../src/accounts/browsers';
import { provisionHomeWithSteward } from '../src/steward';
import { BASE, create, req } from './helpers';

const signInTo = (page: { id: string; page_url: string }) => `/auth/page?tendril=${page.id}&key=${new URL(page.page_url).pathname.split('/')[2]}`;
type Visit = { origin: string; fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response> };
/** A browser: its cookies for the service, and for each page it signed in to. */
function browser() {
  let kept = '';
  const signIn = async (account: string) => {
    const token = `s-${crypto.randomUUID()}`;
    kept = (await openAccountSession(new Request(BASE, { headers: { Cookie: kept } }), env, account, token)).split(';')[0]!;
    const id = (await env.ACCOUNTS.prepare('SELECT browser_id FROM sessions WHERE account_id=? ORDER BY rowid DESC LIMIT 1').bind(account).first<{ browser_id: string }>())!.browser_id;
    return { id, cookie: `__Host-tendriller=${token}` };
  };
  const open = async (cookie: string, url: string): Promise<Visit> => {
    const redirect = await req(url, { headers: { Cookie: cookie }, redirect: 'manual' });
    const landing = redirect.headers.get('Location')!, session = await req(landing, { redirect: 'manual' });
    const page = session.headers.get('Set-Cookie')!.split(';')[0]!, origin = new URL(landing).origin;
    return { origin, fetcher: (input, init = {}) => req(String(input instanceof Request ? input.url : input), { ...init, redirect: 'manual', headers: { ...Object.fromEntries(new Headers(init.headers)), Cookie: page, Origin: origin } }) };
  };
  return { signIn, open };
}
type TestJsonBody = {
  issuerPublicKeyHex: string;
  issuerHex: string;
  issuedAtMs: number;
  expiresAtMs: number;
  signatureHex: string;
  home?: boolean;
  members: Array<{ publicKey: string; browser: string | null }>;
  pages: Array<{ id: string }>;
  error: { code: string };
  [key: string]: unknown;
};
const jsonOf = async (response: Response) => ({ status: response.status, body: await response.json().catch(() => null) as TestJsonBody });
const post = (visit: Visit, path: string, body: unknown) => visit.fetcher(`${visit.origin}/_tendril/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(jsonOf);
const client = (visit: Visit) => connectLogService(`${visit.origin}/_tendril/log`, { fetch: visit.fetcher, signals: false });
type LogOpenOpts = Parameters<typeof LogApplicationSession.open>[0];
const openLog = (genesis: LogOpenOpts['genesis'], identity: LogOpenOpts['identity'], visit: Visit) => LogApplicationSession.open({ genesis, identity, host: client(visit), store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });

/** A page's log made on `first`, with the other browser's device joined. */
async function logOn(account: string, first: Visit, second: Visit) {
  const info = (await first.fetcher(`${first.origin}/_tendril/log/page`).then(jsonOf)).body;
  const identity = createLogIdentity(), genesis = await createLog(client(first), { creator: identity, creatorAccountId: account, trustedIssuers: [info.issuerPublicKeyHex],
    ...(info.home ? { signers: { devices: [identity.id] } } : {}), grants: [], domains: [{ domain: 'page', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }] });
  const made = await openLog(genesis, identity, first), other = await openLog(genesis, createLogIdentity(), second);
  const { body: attestation } = await post(second, 'log/attest', { deviceHex: other.publicKeyHex });
  await other.join({ accountId: account, attestation });
  await made.sync(); await other.sync();
  return { genesis, made, other };
}

describe('removing one of a person’s devices, at the host', () => {
  it('a browser keeps its id for an account over sign-ins; another account, or a browser whose sign-ins were ended, gets a new one', async () => {
    const [one, two] = [await create(), await create()].map(h => h.account!) as [string, string];
    const here = browser(), first = await here.signIn(one);
    expect(first.id).toMatch(/^[0-9a-f]{32}$/u);
    expect((await here.signIn(one)).id).toBe(first.id);
    expect((await here.signIn(two)).id).not.toBe(first.id);
    expect((await browser().signIn(one)).id).not.toBe(first.id);
    await env.ACCOUNTS.prepare('UPDATE account_browsers SET ended_at=? WHERE account_id=? AND browser_id=?').bind(Date.now(), one, first.id).run();
    expect((await here.signIn(one)).id).not.toBe(first.id);
  });

  it('names each key’s browser to its person alone, ends the browser’s sign-ins, and holds its keys until the logs removed them', { timeout: 120_000 }, async () => {
    const h = await create(), account = h.account!, home = await provisionHomeWithSteward(env, { accountId: account, name: 'Home' });
    const pageUrl = signInTo(h), laptop = browser(), phone = browser();
    const onLaptop = await laptop.signIn(account), onPhone = await phone.signIn(account);
    const lost = { home: await laptop.open(onLaptop.cookie, home.open_url), page: await laptop.open(onLaptop.cookie, pageUrl) };
    const kept = { home: await phone.open(onPhone.cookie, home.open_url), page: await phone.open(onPhone.cookie, pageUrl) };
    const onHome = await logOn(account, kept.home, lost.home), onPage = await logOn(account, kept.page, lost.page);
    try {
      const access = `${kept.home.origin}/_tendril/account/t/${h.id}/log/access`;
      const named = async () => new Map((await kept.home.fetcher(access).then(jsonOf)).body.members.map(m => [m.publicKey, m.browser]));
      expect(await named()).toEqual(new Map([[onPage.made.id, onPhone.id], [onPage.other.id, onLaptop.id]]));

      // Not one's own browser; a key that is on no list of Home's is refused as a key
      expect((await post(kept.home, 'account/devices/sign-out', { device: onHome.made.publicKeyHex })).body.error.code).toBe('this_browser');
      expect((await post(kept.home, 'account/devices/sign-out', { device: 'ab' })).status).toBe(400);
      const ended = await post(kept.home, 'account/devices/sign-out', { device: onHome.other.publicKeyHex });
      expect(ended).toMatchObject({ status: 200, body: { browser: onLaptop.id } });
      expect(ended.body.pages.map(p => p.id).sort()).toEqual([h.id, home.id].sort());

      // Signed out everywhere at once: the service, Home and the page. The phone is not
      expect((await req(pageUrl, { headers: { Cookie: onLaptop.cookie }, redirect: 'manual' })).headers.get('Location') ?? '').not.toMatch(/claim/u);
      expect((await lost.page.fetcher(`${lost.page.origin}/_tendril/log/attest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceHex: onPage.other.publicKeyHex }) })).status).not.toBe(200);
      expect((await lost.home.fetcher(`${lost.home.origin}/_tendril/account/overview`)).status).not.toBe(200);
      expect((await kept.home.fetcher(`${kept.home.origin}/_tendril/account/overview`)).status).toBe(200);

      // Its keys need no sign-in: Home's is held already, the page's from the moment Home says so
      await onHome.made.confirmDevice(onHome.other.id);
      await onHome.other.sync();
      await expect(onHome.other.removeDevice(onHome.made.id)).rejects.toThrow(/PRINCIPAL_SUSPENDED/u);
      const held = await post(kept.home, `account/t/${h.id}/log/hold-devices`, { browser: onLaptop.id, keys: [] });
      expect(held).toMatchObject({ status: 200, body: { held: [onPage.other.id] } });
      await onPage.made.confirmDevice(onPage.other.id);
      await onPage.other.sync();
      await expect(onPage.other.removeDevice(onPage.made.id)).rejects.toThrow(/PRINCIPAL_SUSPENDED/u);
      // The phone acts on, and once the log has removed the key the log answers for itself
      await onPage.made.removeDevice(onPage.other.id);
      expect(await named()).toEqual(new Map([[onPage.made.id, onPhone.id]]));
      await expect(onPage.other.removeDevice(onPage.made.id)).rejects.not.toThrow(/PRINCIPAL_SUSPENDED/u);
    } finally { for (const { made, other } of [onHome, onPage]) { await other.close(); await made.close(); } }
  });

  it('Home’s key for a moment is attested for the page’s owner alone, from their Home', { timeout: 120_000 }, async () => {
    const h = await create(), account = h.account!, home = await provisionHomeWithSteward(env, { accountId: account, name: 'Home' });
    const other = await create(), member = other.account!, theirHome = await provisionHomeWithSteward(env, { accountId: member, name: 'Theirs' });
    const mine = browser(), theirs = browser(), signedIn = await mine.signIn(account), them = await theirs.signIn(member);
    const atHome = await mine.open(signedIn.cookie, home.open_url), atPage = await mine.open(signedIn.cookie, signInTo(h)), atTheirs = await theirs.open(them.cookie, theirHome.open_url);
    const info = (await atPage.fetcher(`${atPage.origin}/_tendril/log/page`).then(jsonOf)).body;
    const genesis = await createLog(client(atPage), { creator: createLogIdentity(), creatorAccountId: account, trustedIssuers: [info.issuerPublicKeyHex],
      // The member administers the page and still is not its owner
      grants: [{ subject: `acct:${member}`, role: 'admin', target: 'page' }], domains: [{ domain: 'page', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }] });
    const visit = await openLog(genesis, createLogIdentity(), atPage), deviceHex = visit.publicKeyHex, route = `account/t/${h.id}/log/attest`;
    const attested = await post(atHome, route, { deviceHex });
    expect(attested.status).toBe(200);
    try {
      await visit.join({ accountId: account, attestation: attested.body });
      expect(visit.members().find(m => m.principalHex === visit.id)?.accountId).toBe(account);
    } finally { await visit.close(); }
    for (const path of [route, `account/t/${h.id}/log/hold-devices`, `account/t/${h.id}/log/home-seal`]) expect((await post(atTheirs, path, { deviceHex, keys: [], browser: null })).status, path).toBe(404);
    // Not from the page itself, nor with Home's cookie from elsewhere
    expect((await post(atPage, route, { deviceHex })).status).toBeGreaterThanOrEqual(400);
    const elsewhere = await atHome.fetcher(`${atHome.origin}/_tendril/${route}`, { method: 'GET' });
    expect(elsewhere.status).toBeGreaterThanOrEqual(400);
  });
});
