/**
 * A Namlu service in memory, following the pages protocol (discovery, PKCE connect, rotating
 * refresh tokens with a grace period, query, change stream, page, rules, agents), and browsers to
 * drive the page client against it. It serves a small module at `code`, as Namlu serves the one
 * that pays; `moneyWorker` stands for that module's Worker.
 */
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';

export const SERVICE = 'https://namlu.test';
export const GATEWAY = 'https://spaces.namlu.test';
export const TRIPS = '11111111-1111-4111-8111-111111111111';
export const HOME = '22222222-2222-4222-8222-222222222222';
/** In a Space a member owns rows under a per-Space alias, which is not their principal. */
export const OWNER = '33333333-3333-4333-8333-333333333333';
export const PRINCIPAL = '44444444-4444-4444-8444-444444444444';

export interface NamluSpace {
  id: string;
  name: string;
  app?: string;
}

export interface NamluLogEntry {
  method: string;
  path: string;
  origin: string;
  body: unknown;
  bearer: string | undefined;
  search: string;
}

export interface NamluStatementInput {
  sql: string;
  params?: unknown[];
  tag?: string;
}

export interface NamluExtraRow {
  id: string;
  owner: string;
  app: string;
  collection: string;
  key: string;
  value: unknown;
}

export interface NamluIntroduction {
  publicKey: string;
  name: string;
  status: 'pending' | 'approved';
  access?: string;
}

export interface NamluStreamEntry {
  space: string;
  send(event: string, data: unknown): void;
  end(): void;
}

export interface NamluTokenRecord {
  used: number;
}

export interface NamluAuthCode {
  challenge: string | null;
  client: string | null;
  redirect: string | null;
}

export interface NamluPayment {
  id?: string;
  from?: string | null;
  to?: string;
  amount?: number;
  status: string;
  approveUrl?: string;
}

export interface NamluHold {
  reference?: string;
  open?: boolean;
  question?: string;
  [key: string]: unknown;
}

export interface NamluFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal | null;
}

export interface NamluStatementPayload {
  iss: string;
  iat: number;
  exp: number;
  aud?: string;
  jti?: string;
  sub?: string;
  key?: string;
  name?: string;
  access?: string;
  [key: string]: unknown;
}

export interface FakeNamlu {
  spaces: NamluSpace[];
  granted: Record<string, { id: string; name: string; rights: string }>;
  without: string[];
  codes: Map<string, NamluAuthCode>;
  access: Map<string, boolean>;
  refreshTokens: Map<string, NamluTokenRecord>;
  streams: Set<NamluStreamEntry>;
  payments: Map<string, NamluPayment>;
  log: NamluLogEntry[];
  extras: NamluExtraRow[];
  grants: { row: string; person: unknown }[];
  rows: Record<string, Record<string, unknown>[]>;
  tables: string[];
  connection: string;
  money: Record<string, unknown>[];
  allowance: number;
  worker: { name: string; args: unknown[] }[];
  holds: Map<string, NamluHold>;
  ended: boolean;
  password: string;
  introductions: Map<string, NamluIntroduction>;
  agentKeys: Map<string, { publicKey: string; name: string; access: string }>;
  usedJti: Set<string>;
  signIns: { name: string; access: string; chain: number }[];
  delay: number;
  rules: unknown[];
  authorizeRequests: Record<string, string>[];
  authorizeUrls: string[];
  listening: boolean;
  gateway: string;
  run: string;
  changes: number;
  position(): string;
  before: Record<string, (url: URL) => unknown>;
  held: Record<string, () => unknown>;
  decide: 'allow' | 'deny' | 'close' | 'wait';
  publisher: string | null | undefined;
  components: Map<string, Record<string, unknown>>;
  pageFiles: Map<string, unknown>;
  failQuery?: { status: number; body: unknown };
  answer?: (statement: NamluStatementInput, id: string) => unknown[] | undefined;
  elsewhere?: () => Response;
  agentToken?: (body: Record<string, string>) => Response;
  issue(): Record<string, unknown>;
  expireAccess(): void;
  notify(space: string, tables: string[]): void;
  dropStreams(): void;
  count(path: string): number;
  fetch(input: string | URL, init?: NamluFetchInit): Promise<Response>;
  /** Where discovery says the code for money is. */
  code: string;
  /** While set, that code can't be had. */
  codeDown: boolean;
  moneyWorker(name: string, args?: unknown[]): Promise<unknown>;
  extraRows(statement: NamluStatementInput): unknown[];
  token(body: Record<string, string>): Response;
  agents(url: URL, method: string, body: Record<string, string> | undefined): Response;
  approveAgents(access?: string): void;
  stream(space: string, signal?: AbortSignal | null): Response;
  visit(href: string, browser: unknown): string | null;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type MoneyState = Record<string, unknown> & { id: string; question?: string };

/**
 * The module at `code`: of what Namlu's does, only what the tests use. It is served as this function's
 * source, so it can use nothing from outside itself.
 */
function moneyModule(call: (name: string, args: unknown[]) => Promise<any>) {
  return {
    pageMoney({ whose, token }: { whose(): Promise<object>; token(rejected?: string): Promise<string> }) {
      let given: string | undefined;
      const ask = async (name: string, ...args: unknown[]): Promise<any> => {
        const which = await whose();
        for (let tries = 0; ; tries++) {
          try { return await call(name, [{ ...which, ...(given ? { token: given } : {}) }, ...args]); }
          catch (error) {
            if ((error as { code?: unknown }).code !== 'token_needed' || tries === 2) throw error;
            given = await token(given);
          }
        }
      };
      const payment = (state: MoneyState | null): unknown => state && { ...state, refresh: async () => payment(await ask('money.payment', state.id)) };
      const hold = (state: MoneyState | null): unknown => state && {
        ...state,
        refresh: async () => hold(await ask('money.findHold', state.id, state.question)),
        capture: async (amount: number) => hold(await ask('money.capture', state.id, amount)),
        release: async () => hold(await ask('money.release', state.id)),
      };
      const reference = async (what: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`namlu/hold-reference/v1\n${what}`)))]
        .map(byte => byte.toString(16).padStart(2, '0')).join('');
      return {
        balance: () => ask('money.balance'),
        pay: async ({ to, ...rest }: { to: string }) => payment(await ask('money.pay', { id: crypto.randomUUID(), ...rest, to: /^[0-9a-f]{64}$/u.test(to) ? to : await ask('money.resolve', to) })),
        payment: async (id: string) => payment(await ask('money.payment', id)),
        findHold: async (id: string) => hold(await ask('money.findHold', id)),
        holds: async (filter?: { for: string; open?: boolean }) => (await ask('money.holds', filter && await reference(filter.for), filter?.open)).map(hold),
        offer: (terms: object) => ask('money.offer', terms),
      };
    },
    forgetMoney: async (connection: string) => { await call('money.forget', [connection]); },
  };
}

/** In Node the Worker is this object; in a browser it is behind `/worker` of the server that served the module. */
const moduleSource = (id: string): string => `const call = globalThis[Symbol.for('${id}')] ?? (async (name, args) => {
  const { value, error } = await (await fetch(new URL('/worker', import.meta.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, args }) })).json();
  if (error) throw Object.assign(new Error(error.message), error);
  return value;
});
export const { pageMoney, forgetMoney } = (${moneyModule})(call);
`;

export function fakeNamlu(): FakeNamlu {
  const id = `fake-namlu:${randomUUID()}`;
  const code = `${SERVICE}/money/1/page.js`;
  const server: FakeNamlu = {
    code,
    codeDown: false,
    spaces: [{ id: TRIPS, name: 'Trips', app: 'trips' }, { id: HOME, name: 'Home' }],
    /** What the person allowed, by the page's names; those in `without` they leave out. */
    granted: {},
    without: [],
    codes: new Map(),
    access: new Map(),
    refreshTokens: new Map(),
    streams: new Set(),
    payments: new Map(),
    log: [],
    extras: [],
    grants: [],
    rows: { [TRIPS]: [{ id: 1 }], [HOME]: [] },
    tables: ['trips.bookings'],
    connection: 'connection-1',
    money: [{ name: 'ku', ledger: { logId: 'f'.repeat(64), domain: 'ledger' }, unit: 'e'.repeat(64), decimals: 0, service: 'https://logs.test', code }],
    allowance: 0,
    worker: [],
    holds: new Map(),
    ended: false,
    password: 'pw:\\secret-password',
    introductions: new Map(),
    agentKeys: new Map(),
    usedJti: new Set(),
    signIns: [],
    delay: 0,
    rules: [],
    authorizeRequests: [],
    authorizeUrls: [],
    /** Whether answers say their position. */
    listening: true,
    gateway: GATEWAY,
    run: 'run1',
    changes: 0,
    position() { return `${server.run}.${server.changes}`; },
    /** Awaited before a request is answered, and once its answer is read (`held`), by the end of its path. */
    before: {},
    held: {},
    /** What a person does on Namlu's screen: 'allow', 'deny', 'close' or 'wait'. */
    decide: 'allow',
    /** The handle an admitted agent may publish under; undefined: it may not. */
    publisher: undefined,
    components: new Map(),
    pageFiles: new Map(),

    issue() {
      const access = `at-${randomUUID()}`;
      const refresh = `rt-${randomUUID()}`;
      server.access.set(access, true);
      server.refreshTokens.set(refresh, { used: 0 });
      return { access_token: access, token_type: 'Bearer', expires_in: 300, refresh_token: refresh, scope: 'namlu:page', connection: server.connection, sources: server.granted };
    },
    expireAccess() { server.access.clear(); },
    notify(space: string, tables: string[]) {
      server.changes += 1;
      for (const stream of server.streams) if (stream.space === space) stream.send('changes', { tables, at: server.position() });
    },
    dropStreams() { for (const stream of [...server.streams]) stream.end(); },
    count(path: string) { return server.log.filter(entry => entry.path.endsWith(path)).length; },

    async fetch(input: string | URL, init: NamluFetchInit = {}) {
      const url = new URL(input);
      const method = init.method ?? 'GET';
      const bearer = /^Bearer (.+)$/.exec(init.headers?.authorization ?? '')?.[1];
      const body = init.body === undefined
        ? undefined
        : init.headers?.['content-type'] === 'application/json'
          ? JSON.parse(init.body) as Record<string, unknown>
          : Object.fromEntries(new URLSearchParams(init.body)) as Record<string, unknown>;
      server.log.push({ method, path: url.pathname, origin: url.origin, body, bearer, search: url.search });
      const segment = url.pathname.split('/').pop() ?? '';
      await server.before[segment]?.(url);
      if (server.delay) await new Promise(resolve => setTimeout(resolve, server.delay));
      if (url.pathname === '/.well-known/namlu.json') {
        return json(200, { issuer: SERVICE, gateway: server.gateway, authorize: `${SERVICE}/oauth/authorize`, token: `${SERVICE}/oauth/token`, approve: `${SERVICE}/approve`, money: server.money });
      }
      if (server.pageFiles.has(url.href)) return json(200, server.pageFiles.get(url.href));
      if (url.origin !== SERVICE && url.origin !== server.gateway) return server.elsewhere?.() ?? json(404, { error: 'not_found' });
      if (url.href === server.code) {
        return server.codeDown ? json(503, { error: 'unavailable' }) : new Response(moduleSource(id), { headers: { 'content-type': 'text/javascript' } });
      }
      if (url.pathname === '/oauth/token') return server.token((body ?? {}) as Record<string, string>);
      if (url.pathname === '/catalog/components') {
        const q = url.searchParams.get('q') ?? '';
        return json(200, { components: [...server.components.values()].filter(item => String(item.title ?? '').includes(q)), next: 'more' });
      }
      if (url.pathname.startsWith('/agents')) return server.agents(url, method, body as Record<string, string> | undefined);
      if (!bearer || !server.access.has(bearer)) return json(401, { error: 'invalid_token' });
      if (url.pathname === '/spaces') return json(200, { spaces: server.spaces });
      if (url.pathname.startsWith('/catalog/components/') && method === 'PUT') {
        const name = url.pathname.split('/').pop() ?? '';
        server.components.set(name, { name, publisher: server.publisher, ...body });
        return json(201, server.components.get(name));
      }
      const space = /^\/spaces\/([^/]+)\/(query|changes|token)$/.exec(url.pathname);
      if (space) {
        const [, id, what] = space;
        if (!server.spaces.some(item => item.id === id)) return json(404, { error: 'unknown_space' });
        if (what === 'changes') return server.stream(id, init.signal);
        if (what === 'token') {
          return json(200, {
            token: server.password,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            spaceId: id,
            proxy: { host: 'db.namlu.test', port: 6432, database: id, sslmode: 'verify-full', connectionUri: `postgres://db.namlu.test:6432/${id}?sslmode=verify-full` },
          });
        }
        if (server.failQuery) return json(server.failQuery.status, server.failQuery.body);
        const statements = (body?.statements ?? []) as NamluStatementInput[];
        const readOnly = Boolean(body?.readOnly);
        const answer = json(200, {
          results: statements.map(statement => {
            const rows = server.answer?.(statement, id) ?? (statement.sql.includes('namlu.extras') ? server.extraRows(statement) : server.rows[id]);
            const result = { command: 'SELECT', rowCount: server.rows[id].length };
            const tag = createHash('sha256').update(JSON.stringify(rows)).digest('base64url').slice(0, 22);
            return !readOnly ? { ...result, rows } : statement.tag === tag ? { ...result, tag } : { ...result, tag, rows };
          }),
          ...(readOnly ? { tables: server.tables, at: server.listening ? server.position() : null } : {}),
        });
        await server.held.query?.();
        return answer;
      }
      if (url.pathname === '/page' && method === 'DELETE') { server.refreshTokens.clear(); server.access.clear(); return new Response(null, { status: 204 }); }
      if (url.pathname === '/page/rules') return json(200, { pending: server.rules, approveUrl: `${SERVICE}/approve/r_${url.searchParams.get('space')}` });
      return json(404, { error: 'not_found' });
    },

    /** What the Worker of the module answers: it asks Namlu, with the tab's token, and says when it needs one. */
    async moneyWorker(name: string, args: unknown[] = []) {
      server.worker.push({ name, args });
      if (name === 'money.forget') return undefined;
      const [whose, given] = args as [{ token: string }, Record<string, unknown> | undefined];
      if (!server.access.has(whose.token)) throw Object.assign(new Error('a token is needed'), { code: 'token_needed' });
      const put = (id: string, state: NamluPayment): NamluPayment => {
        if (!server.payments.has(id)) server.payments.set(id, state);
        return server.payments.get(id)!;
      };
      const waiting = (id: string): NamluPayment => ({ status: 'approval', approveUrl: `${SERVICE}/approve/m_${id}` });
      if (name === 'money.offer') {
        if (given?.again && server.payments.get('offer')?.status !== 'approval') server.payments.delete('offer');
        const { status, approveUrl } = put('offer', waiting('offer'));
        return { status: status === 'accepted' ? 'signed' : status, ...(status === 'approval' ? { approveUrl } : {}) };
      }
      if (name === 'money.pay') {
        const id = String(given?.id ?? '');
        const to = String(given?.to ?? '');
        const amount = Number(given?.amount ?? 0);
        return put(id, { id, from: null, to, amount, ...(amount <= server.allowance ? { status: 'accepted' } : waiting(id)) });
      }
      if (name === 'money.holds') {
        const ref = typeof given === 'string' ? given : undefined;
        return [...server.holds.values()].filter(hold => ref ? hold.reference === ref && (hold.open || !args[2]) : hold.open);
      }
      if (name === 'money.capture' || name === 'money.release') {
        const amount = name === 'money.capture' ? Number(args[2]) : 0;
        const question = `keep-${amount}`;
        return { ...server.holds.get(String(given)), ...put(question, waiting(question)), question };
      }
      if (name === 'money.findHold') {
        const hold = server.holds.get(String(given));
        const asked = server.payments.get(String(args[2]));
        return hold && { ...hold, ...(asked ? { ...asked, open: asked.status !== 'accepted', question: args[2] } : {}) };
      }
      if (name === 'money.payment') return server.payments.get(String(given)) ?? null;
      if (name === 'money.resolve') return 'a'.repeat(64);
      throw new Error(`no ${name} here`);
    },

    /** The statements `extras` sends, against rows owned under `OWNER`. */
    extraRows({ sql, params = [] }: NamluStatementInput): unknown[] {
      const self = sql.includes('namlu.owner_self()') ? OWNER : sql.includes('namlu.principal()') ? PRINCIPAL : null;
      if (/^\s*insert into namlu\.extras/.test(sql)) {
        const [app, collection, key, value] = params as [string, string, string, string];
        const row = server.extras.find(item => item.owner === OWNER && item.app === app && item.collection === collection && item.key === key);
        if (row) row.value = JSON.parse(value);
        else server.extras.push({ id: randomUUID(), owner: OWNER, app, collection, key, value: JSON.parse(value) });
        return [];
      }
      // `share` puts the grantee, role and capabilities before the row's address.
      const [app, collection, key, owner] = sql.includes('namlu.grant_to') ? params.slice(-3) : params;
      const found = server.extras.filter(item =>
        item.app === app &&
        item.collection === collection &&
        (key === undefined || item.key === key) &&
        (!/nml_owner = (\$|namlu\.)/.test(sql.split(' where ')[1] ?? '') || item.owner === (self ?? owner)));
      if (sql.includes('namlu.grant_to')) {
        return found.map(item => {
          server.grants.push({ row: item.id, person: params[0] });
          return { grant_id: `g-${item.id}` };
        });
      }
      if (/^\s*delete/.test(sql)) {
        server.extras = server.extras.filter(item => !found.includes(item));
        return [];
      }
      if (sql.includes(' as mine')) return found.map(item => ({ key: item.key, value: item.value, owner: item.owner, mine: item.owner === self }));
      return found.map(item => ({ value: item.value }));
    },

    token(body: Record<string, string>): Response {
      if (server.ended) return json(400, { error: 'invalid_grant' });
      if (body.grant_type === 'authorization_code') {
        const code = server.codes.get(body.code);
        server.codes.delete(body.code);
        const challenge = createHash('sha256').update(body.code_verifier ?? '').digest('base64url');
        if (!code || code.challenge !== challenge || code.client !== body.client_id || code.redirect !== body.redirect_uri) {
          return json(400, { error: 'invalid_grant' });
        }
        return json(200, server.issue());
      }
      if (body.grant_type === 'refresh_token') {
        const token = server.refreshTokens.get(body.refresh_token);
        // Rotation with a grace period: two refreshes at once both succeed, a late reuse ends it.
        if (!token || (token.used && Date.now() - token.used > 2_000)) {
          server.ended = true;
          return json(400, { error: 'invalid_grant' });
        }
        token.used ||= Date.now();
        return json(200, server.issue());
      }
      return server.agentToken ? server.agentToken(body) : json(400, { error: 'unsupported_grant_type' });
    },

    agents(url: URL, method: string, body: Record<string, string> | undefined): Response {
      if (url.pathname === '/agents/introductions' && method === 'POST' && body) {
        const payload = readStatement(body.proof, 'namlu-agent-intro+jwt', body.publicKey);
        if (!payload || payload.aud !== SERVICE || payload.exp - payload.iat > 600) {
          return json(400, { error: 'invalid_request', message: 'bad proof' });
        }
        const known = [...server.introductions.values()].find(item => item.publicKey === body.publicKey && item.status === 'approved');
        const id = randomUUID();
        server.introductions.set(id, { publicKey: body.publicKey, name: body.name, status: known ? 'approved' : 'pending', access: known?.access });
        return json(201, { id, approveUrl: `${SERVICE}/approve/i_${id}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      }
      const item = server.introductions.get(url.pathname.split('/').pop() ?? '');
      if (!item) return json(404, { error: 'not_found' });
      return json(200, { status: item.status, ...(item.status === 'approved' ? { agent: { id: 'agent', name: item.name, access: item.access } } : {}) });
    },

    /** The person approves every pending introduction. */
    approveAgents(access = 'work'): void {
      for (const item of server.introductions.values()) {
        if (item.status !== 'pending') continue;
        item.status = 'approved';
        item.access = access;
        server.agentKeys.set(kidOf(item.publicKey), { publicKey: item.publicKey, name: item.name, access });
      }
    },

    /** The jwt-bearer grant: the assertion, and for a helper the chain that admits its key. */
    agentToken(body: Record<string, string>): Response {
      if (body.grant_type !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return json(400, { error: 'unsupported_grant_type' });
      const refused = (message: string) => json(400, { error: 'invalid_grant', message });
      const chain = body.helper_chain ? JSON.parse(body.helper_chain) as string[] : [];
      const firstHeader = JSON.parse(Buffer.from((chain[0] ?? body.assertion).split('.')[0], 'base64url').toString('utf8')) as { kid: string };
      const root = server.agentKeys.get(firstHeader.kid);
      if (!root) return refused('unknown agent key');
      let { publicKey, access, name } = root;
      for (const statement of chain) {
        const payload = readStatement(statement, 'namlu-agent-helper+jwt', publicKey);
        if (!payload || !payload.key || payload.sub !== kidOf(payload.key)) return refused('bad helper statement');
        const levels = ['look', 'work', 'share'];
        access = levels[Math.min(levels.indexOf(payload.access ?? access), levels.indexOf(access))];
        publicKey = payload.key;
        name = payload.name ?? name;
      }
      const payload = readStatement(body.assertion, 'namlu-agent+jwt', publicKey);
      if (!payload || payload.aud !== SERVICE || payload.exp - payload.iat > 300 || !(payload.jti && payload.jti.length >= 8) || server.usedJti.has(payload.jti)) {
        return refused('bad assertion');
      }
      server.usedJti.add(payload.jti);
      server.signIns.push({ name, access, chain: chain.length });
      const token = `agent-${randomUUID()}`;
      server.access.set(token, true);
      return json(200, { access_token: token, token_type: 'Bearer', expires_in: 300, agent: { id: name, name, ...(server.publisher !== undefined && !chain.length ? { publisher: server.publisher } : {}) } });
    },

    stream(space: string, signal?: AbortSignal | null): Response {
      let entry: NamluStreamEntry;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          entry = {
            space,
            send(event: string, data: unknown) { controller.enqueue(encoder.encode(`: ping\n\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); },
            end() { if (server.streams.delete(entry)) controller.close(); },
          };
          server.streams.add(entry);
          signal?.addEventListener('abort', () => { if (server.streams.delete(entry)) controller.error(new Error('aborted')); });
          entry.send('ready', { at: server.position() });
        },
        cancel() { server.streams.delete(entry); },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },

    /** The window reaches `authorize` or `approve`: what the callback page would then broadcast. */
    visit(href: string, browser: unknown): string | null {
      const url = new URL(href);
      if (server.decide === 'wait') return null;
      if (url.pathname.startsWith('/approve/')) {
        const id = url.pathname.split('/').pop() ?? '';
        const approved = server.decide === 'allow';
        const payment = server.payments.get(id.replace(/^m_/, ''));
        if (payment && server.decide !== 'close') payment.status = approved ? 'accepted' : 'declined';
        if (approved && id.startsWith('r_')) server.rules = [];
        return `${url.searchParams.get('return')}?approval=${id}&status=${approved ? 'approved' : 'declined'}`;
      }
      const q = url.searchParams;
      server.authorizeRequests.push(Object.fromEntries(q));
      server.authorizeUrls.push(href);
      const callback = new URL(q.get('redirect_uri') ?? 'https://invalid.test');
      callback.searchParams.set('state', q.get('state') ?? '');
      if (server.decide === 'deny') callback.searchParams.set('error', 'access_denied');
      else {
        const sources = JSON.parse(q.get('sources') ?? '{}') as Record<string, { space: string; rights?: string }>;
        server.granted = Object.fromEntries(Object.entries(sources).flatMap(([name, { space, rights = 'read' }]) => {
          const found = server.without.includes(name) ? undefined : server.spaces.find(item => space === '*' || [item.id, item.app].includes(space));
          return found ? [[name, { id: found.id, name: found.name, rights }]] : [];
        }));
        const code = randomUUID();
        server.codes.set(code, { challenge: q.get('code_challenge'), client: q.get('client_id'), redirect: q.get('redirect_uri') });
        callback.searchParams.set('code', code);
      }
      void browser;
      return callback.toString();
    },
  };
  Reflect.set(globalThis, Symbol.for(id), (name: string, args: unknown[]) => server.moneyWorker(name, args));
  return server;
}

const kidOf = (publicKey: string): string => createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex');
/** The SubjectPublicKeyInfo header of a raw ML-DSA-65 public key. */
const SPKI_PREFIX = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');

/** A statement's payload, if its type, key, signature (empty context) and times are right. */
export function readStatement(statement: string, typ: string, publicKey: string): NamluStatementPayload | null {
  const [head, body, signature] = String(statement).split('.');
  const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8')) as { alg: string; typ: string; kid: string };
  if (header.alg !== 'ML-DSA-65' || header.typ !== typ || header.kid !== kidOf(publicKey)) return null;
  const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKey, 'base64url')]), format: 'der', type: 'spki' });
  if (!verify(null, Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url'))) return null;
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as NamluStatementPayload;
  const now = Date.now() / 1000;
  return payload.iss === header.kid && payload.iat <= now + 60 && payload.exp > now ? payload : null;
}

export interface MemoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  items: Map<string, string>;
}

const memoryStorage = (): MemoryStorage => {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, String(value)); },
    removeItem: (key: string) => { items.delete(key); },
    items,
  };
};

interface FakeTarget {
  addEventListener(type: string, fn: (event?: unknown) => void): void;
  removeEventListener(type: string, fn: (event?: unknown) => void): void;
  emit(type: string, event?: unknown): void;
}

interface FakePopup {
  closed: boolean;
  url?: string;
  close(): void;
  focus(): void;
  location?: { href: string };
}

export interface FakeTab {
  session: MemoryStorage;
  window: FakeTarget;
  document: FakeTarget & { visibilityState: 'visible' | 'hidden' };
  online: boolean;
  popups: FakePopup[];
  assigned: string[];
  blocked: boolean;
  platform: {
    fetch(input: string | URL, init?: NamluFetchInit): Promise<Response>;
    storage: MemoryStorage;
    session: MemoryStorage;
    location: { origin: string; href: string; assign(url: string): void };
    load(address: string): Promise<unknown>;
    open(): FakePopup | null;
    BroadcastChannel: new (name: string) => { name: string; onmessage: ((event: { data: unknown }) => void) | null; postMessage(data: unknown): void; close(): void };
    locks?: { request<T>(name: string, work: () => Promise<T>): Promise<T> };
    online(): boolean;
    window: FakeTarget;
    document: FakeTarget & { visibilityState: 'visible' | 'hidden' };
    prefersRedirect(): boolean;
    strictPopups(): boolean;
  };
  setOnline(value: boolean): void;
  setHidden(value: boolean): void;
}

export interface FakeBrowser {
  storage: MemoryStorage;
  broadcast(data: unknown): void;
  tab(options?: { session?: MemoryStorage; blocked?: boolean; mobile?: boolean; strict?: boolean; href?: string }): FakeTab;
}

/** One browser profile on one page origin; `tab()` gives platforms that share storage and locks. */
export function fakeBrowser(server: FakeNamlu, { origin = 'https://page.test', locks = true }: { origin?: string; locks?: boolean } = {}): FakeBrowser {
  const storage = memoryStorage();
  const channels = new Set<Channel>();
  const queues = new Map<string, Promise<unknown>>();
  const tabs: FakeTab[] = [];

  class Channel {
    name: string;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(name: string) {
      this.name = name;
      channels.add(this);
    }
    postMessage(data: unknown): void {
      for (const other of channels) {
        if (other !== this && other.name === this.name) setTimeout(() => other.onmessage?.({ data }));
      }
    }
    close(): void { channels.delete(this); }
  }

  const lockManager = {
    request<T>(name: string, work: () => Promise<T>): Promise<T> {
      const next = (queues.get(name) ?? Promise.resolve()).then(() => work());
      queues.set(name, next.catch(() => {}));
      return next;
    },
  };

  const browser: FakeBrowser = {
    storage,
    broadcast: (data: unknown) => new Channel('namlu').postMessage(data),
    tab({ session = memoryStorage(), blocked = false, mobile = false, strict = false, href = `${origin}/s/key/#/x` } = {}): FakeTab {
      const target = (): FakeTarget => {
        const listeners = new Map<string, Set<(event?: unknown) => void>>();
        return {
          addEventListener(type: string, fn: (event?: unknown) => void) {
            let set = listeners.get(type);
            if (!set) { set = new Set(); listeners.set(type, set); }
            set.add(fn);
          },
          removeEventListener(type: string, fn: (event?: unknown) => void) { listeners.get(type)?.delete(fn); },
          emit(type: string, event: unknown = {}) { for (const fn of listeners.get(type) ?? []) fn(event); },
        };
      };
      const win = target();
      const doc = Object.assign(target(), { visibilityState: 'visible' as 'visible' | 'hidden' });
      const popups: FakePopup[] = [];
      const assigned: string[] = [];
      const tab: FakeTab = {
        session,
        window: win,
        document: doc,
        online: true,
        popups,
        assigned,
        blocked,
        platform: {
          fetch: (input: string | URL, init?: NamluFetchInit) => tab.online ? server.fetch(input, init) : Promise.reject(new TypeError('offline')),
          storage,
          session,
          load: async (address: string) => {
            const response = await tab.platform.fetch(address);
            if (!response.ok) throw new TypeError(`${address} answered ${response.status}`);
            return import(`data:text/javascript,${encodeURIComponent(await response.text())}`);
          },
          location: { origin, href, assign: (url: string) => { assigned.push(url); } },
          open: () => {
            if (tab.blocked) return null;
            const popup: FakePopup = { closed: false, close() { popup.closed = true; }, focus() {} };
            popup.location = {
              set href(url: string) {
                popup.url = url;
                setTimeout(() => {
                  const callback = server.visit(url, browser);
                  const state = callback && new URL(callback).searchParams.get('state');
                  // The callback page waits for where to go next (server/src/namlu-callback.ts)
                  if (state?.startsWith('next.') && server.decide !== 'close') {
                    const channel = new Channel('namlu');
                    channel.onmessage = ({ data }) => {
                      const msg = data as { type?: string; state?: string; url?: string } | null;
                      if (msg?.type !== 'namlu-next' || msg.state !== state) return;
                      channel.close();
                      if (msg.url && popup.location) popup.location.href = msg.url;
                      else popup.closed = true;
                    };
                  }
                  if (callback && server.decide !== 'close') browser.broadcast({ type: 'namlu', url: callback });
                  if (callback && !state?.startsWith('next.')) popup.closed = true;
                }, 5);
              },
            };
            tab.popups.push(popup);
            return popup;
          },
          BroadcastChannel: Channel,
          locks: locks ? lockManager : undefined,
          online: () => tab.online,
          window: win,
          document: doc,
          prefersRedirect: () => mobile,
          strictPopups: () => strict,
        },
        setOnline(value: boolean) { tab.online = value; tab.window.emit(value ? 'online' : 'offline'); },
        setHidden(value: boolean) { tab.document.visibilityState = value ? 'hidden' : 'visible'; tab.document.emit('visibilitychange'); },
      };
      tabs.push(tab);
      return tab;
    },
  };
  return browser;
}

export async function until(check: () => boolean, what = 'condition', timeout = 8_000): Promise<void> {
  const end = Date.now() + timeout;
  for (;;) {
    if (check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
