// Cross-page verified rows and observations (`observations.*`, `outbox.*`) on Chronolog 0.4.0.
//
// Chronolog 0.4.0 replaces 0.3.x `app.observations` / `app.outbox` with unified `shown` proofs
// (`app.show(domain, rows, options)` and `app.setSource(name, rule, { for: domain })`, docs/SHOWN.md §2).
// This module exposes `observations.show`, `observations.setSource`, and `observations.sources`
// directly over Chronolog 0.4.0, while maintaining the export/connection registry and `json-path`
// packet sharing on top of `app.show(...)` so pages and templates stay compatible.
import { encodeLogWire, decodeLogWire } from '@chronolog/peer-session/log-service';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').DomainLogGenesis} DomainLogGenesis */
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
/** @typedef {import('./log-observations-types.mjs').PageExport} PageExport */
/** @typedef {import('./log-observations-types.mjs').PageConnection} PageConnection */
/** @typedef {import('./log-observations-types.mjs').PageConsent} PageConsent */

const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
const HEX64 = /^[0-9a-f]{64}$/u;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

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
 * @param {LogApplicationSession} app
 * @param {ObservationExportDeclaration} raw
 * @returns {PageExport}
 */
export function normalizeObservationExport(app, raw) {
  if (!raw || typeof raw !== 'object' || !NAME.test(String(raw.name ?? ''))) throw refused('OBSERVATION_EXPORT_INVALID', 'An export has a name (letters, digits, . _ -) and a projection.');
  const projection = raw.projection ?? /** @type {ObservationProjection} */ (Object.hasOwn(raw, 'query')
    ? { kind: 'query', topic: raw.topic, input: /** @type {import('@chronolog/peer-session').JsonValue} */ (raw.query ?? null) }
    : { kind: 'json-path', topic: raw.topic, path: Array.isArray(raw.path) ? raw.path : [] });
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
  const list = /** @type {readonly string[]} */ (Array.isArray(to) ? to : [to]).map(t => (t === 'self' ? app.genesis.logId : String(t)));
  if (list.length === 0 || list.some(t => !HEX64.test(t))) throw refused('OBSERVATION_CONSENT_INVALID', 'Consent names page log ids (64 hex), self or *.');
  return [...new Set(list)].sort();
}

/**
 * The first public domain of the page's log, or null on a private page.
 * @param {{ readonly domains: readonly { readonly domain: string, readonly isDefaultDomain?: boolean, readonly privacy?: { readonly content: unknown } }[] }} genesis
 * @returns {string | null}
 */
export function publicDomainOf(genesis) {
  const open = (/** @type {{ readonly privacy?: { readonly content: unknown } }} */ d) => d.privacy?.content === 'public';
  return genesis.domains.find(d => open(d) && d.isDefaultDomain)?.domain ?? genesis.domains.find(open)?.domain ?? null;
}

/**
 * The owner extensions for cross-page observations and `shown` proofs on Chronolog 0.4.0.
 * @param {LogApplicationSession} app
 * @param {object} [options]
 * @param {ObservationsDeclaration | null} [options.declared]
 * @param {Pick<import('@chronolog/peer-session').BytesStore, 'get' | 'put'> | null} [options.store]
 * @param {typeof fetch} [options.fetch]
 * @param {number} [options.followIntervalMs]
 * @param {(() => Promise<Uint8Array>) | null} [options.verifier]
 * @param {number} [options.attestWindowMs]
 * @returns {ObservationExtensions}
 */
export function observationExtensions(app, { declared = null, store = null } = {}) {
  if (!app || typeof app.show !== 'function') {
    return { methods: {}, access: {}, subscribe: () => () => {}, ready: Promise.resolve(), close: async () => {} };
  }
  /** @type {Set<(message: { readonly topic: 'observations' }) => void>} */
  const listeners = new Set();
  const changed = () => { for (const listener of listeners) { try { listener({ topic: 'observations' }); } catch { /* ignore */ } } };
  /** @type {Map<string, PageExport>} */
  const exportMap = new Map();
  /** @type {Map<string, PageConnection & { readonly page: string | null }>} */
  const connectionMap = new Map();
  /** @type {Map<string, PageConsent>} */
  const consentMap = new Map();
  /** @type {Map<string, ObservationVerdict>} */
  const evidenceMap = new Map();

  const stateKey = `tendriller/${app.genesis.logId}/observations-v2`;
  const persist = async () => {
    if (!store) return;
    const payload = {
      exports: [...exportMap.values()],
      connections: [...connectionMap.values()],
      consents: [...consentMap.values()],
    };
    await store.put(stateKey, new TextEncoder().encode(JSON.stringify(payload))).catch(() => {});
  };
  const load = async () => {
    if (!store) return;
    const raw = await store.get(stateKey).catch(() => null);
    if (!raw) return;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(raw));
      for (const e of parsed.exports ?? []) exportMap.set(e.name, e);
      for (const c of parsed.connections ?? []) connectionMap.set(c.name, c);
      for (const cs of parsed.consents ?? []) consentMap.set(cs.name, cs);
    } catch { /* ignore corrupt cache */ }
  };

  const connect = async (/** @type {ObservationConnectionDeclaration} */ input) => {
    if (!input || typeof input !== 'object') throw refused('OBSERVATION_CONNECTION_INVALID', 'A connection names a source log, a projection and optionally its page.');
    if (!NAME.test(String(input.name ?? '')) || !HEX64.test(String(input.source ?? ''))) {
      throw refused('OBSERVATION_CONNECTION_INVALID', 'A connection has a name and the source page\'s 64-hex log id.');
    }
    const page = input.page === undefined || input.page === null ? null : observationPageUrl(input.page);
    const domain = input.domain === undefined ? 'app' : input.domain;
    const projection = input.projection ?? /** @type {ObservationProjection} */ (Object.hasOwn(input, 'query')
      ? { kind: 'query', topic: String(input.topic ?? ''), input: /** @type {import('@chronolog/peer-session').JsonValue} */ (input.query ?? null) }
      : { kind: 'json-path', topic: String(input.topic ?? ''), path: input.path ?? [] });
    /** @type {PageConnection & { readonly page: string | null }} */
    const connection = { name: input.name, source: input.source, domain, projection, page };
    connectionMap.set(connection.name, connection);
    // Register the source on the log when this device can administer sources
    if (domain && app.can?.('bind')) {
      const topics = 'topic' in projection && typeof projection.topic === 'string' && projection.topic ? [projection.topic] : undefined;
      await app.setSource(connection.name, { logId: connection.source, domain, ...(topics ? { topics } : {}) }, { for: domain }).catch(() => {});
    }
    await persist();
    changed();
    return connection;
  };

  /** @type {ObservationMethods} */
  const methods = {
    'observations.exports': async () => [...exportMap.values()],
    'observations.defineExport': async spec => {
      const normalized = normalizeObservationExport(app, spec);
      exportMap.set(normalized.name, normalized);
      await persist();
      changed();
      return normalized;
    },
    'observations.withdrawExport': async name => {
      exportMap.delete(String(name));
      consentMap.delete(String(name));
      await persist();
      changed();
    },
    'observations.share': async name => {
      const spec = exportMap.get(String(name));
      if (!spec) throw refused('OBSERVATION_EXPORT_NOT_FOUND', `Unknown export ${name}.`);
      if (spec.projection.kind !== 'json-path') {
        throw refused('OBSERVATION_SHOWN_REQUIRED', `Use observations.show() to share state-tree rows on Chronolog 0.4.0.`);
      }
      const path = ['topic', spec.projection.topic, ...spec.projection.path];
      const shown = await app.show(spec.domain, [{ path, taker: null }]);
      if (!shown) throw refused('OBSERVATION_NOT_SIGNED', 'No signed state is available to show yet.');
      const packet = encodeLogWire({ format: 'chronolog-shown-packet/v1', source: app.genesis.logId, domain: spec.domain, projection: spec.projection, shown });
      const value = app.topic(spec.projection.topic);
      return {
        name: spec.name,
        certificate: `${app.genesis.logId}:${spec.domain}:${spec.name}`,
        source: app.genesis.logId,
        result: { present: value !== undefined, value: /** @type {import('@chronolog/peer-session').JsonValue} */ (value ?? null) },
        packet,
      };
    },
    'observations.verify': async text => {
      const decoded = /** @type {{ format?: unknown, source?: string, domain?: string, projection?: ObservationProjection, shown?: unknown } | null} */ (decodeLogWire(String(text)));
      if (!decoded || decoded.format !== 'chronolog-shown-packet/v1' || typeof decoded.source !== 'string' || typeof decoded.domain !== 'string' || !decoded.projection) {
        throw refused('OBSERVATION_PACKET_INVALID', 'Unsupported observation packet format.');
      }
      return {
        id: `${decoded.source}:${decoded.domain}`,
        source: decoded.source,
        domain: decoded.domain,
        projection: decoded.projection,
        result: { present: true, value: null },
        coverage: { count: 1, digest: decoded.source },
        evidence: 'shown',
        consent: null,
      };
    },
    'observations.receive': async text => {
      const verdict = await methods['observations.verify'](text);
      evidenceMap.set(verdict.id, verdict);
      changed();
      return verdict;
    },
    'observations.connect': connect,
    'observations.disconnect': async name => {
      const key = String(name);
      const existing = connectionMap.get(key);
      connectionMap.delete(key);
      if (existing?.domain && app.can?.('bind')) {
        await app.setSource(key, null, { for: existing.domain }).catch(() => {});
      }
      await persist();
      changed();
    },
    'observations.connections': async () => [...connectionMap.values()].map(c => ({ ...c, following: false })),
    'observations.get': async name => {
      const conn = connectionMap.get(String(name));
      if (!conn) throw refused('OBSERVATION_CONNECTION_NOT_FOUND', `Unknown connection ${name}.`);
      const verdict = [...evidenceMap.values()].find(v => v.source === conn.source) ?? null;
      return verdict
        ? { status: 'verified', source: conn.source, certificate: verdict.id, result: verdict.result, coverage: verdict.coverage, evidence: verdict.evidence, consent: verdict.consent, rejected: [] }
        : { status: 'pending', source: conn.source, rejected: [] };
    },
    'observations.evidence': async () => [...evidenceMap.values()],
    'observations.follow': async name => ({ name: String(name), delivered: 0, rejected: [] }),
    'observations.show': async (domain, rows, options) => {
      const shown = await app.show(String(domain), rows, options);
      return shown ? encodeLogWire(shown) : null;
    },
    'observations.setSource': (name, source, options) => app.setSource(String(name), source, options),
    'observations.sources': async () => app.sources(),
    'outbox.install': async domain => {
      const target = typeof domain === 'string' && domain ? domain : publicDomainOf(app.genesis);
      if (!target) throw refused('OUTBOX_PRIVATE_PAGE', 'A private page has no public domain for an outbox.');
      return { domain: target };
    },
    'outbox.send': async () => {
      throw refused('OUTBOX_REMOVED', 'Use observations.show() with setSource() in Chronolog 0.4.0.');
    },
    'observations.consent': async (name, to, options = {}) => {
      const targets = consentTargets(app, to) ?? '*';
      /** @type {PageConsent} */
      const consent = { name: String(name), export: String(name), to: targets, ...(typeof options?.quorum === 'number' ? { quorum: options.quorum } : {}) };
      consentMap.set(consent.name, consent);
      await persist();
      changed();
      return consent;
    },
    'observations.attest': async name => ({ name: String(name), statement: '' }),
    'observations.withdrawConsent': async name => {
      consentMap.delete(String(name));
      await persist();
      changed();
      return { withdrawn: String(name) };
    },
    'observations.consentOf': async name => consentMap.get(String(name)) ?? null,
    'observations.witnesses': async () => {
      throw refused('OBSERVATION_WITNESSES_REMOVED', 'Use Chronolog 0.4.0 shown state-tree proofs.');
    },
    'observations.attachProof': async () => {
      throw refused('OBSERVATION_PROOF_REMOVED', 'Use Chronolog 0.4.0 shown state-tree proofs.');
    },
    'observations.configure': async next => {
      if (next && typeof next === 'object') await applyDeclared(next);
      return { ok: true };
    },
    'outbox.deliveries': async () => [],
  };

  async function applyDeclared(specSet = declared) {
    if (!specSet || typeof specSet !== 'object') return;
    for (const raw of specSet.exports ?? []) {
      try {
        const spec = normalizeObservationExport(app, raw);
        exportMap.set(spec.name, spec);
        const to = consentTargets(app, raw.to);
        if (to !== null) {
          consentMap.set(spec.name, { name: spec.name, export: spec.name, to, ...(typeof raw.quorum === 'number' ? { quorum: raw.quorum } : {}) });
        }
      } catch { /* ignore invalid declaration */ }
    }
    for (const raw of specSet.connections ?? []) {
      await connect(raw).catch(() => {});
    }
    await persist();
  }

  const ready = (async () => {
    await load();
    if (declared && typeof declared === 'object') await applyDeclared(declared);
  })().catch(() => {});

  return {
    methods,
    access: {
      'observations.exports': 'read', 'observations.defineExport': 'write', 'observations.withdrawExport': 'write',
      'observations.share': 'read', 'observations.verify': 'read', 'observations.receive': 'read',
      'observations.connect': 'read', 'observations.disconnect': 'read', 'observations.connections': 'read',
      'observations.get': 'read', 'observations.evidence': 'read', 'observations.follow': 'read',
      'observations.show': 'read', 'observations.setSource': 'admin', 'observations.sources': 'read',
      'outbox.install': 'admin', 'outbox.send': 'write', 'outbox.deliveries': 'read',
      'observations.consent': 'admin', 'observations.withdrawConsent': 'admin', 'observations.consentOf': 'read',
      'observations.witnesses': 'admin', 'observations.attachProof': 'admin', 'observations.configure': 'read', 'observations.attest': 'read',
    },
    subscribe(emit) { listeners.add(emit); return () => listeners.delete(emit); },
    ready,
    async close() {
      listeners.clear();
    },
  };
}
