// Which pages a connected assistant may use without its owner opening each one (server/src/assistant-access.ts),
// driven as the people and programs involved do it: the consent form, `/mcp`, the page's owner device and Home.
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session';
import type { Env } from '../src/env';
import { assistantHandle, assistantLogAccounts } from '../src/assistant-access';
import { handlePageMcp } from '../src/mcp-participant';
import { challengeFor } from '../src/accounts/oauth-support';
import { sha256Hex } from '../src/ids';
import { logServiceHost, pageLogId } from '../src/log-service';
import { isolateBuiltins } from '../src/mcp-log-session';
import { storedFileImmutable } from '../src/shared-files';
import { route } from '../src/router';
import { publishingRights } from '../../contract/assistant-publishing.ts';
import { capturePrivateReleases, readPrivateReleases, unpublishPrivateRelease } from '../../contract/private-publication.ts';
import { preparePublication, publicationType } from '../../contract/publication.ts';
import { readOrigin, type PageTemplate } from '../../contract/page-template.ts';
import type { ShellRunnerBinding } from '../src/shell/lane.ts';
import { buildRelease } from '../src/shell/page-publish.ts';
import { pageOwnerExtensions } from '../../session/log-admission.ts';
import { accountRoleOf, registersOf } from '../../session/log-grants.ts';
import { centralAccessRoute, setCentralAccess } from '../../session/log-central-access.ts';
import { create, failLogIdWrite, inDO, type Handle } from './helpers';
import { close, enter, homeAndPage, homeOf, open, ownerOf, texts, until, write, type Device, type Person } from './helpers/alone';

const ISSUER = 'https://tendriller.dev', RESOURCE = ISSUER + '/mcp';
const CLIENTS = { chatgpt: 'https://chatgpt.com/cb', helper: 'https://helper.example/cb' } as const;
const SCOPES = 'applications:read applications:write tendrils:create tendrils:list';
let settings: Env;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
  settings = { ...env, OAUTH_SIGNING_JWK: JSON.stringify({ ...jwk, kid: 'k', alg: 'RS256' }), OAUTH_CONFIG_JSON: JSON.stringify({ resource: RESOURCE,
    clients: Object.entries(CLIENTS).map(([id, uri]) => ({ id, name: id === 'chatgpt' ? 'ChatGPT' : 'Helper Bot', redirectUris: [uri], scopes: SCOPES.split(' ') })) }) } as Env;
});
// From an address of its own each time: how often one may ask is integration-oauth.public.test.ts's to check
const call = (path: string, init?: RequestInit) => {
  const request = new Request(path.startsWith('http') ? path : ISSUER + path, init);
  request.headers.set('CF-Connecting-IP', `198.18.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`);
  return route(request, settings);
};

const restore: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const undo of restore.splice(0)) await undo(); });
/** The page's object knows the service's OAuth settings, as it does when deployed. */
async function configured(id: string) {
  const before = await inDO(id, t => ({ OAUTH_CONFIG_JSON: t.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: t.env.OAUTH_SIGNING_JWK }));
  await inDO(id, t => { t.env.OAUTH_CONFIG_JSON = settings.OAUTH_CONFIG_JSON; t.env.OAUTH_SIGNING_JWK = settings.OAUTH_SIGNING_JWK; });
  restore.push(() => inDO(id, t => { Object.assign(t.env, before); }));
}
async function signedIn(who: Person) {
  const raw = 'browser-' + crypto.randomUUID(), now = Date.now();
  await env.ACCOUNTS.prepare('INSERT INTO sessions(hash,account_id,created_at,expires_at) VALUES(?,?,?,?)').bind(await sha256Hex(raw), who.account, now, now + 3600_000).run();
  return '__Host-tendriller=' + raw;
}
const form = (path: string, cookie: string, input: Record<string, string>) => call(path, { method: 'POST',
  headers: { Cookie: cookie, Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(input) });
const intentIn = (html: string) => /name="intent" value="([^"]+)"/u.exec(html)![1]!;

interface Assistant { grant: string; token: string; cookie: string; consent: string; tool: (name: string, args?: object) => Promise<{ error: string | null; value: any }> }
/** Connect an assistant as its owner does: the consent form, then the client's token. `registers`: one that registers itself under that name first. */
async function connect(who: Person, access: 'all' | 'picked' | null, { client = 'chatgpt', scope = SCOPES, registers }: { client?: keyof typeof CLIENTS; scope?: string; registers?: string } = {}): Promise<Assistant> {
  const cookie = await signedIn(who), verifier = 'v'.repeat(50), redirect = registers === undefined ? CLIENTS[client] : 'https://own.example/cb';
  const clientId = registers === undefined ? client : (await (await call('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: registers, redirect_uris: [redirect], token_endpoint_auth_method: 'none' }) })).json() as { client_id: string }).client_id;
  const consent = await (await call('/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, resource: RESOURCE, scope,
    code_challenge_method: 'S256', code_challenge: await challengeFor(verifier), state: 'state' }), { headers: { Cookie: cookie } })).text();
  const answer = await form('/oauth/authorize', cookie, { intent: intentIn(consent), decision: 'allow', ...(access ? { access } : {}) });
  expect(answer.status, await answer.clone().text()).toBe(303);
  const issued = await (await call('/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({
    client_id: clientId, grant_type: 'authorization_code', resource: RESOURCE, redirect_uri: redirect, code: new URL(answer.headers.get('Location')!).searchParams.get('code')!, code_verifier: verifier }) })).json() as { access_token: string };
  const { sid } = JSON.parse(atob(issued.access_token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { sid: string };
  const tool: Assistant['tool'] = async (name, args = {}) => {
    const body = await (await call('/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + issued.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json() as { result?: { isError?: boolean; structuredContent: any }; error?: object };
    const failed = body.error !== undefined || body.result?.isError === true;
    return { error: failed ? JSON.stringify(body) : null, value: body.result?.structuredContent };
  };
  return { grant: sid, token: issued.access_token, cookie, consent, tool };
}
const pagesOf = async (a: Assistant) => ((await a.tool('list_tendrils')).value.applications as { pageId: string; applicationId: string; access: string; handle?: string }[]);
/** The owner's own requests about a page's assistants, as their browser there makes them. */
const asOwner = (pageId: string, account: string, sub: string, method: string, body?: object) => inDO(pageId, async t => {
  const answer = await handlePageMcp(t, new Request('https://tendril.internal/' + sub, { method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}) }),
    sub, { kind: 'page', role: 'owner', accountId: account } as Parameters<typeof handlePageMcp>[3]);
  return { status: answer.status, value: await answer.json() as { grants?: { id: string; access: string | null; taken_off: boolean; unsure: boolean }[] } };
});
const takeOff = async (pageId: string, account: string, grant: string) => expect((await asOwner(pageId, account, `mcp/${grant}`, 'DELETE')).status).toBe(200);
const pick = async (pageId: string, account: string, grant: string) => expect((await asOwner(pageId, account, 'mcp/connect', 'POST',
  { grantId: grant, handle: `picked-${grant.slice(3, 9).toLowerCase().replace(/[^a-z0-9]/gu, 'x')}`, publicKey: 'a'.repeat(3904), wrappedKeysBase64: 'AAAA' })).status).toBe(201);
const seenOn = async (pageId: string, account: string, grant: string) => (await asOwner(pageId, account, 'mcp/grants', 'GET')).value.grants!.find(g => g.id === grant)!;
const connectedOn = (pageId: string) => inDO(pageId, t => t.db.all<{ grant_id: string }>('SELECT grant_id FROM mcp_connections').map(row => row.grant_id).sort());
async function madeBy(a: Assistant, name: string) {
  const made = (await a.tool('create_page', { name })).value as { id: string; application: { id: string } };
  await configured(made.id);
  return { id: made.id, use: (who: Assistant) => who.tool('agents_list', { applicationId: made.application.id }) };
}
const appId = (h: Handle) => inDO(h.id, t => t.db.get<{ id: string }>('application', { id: '' }).id);

/** The notes page's commands and queries, stated as its owner's device does. */
async function stateNotes(device: Device, h: Handle) {
  const definition = defineApplication({ id: await appId(h), version: '1',
    commands: { addNote: defineCommand({ description: 'Add a note', topic: 'notes', command: 'add', input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } }) },
    queries: { notes: defineQuery({ description: 'List notes', input: { type: 'null' }, topic: 'notes', query: 'notes' }) } });
  const { id, version, commands, queries } = JSON.parse(JSON.stringify(definition)) as Record<string, unknown>;
  const answer = await device.fetch(new URL('_tendril/log/definition', device.at.base).href, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ definition: { id, version, commands, queries } }) });
  expect(answer.ok, await answer.clone().text()).toBe(true);
}

/** A template, as the runner has them (scripts/shell-programs.ts). */
const LIST: PageTemplate = { name: 'list', version: '1.2.0', digest: 'd'.repeat(64), title: 'List', description: 'A list.', choose: ['a list'],
  params: { title: { type: 'string', default: 'List' }, rows: { type: 'number', default: 3 } },
  files: { 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'list' }), 'index.html': '<!doctype html><head></head><body>list</body>', 'page.mjs': 'export {};' } };
/** Builds the page's source: the shell runner, a Worker of its own (scripts/test/shell-runner.test.ts), packing the files as they are. */
async function buildsIn(id: string) {
  const build: ShellRunnerBinding['build'] = async (files, release) => {
    if (new TextDecoder().decode(files.get('index.html')).includes('broken')) return { ok: false, problems: [{ path: 'index.html', line: 1, code: 'syntax_error', message: 'Unexpected end' }], built: null };
    const said = release?.configuration ? [['configuration.json', new TextEncoder().encode(JSON.stringify(release.configuration))] as const] : [];
    const entries = [...files, ...said].filter(([path]) => path !== 'tendril.json').map(([path, bytes]) => ({ path, bytes, type: publicationType(path) }));
    const { files: listed, assets, treeRoot } = await preparePublication(entries);
    return { ok: true, problems: [], built: { ok: true, protocol: 'test', topic: '', pageDir: '/page', preview: true, buildMs: 1, entry: 'index.html', html: 'index.html', treeRoot, files: listed, assets, entries } };
  };
  await inDO(id, t => { t.env.SHELL_RUNNER = { open: async () => { throw new Error('nothing to run'); }, build, templates: async () => [LIST] }; });
  restore.push(() => inDO(id, t => { delete t.env.SHELL_RUNNER; }));
}
/** Commits a page that says `html` as the assistant does, on top of what it committed before. */
const committer = (a: Assistant, applicationId: string) => {
  const last = new Map<string, string>();
  return async (html: string, branch = 'main', more: Record<string, string> = {}): Promise<string> => {
    const before = last.get(branch), done = await a.tool('source_commit', { applicationId, ref: `refs/heads/${branch}`, message: html, operationId: crypto.randomUUID(), ...(before ? { expectedOldSha: before } : {}),
      patch: { 'index.html': `<!doctype html><head></head><body>${html}</body>`, 'page.mjs': 'export {};', ...more } });
    expect(done.error).toBeNull();
    last.set(branch, done.value.commitSha as string);
    return done.value.commitSha as string;
  };
};

describe('a page an assistant made', () => {
  it('is open to every assistant of its owner, those connected later too, and to nobody else’s', { timeout: 60_000 }, async () => {
    const h = await create(), owner = ownerOf(h);
    const maker = await connect(owner, 'picked');
    const made = (await maker.tool('create_page', { name: 'Shopping' })).value as { id: string; application: { id: string } };
    await configured(made.id);
    const later = await connect(owner, 'picked', { client: 'helper' });
    for (const assistant of [maker, later]) {
      expect(await pagesOf(assistant)).toEqual([expect.objectContaining({ pageId: made.id, applicationId: made.application.id, access: 'made_by_assistant' })]);
      expect((await assistant.tool('agents_list', { applicationId: made.application.id })).error).toBeNull();
    }
    expect((await pagesOf(later))[0]).toMatchObject({ handle: 'helper-bot' });

    const stranger = await connect(ownerOf(await create()), 'all');
    expect((await stranger.tool('agents_list', { applicationId: made.application.id })).error).toContain('application_not_connected');

    // Its next owner chooses for themselves
    const next = await connect(ownerOf(await create()), 'picked'), nextOwner = await env.ACCOUNTS.prepare('SELECT account_id FROM integration_oauth_grants WHERE id=?').bind(next.grant).first<string>('account_id');
    await env.ACCOUNTS.prepare('UPDATE tendrils SET owner_account=? WHERE id=?').bind(nextOwner, made.id).run();
    expect(await pagesOf(next)).toEqual([]);
    expect(await pagesOf(maker)).toEqual([]);
  });

  it('is begun, published and handed over by it, with nobody opening the page first', { timeout: 120_000 }, async () => {
    const h = await create(), owner = ownerOf(h), home = await homeOf(h, owner);
    const maker = await connect(owner, 'picked'), other = await connect(owner, 'picked', { client: 'helper' });
    const made = (await maker.tool('create_page', { name: 'Shopping' })).value as { id: string; application: { id: string } }, applicationId = made.application.id;
    await configured(made.id);
    await buildsIn(made.id);
    // Nothing is there to read, and it is told how the page begins
    expect((await maker.tool('source_log', { applicationId })).error).toContain('tendril source commit');
    const commit = committer(maker, applicationId), manifest = { 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'shopping' }) };
    expect((await maker.tool('source_commit', { applicationId, ref: 'refs/heads/main', message: 'x', patch: { 'index.html': 'x' }, operationId: 'o' })).error).toContain('manifest_missing');
    expect(await inDO(made.id, t => pageLogId(t))).toBeNull();
    await commit('milk', 'main', manifest);
    const published = await maker.tool('page_publish', { applicationId });
    expect(published.error).toBeNull();
    expect(published.value).toMatchObject({ ok: true });

    // The page is its owner's: their device opens it with nobody else there, and reads what was published
    const { page_url } = await inDO(made.id, t => ({ page_url: t.mainPageUrl() }));
    const page = await open(await enter({ ...h, id: made.id, page_url }, owner), { builtins: isolateBuiltins() });
    expect((await page.background).failures).toEqual([]);
    expect(await capturePrivateReleases(page.app).then(({ releases }) => releases.flatMap(r => r.files).map(f => new TextDecoder().decode(f.bytes)).join())).toContain('milk');
    const regs = () => registersOf(page.app)!, assistant = `mcp:${maker.grant}`;
    expect([accountRoleOf(regs(), owner.account), accountRoleOf(regs(), assistant), page.app.can('admit', page.app.members().find(m => m.accountId === assistant)!.principalHex)]).toEqual(['owner', 'writer', false]);
    expect(publishingRights(regs(), `acct:${assistant}`).lacking).toEqual([]);
    // Another assistant of the account was let in as the page began
    expect((await other.tool('source_log', { applicationId })).value.commits).toHaveLength(1);
    // Its app's own topics got their programs from the owner's device as it opened, and hold what people write
    await write(page, 'eggs');
    expect(texts(page)).toEqual(['eggs']);
    await stateNotes(page, { ...h, id: made.id });
    expect(JSON.stringify((await maker.tool('query_application', { applicationId, query: 'notes', input: null })).value)).toContain('eggs');
    // And its maker goes on
    await commit('bread');
    expect((await maker.tool('page_publish', { applicationId })).value).toMatchObject({ ok: true });
    await close(page); await close(home);
  });

  it('is begun again where the request that began it failed with its log already there, and its maker is left a writer', { timeout: 60_000 }, async () => {
    const h = await create(), maker = await connect(ownerOf(h), 'picked');
    const made = (await maker.tool('create_page', { name: 'Shopping' })).value as { id: string; application: { id: string } }, applicationId = made.application.id;
    await configured(made.id);
    restore.push(await failLogIdWrite(made.id));
    const commit = () => maker.tool('source_commit', { applicationId, ref: 'refs/heads/main', message: 'First', operationId: crypto.randomUUID(),
      patch: { 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'shopping' }), 'index.html': 'milk' } });
    const role = () => inDO(made.id, async t => accountRoleOf(await logServiceHost(t).service.authorityRegisters(pageLogId(t)!), `mcp:${maker.grant}`));
    expect((await commit()).error).toContain('log_refused');
    // The log is there all the same, and the connection is still its administrator
    expect(await role()).toBe('admin');
    expect((await commit()).error).toBeNull();
    expect(await role()).toBe('writer');
    expect((await maker.tool('source_log', { applicationId })).value.commits).toHaveLength(1);
  });

  it('starts from a template, with its settings, and only while it has no source', { timeout: 60_000 }, async () => {
    const h = await create(), owner = ownerOf(h), a = await connect(owner, 'picked');
    const made = (await a.tool('create_page', { name: 'Shopping' })).value as { id: string; application: { id: string } }, applicationId = made.application.id;
    await configured(made.id);
    await buildsIn(made.id);
    const start = (more: object) => a.tool('page_start', { applicationId, template: 'list', ...more });
    expect((await start({ template: 'gone' })).error).toContain('template_unknown');
    expect((await start({ params: { rows: 'many' } })).error).toContain('template_param_invalid');
    expect(await inDO(made.id, t => pageLogId(t))).toBeNull();
    const started = await start({ params: { rows: 5 } });
    expect(started.error).toBeNull();
    expect(started.value).toMatchObject({ template: 'list', files: expect.arrayContaining(['index.html', 'origin.json']), commitSha: expect.any(String) });
    const origin = readOrigin((await a.tool('source_read', { applicationId, path: 'origin.json' })).value.content);
    expect(origin).toEqual({ template: { name: 'list', version: '1.2.0' }, params: { title: 'Shopping', rows: 5 } });
    expect((await a.tool('page_publish', { applicationId })).value).toMatchObject({ ok: true });
    expect((await start({})).error).toContain('page_has_source');
  });

  it('is begun by its owner’s device where the account makes pages paranoid, as is one that no assistant made', async () => {
    const h = await create(), owner = ownerOf(h), a = await connect(owner, 'picked');
    const made = (await a.tool('create_page', { name: 'Diary' })).value as { id: string; application: { id: string } }, manifest = { 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'diary' }) };
    await configured(made.id);
    const begin = async () => (await a.tool('source_commit', { applicationId: made.application.id, ref: 'refs/heads/main', message: 'First', patch: manifest, operationId: crypto.randomUUID() })).error;
    const set = (sql: string) => env.ACCOUNTS.prepare(sql).bind(owner.account).run();
    await set('UPDATE accounts SET default_paranoid=1 WHERE id=?');
    expect(await begin()).toContain('paranoid_hosted_mcp');
    expect(await inDO(made.id, t => pageLogId(t))).toBeNull();
    // A page nobody made for an assistant is its owner's to begin
    await set('UPDATE accounts SET default_paranoid=0 WHERE id=?');
    await env.ACCOUNTS.prepare('UPDATE tendrils SET made_by_assistant=0 WHERE id=?').bind(made.id).run();
    const picks = await connect(owner, 'all');
    expect((await picks.tool('source_commit', { applicationId: made.application.id, ref: 'refs/heads/main', message: 'First', patch: manifest, operationId: 'x' })).error).toContain('application_uninitialized');
  });

  it('stays closed while it is archived or a team’s, and counts toward the pages of the plan', async () => {
    const a = await connect(ownerOf(await create()), 'picked');
    const made = (await a.tool('create_page', { name: 'Plans' })).value as { id: string; application: { id: string } };
    await configured(made.id);
    const set = (sql: string) => env.ACCOUNTS.prepare(sql).bind(made.id).run(), call = () => a.tool('agents_list', { applicationId: made.application.id });
    await set("UPDATE tendrils SET state='archived' WHERE id=?");
    expect(await pagesOf(a)).toEqual([]);
    expect((await call()).error).toContain('application_not_connected');
    await set("UPDATE tendrils SET state='active' WHERE id=?");
    const account = (await env.ACCOUNTS.prepare('SELECT owner_account FROM tendrils WHERE id=?').bind(made.id).first<string>('owner_account'))!;
    const team = crypto.randomUUID();
    await env.ACCOUNTS.prepare("INSERT INTO teams(id,slug,name,created_by_account,created_at,updated_at) VALUES(?1,'t-'||?1,'Team',?2,1,1)").bind(team, account).run();
    await env.ACCOUNTS.prepare('UPDATE tendrils SET owner_team_id=? WHERE id=?').bind(team, made.id).run();
    expect(await pagesOf(a)).toEqual([]);
    await set('UPDATE tendrils SET owner_team_id=NULL WHERE id=?');
    await env.ACCOUNTS.batch(Array.from({ length: 20 }, (_, i) => [
      env.ACCOUNTS.prepare("INSERT INTO tendrils(id,created_at,state) VALUES(?,1,'active')").bind(`page${i}`),
      env.ACCOUNTS.prepare(`INSERT INTO mcp_connections(page_id,grant_id,account_id,application_id,handle,public_key,label,created_at)
        VALUES(?,?,?,?,?,?,?,1)`).bind(`page${i}`, a.grant, account, 'a'.repeat(64), 'x', 'b'.repeat(64), 'x')]).flat());
    expect((await call()).error).toContain('quota');
    await env.ACCOUNTS.prepare("DELETE FROM tendrils WHERE id LIKE 'page%'").run();
    expect((await call()).error).toBeNull();
  });

  it('two first calls at once make one connection', async () => {
    const h = await create(), a = await connect(ownerOf(h), 'picked');
    const made = (await a.tool('create_page', { name: 'Race' })).value as { id: string; application: { id: string } };
    await configured(made.id);
    const answers = await Promise.all([1, 2, 3].map(() => a.tool('agents_list', { applicationId: made.application.id })));
    expect(answers.map(x => x.error)).toEqual([null, null, null]);
    expect(await inDO(made.id, t => t.db.all('SELECT grant_id FROM mcp_connections'))).toHaveLength(1);
  });
});

describe('the choice at sign-in', () => {
  it('gives the right to publish only to who read that they give it', async () => {
    const cookie = await signedIn(ownerOf(await create())), verifier = 'x'.repeat(50);
    const allowed = async (before: () => Promise<unknown>) => {
      const consent = await (await call('/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: 'chatgpt', redirect_uri: CLIENTS.chatgpt, resource: RESOURCE, scope: SCOPES,
        code_challenge_method: 'S256', code_challenge: await challengeFor(verifier), state: 'state' }), { headers: { Cookie: cookie } })).text();
      await before();
      expect((await form('/oauth/authorize', cookie, { intent: intentIn(consent), decision: 'allow', access: 'picked' })).status).toBe(303);
      return env.ACCOUNTS.prepare('SELECT may_publish FROM integration_oauth_grants ORDER BY rowid DESC LIMIT 1').first<number>('may_publish');
    };
    expect(await allowed(async () => {})).toBe(1);
    // A form from before it said so, answered after
    expect(await allowed(() => env.ACCOUNTS.prepare("UPDATE integration_oauth_intents SET payload=json_remove(payload,'$.publishes')").run())).toBe(0);
  });

  it('asks in plain words, chooses nothing beforehand, and without an answer gives only the pages they pick', async () => {
    const h = await create(), owner = ownerOf(h), a = await connect(owner, null);
    for (const text of ['Only pages I pick', 'All my pages', 'can read, change and publish every page of yours', 'publish them to everyone who visits', 'it can do whatever you can there', 'Paranoid mode']) expect(a.consent).toContain(text);
    expect(a.consent).not.toContain(' checked');
    expect(await pagesOf(a)).toEqual([]);
    // Connecting it again offers what they chose before
    await connect(owner, 'all');
    expect((await connect(owner, 'all')).consent).toMatch(/value="all" required checked/u);
    // A client that reads no page has nothing to choose
    expect((await connect(owner, null, { scope: 'tendrils:list' })).consent).not.toContain('All my pages');
    // Nor does it get all pages by asking for them all the same
    const verifier = 'w'.repeat(50), form2 = await (await call('/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: 'chatgpt', redirect_uri: CLIENTS.chatgpt, resource: RESOURCE,
      scope: 'applications:write tendrils:list', code_challenge_method: 'S256', code_challenge: await challengeFor(verifier), state: 'state' }), { headers: { Cookie: a.cookie } })).text();
    expect((await form('/oauth/authorize', a.cookie, { intent: intentIn(form2), decision: 'allow', access: 'all' })).status).toBe(400);
    const refused = await form('/oauth/authorize', a.cookie, { intent: 'x', decision: 'allow', access: 'everything' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
  });

  it('"All my pages" leaves out Home, a team’s page, a paranoid page and every page of an account that holds its own keys', { timeout: 60_000 }, async () => {
    const h = await create(), owner = ownerOf(h), a = await connect(owner, 'all');
    const only = async () => (await pagesOf(a)).map(p => p.pageId);
    expect(await only()).toEqual([h.id]);
    const set = (sql: string, ...values: unknown[]) => env.ACCOUNTS.prepare(sql).bind(...values).run();
    await set('UPDATE tendrils SET paranoid=1 WHERE id=?', h.id);
    expect(await only()).toEqual([]);
    await set('UPDATE tendrils SET paranoid=0 WHERE id=?', h.id);
    await set("UPDATE accounts SET host_keys='none' WHERE id=?", owner.account);
    expect(await only()).toEqual([]);
    expect((await connect(owner, null)).consent).toMatch(/value="all" required disabled/u);
    await set("UPDATE accounts SET host_keys='kept' WHERE id=?", owner.account);
    expect(await only()).toEqual([h.id]);
    await set("INSERT INTO home_tendrils(scope_kind,scope_id,tendril_id,set_by_account,updated_at) VALUES('account',?,?,?,1)", owner.account, h.id, owner.account);
    expect(await only()).toEqual([]);
    await set("UPDATE integration_oauth_grants SET revoked_at=1 WHERE id=?", a.grant);
    expect((await a.tool('list_tendrils')).error).not.toBeNull();
  });
});

describe('a public page', () => {
  it('is published from its source for everyone, keeps what its releases say of it, and has a preview beside it', { timeout: 120_000 }, async () => {
    const h = await create(), owner = ownerOf(h), applicationId = await appId(h);
    await configured(h.id);
    await buildsIn(h.id);
    const as = { privateLog: false, builtins: isolateBuiltins() };
    let page = await open(await enter(h, owner), as);
    await page.background;
    await stateNotes(page, h);
    await (pageOwnerExtensions(page.app).methods as unknown as Record<string, () => Promise<unknown>>)['source.init']!();
    await page.app.sync();
    const a = await connect(owner, 'all'), commit = committer(a, applicationId), publish = (more: object = {}) => a.tool('page_publish', { applicationId, ...more });
    const openAgain = async () => { const { store } = page; await close(page); page = await open(await enter(h, owner), { ...as, store }); await page.background; };
    // Opened once, it lets the assistant in; opened again, it confirms the device that came with its first call
    await openAgain();
    await commit('one', 'main', { 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'shop', configuration: { color: 'green', helper: '$signer.publicKey' } }) });
    expect((await publish()).error).toContain('publish_not_ready');
    await openAgain();

    // Whoever may open the page reads every file of it, so none may hold the owner's link
    const key = await inDO(h.id, t => new URL(t.mainPageUrl()).pathname.split('/')[2]!);
    await commit('leaks', 'main', { 'page.mjs': `export const mine = "/s/${key}/";` });
    expect((await publish()).error).toContain('public_owner_link');
    await commit('one');

    const first = await publish();
    expect(first.error).toBeNull();
    // People may write from now on, so the first release says how to hear them, from before it was there
    expect(first.value.listening).toMatchObject({ state: 'open', after: expect.any(String) });
    await write(page, 'hello, shop');
    const heard = await a.tool('wait_for_messages', { applicationId, after: (first.value.listening as { after: string }).after, timeoutSeconds: 5 });
    expect(heard.value).toMatchObject({ status: 'activity', pageId: h.id });
    const url = await inDO(h.id, t => t.barePageUrl());
    expect(first.value).toMatchObject({ ok: true, url });
    await page.app.sync();
    const files = (branch = 'main') => page.app.releases()[branch]!.files;
    expect(Object.keys(files()).sort()).toEqual(['configuration.json', 'index.html', 'page.mjs', 'tendriller-build.json']);
    const said = () => { const { hash } = files()['configuration.json']!; return inDO(h.id, async t => (await storedFileImmutable(t.env, t.tid, hash, { sha256: hash, context: t.ctx }))!.json()); };
    expect(await said()).toMatchObject({ color: 'green', helper: await inDO(h.id, t => t.db.one<{ key: string }>('SELECT public_key AS key FROM mcp_connections WHERE grant_id=?', a.grant)!.key), applicationId, page_url: url, pageId: h.id });

    // The next release keeps what this one says, and visitors never get a branch that is not main
    await commit('two');
    const second = await publish();
    expect(second.value).toMatchObject({ ok: true });
    expect(second.value).not.toHaveProperty('listening');
    await page.app.sync();
    expect(await said()).toMatchObject({ color: 'green' });
    const main = page.app.releases().main!.treeRoot;
    await commit('draft', 'preview');
    expect((await publish({ branch: 'preview' })).value).toMatchObject({ ok: true, url: `${url}~preview/` });
    await page.app.sync();
    expect([page.app.releases().main!.treeRoot, Object.keys(page.app.releases()).sort()]).toEqual([main, ['main', 'preview']]);
    expect((await publish({ ref: 'preview' })).error).toContain('publish_ref_invalid');
    expect((await publish({ branch: 'other', ref: 'preview' })).error).toContain('publish_not_permitted');

    const back = await a.tool('page_rollback', { applicationId, revision: 1 });
    expect(back.error).toBeNull();
    await page.app.sync();
    expect(page.app.releases().main!.treeRoot).toBe(first.value.treeRoot);
    expect((await a.tool('page_rollback', { applicationId, revision: 99 })).error).toContain('release_unknown');
    // No release names the page's own link, which lets its holder in as the owner's
    await commit('leak', 'main', { 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'shop', configuration: { back: h.page_url } }) });
    expect((await publish()).error).toContain('public_owner_link');
    // A page that is built by a script of its own needs a computer
    await commit('three', 'main', { 'build.mjs': '' });
    expect((await publish()).error).toContain('needs_own_device');
    // Where visitors get another branch than main, another commit than its source branch's is as little published there
    await page.app.setRoute('default', 'stable');
    await page.app.sync();
    await openAgain();
    await commit('steady', 'stable');
    expect((await publish({ branch: 'stable', ref: 'preview' })).error).toContain('publish_ref_invalid');
    expect((await publish({ branch: 'stable' })).value).toMatchObject({ ok: true });
    await close(page);
  });
});

it('publishes the files a page names as encrypted only where the release is encrypted', async () => {
  const text = (value: string) => new TextEncoder().encode(value);
  // As the compiler does: it writes what the page is built of and what `copy` names
  const runner: ShellRunnerBinding = { open: async () => { throw new Error('nothing to run'); }, templates: async () => [], build: async () => {
    const entries = ['index.html', 'page.mjs', 'open.txt'].map(path => ({ path, bytes: text(path), type: publicationType(path) }));
    const { files, assets, treeRoot } = await preparePublication(entries);
    return { ok: true, problems: [], built: { ok: true, protocol: 'test', topic: '', pageDir: '/page', preview: true, buildMs: 1, entry: 'index.html', html: 'index.html', treeRoot, files, assets, entries } };
  } };
  const source = { commitSha: 'c', files: new Map([['tendril.json', text(JSON.stringify({ copy: ['open.txt'], publication: { encryptedAssets: ['secret.md'] } }))], ['secret.md', text('for members')]]) };
  const published = async (privateApp: boolean) => {
    const { release } = await buildRelease(runner, source, { name: 'p', publisher: 'k', linkKey: 'a'.repeat(32), identity: { applicationId: 'a', page_url: 'https://p.example', serviceOrigin: 'https://s.example', pageId: 'p' } },
      { privateApp, hasShell: false, first: true, params: {}, configuration: null }, {});
    return release!.built.files!.map(({ path }) => path).sort();
  };
  expect(await published(false)).toEqual(['index.html', 'open.txt', 'page.mjs']);
  expect(await published(true)).toEqual(['index.html', 'open.txt', 'page.mjs', 'secret.md']);
});

describe('a private page that follows its owner’s Home', () => {
  it('Home lets an assistant in with nobody opening the page; it reads and writes there, and taking the choice back ends it', { timeout: 120_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    await configured(p.id);
    await stateNotes(page, p);
    await write(page, 'milk');
    await close(page);
    const a = await connect(owner, 'all'), applicationId = await appId(p);

    // The page itself has not let it in: it is told what to do, and gets no empty answer
    expect((await a.tool('query_application', { applicationId, query: 'notes', input: null })).error).toContain('page_not_open_yet');

    expect(await home.home['homeAssistants.letIn']!()).toEqual({ letIn: 1, unlinked: [], failed: [] });
    const read = await a.tool('query_application', { applicationId, query: 'notes', input: null });
    expect(read.error).toBeNull();
    expect(JSON.stringify(read.value)).toContain('milk');
    const wrote = await a.tool('call_application_command', { applicationId, command: 'addNote', input: { text: 'bread' }, operationId: 'op-1' });
    expect(wrote.error).toBeNull();
    expect(wrote.value.materialized).toMatchObject({ outcome: 'accepted' });
    // Its device came with that call: Home looks once more, to confirm it, and then has nothing left to do until somebody is connected or given more
    const unseen = () => env.ACCOUNTS.prepare('SELECT COALESCE(let_in_at,0)<=access_at AS unseen FROM integration_oauth_grants WHERE id=?').bind(a.grant).first<number>('unseen');
    expect(await unseen()).toBe(1);
    expect(await home.home['homeAssistants.letIn']!()).toEqual({ letIn: 0, unlinked: [], failed: [] });
    expect(await unseen()).toBe(0);

    const html = await (await call('/oauth/connections', { headers: { Cookie: a.cookie } })).text();
    expect((await form('/oauth/connections', a.cookie, { intent: intentIn(html), grant_id: a.grant, access: 'picked' })).status).toBe(303);
    expect((await a.tool('query_application', { applicationId, query: 'notes', input: null })).error).toContain('application_not_connected');
    expect(await inDO(p.id, t => t.db.all('SELECT grant_id FROM mcp_connections'))).toEqual([]);
    // The owner's device takes it off the page's log as it opens, and replaces the page's keys
    expect(await unseen()).toBe(1);
    const back = await open(await enter(p, owner), { store: page.store });
    await back.background;
    await until(back, 'the assistant is gone', () => !back.app.members().some(m => m.accountId === `mcp:${a.grant}`));
    expect(texts(back)).toEqual(['from the first device', 'milk', 'bread']);
    await close(back); await close(home);
  });

  it('one that may change a page may publish it, and one connected before that was so once its owner allows it', { timeout: 120_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    await configured(p.id);
    const a = await connect(owner, 'all'), reads = await connect(owner, 'all', { client: 'helper', scope: 'applications:read tendrils:list' }), account = `mcp:${a.grant}`;
    const rights = (device: Device) => publishingRights(registersOf(device.app)!, `acct:${account}`).held.map(({ role, target }) => `${role} ${target}`).sort();
    const all = ['admin branch:main', 'admin branch:preview', 'publisher page'];
    await home.home['homeAssistants.letIn']!();
    await page.app.sync();
    expect(rights(page)).toEqual(all);
    // On the page itself it stays a writer, and nobody else got anything
    expect(accountRoleOf(registersOf(page.app), account)).toBe('writer');
    expect([...registersOf(page.app)!.grants.values()].filter(g => g.target.startsWith('branch:') || g.role === 'publisher').every(g => g.subject === `acct:${account}`)).toBe(true);

    // Its first call brings its device, which only the host's word says is its own: Home confirms it
    await stateNotes(page, p);
    expect((await a.tool('query_application', { applicationId: await appId(p), query: 'notes', input: null })).error).toBeNull();
    await page.app.sync();
    const device = page.app.members().find(m => m.accountId === account)!.principalHex, confirmed = (at: Device) => registersOf(at.app)!.settledJoins.get(device) !== false;
    const binds = (at: Device, target: string) => at.app.session.authority!.can(device, 'bind', target, Number.MAX_SAFE_INTEGER);
    expect(binds(page, 'branch:main')).toBe(false);
    expect(await home.home['homeAssistants.letIn']!()).toEqual({ letIn: 0, unlinked: [], failed: [] });
    await page.app.sync();
    expect(confirmed(page)).toBe(true);
    expect([binds(page, 'branch:main'), binds(page, 'page'), page.app.can('tendriller.publish', device), page.app.can('administrator', device)]).toEqual([true, false, true, false]);

    // Connected before publishing was part of changing a page: not until its owner says so
    await env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET may_publish=0 WHERE id=?').bind(a.grant).run();
    await close(page);
    const again = await open(await enter(p, owner), { store: page.store });
    await again.background;
    expect(rights(again)).toEqual([]);
    expect(accountRoleOf(registersOf(again.app), account)).toBe('writer');
    const grants = async () => (await (await again.fetch(new URL('_tendril/mcp/grants', again.at.base).href)).json() as { grants: { id: string; publishes: string }[] }).grants;
    expect(await grants()).toEqual(expect.arrayContaining([expect.objectContaining({ id: a.grant, publishes: 'ask' }), expect.objectContaining({ id: reads.grant, publishes: 'no' })]));
    const connections = async () => (await call('/oauth/connections', { headers: { Cookie: a.cookie } })).text();
    const html = await connections();
    expect(html.match(/name="publish"/gu)).toHaveLength(1);
    expect((await form('/oauth/connections', a.cookie, { intent: intentIn(html), grant_id: reads.grant, publish: 'allow' })).status).toBeGreaterThanOrEqual(400);
    expect((await form('/oauth/connections', a.cookie, { intent: intentIn(await connections()), grant_id: a.grant, publish: 'allow' })).status).toBe(303);
    expect(await connections()).not.toContain('name="publish"');
    // Home gives it the right with nobody opening the page
    await home.home['homeAssistants.letIn']!();
    await again.app.sync();
    expect(rights(again)).toEqual(all);
    expect(await grants()).toEqual(expect.arrayContaining([expect.objectContaining({ id: a.grant, publishes: 'yes' })]));
    // Several people confirm who owns the page from now on: no assistant publishes there
    expect((await again.app.session.submitAuthority([{ relation: 'quorum', quorum: { gated: ['govern'], need: 1, approvers: 'holders:govern' } }])).ok).toBe(true);
    expect(await grants()).toEqual(expect.arrayContaining([expect.objectContaining({ id: a.grant, publishes: 'no' })]));
    await close(again); await close(home);
  });

  it('publishes a page from its source, says what is wrong with it, and takes a release back', { timeout: 120_000 }, async () => {
    const { p, owner, home, page: made } = await homeAndPage(), applicationId = await appId(p);
    // With SQLite, which the page's source is kept in
    await close(made);
    const page = await open(await enter(p, owner), { store: made.store, builtins: isolateBuiltins() });
    await page.background;
    await configured(p.id);
    await buildsIn(p.id);
    await stateNotes(page, p);
    await (pageOwnerExtensions(page.app).methods as unknown as Record<string, () => Promise<unknown>>)['source.init']!();
    const a = await connect(owner, 'all'), reads = await connect(owner, 'all', { client: 'helper', scope: 'applications:read tendrils:list' });
    await home.home['homeAssistants.letIn']!();
    const commit = committer(a, applicationId);
    const one = await commit('one');
    // Its first call brought its device, which nobody confirmed yet
    expect((await a.tool('page_publish', { applicationId })).error).toContain('publish_not_ready');
    await home.home['homeAssistants.letIn']!();

    const first = await a.tool('page_publish', { applicationId, passive: true });
    expect(first.error).toBeNull();
    expect(first.value).toMatchObject({ ok: true, branch: 'main', commitSha: one, url: expect.stringContaining(p.id), listening: { state: 'opted-out' } });
    await page.app.sync();
    const now = () => readPrivateReleases(page.app).default!.branches.main!.current;
    expect(now().treeRoot).toBe(first.value.treeRoot);
    expect((await capturePrivateReleases(page.app)).releases.flatMap(r => r.files).map(f => new TextDecoder().decode(f.bytes)).join()).toContain('one');
    // What everyone may read is the page's shell alone
    expect(Object.keys(page.app.releases().main!.files)).toContain('shell.mjs');
    const shell = page.app.releases().main!.treeRoot;

    await commit('broken');
    expect((await a.tool('page_publish', { applicationId })).value).toMatchObject({ ok: false, problems: [{ path: 'index.html', line: 1, message: 'Unexpected end' }] });
    await commit('two');
    expect((await a.tool('page_publish', { applicationId })).value).toMatchObject({ ok: true });
    await page.app.sync();
    expect(now().treeRoot).not.toBe(first.value.treeRoot);
    expect(page.app.releases().main!.treeRoot).toBe(shell);
    const listed = await a.tool('page_releases', { applicationId });
    expect(listed.value).toMatchObject({ serving: 2, releases: [{ revision: 2 }, { revision: 1, treeRoot: first.value.treeRoot }] });

    const back = await a.tool('page_rollback', { applicationId });
    expect(back.error).toBeNull();
    expect(back.value).toMatchObject({ from: 1, treeRoot: first.value.treeRoot });
    await page.app.sync();
    expect([now().treeRoot, readPrivateReleases(page.app).default!.branches.main!.revision]).toEqual([first.value.treeRoot, 3]);

    // One that only reads never does, nor one whose owner has yet to allow it
    expect((await reads.tool('page_publish', { applicationId })).error).not.toBeNull();
    await env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET may_publish=0 WHERE id=?').bind(a.grant).run();
    for (const name of ['page_publish', 'page_rollback']) expect((await a.tool(name, { applicationId })).error).toContain('publish_not_allowed');
    await close(page); await close(home);
  });

  it('publishes over nobody’s own branch, takes back the release a number names now, and asks again before it publishes', { timeout: 120_000 }, async () => {
    const { p, owner, home, page: made } = await homeAndPage(), applicationId = await appId(p);
    await close(made);
    const page = await open(await enter(p, owner), { store: made.store, builtins: isolateBuiltins() });
    await page.background;
    await configured(p.id);
    await buildsIn(p.id);
    await stateNotes(page, p);
    await (pageOwnerExtensions(page.app).methods as unknown as Record<string, () => Promise<unknown>>)['source.init']!();
    const a = await connect(owner, 'all');
    await home.home['homeAssistants.letIn']!();
    const commit = committer(a, applicationId), publish = (more: object = {}) => a.tool('page_publish', { applicationId, ...more });
    await commit('one');
    await home.home['homeAssistants.letIn']!();
    const one = await publish({ passive: true });
    expect(one.error).toBeNull();
    await page.app.sync();

    // Somebody's own branch is theirs
    await commit('mine', 'alice');
    await page.app.setBranchPolicy('alice', { kind: 'personal', owner: { accountId: owner.account }, read: { mode: 'restricted', accounts: [owner.account], hidden: true } });
    await page.app.sync();
    expect((await publish({ branch: 'alice' })).error).toContain('publish_not_permitted');

    // Withdrawn and published again, the numbers go on: each release has its own
    expect(await unpublishPrivateRelease(page.app, { branch: 'main' })).toMatchObject({ unpublished: true });
    await commit('two');
    const two = await publish({ passive: true });
    expect(two.error).toBeNull();
    await commit('three');
    expect((await publish()).value).toMatchObject({ ok: true });
    const numbered = async () => {
      const { serving, releases } = (await a.tool('page_releases', { applicationId })).value as { serving: number | null; releases: { revision: number }[] };
      return [serving, releases.map(release => release.revision)];
    };
    expect(await numbered()).toEqual([3, [3, 2, 1]]);
    expect((await a.tool('page_rollback', { applicationId, revision: 2 })).value).toMatchObject({ from: 2, treeRoot: two.value.treeRoot });
    expect(await numbered()).toEqual([4, [4, 3, 2, 1]]);

    // Taken back while the page was building
    await commit('four');
    await inDO(p.id, t => {
      const runner = t.env.SHELL_RUNNER!;
      t.env.SHELL_RUNNER = { ...runner, build: async (files, release) => {
        await env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET may_publish=0 WHERE id=?').bind(a.grant).run();
        return runner.build(files, release);
      } };
    });
    await page.app.sync();
    const before = readPrivateReleases(page.app).default!.branches.main!.revision;
    expect((await publish()).error).toContain('publish_not_allowed');
    await page.app.sync();
    expect(readPrivateReleases(page.app).default!.branches.main!.revision).toBe(before);
    await close(page); await close(home);
  });

  it('states nothing for an assistant whose right was taken back while the call ran', { timeout: 200_000 }, async () => {
    const { p, owner, home, page: made } = await homeAndPage(), applicationId = await appId(p);
    await close(made);
    const page = await open(await enter(p, owner), { store: made.store, builtins: isolateBuiltins() });
    await page.background;
    await configured(p.id);
    await buildsIn(p.id);
    await stateNotes(page, p);
    await (pageOwnerExtensions(page.app).methods as unknown as Record<string, () => Promise<unknown>>)['source.init']!();
    const a = await connect(owner, 'all');
    await home.home['homeAssistants.letIn']!();
    const commit = committer(a, applicationId);
    // With a file for everyone to read, so each publication uploads one
    const next = (word: string) => commit(word, 'main', { 'logo.txt': word, 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'shop', publication: { publicAssets: ['logo.txt'] } }) });
    await next('one');
    await home.home['homeAssistants.letIn']!();
    expect((await a.tool('page_publish', { applicationId, passive: true })).error).toBeNull();
    const released = async () => { await page.app.sync(); return [page.app.releases().main!.treeRoot, readPrivateReleases(page.app).default!.branches.main!.revision]; };
    const revoke = () => env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET revoked_at=? WHERE id=?').bind(Date.now(), a.grant).run();
    const restoreGrant = () => env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET revoked_at=NULL, may_publish=1 WHERE id=?').bind(a.grant).run();

    // Taken back while the files of the release were on their way
    for (const [takeBack, said] of [
      [() => env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET may_publish=0 WHERE id=?').bind(a.grant).run(), 'publish_not_allowed'],
      [revoke, 'authorization_revoked'],
    ] as const) {
      await next(said);
      const before = await released();
      let taken = false;
      const files = await inDO(p.id, t => {
        const at = t.env.FILES;
        t.env.FILES = new Proxy(at, { get: (bucket, key) => {
          const value = Reflect.get(bucket, key) as unknown;
          if (typeof value !== 'function') return value;
          if (key !== 'put') return value.bind(bucket);
          return async (name: string, ...rest: unknown[]) => {
            if (!taken && !name.includes('log-store')) { taken = true; await takeBack(); }
            return (value as (...given: unknown[]) => unknown).call(bucket, name, ...rest);
          };
        } });
        return at;
      });
      expect((await a.tool('page_publish', { applicationId })).error).toContain(said);
      await inDO(p.id, t => { t.env.FILES = files; });
      await restoreGrant();
      expect([taken, await released()]).toEqual([true, before]);
      // And with the right back, the same publication goes out
      expect((await a.tool('page_publish', { applicationId })).value).toMatchObject({ ok: true });
      expect((await released())[1]).toBe((before[1] as number) + 1);
    }

    // Any tool that writes: revoked just after the call was let in
    const add = (text: string) => a.tool('call_application_command', { applicationId, command: 'addNote', input: { text }, operationId: crypto.randomUUID() });
    expect((await add('before')).error).toBeNull();
    let revoked = false;
    const database = await inDO(p.id, t => {
      const at = t.env.ACCOUNTS;
      const then = (statement: D1PreparedStatement): D1PreparedStatement => ({
        bind: (...values: unknown[]) => then(statement.bind(...values)),
        first: async (...given: []) => {
          const row = await statement.first(...given);
          if (!revoked) { revoked = true; await revoke(); }
          return row;
        },
      }) as D1PreparedStatement;
      t.env.ACCOUNTS = new Proxy(at, { get: (db, key) => key === 'prepare'
        ? (sql: string) => sql.includes('FROM integration_oauth_grants g JOIN accounts') ? then(db.prepare(sql)) : db.prepare(sql)
        : typeof Reflect.get(db, key) === 'function' ? (Reflect.get(db, key) as (...given: unknown[]) => unknown).bind(db) : Reflect.get(db, key) });
      return at;
    });
    expect((await add('after')).error).toContain('authorization_revoked');
    await inDO(p.id, t => { t.env.ACCOUNTS = database; });
    await restoreGrant();
    await page.app.sync();
    expect([revoked, texts(page).filter(text => text === 'before' || text === 'after')]).toEqual([true, ['before']]);
    await close(page); await close(home);
  });

  it('puts nothing for everyone on a private page from a first publication of another branch than main', { timeout: 200_000 }, async () => {
    const { p, owner, home, page: made } = await homeAndPage(), applicationId = await appId(p);
    await close(made);
    const page = await open(await enter(p, owner), { store: made.store, builtins: isolateBuiltins() });
    await page.background;
    await configured(p.id);
    await buildsIn(p.id);
    await stateNotes(page, p);
    await (pageOwnerExtensions(page.app).methods as unknown as Record<string, () => Promise<unknown>>)['source.init']!();
    const a = await connect(owner, 'all');
    await home.home['homeAssistants.letIn']!();
    const commit = committer(a, applicationId);
    const manifest = (more: object = {}) => ({ 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'shop', ...more }), 'teaser.txt': 'unannounced' });
    const declared = { publication: { publicAssets: ['teaser.txt'], publicBranding: { title: 'Launch' } } };
    await commit('draft', 'preview', manifest({ ...declared, configuration: { color: 'red' } }));
    await home.home['homeAssistants.letIn']!();
    expect((await a.tool('page_publish', { applicationId, branch: 'preview' })).error).toBeNull();
    const shared = async () => {
      await page.app.sync();
      const files = page.app.releases().main!.files;
      const text = async (path: string) => (await storedFileImmutable(env, p.id, files[path]!.hash, { sha256: files[path]!.hash, expectedBytes: files[path]!.size }))!.text();
      return [Object.keys(files).includes('teaser.txt'), /<title>Launch</u.test(await text('index.html')), (JSON.parse(await text('configuration.json')) as { color?: string }).color];
    };
    // The shell that preview is opened with, and nothing of its draft beside it (assets, branding or configuration): that is in the preview's own release
    expect(await shared()).toEqual([false, false, undefined]);
    expect((await capturePrivateReleases(page.app)).releases.flatMap(release => release.files.map(file => file.path))).toContain('teaser.txt');

    // main's first release puts its own shell there, though it declares nothing for everyone: its settings, not the draft's
    await commit('one', 'main', manifest({ configuration: { color: 'green' } }));
    expect((await a.tool('page_publish', { applicationId, passive: true })).error).toBeNull();
    expect(await shared()).toEqual([false, false, 'green']);
    await commit('two', 'main', manifest({ ...declared, configuration: { color: 'green' } }));
    expect((await a.tool('page_publish', { applicationId })).error).toBeNull();
    expect(await shared()).toEqual([true, true, 'green']);
    // Removing public assets and branding, or changing configuration, updates the shell on main
    await commit('three', 'main', manifest({ configuration: { color: 'blue' } }));
    expect((await a.tool('page_publish', { applicationId })).error).toBeNull();
    expect(await shared()).toEqual([false, false, 'blue']);
    await close(page); await close(home);
  });

  it('it exports the page’s data, tries a command without running it, and sends the open page a live message', { timeout: 120_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    await configured(p.id);
    await stateNotes(page, p);
    await write(page, 'tea');
    const a = await connect(owner, 'all'), reads = await connect(owner, 'all', { client: 'helper', scope: 'applications:read tendrils:list' }), applicationId = await appId(p);
    await home.home['homeAssistants.letIn']!();

    const exported = async () => (await a.tool('page_export', { applicationId })).value as { queries: Record<string, { value: unknown }>; skipped: object };
    const before = await exported();
    expect(before.skipped).toEqual({});
    expect(JSON.stringify(before.queries.notes!.value)).toContain('tea');

    const tried = await a.tool('page_simulate', { applicationId, command: 'addNote', input: { text: 'jam' }, states: true });
    expect(tried.error).toBeNull();
    expect(tried.value).toMatchObject({ command: 'addNote', accepted: true });
    expect(JSON.stringify(tried.value.states)).toContain('jam');
    expect((await exported()).queries.notes!.value).toEqual(before.queries.notes!.value);
    expect((await a.tool('page_simulate', { applicationId, command: 'gone' })).error).toContain('command_not_found');

    // What the page's relay pushes to the sockets open there (log-service.public.test.ts has the sockets)
    const relayed: string[] = [];
    await inDO(p.id, t => { const { service } = logServiceHost(t), push = service.signalListener!; service.signalListener = (id, signal) => { relayed.push(signal.topic); push(id, signal); }; });
    expect((await a.tool('page_signal', { applicationId, topic: 'wave', message: { hello: 'you' } })).error).toBeNull();
    expect(relayed).toContain('wave');
    // One that only reads sends nothing
    expect((await reads.tool('page_signal', { applicationId, topic: 'wave', message: 1 })).error).not.toBeNull();
    await close(page); await close(home);
  });

  it('the owner’s own device lets it in as it opens the page, a reading one as a reader, and one taken off stays off', { timeout: 120_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    await configured(p.id);
    await stateNotes(page, p);
    await write(page, 'tea');
    const a = await connect(owner, 'all', { scope: 'applications:read tendrils:list' }), applicationId = await appId(p);
    await close(page);
    const again = await open(await enter(p, owner), { store: page.store });
    await again.background;
    const read = await a.tool('query_application', { applicationId, query: 'notes', input: null });
    expect(read.error).toBeNull();
    expect(JSON.stringify(read.value)).toContain('tea');
    await again.app.sync();
    expect(again.app.members().find(m => m.accountId === `mcp:${a.grant}`)?.role).toBe('reader');

    const seen = async () => (await (await again.fetch(new URL('_tendril/mcp/grants', again.at.base).href)).json() as { grants: { id: string; access: string | null; taken_off: boolean }[] }).grants.find(g => g.id === a.grant);
    const inPage = (init?: RequestInit) => call(new URL(`_tendril/mcp/${a.grant}`, again.at.base).href, { ...init, headers: { Cookie: again.at.cookie, Origin: new URL(again.at.base).origin } });
    expect(await seen()).toMatchObject({ access: 'all_pages', taken_off: false });
    expect((await inPage({ method: 'DELETE' })).status).toBe(200);
    expect(await seen()).toMatchObject({ access: null, taken_off: true });
    expect(await pagesOf(a)).toEqual([]);
    expect((await a.tool('query_application', { applicationId, query: 'notes', input: null })).error).toContain('application_not_connected');
    await close(again); await close(home);
  });

  it('a page whose owner turned the host’s key off keeps out assistants nobody connected there', { timeout: 120_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    await configured(p.id);
    await setCentralAccess(page.app, centralAccessRoute(new URL('_tendril/log/central-access', page.at.base).href, page.fetch), false);
    const a = await connect(owner, 'all');
    expect((await a.tool('agents_list', { applicationId: await appId(p) })).error).toContain('application_not_connected');
    expect(await inDO(p.id, t => [t.db.all('SELECT grant_id FROM mcp_connections'), pageLogId(t) !== null])).toEqual([[], true]);
    await close(page); await close(home);
  });
});

describe('an assistant taken off a page', () => {
  it('stays off however it connects again, until its owner picks it there', { timeout: 60_000 }, async () => {
    const owner = ownerOf(await create()), a = await connect(owner, 'picked'), page = await madeBy(a, 'Diary');
    expect((await page.use(a)).error).toBeNull();
    await takeOff(page.id, owner.account, a.grant);
    expect((await page.use(a)).error).toContain('application_not_connected');

    // Its sign-in ends and is cleared away, and it is added again, now with all their pages
    await env.ACCOUNTS.prepare('DELETE FROM integration_oauth_grants WHERE id=?').bind(a.grant).run();
    const again = await connect(owner, 'all');
    expect((await pagesOf(again)).map(p => p.pageId)).not.toContain(page.id);
    expect((await page.use(again)).error).toContain('application_not_connected');
    // Another assistant keeps the page
    expect((await page.use(await connect(owner, 'picked', { client: 'helper' }))).error).toBeNull();

    // Picked there: the removal is gone, for later sign-ins too
    await pick(page.id, owner.account, again.grant);
    expect((await pagesOf(again)).find(p => p.pageId === page.id)).toMatchObject({ access: 'picked' });
    expect((await page.use(await connect(owner, 'picked'))).error).toBeNull();
  });

  it('cannot come back under another registration of its own', { timeout: 60_000 }, async () => {
    const owner = ownerOf(await create()), maker = await connect(owner, 'picked'), page = await madeBy(maker, 'Letters');
    const own = (name: string) => connect(owner, 'picked', { registers: name });
    const first = await own('Some App'), bystander = await own('Other App');
    for (const assistant of [maker, first, bystander]) expect((await page.use(assistant)).error).toBeNull();
    await takeOff(page.id, owner.account, first.grant);
    // One that only says who it is cannot be told from the one taken off, so its own connection ends too
    expect(await connectedOn(page.id)).toEqual([maker.grant]);
    for (const next of [await own('Some App'), await own('Renamed App')]) expect((await page.use(next)).error).toContain('application_not_connected');
    const renamed = await own('Renamed App'), same = await own('Some App');
    expect(await seenOn(page.id, owner.account, same.grant)).toMatchObject({ access: null, taken_off: true, unsure: false });
    expect(await seenOn(page.id, owner.account, renamed.grant)).toMatchObject({ access: null, taken_off: false, unsure: true });
    // One the operator registered is told apart
    expect((await page.use(maker)).error).toBeNull();
    await pick(page.id, owner.account, renamed.grant);
    expect((await page.use(renamed)).error).toBeNull();
    expect((await page.use(same)).error).toContain('application_not_connected');
  });
});

it('turning the host’s key off ends the assistants that came on their own, and keeps those picked there', { timeout: 120_000 }, async () => {
  const { p, owner, home, page } = await homeAndPage();
  await configured(p.id);
  const a = await connect(owner, 'all'), chosen = await connect(owner, 'all', { client: 'helper' }), applicationId = await appId(p);
  const describes = async (who: Assistant) => (await who.tool('describe_application', { applicationId })).error;
  const reaches = async (who: Assistant) => (await pagesOf(who)).some(x => x.pageId === p.id);
  expect(await describes(a)).toBeNull();
  await pick(p.id, owner.account, chosen.grant);
  expect(await connectedOn(p.id)).toEqual([a.grant, chosen.grant].sort());

  const central = centralAccessRoute(new URL('_tendril/log/central-access', page.at.base).href, page.fetch);
  await setCentralAccess(page.app, central, false);
  expect(await connectedOn(p.id)).toEqual([chosen.grant]);
  expect([await reaches(a), await reaches(chosen)]).toEqual([false, true]);
  expect(await describes(a)).toContain('application_not_connected');
  expect(await inDO(p.id, assistantLogAccounts)).toEqual([{ accountId: `mcp:${chosen.grant}`, role: 'writer', publishes: true }]);

  await setCentralAccess(page.app, central, true);
  expect(await describes(a)).toBeNull();
  await close(page); await close(home);
});

it('a page that was a Home is not opened to assistants again, and one becoming a Home loses those it had', async () => {
  const h = await create(), owner = ownerOf(h), a = await connect(owner, 'all'), account = owner.account;
  const set = (sql: string, ...values: unknown[]) => env.ACCOUNTS.prepare(sql).bind(...values).run();
  const only = async () => (await pagesOf(a)).map(p => p.pageId).sort();
  const [former, next, team] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  for (const [n, id] of [former, next].entries()) await set("INSERT INTO tendrils(id,created_at,state,owner_account,application_id) VALUES(?,1,'active',?,?)", id, account, String(n).repeat(64));
  await set(`INSERT INTO mcp_connections(page_id,grant_id,account_id,application_id,handle,public_key,label,created_at,picked)
    VALUES(?,?,?,?,'x','y','z',1,1)`, former, a.grant, account, '0'.repeat(64));
  expect(await only()).toEqual([h.id, former, next].sort());
  await set("INSERT INTO home_tendrils(scope_kind,scope_id,tendril_id,set_by_account,updated_at) VALUES('account',?,?,?,1)", account, former, account);
  expect(await only()).toEqual([h.id, next].sort());
  await set("UPDATE home_tendrils SET tendril_id=? WHERE scope_id=?", next, account);
  expect(await only()).toEqual([h.id]);
  // A team’s Home is one too, also after the team has another
  await set("INSERT INTO teams(id,slug,name,created_by_account,created_at,updated_at) VALUES(?1,'t-'||?1,'Team',?2,1,1)", team, account);
  await set('UPDATE teams SET home_tendril_id=? WHERE id=?', h.id, team);
  await set('UPDATE teams SET home_tendril_id=NULL WHERE id=?', team);
  expect(await only()).toEqual([]);
});

it('tells an assistant a reference, not the words of a fault of the service', async () => {
  const a = await connect(ownerOf(await create()), 'picked');
  const broken = { ...settings, ACCOUNTS: new Proxy(env.ACCOUNTS, { get: (db, key) => {
    if (key === 'prepare') return (sql: string) => { if (sql.includes('LEFT JOIN mcp_connections')) throw new Error('D1_ERROR: no such column: secret_column: SQLITE_ERROR'); return db.prepare(sql); };
    const value = Reflect.get(db, key) as unknown;
    return typeof value === 'function' ? value.bind(db) : value;
  } }) } as Env;
  const request = new Request(ISSUER + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + a.token, 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.19.0.1' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tendrils', arguments: {} } }) });
  const answer = await (await route(request, broken)).text();
  expect(answer).not.toContain('secret_column');
  expect(answer).toMatch(/Application connection unavailable \(reference [0-9a-f]{8}\)/u);
  // What is refused on purpose keeps its words
  expect((await a.tool('agents_list', { applicationId: 'f'.repeat(64) })).error).toContain('This assistant may not use that page');
});

it('names an assistant after its client, and numbers it while the name is taken', () => {
  expect(assistantHandle('Claude', new Set())).toBe('claude');
  expect(assistantHandle('Claude Code', new Set(['claude-code']))).toBe('claude-code-2');
  expect(assistantHandle('agent', new Set())).toBe('assistant');
  expect(assistantHandle('4 日本', new Set())).toBe('assistant');
});
