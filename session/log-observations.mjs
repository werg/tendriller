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
//   `conflict`, with the result, its evidence (`replay`, `page-proof` or `attested`) and the source's consent.
// - **Consent** is on the source's log, signed: an administrator declares which export may go to
//   which pages (`consent(name, to)`, or `to` in the declaration). Every shared certificate carries
//   a replay of it; receivers refuse a result the source did not consent to share with them.
// - **Proofs**: an export of a page program (`{ kind: 'page-sequence', program }`) is shared only
//   with a proof. The owner's agent proves it natively (`witnesses`, Chronolog's
//   `tools/prove-page-observation.mjs`, `attachProof`; the MCP tool `page_observation_prove` runs
//   all three), and receivers check it with the pinned verifier, never seeing the facts.
// - **Attestations** (Tier A, Chronolog docs/VERIFIABLE_SHARING.md): a page program over a key-group
//   domain is also shared at once, attested by members. The consent declares how many
//   (`consent(name, to, { quorum })`); each member's device evaluates the program over the facts it
//   holds and signs the result (`attest(name)`); a certificate shared with `{ evidence: 'attested' }`
//   carries those signatures, and receivers check them with the pinned attestation-quorum verifier
//   and the members' standing on the log. A proof, when the owner's agent has one, is delivered
//   beside it: nothing waits for it.
// - **Declared delivery**: a declared export with a `quorum` or `deliver` (`'self'` or page log ids)
//   is handled by every device after each change of its topic (a key-group export also of the
//   outbox, where the members' attestations arrive), at most once per window: a member device of a key-group domain attests, and delivers the attested result once the
//   quorum holds; a public domain's result is delivered as a replay (anyone checks the signed
//   facts), unless the export is declared `evidence: 'proof'`: that one is refused as a replay by
//   name and goes out with its proof. Nothing waits for the proof or for finality.
//
// Packets cross the port as text (`chronolog-page-observation-packet/v1`), so a page can offer them
// as a download, a paste or an MCP result unchanged. Evidence is per device: each device verifies
// for itself, and no device writes a verdict into a log for others to trust.

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').DomainLogGenesis} DomainLogGenesis */
/** @typedef {import('./log-primitives.mjs').Caught} Caught */
/** @typedef {import('./log-observations-types.mjs').ObservationExportDeclaration} ObservationExportDeclaration */
/** @typedef {import('./log-observations-types.mjs').ObservationConnectionDeclaration} ObservationConnectionDeclaration */
/** @typedef {import('./log-observations-types.mjs').ObservationsDeclaration} ObservationsDeclaration */
/** @typedef {import('./log-observations-types.mjs').ObservationProjection} ObservationProjection */
/** @typedef {import('./log-observations-types.mjs').ObservationVerdict} ObservationVerdict */
/** @typedef {import('./log-observations-types.mjs').ObservationState} ObservationState */
/** @typedef {import('./log-observations-types.mjs').SharedObservation} SharedObservation */
/** @typedef {import('./log-observations-types.mjs').FollowedObservations} FollowedObservations */
/** @typedef {import('./log-observations-types.mjs').ObservationMethods} ObservationMethods */
/** @typedef {import('./log-observations-types.mjs').ObservationExtensions} ObservationExtensions */

const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
const HEX64 = /^[0-9a-f]{64}$/u;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const FOLLOW_INTERVAL_MS = 60_000;
const ATTEST_WINDOW_MS = 1_500;
const OUTBOX_TOPIC = 'chronolog.outbox';
const library = () => import('@chronolog/peer-session/log-service');

/**
 * A page address as the follower reads it: `https://…/` with its trailing slash.
 * @param {string | URL} raw
 * @returns {string}
 */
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
 * `evidence: 'proof'` (a page program only) declares a proved export: it is never shared by replay.
 * @param {LogApplicationSession} app
 * @param {ObservationExportDeclaration} raw
 * @returns {Awaited<ReturnType<LogApplicationSession['observations']['defineExport']>>}
 */
export function normalizeObservationExport(app, raw) {
  if (!raw || typeof raw !== 'object' || !NAME.test(String(raw.name ?? ''))) throw refused('OBSERVATION_EXPORT_INVALID', 'An export has a name (letters, digits, . _ -) and a projection.');
  // `topic` is checked below, and Chronolog checks the projection when the export is defined
  const projection = raw.projection ?? /** @type {ObservationProjection} */ (Object.hasOwn(raw, 'query')
    ? { kind: 'query', topic: raw.topic, input: raw.query ?? null }
    : { kind: 'json-path', topic: raw.topic, path: Array.isArray(raw.path) ? raw.path : [] });
  // A proved program names no topic of its own: `topic` (or `domain`) says which domain it covers
  const topic = projection?.kind === 'page-sequence' ? raw.topic : projection?.topic;
  if (!projection || (typeof topic !== 'string' && typeof raw.domain !== 'string')) throw refused('OBSERVATION_EXPORT_INVALID', `Export ${raw.name} names no topic.`);
  const domain = typeof raw.domain === 'string' ? raw.domain : topic === undefined ? null : app.session.domainOfTopic(topic);
  if (!domain || !app.genesis.domains.some(d => d.domain === domain)) throw refused('OBSERVATION_EXPORT_DOMAIN', `Topic ${topic} is in none of this page's domains.`);
  if (raw.evidence !== undefined && raw.evidence !== 'proof') throw refused('OBSERVATION_EXPORT_INVALID', `Export ${raw.name}: evidence is 'proof' or unset.`);
  return { name: raw.name, domain, projection, ...(raw.evidence === 'proof' ? { evidence: 'proof' } : {}) };
}

/**
 * A declared export's recipients: `'*'`, `'self'` (this page's own log) or page log ids.
 * @param {LogApplicationSession} app
 * @param {string | readonly string[] | null | undefined} to
 * @returns {'*' | string[] | null}
 */
function consentTargets(app, to) {
  if (to === undefined || to === null) return null;
  if (to === '*') return '*';
  const list = /** @type {readonly string[]} */ (Array.isArray(to) ? to : [to]).map(t => t === 'self' ? app.genesis.logId : String(t));
  if (list.length === 0 || list.some(t => !HEX64.test(t))) throw refused('OBSERVATION_CONSENT_INVALID', 'Consent names page log ids (64 hex), self or *.');
  return [...new Set(list)].sort();
}

/**
 * The first public domain of the page's log (where an outbox can live), or null on a private page.
 * @param {{ readonly domains: readonly { readonly domain: string, readonly isDefaultDomain?: boolean, readonly privacy?: { readonly content: unknown } }[] }} genesis
 * @returns {string | null}
 */
export function publicDomainOf(genesis) {
  const open = (/** @type {{ readonly privacy?: { readonly content: unknown } }} */ d) => d.privacy?.content === 'public';
  return genesis.domains.find(d => open(d) && d.isDefaultDomain)?.domain ?? genesis.domains.find(open)?.domain ?? null;
}

/** @param {Awaited<ReturnType<LogApplicationSession['observations']['verify']>>} verdict @returns {ObservationVerdict} */
const plainVerdict = verdict => JSON.parse(JSON.stringify({
  id: verdict.id, source: verdict.source, domain: verdict.domain, projection: verdict.projection, result: verdict.result,
  coverage: { count: verdict.coverage.count, digest: verdict.coverage.digest }, evidence: verdict.evidence, consent: verdict.consent ?? null,
}));
const isPublicDomain = (/** @type {DomainLogGenesis} */ genesis, /** @type {string} */ domain) => genesis.domains.find(d => d.domain === domain)?.privacy?.content === 'public';
/** @param {{ readonly evidence?: 'proof' | 'replay' | 'attested' } | null | undefined} options */
const evidenceOption = options => options?.evidence && ['proof', 'replay', 'attested'].includes(options.evidence) ? { evidence: options.evidence } : {};
const quorumOption = (/** @type {number | null | undefined} */ quorum) => quorum === undefined || quorum === null ? {} : { quorum: Number(quorum) };

/**
 * The owner extensions for observations. `declared` (a template's `observations` declaration:
 * `{ exports: [...], connections: [...], outbox: true | '<domain>' }`) is applied once the session is
 * open: exports are defined on this device, connections connected and followed, and an
 * administrator installs the outbox. A declared export may carry `to` (its consent), `quorum` (how
 * many members attest it) and `deliver` (where this page's devices deliver it by themselves, at
 * most once per `attestWindowMs` after a change). Returns `{ methods, access, subscribe, ready, close }`.
 * @param {LogApplicationSession} app
 * @param {object} [options]
 * @param {ObservationsDeclaration | null} [options.declared]
 * @param {Pick<import('@chronolog/peer-session').BytesStore, 'get' | 'put'> | null} [options.store] The device store the session was
 *   opened over (connections keep their page address there).
 * @param {typeof fetch} [options.fetch] The fetch a follower reads source pages with (credentials are always omitted).
 * @param {number} [options.followIntervalMs] How often a follower polls its source page (default 60 000 ms; 0: only on `observations.follow`).
 * @param {(() => Promise<Uint8Array>) | null} [options.verifier] Returns the pinned sequence verifier's bytes.
 * @param {number} [options.attestWindowMs]
 * @returns {ObservationExtensions}
 */
export function observationExtensions(app, { declared = null, store = null, fetch: doFetch = globalThis.fetch, followIntervalMs = FOLLOW_INTERVAL_MS, verifier = null, attestWindowMs = ATTEST_WINDOW_MS } = {}) {
  if (!app?.observations || !app?.outbox) {
    // A session without page observations (a stand-in in a test, an older pin): nothing to serve
    return { methods: {}, access: {}, subscribe: () => () => {}, ready: Promise.resolve(), close: async () => {} };
  }
  /** @type {Map<string, { source: string, page: string, handle: Awaited<ReturnType<LogApplicationSession['observations']['follow']>> }>} */
  const followers = new Map();
  /** @type {Set<(message: { readonly topic: 'observations' }) => void>} */
  const listeners = new Set();
  let closed = false;
  const changed = () => { for (const listener of listeners) { try { listener({ topic: 'observations' }); } catch { /* A listener's failure is its own. */ } } };
  const stopChanges = app.observations.onChange(changed);
  // The pinned sequence verifier (`verifier`: a function returning its bytes), loaded once when a
  // proof first needs it; the session refuses any other bytes
  let /** @type {Promise<void> | null} */ verifierLoaded = null;
  const useVerifier = () => (verifierLoaded ??= (async () => {
    if (typeof verifier !== 'function') return;
    await app.observations.useVerifier(await verifier());
  })().catch(error => { verifierLoaded = null; throw error; }));

  // Where each connection's source page lives, kept in the device's store beside the session's
  // own state (`store`; in memory when none is given)
  const pagesKey = `tendriller/${app.genesis.logId}/observation-pages`;
  let /** @type {Record<string, string>} */ memory = {};
  /** @returns {Promise<Record<string, string>>} */
  const pages = async () => {
    if (!store) return { ...memory };
    const raw = await store.get(pagesKey).catch(() => null);
    return raw ? JSON.parse(new TextDecoder().decode(raw)) : {};
  };
  const setPages = async (/** @type {Record<string, string>} */ value) => {
    if (!store) { memory = { ...value }; return; }
    await store.put(pagesKey, new TextEncoder().encode(JSON.stringify(value)));
  };

  /** Follow `name`'s source page: read its log with a throwaway key and take its deliveries to this page. */
  const follow = async (/** @type {string} */ name) => {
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
      signals: false,
    });
    const genesis = await host.genesisOf(connection.source);
    // The reader checks the genesis against the log id again; this names the failure for the page
    if (!genesis || genesis.logId !== connection.source) throw refused('OBSERVATION_SOURCE_MISMATCH', 'That page serves another log than the connection names.');
    if (!publicDomainOf(genesis)) throw refused('OBSERVATION_SOURCE_PRIVATE', 'That page is private: it delivers packets directly, not through a public outbox.');
    await useVerifier().catch(() => {});
    const handle = await app.observations.follow({ genesis, host, ...(followIntervalMs > 0 ? { intervalMs: followIntervalMs } : {}) });
    if (closed) { await handle.stop(); throw refused('OBSERVATIONS_CLOSED', 'The page session closed.'); }
    followers.set(name, { source: connection.source, page, handle });
    return { name, delivered: null, rejected: [...handle.rejected].map(([certificate, error]) => ({ certificate, error })) };
  };

  const connect = async (/** @type {ObservationConnectionDeclaration} */ input) => {
    if (!input || typeof input !== 'object') throw refused('OBSERVATION_CONNECTION_INVALID', 'A connection names a source log, a projection and optionally its page.');
    if (!NAME.test(String(input.name ?? '')) || !HEX64.test(String(input.source ?? ''))) {
      throw refused('OBSERVATION_CONNECTION_INVALID', 'A connection has a name and the source page\'s 64-hex log id.');
    }
    const page = input.page === undefined || input.page === null ? null : observationPageUrl(input.page);
    const connection = await app.observations.connect({
      // A page's own topics fold in its `app` domain; `null` takes the result from any domain of the
      // source (a proved export of a key-group domain, say)
      name: input.name, source: input.source, domain: input.domain === undefined ? 'app' : input.domain,
      projection: input.projection ?? (Object.hasOwn(input, 'query') ? { kind: 'query', topic: input.topic, input: input.query ?? null } : { kind: 'json-path', topic: input.topic, path: input.path ?? [] }),
    });
    const known = await pages();
    if (page) known[input.name] = page; else delete known[input.name];
    await setPages(known);
    if (page) await follow(input.name).catch(error => { changed(); throw error; });
    return { ...connection, page };
  };

  /** @type {ObservationMethods} */
  const methods = {
    'observations.exports': () => app.observations.exports(),
    'observations.defineExport': spec => app.observations.defineExport(normalizeObservationExport(app, spec)),
    'observations.withdrawExport': name => app.observations.withdrawExport(String(name)),
    /** A packet of the export's current result, as text: verify it anywhere. */
    'observations.share': async (name, options = {}) => {
      const { encodePageObservationPacket, pageObservationId } = await library();
      const packet = await app.observations.share(String(name), evidenceOption(options));
      return { name: String(name), certificate: pageObservationId(packet.certificate), source: packet.certificate.source, result: packet.certificate.result, packet: encodePageObservationPacket(packet) };
    },
    /** Verify a packet (text) on this device without keeping it. */
    'observations.verify': async text => {
      const { decodePageObservationPacket } = await library();
      await useVerifier().catch(() => {});
      return plainVerdict(await app.observations.verify(decodePageObservationPacket(String(text))));
    },
    /** Verify a packet (text) and keep it as this device's evidence of its source. */
    'observations.receive': async text => {
      const { decodePageObservationPacket } = await library();
      await useVerifier().catch(() => {});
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
      const to = target === 'self' ? app.genesis.logId : String(target ?? '');
      if (!HEX64.test(to)) throw refused('OUTBOX_TARGET_INVALID', 'A delivery names the receiving page\'s 64-hex log id (or self).');
      return app.outbox.send(String(name), to, evidenceOption(options));
    },
    /** Declare on the log, signed, that export `name` may go to `to` (`'*'`, `'self'` or page log ids). */
    'observations.consent': async (name, to, options = {}) => app.observations.consent(String(name), consentTargets(app, to) ?? '*', quorumOption(options?.quorum)),
    /** As a member: evaluate page-program export `name` over the facts this device holds and sign the result in the outbox. */
    'observations.attest': async name => ({ name: String(name), statement: await app.observations.attest(String(name)) }),
    'observations.withdrawConsent': async name => { await app.observations.withdrawConsent(String(name)); return { withdrawn: String(name) }; },
    'observations.consentOf': name => app.observations.consentOf(String(name)),
    /**
     * The proving witnesses of a proved export: every fact this device holds of its domain,
     * decrypted. Private: they stay on the proving device (`tools/prove-page-observation.mjs`).
     */
    'observations.witnesses': async name => JSON.parse(JSON.stringify(await app.observations.proofWitnesses(String(name)))),
    /** Attach a proof bundle (as `tools/prove-page-observation.mjs` writes it); verified here before it is kept. */
    'observations.attachProof': async (name, bundle) => {
      const { decodePageProofBundle } = await library();
      await useVerifier();
      return plainVerdict(await app.observations.attachProof(String(name), { bundle: decodePageProofBundle(bundle) }));
    },
    /** Apply declarative observations discovered after open (e.g. from an encrypted private release). */
    'observations.configure': async next => {
      if (next && typeof next === 'object') await applyDeclared(next);
      return { ok: true };
    },
    'outbox.deliveries': target => app.outbox.deliveries(typeof target === 'string' && target ? target : undefined),
  };

  // Declared exports with a quorum or recipients (`deliver`), after their topic changes. On a
  // key-group domain this device (a member) attests, and the attested result is delivered once the
  // quorum holds (another member's attestation, in the outbox, is a change of it); a public
  // domain's result is delivered as a replay, unless the export is a proved one (`evidence:
  // 'proof'`): its replay is refused by name, so it waits for its proof. Nothing here waits for a
  // proof or finality: a result goes out as soon as it is checkable.
  /** @type {Map<string, ObservationExportDeclaration>} */
  const handled = new Map();
  const needsQuorum = (/** @type {ObservationExportDeclaration} */ e) => typeof e?.quorum === 'number' && Number.isSafeInteger(e.quorum) && e.quorum > 0;
  const attestable = () => [...handled.values()].filter(e => needsQuorum(e) || e?.deliver !== undefined);
  const topicOf = (/** @type {ObservationExportDeclaration} */ raw) => raw.topic ?? (raw.projection && 'topic' in raw.projection ? raw.projection.topic : undefined);
  // At most one run per window after a change (a sync reports every topic, so a trailing debounce
  // would never fire while syncs keep coming)
  let /** @type {ReturnType<typeof setTimeout> | null} */ attestTimer = null, attestRun = Promise.resolve();
  const attestSoon = () => {
    if (closed || attestTimer !== null || attestable().length === 0) return;
    attestTimer = setTimeout(() => { attestTimer = null; attestRun = attestRun.then(attestAll).catch(() => {}); }, attestWindowMs);
    attestTimer.unref?.();
  };
  // A public domain's replay covers every fact of the domain, this page's own deliveries among
  // them when the outbox lives there: the outbox alone is no change of it (else each delivery
  // would call for the next). A key-group domain's attested result changes with its members'
  // attestations, which are outbox facts.
  const outboxOnly = (/** @type {import('./log-primitives.mjs').SignedFact} */ fact) => fact.parts.every(part => part.kind === 'command' && part.topic === OUTBOX_TOPIC);
  const heldKey = (/** @type {{ readonly domain: string }} */ spec, /** @type {boolean} */ open) => [spec.domain, ...(open ? [] : [app.session.domainOfTopic?.(OUTBOX_TOPIC)])].filter(domain => domain !== null && domain !== undefined).map(domain => {
    const held = app.session.heldFacts(domain);
    const facts = held === null || !open ? held : held.filter(fact => !outboxOnly(fact));
    return `${domain}:${facts === null ? 'none' : `${facts.length}:${facts.at(-1)?.commandId ?? ''}`}`;
  }).join('|');
  const concerns = (/** @type {ObservationExportDeclaration} */ raw, /** @type {readonly string[]} */ topics) => {
    let /** @type {boolean} */ open;
    try { open = isPublicDomain(app.genesis, normalizeObservationExport(app, raw).domain); } catch { return false; }
    return topics.some(topic => topic === OUTBOX_TOPIC ? !open : topicOf(raw) === undefined || topic === topicOf(raw));
  };
  // An export whose facts are unchanged since its last complete run is skipped
  /** @type {Map<string, string>} */
  const attestedAt = new Map();
  // What this device delivered last, per export and recipient: the statement its members signed (a
  // delivery's own certificate changes with every delivery, for it carries a replay of the outbox),
  // or, for a replay, the facts it covered. Kept in the device's store, so opening the page again
  // delivers nothing it delivered before.
  const deliveredKey = `tendriller/${app.genesis.logId}/observation-delivered`;
  let /** @type {Promise<Record<string, string>> | null} */ delivered = null;
  const deliveredMarks = () => (delivered ??= (async () => {
    const raw = store ? await store.get(deliveredKey).catch(() => null) : null;
    return raw ? JSON.parse(new TextDecoder().decode(raw)) : {};
  })());
  const remember = async (/** @type {string} */ id, /** @type {string} */ mark) => {
    const marks = await deliveredMarks();
    marks[id] = mark;
    if (store) await store.put(deliveredKey, new TextEncoder().encode(JSON.stringify(marks))).catch(() => {});
  };
  async function attestAll() {
    // A reader's device has nothing to write
    if (!app.can?.('write')) return;
    for (const raw of attestable()) {
      if (closed) return;
      let spec, open, key, targets;
      try { spec = normalizeObservationExport(app, raw); open = isPublicDomain(app.genesis, spec.domain); key = heldKey(spec, open); targets = consentTargets(app, raw.deliver); } catch { continue; }
      if (attestedAt.get(spec.name) === key) continue;
      // A proved export of a public domain waits for its proof (a replay is refused by name, and a
      // public domain has no members' standing to attest); a key-group domain delivers only what
      // its members attest, so without a declared quorum there is nothing to deliver
      if (open ? spec.evidence === 'proof' : !needsQuorum(raw)) { attestedAt.set(spec.name, key); continue; }
      let mark = key;
      if (!open) {
        // Not a member of the domain (no key, or no facts held yet): nothing to attest from this device
        try { mark = await app.observations.attest(spec.name); } catch { attestedAt.set(spec.name, key); continue; }
      }
      const evidence = open ? 'replay' : 'attested';
      const marks = await deliveredMarks();
      let complete = true;
      for (const target of Array.isArray(targets) ? targets : []) {
        const id = `${spec.name}/${target}`;
        if (marks[id] === mark) continue;
        try {
          // An attested result is verified before it is written: refused while the quorum is not
          // met, until another member's attestation changes the outbox
          await app.outbox.send(spec.name, target, { evidence });
          await remember(id, mark);
        } catch (error) { if (!/quorum_not_met/u.test(String(/** @type {Caught} */ (error)?.message))) complete = false; }
      }
      if (complete) attestedAt.set(spec.name, key);
    }
  }
  const stopAttesting = typeof app.onChange === 'function'
    ? app.onChange(change => { if (change?.changedTopics && attestable().some(raw => concerns(raw, change.changedTopics))) attestSoon(); })
    : () => {};

  // Apply the declaration once the session is open: idempotent on every open of every device
  const ready = (async () => {
    if (declared && typeof declared === 'object') await applyDeclared(declared);
    // Connections made at run time with a page address resume following
    const known = await pages();
    for (const name of Object.keys(known)) if (!followers.has(name)) await follow(name).catch(() => {});
  })().catch(() => {});

  async function applyDeclared(specSet = declared) {
    if (!specSet || typeof specSet !== 'object') return;
    const have = new Map((await app.observations.exports()).map(e => [e.name, JSON.stringify(e)]));
    for (const raw of specSet.exports ?? []) {
      const spec = normalizeObservationExport(app, raw);
      if (have.get(spec.name) !== JSON.stringify(spec)) await app.observations.defineExport(spec);
      handled.set(spec.name, raw);
    }
    if (specSet.outbox && app.can?.('admin')) {
      const domain = typeof specSet.outbox === 'string' ? specSet.outbox : publicDomainOf(app.genesis);
      if (domain && !app.session.authority?.latest().registers.bindings.has('chronolog.outbox')) await app.outbox.install(domain).catch(() => {});
      // Declared recipients become the log's signed consent (an administrator's device writes it once)
      const { pageExportDigest } = await library();
      for (const raw of specSet.exports ?? []) {
        const to = consentTargets(app, raw.to);
        if (to === null) continue;
        const spec = normalizeObservationExport(app, raw);
        const current = await app.observations.consentOf(spec.name).catch(() => null);
        if (current && JSON.stringify(current.to) === JSON.stringify(to) && current.export === pageExportDigest(spec.domain, spec.projection) &&
            (current.quorum ?? null) === (raw.quorum ?? null)) continue;
        await app.observations.consent(spec.name, to, quorumOption(raw.quorum)).catch(() => { /* The next administrator open retries. */ });
      }
    }
    attestSoon();
    for (const raw of specSet.connections ?? []) {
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
      'observations.consent': 'admin', 'observations.withdrawConsent': 'admin', 'observations.consentOf': 'read',
      'observations.witnesses': 'admin', 'observations.attachProof': 'admin', 'observations.configure': 'read', 'observations.attest': 'read',
    },
    subscribe(emit) { listeners.add(emit); return () => listeners.delete(emit); },
    ready,
    async close() {
      closed = true;
      stopChanges();
      stopAttesting();
      if (attestTimer !== null) clearTimeout(attestTimer);
      await attestRun.catch(() => {});
      listeners.clear();
      await Promise.all([...followers.values()].map(f => f.handle.stop().catch(() => {})));
      followers.clear();
    },
  };
}
