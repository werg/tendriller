/**
 * A Namlu service in memory, following the pages protocol (discovery, PKCE connect, rotating
 * refresh tokens with a grace period, query, change stream, page, rules, agents), and browsers to
 * drive the page client against it. `session` stands for a page's Worker with its money.
 */
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';

export const SERVICE = 'https://namlu.test';
export const GATEWAY = 'https://spaces.namlu.test';
export const TRIPS = '11111111-1111-4111-8111-111111111111';
export const HOME = '22222222-2222-4222-8222-222222222222';
/** In a Space a member owns rows under a per-Space alias, which is not their principal. */
export const OWNER = '33333333-3333-4333-8333-333333333333';
export const PRINCIPAL = '44444444-4444-4444-8444-444444444444';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function fakeNamlu() {
  const server = {
    spaces: [{ id: TRIPS, name: 'Trips', app: 'trips' }, { id: HOME, name: 'Home' }],
    /** What the person allowed, by the page's names; those in `without` they leave out. */
    granted: {}, without: [],
    codes: new Map(), access: new Map(), refreshTokens: new Map(), streams: new Set(), payments: new Map(),
    log: [], extras: [], grants: [], rows: { [TRIPS]: [{ id: 1 }], [HOME]: [] }, tables: ['trips.bookings'],
    connection: 'connection-1', money: [{ name: 'ku', ledger: { logId: 'f'.repeat(64), domain: 'ledger' }, unit: 'e'.repeat(64), decimals: 0, service: 'https://logs.test' }],
    allowance: 0, worker: [], holds: new Map(), ended: false, password: 'pw:\\secret-password', introductions: new Map(), agentKeys: new Map(), usedJti: new Set(), signIns: [], delay: 0, rules: [], authorizeRequests: [], authorizeUrls: [],
    /** Where Namlu says it is, and how it counts changes. */
    /** Whether answers say their position. */
    listening: true,
    gateway: GATEWAY, run: 'run1', changes: 0, position() { return `${server.run}.${server.changes}`; },
    /** Awaited before a request is answered, and once its answer is read (`held`), by the end of its path. */
    before: {}, held: {},
    /** What a person does on Namlu's screen: 'allow', 'deny', 'close' or 'wait'. */
    decide: 'allow',
    /** The handle an admitted agent may publish under; undefined: it may not. */
    publisher: undefined, components: new Map(), pageFiles: new Map(),

    issue() {
      const access = `at-${randomUUID()}`, refresh = `rt-${randomUUID()}`;
      server.access.set(access, true);
      server.refreshTokens.set(refresh, { used: 0 });
      return { access_token: access, token_type: 'Bearer', expires_in: 300, refresh_token: refresh, scope: 'namlu:page', connection: server.connection, sources: server.granted };
    },
    expireAccess() { server.access.clear(); },
    notify(space, tables) { server.changes += 1; for (const stream of server.streams) if (stream.space === space) stream.send('changes', { tables, at: server.position() }); },
    dropStreams() { for (const stream of [...server.streams]) stream.end(); },
    count(path) { return server.log.filter(entry => entry.path.endsWith(path)).length; },

    async fetch(input, init = {}) {
      const url = new URL(input);
      const method = init.method ?? 'GET';
      const bearer = /^Bearer (.+)$/.exec(init.headers?.authorization ?? '')?.[1];
      const body = init.body === undefined ? undefined : init.headers['content-type'] === 'application/json' ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body));
      server.log.push({ method, path: url.pathname, origin: url.origin, body, bearer, search: url.search });
      await server.before[url.pathname.split('/').pop()]?.(url);
      if (server.delay) await new Promise(resolve => setTimeout(resolve, server.delay));
      if (url.pathname === '/.well-known/namlu.json') {
        return json(200, { issuer: SERVICE, gateway: server.gateway, authorize: `${SERVICE}/oauth/authorize`, token: `${SERVICE}/oauth/token`, approve: `${SERVICE}/approve`, money: server.money });
      }
      if (server.pageFiles.has(url.href)) return json(200, server.pageFiles.get(url.href));
      if (url.origin !== SERVICE && url.origin !== server.gateway) return server.elsewhere?.() ?? json(404, { error: 'not_found' });
      if (url.pathname === '/oauth/token') return server.token(body);
      if (url.pathname === '/catalog/components') return json(200, { components: [...server.components.values()].filter(item => item.title.includes(url.searchParams.get('q') ?? '')), next: 'more' });
      if (url.pathname.startsWith('/agents')) return server.agents(url, method, body);
      if (!server.access.has(bearer)) return json(401, { error: 'invalid_token' });
      if (url.pathname === '/spaces') return json(200, { spaces: server.spaces });
      if (url.pathname.startsWith('/catalog/components/') && method === 'PUT') {
        const name = url.pathname.split('/').pop();
        server.components.set(name, { name, publisher: server.publisher, ...body });
        return json(201, server.components.get(name));
      }
      const space = /^\/spaces\/([^/]+)\/(query|changes|token)$/.exec(url.pathname);
      if (space) {
        const [, id, what] = space;
        if (!server.spaces.some(item => item.id === id)) return json(404, { error: 'unknown_space' });
        if (what === 'changes') return server.stream(id, init.signal);
        if (what === 'token') {
          return json(200, { token: server.password, expiresAt: new Date(Date.now() + 300_000).toISOString(), spaceId: id,
            proxy: { host: 'db.namlu.test', port: 6432, database: id, sslmode: 'verify-full', connectionUri: `postgres://db.namlu.test:6432/${id}?sslmode=verify-full` } });
        }
        if (server.failQuery) return json(server.failQuery.status, server.failQuery.body);
        const answer = json(200, {
          results: body.statements.map(statement => {
            const rows = server.answer?.(statement, id) ?? (statement.sql.includes('namlu.extras') ? server.extraRows(statement) : server.rows[id]);
            const result = { command: 'SELECT', rowCount: server.rows[id].length }, tag = createHash('sha256').update(JSON.stringify(rows)).digest('base64url').slice(0, 22);
            return !body.readOnly ? { ...result, rows } : statement.tag === tag ? { ...result, tag } : { ...result, tag, rows };
          }),
          ...(body.readOnly ? { tables: server.tables, at: server.listening ? server.position() : null } : {}),
        });
        await server.held.query?.();
        return answer;
      }
      if (url.pathname === '/page' && method === 'DELETE') { server.refreshTokens.clear(); server.access.clear(); return new Response(null, { status: 204 }); }
      if (url.pathname === '/page/rules') return json(200, { pending: server.rules, approveUrl: `${SERVICE}/approve/r_${url.searchParams.get('space')}` });
      return json(404, { error: 'not_found' });
    },

    /** What the page's Worker answers for `namlu.money`: it asks Namlu, with the tab's token, and says when it needs one. */
    session: {
      extensions: {
        async call(name, args = []) {
          server.worker.push({ name, args });
          if (name === 'money.forget') return undefined;
          const [whose, given] = args;
          if (!server.access.has(whose.token)) throw Object.assign(new Error('a token is needed'), { code: 'token_needed' });
          const put = (id, state) => { if (!server.payments.has(id)) server.payments.set(id, state); return server.payments.get(id); };
          const waiting = id => ({ status: 'approval', approveUrl: `${SERVICE}/approve/m_${id}` });
          if (name === 'money.offer') {
            if (given.again && server.payments.get('offer')?.status !== 'approval') server.payments.delete('offer');
            const { status, approveUrl } = put('offer', waiting('offer'));
            return { status: status === 'accepted' ? 'signed' : status, ...(status === 'approval' ? { approveUrl } : {}) };
          }
          if (name === 'money.pay') return put(given.id, { id: given.id, from: null, to: given.to, amount: given.amount, ...(given.amount <= server.allowance ? { status: 'accepted' } : waiting(given.id)) });
          if (name === 'money.holds') return [...server.holds.values()].filter(hold => given ? hold.reference === given && (hold.open || !args[2]) : hold.open);
          if (name === 'money.capture' || name === 'money.release') {
            const amount = name === 'money.capture' ? args[2] : 0, question = `keep-${amount}`;
            return { ...server.holds.get(given), ...put(question, waiting(question)), question };
          }
          if (name === 'money.findHold') {
            const hold = server.holds.get(given), asked = server.payments.get(args[2]);
            return hold && { ...hold, ...(asked ? { ...asked, open: asked.status !== 'accepted', question: args[2] } : {}) };
          }
          if (name === 'money.payment') return server.payments.get(given) ?? null;
          if (name === 'money.resolve') return 'a'.repeat(64);
          throw new Error(`no ${name} here`);
        },
      },
    },

    /** The statements `extras` sends, against rows owned under `OWNER`. */
    extraRows({ sql, params }) {
      const self = sql.includes('namlu.owner_self()') ? OWNER : sql.includes('namlu.principal()') ? PRINCIPAL : null;
      if (/^\s*insert into namlu\.extras/.test(sql)) {
        const [app, collection, key, value] = params;
        const row = server.extras.find(item => item.owner === OWNER && item.app === app && item.collection === collection && item.key === key);
        if (row) row.value = JSON.parse(value);
        else server.extras.push({ id: randomUUID(), owner: OWNER, app, collection, key, value: JSON.parse(value) });
        return [];
      }
      // `share` puts the grantee, role and capabilities before the row's address.
      const [app, collection, key, owner] = sql.includes('namlu.grant_to') ? params.slice(-3) : params;
      const found = server.extras.filter(item => item.app === app && item.collection === collection
        && (key === undefined || item.key === key)
        && (!/nml_owner = (\$|namlu\.)/.test(sql.split(' where ')[1] ?? '') || item.owner === (self ?? owner)));
      if (sql.includes('namlu.grant_to')) return found.map(item => { server.grants.push({ row: item.id, person: params[0] }); return { grant_id: `g-${item.id}` }; });
      if (/^\s*delete/.test(sql)) { server.extras = server.extras.filter(item => !found.includes(item)); return []; }
      if (sql.includes(' as mine')) return found.map(item => ({ key: item.key, value: item.value, owner: item.owner, mine: item.owner === self }));
      return found.map(item => ({ value: item.value }));
    },

    token(body) {
      if (server.ended) return json(400, { error: 'invalid_grant' });
      if (body.grant_type === 'authorization_code') {
        const code = server.codes.get(body.code);
        server.codes.delete(body.code);
        const challenge = createHash('sha256').update(body.code_verifier ?? '').digest('base64url');
        if (!code || code.challenge !== challenge || code.client !== body.client_id || code.redirect !== body.redirect_uri) return json(400, { error: 'invalid_grant' });
        return json(200, server.issue());
      }
      if (body.grant_type === 'refresh_token') {
        const token = server.refreshTokens.get(body.refresh_token);
        // Rotation with a grace period: two refreshes at once both succeed, a late reuse ends it.
        if (!token || token.used && Date.now() - token.used > 2_000) { server.ended = true; return json(400, { error: 'invalid_grant' }); }
        token.used ||= Date.now();
        return json(200, server.issue());
      }
      return server.agentToken ? server.agentToken(body) : json(400, { error: 'unsupported_grant_type' });
    },

    agents(url, method, body) {
      if (url.pathname === '/agents/introductions' && method === 'POST') {
        const payload = readStatement(body.proof, 'namlu-agent-intro+jwt', body.publicKey);
        if (!payload || payload.aud !== SERVICE || payload.exp - payload.iat > 600) return json(400, { error: 'invalid_request', message: 'bad proof' });
        const known = [...server.introductions.values()].find(item => item.publicKey === body.publicKey && item.status === 'approved');
        const id = randomUUID();
        server.introductions.set(id, { publicKey: body.publicKey, name: body.name, status: known ? 'approved' : 'pending', access: known?.access });
        return json(201, { id, approveUrl: `${SERVICE}/approve/i_${id}`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      }
      const item = server.introductions.get(url.pathname.split('/').pop());
      if (!item) return json(404, { error: 'not_found' });
      return json(200, { status: item.status, ...(item.status === 'approved' ? { agent: { id: 'agent', name: item.name, access: item.access } } : {}) });
    },

    /** The person approves every pending introduction. */
    approveAgents(access = 'work') {
      for (const item of server.introductions.values()) {
        if (item.status !== 'pending') continue;
        item.status = 'approved';
        item.access = access;
        server.agentKeys.set(kidOf(item.publicKey), { publicKey: item.publicKey, name: item.name, access });
      }
    },

    /** The jwt-bearer grant: the assertion, and for a helper the chain that admits its key. */
    agentToken(body) {
      if (body.grant_type !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return json(400, { error: 'unsupported_grant_type' });
      const refused = message => json(400, { error: 'invalid_grant', message });
      const chain = body.helper_chain ? JSON.parse(body.helper_chain) : [];
      const kid = JSON.parse(Buffer.from((chain[0] ?? body.assertion).split('.')[0], 'base64url')).kid;
      const root = server.agentKeys.get(kid);
      if (!root) return refused('unknown agent key');
      let { publicKey, access, name } = root;
      for (const statement of chain) {
        const payload = readStatement(statement, 'namlu-agent-helper+jwt', publicKey);
        if (!payload || payload.sub !== kidOf(payload.key)) return refused('bad helper statement');
        const levels = ['look', 'work', 'share'];
        access = levels[Math.min(levels.indexOf(payload.access ?? access), levels.indexOf(access))];
        ({ key: publicKey, name } = payload);
      }
      const payload = readStatement(body.assertion, 'namlu-agent+jwt', publicKey);
      if (!payload || payload.aud !== SERVICE || payload.exp - payload.iat > 300 || !(payload.jti?.length >= 8) || server.usedJti.has(payload.jti)) return refused('bad assertion');
      server.usedJti.add(payload.jti);
      server.signIns.push({ name, access, chain: chain.length });
      const token = `agent-${randomUUID()}`;
      server.access.set(token, true);
      return json(200, { access_token: token, token_type: 'Bearer', expires_in: 300, agent: { id: name, name, ...(server.publisher !== undefined && !chain.length ? { publisher: server.publisher } : {}) } });
    },

    stream(space, signal) {
      let entry;
      const body = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          entry = {
            space,
            send(event, data) { controller.enqueue(encoder.encode(`: ping\n\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); },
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
    visit(href, browser) {
      const url = new URL(href);
      if (server.decide === 'wait') return null;
      if (url.pathname.startsWith('/approve/')) {
        const id = url.pathname.split('/').pop();
        const approved = server.decide === 'allow';
        const payment = server.payments.get(id.replace(/^m_/, ''));
        if (payment && server.decide !== 'close') payment.status = approved ? 'accepted' : 'declined';
        if (approved && id.startsWith('r_')) server.rules = [];
        return `${url.searchParams.get('return')}?approval=${id}&status=${approved ? 'approved' : 'declined'}`;
      }
      const q = url.searchParams;
      server.authorizeRequests.push(Object.fromEntries(q));
      server.authorizeUrls.push(href);
      const callback = new URL(q.get('redirect_uri'));
      callback.searchParams.set('state', q.get('state'));
      if (server.decide === 'deny') callback.searchParams.set('error', 'access_denied');
      else {
        server.granted = Object.fromEntries(Object.entries(JSON.parse(q.get('sources'))).flatMap(([name, { space, rights = 'read' }]) => {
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
  return server;
}

const kidOf = publicKey => createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex');
/** The SubjectPublicKeyInfo header of a raw ML-DSA-65 public key. */
const SPKI_PREFIX = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');

/** A statement's payload, if its type, key, signature (empty context) and times are right. */
export function readStatement(statement, typ, publicKey) {
  const [head, body, signature] = String(statement).split('.');
  const header = JSON.parse(Buffer.from(head, 'base64url'));
  if (header.alg !== 'ML-DSA-65' || header.typ !== typ || header.kid !== kidOf(publicKey)) return null;
  const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(publicKey, 'base64url')]), format: 'der', type: 'spki' });
  if (!verify(null, Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url'))) return null;
  const payload = JSON.parse(Buffer.from(body, 'base64url'));
  const now = Date.now() / 1000;
  return payload.iss === header.kid && payload.iat <= now + 60 && payload.exp > now ? payload : null;
}

const memoryStorage = () => {
  const items = new Map();
  return { getItem: key => items.get(key) ?? null, setItem: (key, value) => { items.set(key, String(value)); }, removeItem: key => { items.delete(key); }, items };
};

/** One browser profile on one page origin; `tab()` gives platforms that share storage and locks. */
export function fakeBrowser(server, { origin = 'https://page.test', locks = true } = {}) {
  const storage = memoryStorage();
  const channels = new Set();
  const queues = new Map();
  const tabs = [];
  class Channel {
    constructor(name) { this.name = name; this.onmessage = null; channels.add(this); }
    postMessage(data) { for (const other of channels) if (other !== this && other.name === this.name) setTimeout(() => other.onmessage?.({ data })); }
    close() { channels.delete(this); }
  }
  const lockManager = {
    request(name, work) {
      const next = (queues.get(name) ?? Promise.resolve()).then(() => work());
      queues.set(name, next.catch(() => {}));
      return next;
    },
  };
  const browser = {
    storage,
    broadcast: data => new Channel('namlu').postMessage(data),
    tab({ session = memoryStorage(), blocked = false, mobile = false, strict = false, href = `${origin}/s/key/#/x` } = {}) {
      const target = () => {
        const listeners = new Map();
        return {
          addEventListener(type, fn) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)).add(fn); },
          removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
          emit(type, event = {}) { for (const fn of listeners.get(type) ?? []) fn(event); },
        };
      };
      const tab = {
        session, window: target(), document: Object.assign(target(), { visibilityState: 'visible' }), online: true,
        popups: [], assigned: [], blocked,
      };
      tab.platform = {
        fetch: (input, init) => tab.online ? server.fetch(input, init) : Promise.reject(new TypeError('offline')),
        storage, session,
        location: { origin, href, assign: url => tab.assigned.push(url) },
        open: () => {
          if (tab.blocked) return null;
          const popup = { closed: false, close() { popup.closed = true; }, focus() {} };
          popup.location = {
            set href(url) {
              popup.url = url;
              setTimeout(() => {
                const callback = server.visit(url, browser);
                const state = callback && new URL(callback).searchParams.get('state');
                // The callback page waits for where to go next (server/src/namlu-callback.ts)
                if (state?.startsWith('next.') && server.decide !== 'close') {
                  const channel = new Channel('namlu');
                  channel.onmessage = ({ data }) => {
                    if (data?.type !== 'namlu-next' || data.state !== state) return;
                    channel.close();
                    if (data.url) popup.location.href = data.url; else popup.closed = true;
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
        window: tab.window, document: tab.document,
        prefersRedirect: () => mobile,
        strictPopups: () => strict,
      };
      tab.setOnline = value => { tab.online = value; tab.window.emit(value ? 'online' : 'offline'); };
      tab.setHidden = value => { tab.document.visibilityState = value ? 'hidden' : 'visible'; tab.document.emit('visibilitychange'); };
      tabs.push(tab);
      return tab;
    },
  };
  return browser;
}

export async function until(check, what = 'condition', timeout = 8_000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
