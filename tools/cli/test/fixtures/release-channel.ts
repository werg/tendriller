import { casRef, createLog } from '@chronolog/peer-session';
import { putBlobDag } from '@chronolog/peer-session/kernel';
import {
  createLogIdentity,
  createLogServiceHandler,
  LogApplicationSession,
  MemoryBytesStore,
  openLogServiceHost,
  type LogServiceHost,
} from '@chronolog/peer-session/log-service';

type LogServiceHandler = ReturnType<typeof createLogServiceHandler>;
type ConditionalBatchArgs = Parameters<MemoryBytesStore['conditionalBatch']>;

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
  #keys = new Set<string>();
  override async put(key: string, bytes: Uint8Array): Promise<void> {
    this.#keys.add(key);
    return super.put(key, bytes);
  }
  override async delete(key: string): Promise<void> {
    this.#keys.delete(key);
    return super.delete(key);
  }
  override async conditionalBatch(
    condition: ConditionalBatchArgs[0],
    changes: ConditionalBatchArgs[1],
    options?: ConditionalBatchArgs[2],
  ): Promise<boolean> {
    const ok = await super.conditionalBatch(condition, changes, options);
    if (ok) {
      for (const c of changes) {
        if (c.value) this.#keys.add(c.key);
        else this.#keys.delete(c.key);
      }
    }
    return ok;
  }
  async clone(): Promise<SnapshotStore> {
    const copy = new SnapshotStore();
    for (const key of this.#keys) {
      const val = await this.get(key);
      if (val) await copy.put(key, Uint8Array.from(val));
    }
    return copy;
  }
}

export interface ReleaseChannelFixture {
  source: { logId: string; logUrl: string; viewName: string };
  publishContent(bytes: Uint8Array): Promise<string>;
  /** `final: false`: the log's signer does not vote, as if its host held the votes back. */
  publish(entries: Record<string, unknown>, stream?: string, options?: { final?: boolean }): Promise<{
    logId: string;
    domain: string;
    viewName: string;
    cutTimeMs: number;
  }>;
  serveAt(cutTimeMs: number): void;
  tamper(): void;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export async function releaseChannelFixture(
  viewName = 'channel/production',
): Promise<ReleaseChannelFixture> {
  const signer = createLogIdentity();
  const serviceIdentity = createLogIdentity();
  const logUrl = 'https://releases.example/_tendril/log';
  let clockMs = Date.now() - 60_000;
  const hostStore = new SnapshotStore();
  const host = openLogServiceHost({ identity: serviceIdentity, store: hostStore, origins: () => true, now: () => clockMs, autoVote: false });
  const genesis = await createLog(host, {
    creator: signer,
    finality: { signers: { keys: [serviceIdentity.id] }, quorum: 1, quietMs: 10, intervalMs: 0 },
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
  });
  try {
    const modHash = await setup.cas.put(new TextEncoder().encode(FIXTURE_RELEASE_REDUCER), [], 'public');
    await setup.session.publishContent([modHash]);
    const bound = await setup.session.bindTopic({
      topic: 'releases',
      module: casRef(modHash),
      exportName: 'releaseChannel',
    });
    if (bound.ok === false) throw Error(`RELEASE_BIND_FAILED:${bound.code}`);
    await setup.sync();
  } finally {
    await setup.close();
  }
  /** Vote until nothing is owed, as a team's release logs do: what was written is final then. */
  const settle = async (): Promise<void> => {
    await host.service.vote(logId);
    for (let due = await host.service.nextVoteAt(logId), tries = 0; due !== null; due = await host.service.nextVoteAt(logId)) {
      if (++tries > 20) throw Error('FIXTURE_NOT_SETTLED');
      clockMs = Math.max(clockMs + 1, due);
      await host.service.vote(logId);
    }
  };
  let tampered = false;
  const snapshots = new Map<number, LogServiceHandler>();
  let activeHandler: LogServiceHandler | null = null;
  const makeHandler = (svcHost: LogServiceHost): LogServiceHandler => createLogServiceHandler({
    async call(method, args) {
      if (tampered && method === 'genesisOf') throw Error('RELEASE_CHANNEL_TAMPERED');
      return svcHost.call(method, args);
    },
  }, { prefix: '/_tendril/log' });
  const liveHandler = makeHandler(host);

  return {
    source: { logId, logUrl, viewName },
    async publishContent(bytes: Uint8Array) {
      const app = await LogApplicationSession.open({
        genesis,
        identity: signer,
        host,
        store: new MemoryBytesStore(),
        syncIntervalMs: 0,
        now: () => clockMs,
      });
      try {
        const { hash } = await putBlobDag(app.cas, bytes, 'public');
        await app.session.publishContent([hash]);
        return casRef(hash);
      } finally {
        await app.close();
      }
    },
    async publish(entries: Record<string, unknown>, stream = viewName, { final = true }: { final?: boolean } = {}) {
      clockMs = Math.max(clockMs + 1000, Date.now());
      const app = await LogApplicationSession.open({
        genesis,
        identity: signer,
        host,
        store: new MemoryBytesStore(),
        syncIntervalMs: 0,
        now: () => clockMs,
      });
      try {
        await app.sync();
        await app.caughtUp();
        const advisoryEntries: Record<string, unknown>[] = [];
        const stageEntries: Record<string, unknown>[] = [];
        for (const [key, value] of Object.entries(entries)) {
          const obj = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : { value };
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
        if (!final) return { logId, domain: '/', viewName: stream, cutTimeMs: clockMs };
        await settle();
        await app.sync();
        const snapMs = app.session.finality('/').finalThroughMs;
        if (snapMs === null) throw Error('FIXTURE_NOT_FINAL');
        const servedAt = clockMs;
        const snapStore = await hostStore.clone();
        const snapHost = openLogServiceHost({ identity: serviceIdentity, store: snapStore, origins: () => true, now: () => servedAt, autoVote: false });
        snapshots.set(snapMs, makeHandler(snapHost));
        activeHandler = null;
        return { logId, domain: '/', viewName: stream, cutTimeMs: snapMs };
      } finally {
        await app.close();
      }
    },
    serveAt(cutTimeMs: number) {
      activeHandler = snapshots.get(cutTimeMs) ?? null;
    },
    tamper() { tampered = true; },
    async fetch(input: string | URL | Request, init?: RequestInit) {
      return (await (activeHandler ?? liveHandler)(new Request(input, init))) ?? new Response('missing', { status: 404 });
    },
  };
}
