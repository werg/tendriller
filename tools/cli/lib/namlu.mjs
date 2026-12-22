// The workspace agent on Namlu (shared Postgres Spaces), per Namlu's docs/pages-protocol.md section 5:
//   tendril namlu introduce [--name N] [--description D] [--namlu URL]
//   tendril namlu status
//   tendril namlu sql <space> "<sql>" [--json] [--helper NAME]
//   tendril namlu url <space> [--helper NAME]
//   tendril namlu components [words] [--kind interface|component] [--app APP]
//   tendril namlu publish <page> --name N --title T --release V [--kind component|interface] [--apps A,B]
//   tendril namlu helper --name N [--access look|work|share] [--spaces A,B] [--ttl SECONDS] [--helper PARENT]
//
// The agent is the workspace's one ML-DSA-65 key: it signs a short statement and gets a five-minute
// token. No token or password is stored, printed to a log or passed as an argument; `url` writes the
// Space password to a private libpq password file and prints only the address naming it.
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { openSharedSigner } from './workspace.mjs';

/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** What Namlu's endpoints answer, as far as this reads them. */
/** @typedef {{ issuer: string, gateway: string, token: string }} Discovery */
/** @typedef {{ publisher?: string | null }} Agent */
/** @typedef {{ access_token: string, agent?: Agent }} SignIn */
/** @typedef {{ id: string, approveUrl: string, expiresAt?: string }} Introduction */
/** @typedef {{ status: string, agent?: Agent }} IntroductionState */
/** @typedef {{ id: string, name: string }} Space */
/** @typedef {{ command?: string, rowCount?: number, rows?: Record<string, unknown>[] }} StatementResult */
/** @typedef {{ results?: StatementResult[] }} QueryResponse */
/** @typedef {{ token?: string, access_token?: string, expiresAt?: string, proxy?: { connectionUri?: string } }} SpaceToken */
/** The workspace's note of where it introduced its agent. @typedef {{ url?: string, name?: string, introduction?: Introduction }} State */
/** @typedef {{ name: string, url?: string, privateKey: string, chain: string[] }} HelperRecord */
/** @typedef {ReturnType<typeof identityFromSeed>} Identity */
/** @typedef {{ identity: Identity, chain: string[] }} Caller */
/**
 * @typedef {object} Context
 * @property {Workspace} workspace
 * @property {string} [url]
 * @property {string} [helper]
 * @property {AbortSignal} [signal]
 * @property {typeof fetch} fetch
 * @property {Record<string, string | undefined>} env
 * @property {typeof import('@tendriller/core/source-upstreams').publicSourceVersion} [sourceVersion]
 */
/** @typedef {{ name?: string, access?: string, spaces?: string[], ttl?: number }} HelperRequest */
/** @typedef {{ query?: string, kind?: string, app?: string, cursor?: string }} ComponentSearch */
/**
 * @typedef {{ name?: string, title?: string, release?: string, description?: string, kind?: string, commit?: string,
 *   apps?: string[], moveLog?: boolean }} Publication
 */

const NAME = /^[a-z][a-z0-9_-]{1,31}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ACCESS = ['look', 'work', 'share'];
/** RFC 8410-style PKCS#8 around a 32-byte ML-DSA-65 seed (FIPS 204 key generation input). */
const PKCS8_SEED_PREFIX = Buffer.from('3034020100300b060960864801650304031204228020', 'hex');

const failure = (/** @type {string} */ code, /** @type {string} */ message, exit = 1) => Object.assign(Error(message), { code, exit });
const usage = (/** @type {string} */ message) => failure('invalid_arguments', message, 64);
const b64u = (/** @type {string | Uint8Array} */ value) => Buffer.from(value).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

/**
 * An identity that signs statements: `publicKey` base64url, `kid` its SHA-256. The seed stays in the closure.
 * @param {Uint8Array} seed
 */
export function identityFromSeed(seed) {
  const der = Buffer.concat([PKCS8_SEED_PREFIX, seed]);
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  der.fill(0);
  const raw = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-1952);
  const kid = createHash('sha256').update(raw).digest('hex');
  return Object.freeze({
    publicKey: b64u(raw),
    kid,
    /** A compact JWS signed with an empty ML-DSA context. */
    statement(/** @type {string} */ typ, /** @type {object} */ payload) {
      const text = `${b64u(JSON.stringify({ alg: 'ML-DSA-65', typ, kid }))}.${b64u(JSON.stringify(payload))}`;
      return `${text}.${b64u(sign(null, Buffer.from(text), key))}`;
    },
  });
}

/**
 * A private file this module wrote, or null when there is none.
 * @param {string} path
 */
async function readOptional(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (thrown) { const error = /** @type {NodeJS.ErrnoException} */ (thrown); if (error.code === 'ENOENT') return null; throw failure('namlu_state_invalid', `Cannot read ${path}: ${error.message}`); }
}

/** Replace a private file without ever exposing its contents to other users. @param {string} path @param {string} text */
async function writePrivate(path, text) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, text, { flag: 'wx', mode: 0o600, flush: true });
  await rename(temporary, path);
  await chmod(path, 0o600);
}

const paths = (/** @type {Workspace} */ workspace) => {
  const directory = dirname(workspace.paths.signingKey);
  return { state: join(directory, 'namlu.json'), helpers: join(directory, 'namlu-helpers'), passwords: join(directory, 'namlu-pgpass') };
};

/** @param {Workspace} workspace */
async function workspaceIdentity(workspace) {
  // Validates the retained key file (and that its halves match) before its seed is read.
  await openSharedSigner(workspace.paths.signingKey);
  const seed = Buffer.from(JSON.parse(await readFile(workspace.paths.signingKey, 'utf8')).privateKey, 'hex');
  try { return identityFromSeed(seed); } finally { seed.fill(0); }
}

/** @param {Workspace} workspace @param {string} name @returns {Promise<HelperRecord>} */
async function helperRecord(workspace, name) {
  if (!NAME.test(name)) throw usage('A helper name matches ^[a-z][a-z0-9_-]{1,31}$.');
  const record = await readOptional(join(paths(workspace).helpers, `${name}.json`));
  if (!record) throw failure('namlu_helper_unknown', `No helper ${name} in this workspace. Create it with tendril namlu helper --name ${name}.`, 64);
  return record;
}

/**
 * The workspace agent, or with `helper` one it signed for: identity plus the chain that admits it.
 * @param {Workspace} workspace @param {string} [helper] @returns {Promise<Caller>}
 */
async function caller(workspace, helper) {
  if (!helper) return { identity: await workspaceIdentity(workspace), chain: [] };
  const record = await helperRecord(workspace, helper);
  const seed = Buffer.from(record.privateKey, 'hex');
  try { return { identity: identityFromSeed(seed), chain: record.chain }; } finally { seed.fill(0); }
}

/**
 * @param {Context} context @param {string} url @param {{ method?: string, token?: string, json?: unknown, form?: Record<string, string> }} [options]
 * @returns {Promise<unknown>}
 */
async function request(context, url, { method = 'GET', token, json, form } = {}) {
  let response;
  try {
    response = await context.fetch(url, {
      method, signal: context.signal ?? AbortSignal.timeout(30_000), redirect: 'error',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(form !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      ...(form !== undefined ? { body: String(new URLSearchParams(form)) } : {}),
    });
  } catch (error) {
    if (context.signal?.aborted) throw error;
    throw failure('namlu_unreachable', `Could not reach ${new URL(url).origin}. A write may or may not have happened.`);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof body?.error === 'string' ? body.error : `http_${response.status}`;
    throw Object.assign(failure(code, body?.message || `Namlu answered ${response.status} ${code}${body?.code ? ` (${body.code})` : ''}.`),
      { status: response.status, ...(body?.code ? { details: { sqlstate: body.code } } : {}) });
  }
  return body;
}

/** @param {Context} context @param {State | null} state */
async function service(context, state) {
  const given = context.url ?? state?.url;
  if (!given) throw usage('Name the Namlu service once: tendril namlu introduce --namlu https://namlu.example (or set NAMLU_URL).');
  let url;
  try { url = new URL(given); } catch { throw usage(`${given} is not a URL.`); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !loopback) throw usage('Namlu is reached over https.');
  const discovery = /** @type {Discovery} */ (await request(context, `${url.origin}/.well-known/namlu.json`));
  for (const name of /** @type {const} */ (['issuer', 'gateway', 'token'])) {
    if (typeof discovery?.[name] !== 'string') throw failure('namlu_discovery_invalid', `${url.origin} did not describe itself as a Namlu service.`);
  }
  return { url: url.origin, discovery };
}

/** @param {Context} context @param {Discovery} discovery @param {Caller} caller @returns {Promise<SignIn>} */
async function signIn(context, discovery, { identity, chain }) {
  const iat = now();
  const assertion = identity.statement('namlu-agent+jwt', { iss: identity.kid, aud: discovery.issuer, iat, exp: iat + 300, jti: b64u(randomBytes(16)) });
  return /** @type {Promise<SignIn>} */ (request(context, discovery.token, {
    method: 'POST',
    form: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion, ...(chain.length ? { helper_chain: JSON.stringify(chain) } : {}) },
  }));
}

/** A signed-in session: the service and a fresh token. @param {Context} context */
async function session(context) {
  const state = await readOptional(paths(context.workspace).state);
  const helper = context.helper ? await helperRecord(context.workspace, context.helper) : null;
  const { url, discovery } = await service({ ...context, url: context.url ?? helper?.url }, state);
  const signed = await signIn(context, discovery, await caller(context.workspace, context.helper));
  return { url, discovery, token: signed.access_token, agent: signed.agent };
}

/** @param {Context} context @param {{ discovery: Discovery, token: string }} signed */
async function listSpaces(context, { discovery, token }) {
  return /** @type {{ spaces?: Space[] } | null} */ (await request(context, `${discovery.issuer}/spaces`, { token }))?.spaces ?? [];
}

/** @param {Context} context @param {{ discovery: Discovery, token: string }} signed @param {string} wanted */
async function spaceId(context, signed, wanted) {
  if (UUID.test(wanted)) return wanted.toLowerCase();
  const spaces = await listSpaces(context, signed);
  let found = spaces.filter(space => space.name === wanted);
  if (!found.length) found = spaces.filter(space => String(space.name).toLowerCase() === wanted.toLowerCase());
  if (found.length === 1) return found[0].id;
  throw failure(found.length ? 'ambiguous_space' : 'unknown_space',
    found.length ? `Several Spaces are named ${wanted}; use the id.` : `No Space named ${wanted} is open to this agent. It has: ${spaces.map(space => space.name).join(', ') || 'none'}.`, 64);
}

/** @param {Context} context @param {{ name?: string, description?: string }} request */
async function introduce(context, { name, description }) {
  const files = paths(context.workspace);
  const previous = await readOptional(files.state);
  const { url, discovery } = await service(context, previous);
  const agentName = name ?? previous?.name ?? context.workspace.config?.agent?.handle;
  if (!agentName || !NAME.test(agentName)) throw usage('Give the agent a name: --name trip-planner (^[a-z][a-z0-9_-]{1,31}$).');
  const identity = await workspaceIdentity(context.workspace);
  const iat = now();
  const proof = identity.statement('namlu-agent-intro+jwt', { iss: identity.kid, aud: discovery.issuer, iat, exp: iat + 600 });
  const introduction = /** @type {Introduction} */ (await request(context, `${discovery.issuer}/agents/introductions`, {
    method: 'POST', json: { publicKey: identity.publicKey, name: agentName, description: description ?? '', proof },
  }));
  await writePrivate(files.state, `${JSON.stringify({ url, name: agentName, introduction }, null, 2)}\n`);
  const current = /** @type {IntroductionState} */ (await request(context, `${discovery.issuer}/agents/introductions/${encodeURIComponent(introduction.id)}`));
  return {
    service: url, name: agentName, kid: identity.kid, status: current.status,
    ...(current.status === 'pending' ? {
      approveUrl: introduction.approveUrl, expiresAt: introduction.expiresAt,
      next: 'Show approveUrl to your person; they choose what you may do. The screen shows the end of your key id (kid). Then run tendril namlu status.',
    } : { agent: current.agent }),
  };
}

/** @param {Context} context */
async function status(context) {
  const state = await readOptional(paths(context.workspace).state);
  if (!state && !context.url && !context.helper) return { status: 'not_introduced', next: 'tendril namlu introduce --namlu https://namlu.example' };
  const identity = (await caller(context.workspace, context.helper)).identity;
  try {
    const signed = await session(context);
    return { service: signed.url, kid: identity.kid, status: 'approved', agent: signed.agent, spaces: await listSpaces(context, signed) };
  } catch (thrown) {
    const error = /** @type {Error & { code?: string }} */ (thrown);
    // Not admitted (yet): the introduction says why.
    if (!state?.introduction || context.helper || error.code === 'namlu_unreachable') throw error;
    const { url, discovery } = await service(context, state);
    const current = /** @type {IntroductionState} */ (await request(context, `${discovery.issuer}/agents/introductions/${encodeURIComponent(state.introduction.id)}`));
    if (current.status === 'approved') throw error;
    return { service: url, name: state.name, kid: identity.kid, status: current.status,
      ...(current.status === 'pending' ? { approveUrl: state.introduction.approveUrl, expiresAt: state.introduction.expiresAt } : {}) };
  }
}

/** @param {Context} context @param {string} space @param {string} sql @param {unknown[]} [params] @returns {Promise<QueryResponse>} */
async function query(context, space, sql, params = []) {
  const signed = await session(context);
  const id = await spaceId(context, signed, space);
  return /** @type {Promise<QueryResponse>} */ (request(context, `${signed.discovery.gateway}/spaces/${id}/query`, { method: 'POST', token: signed.token, json: { statements: [{ sql, params }] } }));
}

const pgpassField = (/** @type {string | number} */ value) => String(value).replace(/\\/gu, '\\\\').replace(/:/gu, '\\:');

/** A libpq connection string whose password is in a private file, never in the string. */
/** @param {Context} context @param {string} space */
async function connectionString(context, space) {
  const signed = await session(context);
  const id = await spaceId(context, signed, space);
  const issued = /** @type {SpaceToken} */ (await request(context, `${signed.discovery.issuer}/spaces/${id}/token`, { method: 'POST', token: signed.token, json: {} }));
  const password = issued?.token ?? issued?.access_token;
  if (!password || !issued.proxy?.connectionUri) throw failure('namlu_proxy_unavailable', 'This Namlu service gives no Postgres connection for the Space; use tendril namlu sql.');
  if (/[\r\n]/u.test(password)) throw failure('namlu_token_invalid', 'Namlu returned an unusable password.');
  const address = new URL(issued.proxy.connectionUri);
  if (!['postgres:', 'postgresql:'].includes(address.protocol) || address.password) throw failure('namlu_proxy_invalid', 'Namlu returned an unusable connection address.');
  const file = join(paths(context.workspace).passwords, context.helper ? `${context.helper}-${id}` : id);
  await writePrivate(file, `${pgpassField(address.hostname.replace(/^\[|\]$/gu, ''))}:${address.port || 5432}:${pgpassField(decodeURIComponent(address.pathname.slice(1)))}:*:${pgpassField(password)}\n`);
  address.searchParams.set('passfile', file);
  // libpq 16+: verify against the system's certificates when the user has no root certificate of their own.
  if (!context.env.PGSSLROOTCERT && !existsSync(join(homedir(), '.postgresql', 'root.crt'))) address.searchParams.set('sslrootcert', 'system');
  return { url: address.toString().replace(/\+/gu, '%20'), passfile: file, expiresAt: issued.expiresAt ?? null };
}

/** @param {Context} context @param {HelperRequest & { ttl: number }} request */
async function createHelper(context, { name, access, spaces, ttl }) {
  if (!name || !NAME.test(name)) throw usage('Use: tendril namlu helper --name <name> (^[a-z][a-z0-9_-]{1,31}$).');
  if (access !== undefined && !ACCESS.includes(access)) throw usage('--access is look, work or share.');
  if (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > 30 * 86_400) throw usage('--ttl is 60 to 2592000 seconds.');
  const files = paths(context.workspace), file = join(files.helpers, `${name}.json`);
  if (name === context.helper) throw usage('A helper cannot sign for itself.');
  const parent = await caller(context.workspace, context.helper);
  if (parent.chain.length >= 8) throw usage('Helpers go at most 8 deep.');
  const parentRecord = context.helper ? await helperRecord(context.workspace, context.helper) : null;
  const state = await readOptional(files.state);
  const url = context.url ?? parentRecord?.url ?? state?.url;
  let wanted;
  if (spaces?.length) {
    wanted = spaces.every(space => UUID.test(space)) ? spaces.map(space => space.toLowerCase())
      : await session(context).then(async signed => Promise.all(spaces.map(space => spaceId(context, signed, space))));
  }
  // The same name keeps its key, so it stays the same agent on Namlu.
  const previous = await readOptional(file);
  const seed = previous ? Buffer.from(previous.privateKey, 'hex') : randomBytes(32);
  try {
    const identity = identityFromSeed(seed);
    const iat = now();
    const statement = parent.identity.statement('namlu-agent-helper+jwt', {
      iss: parent.identity.kid, sub: identity.kid, key: identity.publicKey, name,
      ...(access ? { access } : {}), ...(wanted ? { spaces: wanted } : {}), iat, exp: iat + ttl,
    });
    const chain = [...parent.chain, statement];
    await writePrivate(file, `${JSON.stringify({ name, ...(url ? { url: new URL(url).origin } : {}), privateKey: seed.toString('hex'), chain }, null, 2)}\n`);
    return { name, kid: identity.kid, expiresAt: new Date((iat + ttl) * 1000).toISOString(), statement, use: `tendril namlu sql <space> "<sql>" --helper ${name} (or set NAMLU_HELPER=${name})` };
  } finally { seed.fill(0); }
}

const PROOF_FILE = 'namlu-component.json';

/** Search Namlu's public index of components; no sign-in. @param {Context} context @param {ComponentSearch} [search] */
async function components(context, { query: words, kind, app, cursor } = {}) {
  const { discovery } = await service(context, await readOptional(paths(context.workspace).state));
  const url = new URL(`${discovery.issuer}/catalog/components`);
  for (const [name, value] of Object.entries({ q: words, kind, app, cursor })) if (value) url.searchParams.set(name, value);
  const found = /** @type {{ components?: unknown[], next?: string }} */ (await request(context, url.href));
  return { ...found, next: undefined, ...(found.next ? { cursor: found.next } : {}),
    use: 'tendril source upstreams <your page> add <address> --as <name> --commit <commit>' };
}

/**
 * List a public page's source as a component in Namlu's catalog, under the person's handle. The page
 * itself proves who may: it must publish `namlu-component.json` with the name and that handle.
 * @param {Context} context @param {Publication & { address?: string }} [publication]
 */
async function publishComponent(context, { address, name, title, description, kind = 'component', release, commit, apps, moveLog } = {}) {
  if (!address || !name || !title || !release) throw usage('Use: tendril namlu publish <page> --name star-rating --title "Star rating" --release 1.0.0');
  if (!/^[a-z][a-z0-9_-]{1,62}$/u.test(name)) throw usage('A component name matches ^[a-z][a-z0-9_-]{1,62}$.');
  if (!['component', 'interface'].includes(kind)) throw usage('--kind is component or interface.');
  const signed = await session(context);
  const publisher = signed.agent?.publisher;
  if (publisher === undefined) throw failure('namlu_publish_not_allowed', 'Your person has not allowed this agent to publish. They stop it on their Namlu account page, you run tendril namlu introduce again, and they tick “may also publish”.');
  if (publisher === null) throw failure('no_handle', 'Your person needs a handle on Namlu before anything is published under it.');
  const { publicSourceVersion } = await import('@tendriller/core/source-upstreams');
  const version = await (context.sourceVersion ?? publicSourceVersion)(address, { ...(commit ? { commit } : {}), fetch: context.fetch, signal: context.signal });
  const proof = { name, publisher };
  const served = await context.fetch(new URL(PROOF_FILE, version.from), { credentials: 'omit', cache: 'no-store', signal: context.signal ?? AbortSignal.timeout(30_000) })
    .then(async response => (response.ok ? response.json() : null)).catch(() => null);
  if (served?.name !== name || served?.publisher !== publisher) {
    throw Object.assign(failure('component_proof_missing', `${version.from}${PROOF_FILE} must hold ${JSON.stringify(proof)}. Put that file in the page's folder, list it under "copy" in its tendril.json, publish the page, and run this again.`), { details: { file: PROOF_FILE, content: proof } });
  }
  return request(context, `${signed.discovery.issuer}/catalog/components/${encodeURIComponent(name)}`, { method: 'PUT', token: signed.token, json: {
    title, description: description ?? '', kind, address: version.from, version: release, commit: version.commit, tree: version.tree, apps: apps ?? [], ...(moveLog ? { moveLog: true } : {}),
  } });
}

/**
 * The operations behind `tendril namlu` and the local MCP tools.
 * @param {Workspace} workspace
 * @param {{ url?: string, helper?: string, signal?: AbortSignal, fetch?: typeof fetch, env?: Record<string, string | undefined>, sourceVersion?: Context['sourceVersion'] }} [options]
 */
export function namluAgent(workspace, { url, helper, signal, fetch: fetcher = globalThis.fetch, env = process.env, sourceVersion } = {}) {
  const context = { workspace, url: url ?? env.NAMLU_URL, helper: helper ?? env.NAMLU_HELPER, signal, fetch: fetcher, env, sourceVersion };
  /** A page of this workspace by its slug, or any page address. */
  const addressOf = async (/** @type {string} */ page) => /^https?:/iu.test(page) ? page : (await workspace.pageContext(page, { signal })).page.pageUrl;
  return {
    introduce: (/** @type {{ name?: string, description?: string }} */ input = {}) => introduce(context, input),
    status: () => status(context),
    sql: (/** @type {string} */ space, /** @type {string} */ text, /** @type {unknown[] | undefined} */ params = undefined) => query(context, space, text, params),
    url: (/** @type {string} */ space) => connectionString(context, space),
    components: (/** @type {ComponentSearch | undefined} */ input) => components(context, input),
    publish: async (/** @type {Publication & { page?: string }} */ { page, ...input }) =>
      publishComponent(context, { ...input, address: page && await addressOf(page) }),
    helper: (/** @type {HelperRequest} */ { name, access, spaces, ttl = 86_400 } = {}) =>
      createHelper(context, { name, access, spaces, ttl }),
  };
}

/** A query's rows as aligned text. @param {QueryResponse} response */
export function formatResults(response) {
  return (response.results ?? []).map(result => {
    const rows = result.rows ?? [];
    if (!rows.length) return `${result.command ?? 'OK'} ${result.rowCount ?? 0}`;
    const columns = Object.keys(rows[0]);
    const cell = (/** @type {unknown} */ value) => value === null ? 'null' : (typeof value === 'object' ? JSON.stringify(value) : String(value)).replace(/[\x00-\x1f\x7f-\x9f]/gu, ' ');
    const table = [columns, ...rows.map(row => columns.map(column => cell(row[column])))];
    const widths = columns.map((_, i) => table.reduce((most, line) => Math.max(most, line[i].length), 0));
    const line = (/** @type {string[]} */ cells) => cells.map((value, i) => value.padEnd(widths[i])).join('  ').trimEnd();
    return [line(table[0]), widths.map(width => '-'.repeat(width)).join('  '), ...table.slice(1).map(line), `(${rows.length} row${rows.length === 1 ? '' : 's'})`].join('\n');
  }).join('\n\n');
}

/**
 * `tendril namlu <action>`.
 * @param {Workspace} workspace @param {string[]} args @param {import('./args.mjs').Flags} flags
 * @param {{ signal?: AbortSignal, write?: (text: string) => unknown, fetch?: typeof fetch, env?: Record<string, string | undefined>, sourceVersion?: Context['sourceVersion'] }} [options]
 */
export async function namluCommand(workspace, args, flags, { signal, write = text => process.stdout.write(text), fetch: fetcher, env = process.env, sourceVersion } = {}) {
  const [action, ...rest] = args;
  const agent = namluAgent(workspace, { url: flags.namlu, helper: flags.helper, signal, fetch: fetcher, env, sourceVersion });
  const list = (/** @type {unknown} */ value) => typeof value === 'string' ? value.split(',').map(item => item.trim()).filter(Boolean) : undefined;
  if (action === 'introduce') return agent.introduce({ name: flags.name, description: flags.description });
  if (action === 'status') return agent.status();
  if (action === 'sql') {
    if (rest.length !== 2) throw usage('Use: tendril namlu sql <space> "<sql>" [--json]');
    const response = await agent.sql(rest[0], rest[1]);
    if (flags.json) return response;
    write(`${formatResults(response)}\n`);
    return undefined;
  }
  if (action === 'url') {
    if (rest.length !== 1) throw usage('Use: tendril namlu url <space>');
    const connection = await agent.url(rest[0]);
    return { ...connection, next: `psql '${connection.url}' (the password is valid for about five minutes; run this again for a new one)` };
  }
  if (action === 'components') {
    if (rest.length > 1) throw usage('Use: tendril namlu components ["words"] [--kind interface|component] [--app APP]');
    return agent.components({ query: rest[0], kind: flags.kind, app: flags.app, cursor: flags.cursor });
  }
  if (action === 'publish') {
    if (rest.length !== 1) throw usage('Use: tendril namlu publish <page slug or address> --name N --title T --release V');
    return agent.publish({ page: rest[0], name: flags.name, title: flags.title, description: flags.description, kind: flags.kind,
      release: flags.release, commit: flags.commit, apps: list(flags.apps), moveLog: Boolean(flags['move-log']) });
  }
  if (action === 'helper') {
    return agent.helper({
      name: flags.name, access: flags.access,
      spaces: list(flags.spaces),
      ttl: flags.ttl === undefined ? undefined : Number(flags.ttl),
    });
  }
  throw usage('Use: tendril namlu introduce|status|sql|url|helper|components|publish');
}
