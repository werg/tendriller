// Each team has one isolated Durable Object. Its three logs have independent
// creator and signing identities. The public RPC surface is read-only.
import {
  createLog,
  createSqlLogStorage,
  deriveLogPrincipal,
  LogApplicationSession,
  MemoryBytesStore,
  openLogServiceHost,
  signHostRequest,
  createLogServiceHandler,
  type LogServiceMethod,
  type TransferredCasNode,
  type LogPrincipalIdentity,
} from '@chronolog/peer-session/log-service';
import { publicNames } from './log-authority';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { products, initial, type State, type Candidate } from '../../contract/release-plan.mjs';
import type { Tendril } from './tendril';

const TEAM_RELEASE_REDUCER = `export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator', tx.author)) return { ok: false, code: 'release:admin_required' };
    const s = state && typeof state === 'object' ? state : { streams: {} };
    const p = tx.payload && typeof tx.payload === 'object' ? tx.payload : null;
    if (!p || typeof p.stream !== 'string' || !Array.isArray(p.entries)) return { ok: false, code: 'release:invalid_payload' };
    const streamMap = {};
    for (const item of p.entries) {
      if (!item || typeof item !== 'object' || typeof item.key !== 'string') continue;
      const rec = { ...item };
      delete rec.key;
      streamMap[item.key] = rec;
    }
    return { ok: true, state: { streams: { ...(s.streams || {}), [p.stream]: streamMap } } };
  },
  query(state, input) {
    const s = state && typeof state === 'object' ? state : { streams: {} };
    if (input && input.kind === 'stream' && typeof input.stream === 'string') {
      const m = (s.streams && s.streams[input.stream]) || {};
      return { entries: Object.keys(m).sort().map(k => [k, m[k]]) };
    }
    return { entries: [] };
  },
};`;

const DAY = 86400000;
export const readMethods: readonly LogServiceMethod[] = [
  'info',
  'genesisOf',
  'boot',
  'pullAfter',
  'entriesNamed',
  'getLatestCheckpoint',
  'getContent',
  'holdsContent',
];
import { logServiceOriginRule } from './urls';
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const key = (n: string) => 'releases:' + n;
const bodyView = (value: Uint8Array) => Uint8Array.from(value).buffer;
type Pins = Record<string, string>;
type Row = { key: string; [key: string]: unknown };
type View = { entries: Row[]; time: number };
export class TeamLogs {
  readonly host;
  readonly root: Uint8Array;
  constructor(readonly t: Tendril) {
    const seed = t.db.get<string | null>(key('root'), null);
    this.root = seed ? bytes(seed) : crypto.getRandomValues(new Uint8Array(32));
    if (!seed) t.db.set(key('root'), btoa(String.fromCharCode(...this.root)));
    const store = createSqlLogStorage({
      all: (sql, params) => t.db.all(sql, ...params.map((v) => (v instanceof Uint8Array ? bodyView(v) : v))),
      run: (sql, params) => {
        t.db.all(sql, ...params.map((v) => (v instanceof Uint8Array ? bodyView(v) : v)));
      },
      transaction: (fn) => t.transaction(fn),
    });
    this.host = openLogServiceHost({ identity: this.identity('host'), origins: logServiceOriginRule(t.env), store, now: () => t.now() });
  }
  identity(label: string): LogPrincipalIdentity {
    const n = this.t.db.get<number>(key('epoch/' + label), 0);
    return deriveLogPrincipal(this.root, 'team-release/v1/' + label + (n ? '/' + n : ''));
  }
  get pins() {
    return this.t.db.get<Pins>(key('pins'), {});
  }
  get state() {
    return this.t.db.get<State>(key('state'), initial());
  }
  set state(s: State) {
    this.t.db.set(key('state'), s);
  }
  async provision() {
    for (const product of products) {
      if (this.pins[product]) continue;
      const creator = this.identity(product);
      const genesis = await createLog(this.host, {
        creator,
        finality: {
          signers: { keys: [creator.id] },
          quorum: 1,
          intervalMs: 0,
          quietMs: 5000,
        },
        domains: [{ domain: 'release', isDefaultDomain: true, topics: ['releases'] }],
        grants: [{ subject: '@anyone', role: 'reader', target: 'page' }],
      });
      const app = await LogApplicationSession.open({
        genesis,
        identity: creator,
        host: this.host,
        store: new MemoryBytesStore(),
        syncIntervalMs: 0,
        sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }),
        now: () => this.t.now(),
      });
      try {
        const modHash = await app.cas.put(new TextEncoder().encode(TEAM_RELEASE_REDUCER), [], 'public');
        const bound = await app.session.bindTopic({
          domain: 'release',
          topic: 'releases',
          module: `cas:sha256-${modHash}`,
        });
        if (bound.ok === false) throw Error(`RELEASE_BIND_FAILED:${bound.code}`);
        await app.sync();
      } finally {
        await app.close();
      }
      this.t.db.set(key('pins'), { ...this.pins, [product]: genesis.logId });
    }
  }
  async rotate() {
    for (const product of products) {
      const logId = this.pins[product];
      const n = this.t.db.get<number>(key('epoch/' + product), 0);
      if (logId) {
        const oldSigner = this.identity(product);
        this.t.db.set(key('epoch/' + product), n + 1);
        const newSigner = this.identity(product);
        const genesis = await this.host.genesisOf(logId);
        const app = await LogApplicationSession.open({
          genesis,
          identity: oldSigner,
          host: this.host,
          store: new MemoryBytesStore(),
          syncIntervalMs: 0,
          sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }),
          now: () => this.t.now(),
        });
        try {
          await app.sync();
          await app.admitMember({ principalHex: newSigner.publicKeyHex, role: 'owner' });
          await app.sync();
          await this.host.service.vote(logId);
        } finally {
          await app.close();
        }
      } else {
        this.t.db.set(key('epoch/' + product), n + 1);
      }
    }
  }
  async content(nodes: [string, string][], roots: string[]) {
    const logId = this.pins.tendriller!;
    const signer = this.identity('tendriller');
    const uniqueRoots = [...new Set(roots)];
    const uniqueNodes = [...new Map(nodes).entries()];
    let batch: TransferredCasNode[] = [],
      count = 0;
    const flush = async (last: boolean) => {
      await this.host.putContent(
        signHostRequest({
          to: this.host.address,
          logId,
          signer,
          action: 'put_content',
          issuedAtMs: this.t.now(),
          body: { nodes: batch, roots: last ? uniqueRoots : [] },
        })
      );
      batch = [];
      count = 0;
    };
    try {
      for (const [hash, wire] of uniqueNodes) {
        const encoded = bytes(wire);
        if (batch.length && (count + encoded.length > 1024 * 1024 || batch.length >= 128)) await flush(false);
        batch.push({ hash, encoded, partition: 'public' });
        count += encoded.length;
      }
      await flush(true);
    } catch (error) {
      if (String(error instanceof Error ? error.message : error).includes('CONTENT_UNAVAILABLE')) {
        throw Error('Incomplete release content tree', { cause: error });
      }
      throw error;
    }
    const held = new Set((await this.host.holdsContent(logId, publicNames(uniqueRoots))).held);
    if (uniqueRoots.some((root) => !held.has(root))) throw Error('Incomplete release content tree');
  }
  async home(nodes: [string, string][], root: string) {
    try {
      await this.content(nodes, [root]);
    } catch (error) {
      if (error instanceof Error && error.message === 'Incomplete release content tree') {
        throw Error('Incomplete Home tree', { cause: error.cause });
      }
      throw error;
    }
  }
  async sign(product: string, stream: string, entries: Row[]) {
    const logId = this.pins[product]!;
    const signer = this.identity(product);
    const viewName = 'channel/' + stream;
    const path = key(product + '/' + stream);
    const last = this.t.db.get<View | null>(path, null);
    const cutTimeMs = Math.max(this.t.now(), (last?.time ?? 0) + 1);
    const genesis = await this.host.genesisOf(logId);
    const app = await LogApplicationSession.open({
      genesis,
      identity: signer,
      host: this.host,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }),
      now: () => cutTimeMs,
    });
    try {
      await app.sync();
      const op = await app.write('releases', 'stage', { action: 'stage', stream: viewName, entries });
      const mat = await op.materialized();
      if (mat.outcome !== 'accepted') throw Error(`RELEASE_STAGE_REFUSED:${mat.rejectionCode ?? mat.outcome}`);
      await app.sync();
      await this.host.service.vote(logId);
    } finally {
      await app.close();
    }
    this.t.db.set(path, { entries, time: cutTimeMs });
  }
  async publish(product: string, stream: string, value: Candidate, at: number, seq: number) {
    const previous = this.t.db.get<View | null>(key(product + '/' + stream), null);
    const rows = new Map<string, Row>();
    if (product === 'chronolog-os') for (const row of previous?.entries ?? []) rows.set(row.key, row);
    for (const entry of value.entries)
      rows.set(entry.key, { ...entry, seq, publishedAtMs: at, security: 'normal', revoked: false });
    await this.sign(product, stream, [...rows.values()]);
  }
  async refresh(force = false) {
    const state = this.state;
    const denied = new Set(
      [...Object.values(state.os), ...Object.values(state.production), ...Object.values(state.staged)]
        .filter((c) => state.revoked[c.digest])
        .flatMap((c) => c.entries.map((e) => e.commitSha))
    );
    for (const product of products)
      for (const stream of ['staging', 'production']) {
        const old = this.t.db.get<View | null>(key(product + '/' + stream), null);
        if (!old || (!force && this.t.now() - old.time < 7 * DAY)) continue;
        await this.sign(
          product,
          stream,
          old.entries.map((row) => (denied.has(String(row.commitSha)) ? { ...row, revoked: true } : row))
        );
      }
  }
  async read(request: Request) {
    return (
      (await createLogServiceHandler(this.host, { prefix: '/_tendril/log', methods: [...readMethods] })(request)) ??
      new Response(null, { status: 404 })
    );
  }
}
