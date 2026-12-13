// Verified observations between pages (`observations.*`, `outbox.*`): Chronolog's
// `app.observations` and `app.outbox` on the page's log application session, served by the page's
// owner (the browser Worker, the agent's native page) beside its other extensions.
//
// - A page **exports** a projection of one of its domains (`defineExport`), on the device that
//   shares it. `share(name)` returns a packet: a certificate and every node its replay needs (the
//   signed facts, the genesis, the programs). Anyone verifies it with nothing else
//   (`verifyPageObservation`, the static verifier at `/verify/`).
// - A **public** page delivers through its own log: `outbox.install()` binds the outbox topic in a
//   public domain (an administrator, once) and `outbox.send(name, targetLogId)` writes one delivery
//   fact and publishes the packet's nodes as public content of the page log.
// - A receiving page **connects** a name to what it expects of a source (`connect`) and, given the
//   source page's address, **follows** it: it reads the source log as any visitor can (a throwaway
//   reader key, credentials omitted), takes the deliveries addressed to it, and verifies each packet
//   on this device. The source's log service is an untrusted store: it can withhold, never alter.
// - `get(name)` is this device's verdict: `verified`, `behind`, `incomparable`, `pending` or
//   `conflict`, with the result and its evidence (`replay`, or `sequence-proof`).
//
// Packets cross the port as text (`chronolog-page-observation-packet/v1`), so a page can offer them
// as a download, a paste or an MCP result unchanged. Evidence is per device: each device verifies
// for itself, and no device writes a verdict into a log for others to trust.

const refused = (code, message) => Object.assign(Error(message), { code });
const HEX64 = /^[0-9a-f]{64}$/u;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const FOLLOW_INTERVAL_MS = 60_000;
const library = () => import('@chronolog/peer-session/log-service');

/** A page address as the follower reads it: `https://…/` with its trailing slash. */
export function observationPageUrl(raw) {
  let url;
  try { url = new URL(String(raw ?? '')); } catch { throw refused('OBSERVATION_PAGE_INVALID', 'A source page is named by its https:// address.'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && /^(?:localhost|127\.0\.0\.1|\[::1\])$/u.test(url.hostname))) {
    throw refused('OBSERVATION_PAGE_INVALID', 'A source page is named by its https:// address.');
  }
  url.hash = ''; url.search = '';
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

/**
 * Normalize a declared export (`{ name, domain?, topic, path? }` or `{ name, domain?, topic, query }`)
 * to `{ name, domain, projection }`. `domain` defaults to the domain that holds `topic`.
 */
export function normalizeObservationExport(app, raw) {
  if (!raw || typeof raw !== 'object' || !NAME.test(String(raw.name ?? ''))) throw refused('OBSERVATION_EXPORT_INVALID', 'An export has a name (letters, digits, . _ -) and a projection.');
  const projection = raw.projection ?? (Object.hasOwn(raw, 'query')
    ? { kind: 'query', topic: raw.topic, input: raw.query ?? null }
    : { kind: 'json-path', topic: raw.topic, path: Array.isArray(raw.path) ? raw.path : [] });
  if (!projection || typeof projection.topic !== 'string') throw refused('OBSERVATION_EXPORT_INVALID', `Export ${raw.name} names no topic.`);
  const domain = typeof raw.domain === 'string' ? raw.domain : app.session.domainOfTopic(projection.topic);
  if (!domain || !app.genesis.domains.some(d => d.domain === domain)) throw refused('OBSERVATION_EXPORT_DOMAIN', `Topic ${projection.topic} is in none of this page's domains.`);
  return { name: raw.name, domain, projection };
}

/** The first public domain of the page's log (where an outbox can live), or null on a private page. */
export function publicDomainOf(genesis) {
  return genesis.domains.find(d => d.label === 'public' && d.isDefaultDomain)?.domain ?? genesis.domains.find(d => d.label === 'public')?.domain ?? null;
}

const plainVerdict = verdict => JSON.parse(JSON.stringify({
  id: verdict.id, source: verdict.source, domain: verdict.domain, projection: verdict.projection, result: verdict.result,
  coverage: { count: verdict.coverage.count, digest: verdict.coverage.digest }, evidence: verdict.evidence,
}));

/**
 * The owner extensions for observations. `declared` (a template's `observations` declaration:
 * `{ exports: [...], connections: [...], outbox: true | '<domain>' }`) is applied once the session is
 * open: exports are defined on this device, connections connected and followed, and an
 * administrator installs the outbox. Returns `{ methods, access, subscribe, ready, close }`.
 */
export function observationExtensions(app, { declared = null, store = null, fetch: doFetch = globalThis.fetch, followIntervalMs = FOLLOW_INTERVAL_MS } = {}) {
  if (!app?.observations || !app?.outbox) {
    // A session without page observations (a stand-in in a test, an older pin): nothing to serve
    return { methods: {}, access: {}, subscribe: () => () => {}, ready: Promise.resolve(), close: async () => {} };
  }
  const followers = new Map();
  const listeners = new Set();
  let closed = false;
  const changed = () => { for (const listener of listeners) { try { listener({ topic: 'observations' }); } catch { /* A listener's failure is its own. */ } } };
  const stopChanges = app.observations.onChange(changed);

  // Where each connection's source page lives, kept in the device's store beside the session's
  // own state (`store`; in memory when none is given)
  const pagesKey = `tendriller/${app.genesis.logId}/observation-pages`;
  let memory = {};
  const pages = async () => {
    if (!store) return { ...memory };
    const raw = await store.get(pagesKey).catch(() => null);
    return raw ? JSON.parse(new TextDecoder().decode(raw)) : {};
  };
  const setPages = async value => {
    if (!store) { memory = { ...value }; return; }
    await store.put(pagesKey, new TextEncoder().encode(JSON.stringify(value)));
  };

  /** Follow `name`'s source page: read its log with a throwaway key and take its deliveries to this page. */
  const follow = async name => {
    const connection = (await app.observations.connections()).find(c => c.name === name);
    const page = (await pages())[name];
    if (!connection || !page) throw refused('OBSERVATION_NOT_FOLLOWED', `Connection ${name} names no source page to follow.`);
    let follower = followers.get(name);
    if (follower && follower.source === connection.source && follower.page === page) {
      const delivered = await follower.handle.poll();
      return { name, delivered, rejected: [...follower.handle.rejected].map(([certificate, error]) => ({ certificate, error })) };
    }
    await follower?.handle.stop().catch(() => {});
    followers.delete(name);
    const { connectLogService } = await library();
    const host = connectLogService(new URL('_tendril/log', page).href, {
      fetch: (input, init = {}) => doFetch(input, { ...init, credentials: 'omit', cache: 'no-store' }),
      webSocket: false,
      pullByGet: true,
    });
    const genesis = await host.genesisOf(connection.source);
    // The reader checks the genesis against the log id again; this names the failure for the page
    if (!genesis || genesis.logId !== connection.source) throw refused('OBSERVATION_SOURCE_MISMATCH', 'That page serves another log than the connection names.');
    if (!publicDomainOf(genesis)) throw refused('OBSERVATION_SOURCE_PRIVATE', 'That page is private: it delivers packets directly, not through a public outbox.');
    const handle = await app.observations.follow({ genesis, host, ...(followIntervalMs > 0 ? { intervalMs: followIntervalMs } : {}) });
    if (closed) { await handle.stop(); throw refused('OBSERVATIONS_CLOSED', 'The page session closed.'); }
    followers.set(name, { source: connection.source, page, handle });
    return { name, delivered: null, rejected: [...handle.rejected].map(([certificate, error]) => ({ certificate, error })) };
  };

  const connect = async input => {
    if (!input || typeof input !== 'object') throw refused('OBSERVATION_CONNECTION_INVALID', 'A connection names a source log, a projection and optionally its page.');
    if (!NAME.test(String(input.name ?? '')) || !HEX64.test(String(input.source ?? ''))) {
      throw refused('OBSERVATION_CONNECTION_INVALID', 'A connection has a name and the source page\'s 64-hex log id.');
    }
    const page = input.page === undefined || input.page === null ? null : observationPageUrl(input.page);
    const connection = await app.observations.connect({
      // A page's own topics fold in its `app` domain; `null` expects a proof (no source domain)
      name: input.name, source: input.source, domain: input.domain === undefined ? 'app' : input.domain,
      projection: input.projection ?? (Object.hasOwn(input, 'query') ? { kind: 'query', topic: input.topic, input: input.query ?? null } : { kind: 'json-path', topic: input.topic, path: input.path ?? [] }),
    });
    const known = await pages();
    if (page) known[input.name] = page; else delete known[input.name];
    await setPages(known);
    if (page) await follow(input.name).catch(error => { changed(); throw error; });
    return { ...connection, page };
  };

  const methods = {
    'observations.exports': () => app.observations.exports(),
    'observations.defineExport': spec => app.observations.defineExport(normalizeObservationExport(app, spec)),
    'observations.withdrawExport': name => app.observations.withdrawExport(String(name)),
    /** A packet of the export's current result, as text: verify it anywhere. */
    'observations.share': async (name, options = {}) => {
      const { encodePageObservationPacket, pageObservationId } = await library();
      const packet = await app.observations.share(String(name), { evidence: options?.evidence === 'proof' ? 'proof' : 'replay' });
      return { name: String(name), certificate: pageObservationId(packet.certificate), source: packet.certificate.source, result: packet.certificate.result, packet: encodePageObservationPacket(packet) };
    },
    /** Verify a packet (text) on this device without keeping it. */
    'observations.verify': async text => {
      const { decodePageObservationPacket } = await library();
      return plainVerdict(await app.observations.verify(decodePageObservationPacket(String(text))));
    },
    /** Verify a packet (text) and keep it as this device's evidence of its source. */
    'observations.receive': async text => {
      const { decodePageObservationPacket } = await library();
      return plainVerdict(await app.observations.receive(decodePageObservationPacket(String(text))));
    },
    'observations.connect': connect,
    'observations.disconnect': async name => {
      const follower = followers.get(String(name));
      followers.delete(String(name));
      await follower?.handle.stop().catch(() => {});
      const known = await pages();
      delete known[String(name)];
      await setPages(known);
      await app.observations.disconnect(String(name));
    },
    'observations.connections': async () => {
      const known = await pages();
      return (await app.observations.connections()).map(c => ({ ...c, page: known[c.name] ?? null, following: followers.has(c.name) }));
    },
    /** This device's verdict for a connection, with the follower's refused deliveries. */
    'observations.get': async name => {
      const state = await app.observations.get(String(name));
      const follower = followers.get(String(name));
      return JSON.parse(JSON.stringify({ ...state, rejected: follower ? [...follower.handle.rejected].map(([certificate, error]) => ({ certificate, error })) : [] }));
    },
    'observations.evidence': async () => (await app.observations.evidence()).map(plainVerdict),
    'observations.follow': name => follow(String(name)),
    'outbox.install': async domain => {
      const target = typeof domain === 'string' && domain ? domain : publicDomainOf(app.genesis);
      if (!target) throw refused('OUTBOX_PRIVATE_PAGE', 'A private page has no public domain for an outbox: share packets directly.');
      await app.outbox.install(target);
      return { domain: target };
    },
    'outbox.send': async (name, target, options = {}) => {
      if (!HEX64.test(String(target ?? ''))) throw refused('OUTBOX_TARGET_INVALID', 'A delivery names the receiving page\'s 64-hex log id.');
      return app.outbox.send(String(name), String(target), { evidence: options?.evidence === 'proof' ? 'proof' : 'replay' });
    },
    'outbox.deliveries': target => app.outbox.deliveries(typeof target === 'string' && target ? target : undefined),
  };

  // Apply the declaration once the session is open: idempotent on every open of every device
  const ready = (async () => {
    if (declared && typeof declared === 'object') await applyDeclared();
    // Connections made at run time with a page address resume following
    const known = await pages();
    for (const name of Object.keys(known)) if (!followers.has(name)) await follow(name).catch(() => {});
  })().catch(() => {});

  async function applyDeclared() {
    const have = new Map((await app.observations.exports()).map(e => [e.name, JSON.stringify(e)]));
    for (const raw of declared.exports ?? []) {
      const spec = normalizeObservationExport(app, raw);
      if (have.get(spec.name) !== JSON.stringify({ name: spec.name, domain: spec.domain, projection: spec.projection })) await app.observations.defineExport(spec);
    }
    if (declared.outbox && app.can?.('admin')) {
      const domain = typeof declared.outbox === 'string' ? declared.outbox : publicDomainOf(app.genesis);
      if (domain && !app.session.authority?.latest().registers.bindings.has('chronolog.outbox')) await app.outbox.install(domain).catch(() => {});
    }
    for (const raw of declared.connections ?? []) {
      await connect(raw).catch(() => { /* The page shows the connection's state; the next open retries. */ });
    }
  }

  return {
    methods,
    access: {
      'observations.exports': 'read', 'observations.defineExport': 'write', 'observations.withdrawExport': 'write',
      'observations.share': 'read', 'observations.verify': 'read', 'observations.receive': 'read',
      'observations.connect': 'read', 'observations.disconnect': 'read', 'observations.connections': 'read',
      'observations.get': 'read', 'observations.evidence': 'read', 'observations.follow': 'read',
      'outbox.install': 'admin', 'outbox.send': 'write', 'outbox.deliveries': 'read',
    },
    subscribe(emit) { listeners.add(emit); return () => listeners.delete(emit); },
    ready,
    async close() {
      closed = true;
      stopChanges();
      listeners.clear();
      await Promise.all([...followers.values()].map(f => f.handle.stop().catch(() => {})));
      followers.clear();
    },
  };
}
