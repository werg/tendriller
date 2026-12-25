import { casRef, createLog } from '@chronolog/peer-session';
import { putBlobDag } from '@chronolog/peer-session/kernel';
import {
  createLogIdentity,
  createLogServiceHandler,
  LogApplicationSession,
  MemoryBytesStore,
  openLogServiceHost,
} from '@chronolog/peer-session/log-service';

const FIXTURE_RELEASE_REDUCER = `export const releaseChannel = {
  reduce(prevState, tx) {
    const s = prevState && typeof prevState === 'object' ? prevState : { streams: {}, seqCounters: {} };
    const p = tx.payload && typeof tx.payload === 'object' ? tx.payload : null;
    if (!p) return { ok: false, code: 'release:invalid_payload' };
    const action = typeof tx.intent === 'string' && tx.intent ? tx.intent : (typeof p.action === 'string' ? p.action : tx.command);
    const stream = typeof p.stream === 'string' ? p.stream : 'channel/production';
    const nextStreams = { ...s.streams };
    const streamMap = { ...(nextStreams[stream] || {}) };
    const nextCounters = { ...s.seqCounters };
    if (action === 'publishAdvisory') {
      const key = 'advisory/' + p.id;
      const seq = (nextCounters[stream + '|' + key] || 0) + 1;
      nextCounters[stream + '|' + key] = seq;
      streamMap[key] = {
        id: p.id, version: typeof p.version === 'string' ? p.version : String(seq), seq,
        kind: typeof p.kind === 'string' ? p.kind : 'upgrade',
        severity: typeof p.severity === 'string' ? p.severity : 'info',
        audiences: Array.isArray(p.audiences) ? p.audiences : ['agents', 'mcp'],
        title: String(p.title || p.id), summary: String(p.summary || ''), body: String(p.body || ''),
        docsPath: typeof p.docsPath === 'string' ? p.docsPath : null,
        match: p.match || null, action: p.action || null,
        sunsetAtMs: typeof p.sunsetAtMs === 'number' ? p.sunsetAtMs : null,
        supersedes: typeof p.supersedes === 'string' ? p.supersedes : null,
        expiresAtMs: typeof p.expiresAtMs === 'number' ? p.expiresAtMs : null,
        security: p.severity === 'critical' || p.kind === 'security' ? 'critical' : 'normal',
        publishedAtMs: typeof p.publishedAtMs === 'number' ? p.publishedAtMs : tx.authorTimestampMs,
        revoked: p.revoked === true,
      };
      nextStreams[stream] = streamMap;
      return { ok: true, state: { streams: nextStreams, seqCounters: nextCounters } };
    }
    if (action === 'stage') {
      const items = typeof p.entriesJson === 'string'
        ? JSON.parse(p.entriesJson)
        : (p.entries || []);
      for (const item of items) {
        const { key, ...rest } = item;
        streamMap[key] = { key, ...rest };
      }
      nextStreams[stream] = streamMap;
      return { ok: true, state: { streams: nextStreams, seqCounters: nextCounters } };
    }
    return { ok: false, code: 'release:unknown_action' };
  },
  query(state, req) {
    const s = state && typeof state === 'object' ? state : { streams: {} };
    if (req?.kind === 'stream') {
      const map = (s.streams && s.streams[req.stream]) || {};
      const restore = v => JSON.parse(JSON.stringify(v).replaceAll('__cas_ref__:', 'cas:sha256-'));
      return { stream: req.stream, entries: Object.keys(map).sort().map(k => [k, restore(map[k])]) };
    }
    return s;
  },
};`;

class SnapshotStore extends MemoryBytesStore {
  /** @type {Set<string>} */
  #keys = new Set();
  async put(key, bytes) { this.#keys.add(key); return super.put(key, bytes); }
  async delete(key) { this.#keys.delete(key); return super.delete(key); }
  async conditionalBatch(condition, changes, options) {
    const ok = await super.conditionalBatch(condition, changes, options);
    if (ok) for (const c of changes) { if (c.value) this.#keys.add(c.key); else this.#keys.delete(c.key); }
    return ok;
  }
  async clone() {
    const copy = new SnapshotStore();
    for (const key of this.#keys) {
      const val = await this.get(key);
      if (val) await copy.put(key, Uint8Array.from(val));
    }
    return copy;
  }
}

/** @param {string} [viewName] @param {{ sandbox?: any }} [options] */
export async function releaseChannelFixture(viewName = 'channel/production', { sandbox } = {}) {
  const makeSandbox = typeof sandbox === 'function' ? sandbox : () => sandbox;
  const members = [createLogIdentity(), createLogIdentity()];
  const signer = members[0];
  const serviceIdentity = createLogIdentity();
  const logUrl = 'https://releases.example/_tendril/log';
  let clockMs = Date.now() - 60_000;
  const hostStore = new SnapshotStore();
  const host = openLogServiceHost({ identity: serviceIdentity, store: hostStore, origins: () => true, now: () => clockMs, autoVote: false });
  const genesis = await createLog(host, {
    creator: signer,
    finality: { signers: { keys: [serviceIdentity.id] }, quorum: 1, quietMs: 10, intervalMs: 0 },
    domains: [{ domain: 'release', isDefaultDomain: true, topics: ['releases'] }],
    grants: [{ subject: '@anyone', role: 'reader', target: 'page' }],
  });
  const logId = genesis.logId;
  const setup = await LogApplicationSession.open({
    genesis,
    identity: signer,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    now: () => clockMs,
    ...(sandbox ? { sandbox: makeSandbox() } : {}),
  });
  try {
    const modHash = await setup.cas.put(new TextEncoder().encode(FIXTURE_RELEASE_REDUCER), [], 'public');
    await setup.session.publishContent([modHash]);
    const bound = await setup.session.bindTopic({
      domain: 'release',
      topic: 'releases',
      module: casRef(modHash),
      exportName: 'releaseChannel',
    });
    if (bound.ok === false) throw Error(`RELEASE_BIND_FAILED:${bound.code}`);
    await setup.sync();
  } finally {
    await setup.close();
  }
  let tampered = false;
  /** @type {Map<number, ReturnType<typeof createLogServiceHandler>>} */
  const snapshots = new Map();
  let activeHandler = null;
  const makeHandler = svcHost => createLogServiceHandler({
    async call(method, args) {
      if (tampered && method === 'genesisOf') throw Error('RELEASE_CHANNEL_TAMPERED');
      return svcHost.call(method, args);
    },
  }, { prefix: '/_tendril/log' });
  const liveHandler = makeHandler(host);

  return {
    source: { logId, logUrl, viewName },
    async publishContent(/** @type {Uint8Array} */ bytes) {
      const app = await LogApplicationSession.open({
        genesis,
        identity: signer,
        host,
        store: new MemoryBytesStore(),
        syncIntervalMs: 0,
        now: () => clockMs,
        ...(sandbox ? { sandbox: makeSandbox() } : {}),
      });
      try {
        const { hash } = await putBlobDag(app.cas, bytes, 'public');
        await app.session.publishContent([hash]);
        return casRef(hash);
      } finally {
        await app.close();
      }
    },
    async publish(entries, stream = viewName) {
      clockMs = Math.max(clockMs + 1000, Date.now());
      const app = await LogApplicationSession.open({
        genesis,
        identity: signer,
        host,
        store: new MemoryBytesStore(),
        syncIntervalMs: 0,
        now: () => clockMs,
        ...(sandbox ? { sandbox: makeSandbox() } : {}),
      });
      try {
        await app.sync();
        await app.caughtUp();
        const advisoryEntries = [];
        const stageEntries = [];
        for (const [key, value] of Object.entries(entries)) {
          const obj = typeof value === 'object' && value !== null ? value : { value };
          if (key.startsWith('advisory/')) {
            advisoryEntries.push({ ...obj, id: obj.id ?? key.slice('advisory/'.length), stream });
          } else {
            stageEntries.push({ key, ...obj });
          }
        }
        for (const adv of advisoryEntries) {
          const op = await app.submit({ updates: [{ topic: 'releases', command: 'publishAdvisory', input: adv }], content: [] });
          const mat = await op.materialized();
          if (mat.outcome !== 'accepted') throw Error(`FIXTURE_ADVISORY_REFUSED:${mat.rejectionCode ?? mat.outcome}`);
        }
        if (stageEntries.length > 0) {
          const entriesJson = JSON.stringify(stageEntries).replaceAll('cas:sha256-', '__cas_ref__:');
          const op = await app.submit({ updates: [{ topic: 'releases', command: 'stage', input: { action: 'stage', stream, entriesJson } }], content: [] });
          const mat = await op.materialized();
          if (mat.outcome !== 'accepted') throw Error(`FIXTURE_STAGE_REFUSED:${mat.rejectionCode ?? mat.outcome}`);
        }
        await app.sync();
        clockMs += 100;
        await host.service.vote(logId);
        await app.sync();
        const snapMs = app.session.finality('release').finalThroughMs ?? clockMs;
        const snapStore = await hostStore.clone();
        const snapHost = openLogServiceHost({ identity: serviceIdentity, store: snapStore, origins: () => true, now: () => snapMs, autoVote: false });
        snapshots.set(snapMs, makeHandler(snapHost));
        activeHandler = null;
        return { logId, domain: 'release', viewName: stream, cutTimeMs: snapMs, viewRoot: String(snapMs) };
      } finally {
        await app.close();
      }
    },
    serveAt(cutTimeMs) {
      activeHandler = snapshots.get(cutTimeMs) ?? null;
    },
    tamper() { tampered = true; },
    async fetch(input, init) {
      return (await (activeHandler ?? liveHandler)(new Request(input, init))) ?? new Response('missing', { status: 404 });
    },
  };
}
