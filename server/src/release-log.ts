// Each team has one isolated Durable Object. Its three logs have independent
// creator and signing identities. The public RPC surface is read-only.
//
// The host makes the logs final: each genesis names the host's key as its only voter, and the host
// votes right after each write (`settle`). Its journal of votes lies in this object's storage beside
// the logs, and only calls that the object runs alone (`blockConcurrencyWhile`) vote: two open
// services over one journal would shut each other out. A log made before that names its creator's
// key, whose journal is gone, so nothing in it is ever final; `rotate` puts a new log in its place.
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
import { hostAnchorsLog } from './log-anchors';
import './quickjs';
import { products, initial, type State, type Candidate } from '../../contract/release-plan.ts';
import type { Tendril } from './tendril';

export const TEAM_RELEASE_REDUCER = `export default {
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
  'newsSince',
  'entriesNamed',
  'getLatestCheckpoint',
  'getContent',
  'holdsContent',
];
import { logServiceOriginRule } from './urls';
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const key = (n: string) => 'releases:' + n;
/** Votes owed within this are waited for; later ones are left to the object's alarm. */
const SETTLE_WAIT_MS = 1_000;
const SETTLE_TRIES = 20;
const treeRootsOf = (rows: readonly Row[]) =>
  rows.flatMap(({ treeRoot }) => (typeof treeRoot === 'string' && /^cas:sha256-([0-9a-f]{64})$/u.exec(treeRoot)?.[1]) || []);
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
    this.host = openLogServiceHost({ identity: this.identity('host'), origins: logServiceOriginRule(t.env), store, now: () => t.now(), autoVote: false });
  }
  epoch(label: string): number {
    return this.t.db.get<number>(key('epoch/' + label), 0);
  }
  identity(label: string, n = this.epoch(label)): LogPrincipalIdentity {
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
      const logId = await this.create(this.identity(product));
      this.t.db.set(key('pins'), { ...this.pins, [product]: logId });
    }
  }
  /** A new log whose only voter is this host. Nobody else writes, so a vote has nothing to wait for (`quietMs`). */
  private async create(creator: LogPrincipalIdentity): Promise<string> {
    const genesis = await createLog(this.host, {
      creator,
      finality: {
        signers: { keys: [this.host.service.identity.id] },
        quorum: 1,
        intervalMs: 0,
        quietMs: 0,
      },
      grants: [{ subject: '@anyone', role: 'reader', target: 'page' }],
    });
    const app = await LogApplicationSession.open({
      genesis,
      identity: creator,
      host: this.host,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      now: () => this.t.now(),
    });
    try {
      const modHash = await app.cas.put(new TextEncoder().encode(TEAM_RELEASE_REDUCER), [], 'public');
      const bound = await app.session.bindTopic({
        topic: 'releases',
        module: `cas:sha256-${modHash}`,
      });
      if (bound.ok === false) throw Error(`RELEASE_BIND_FAILED:${bound.code}`);
      await app.sync();
    } finally {
      await app.close();
    }
    await this.settle(genesis.logId);
    return genesis.logId;
  }
  /**
   * Vote until nothing is owed: what was written is final then. What is due later is left to the
   * object's alarm. A log that this host doesn't vote in owes nothing. Only inside `blockConcurrencyWhile`.
   */
  async settle(logId: string): Promise<void> {
    for (let tries = 0; ; tries++) {
      const votes = await this.host.service.vote(logId);
      // A backup without the last votes would cost the restored host its voice
      if (votes.length > 0) this.t.db.set('backup-needed', true);
      const next = await this.host.service.nextVoteAt(logId);
      if (next === null) return;
      const wait = next - this.t.now();
      if (wait > SETTLE_WAIT_MS || tries >= SETTLE_TRIES) {
        const at = Math.max(next - this.t.skew, Date.now() + SETTLE_WAIT_MS);
        const held = await this.t.ctx.storage.getAlarm();
        if (held === null || held > at) await this.t.ctx.storage.setAlarm(at);
        return;
      }
      await new Promise((done) => setTimeout(done, Math.max(1, wait)));
    }
  }
  /** Give what an interrupted write still owes. */
  async settleAll(): Promise<void> {
    for (const product of products) {
      const logId = this.pins[product];
      if (logId) await this.settle(logId);
    }
  }
  /**
   * Another log in place of one that this host can't make final, under the next key. `refresh(true)`
   * signs the held views in it. The earlier log stays readable under its own ID and gets nothing new.
   */
  private async replace(product: string, from: string): Promise<void> {
    const epoch = this.epoch(product) + 1;
    const creator = this.identity(product, epoch);
    const logId = await this.create(creator);
    const rows = ['staging', 'production'].flatMap(
      (stream) => this.t.db.get<View | null>(key(product + '/' + stream), null)?.entries ?? []
    );
    const roots = [...new Set(treeRootsOf(rows))];
    if (roots.length) await this.store(logId, creator, await this.nodesOf(from, roots), roots);
    this.t.transaction(() => {
      this.t.db.set(key('epoch/' + product), epoch);
      this.t.db.set(key('pins'), { ...this.pins, [product]: logId });
    });
  }
  /** Every node of these trees, from a log that has them. */
  private async nodesOf(logId: string, roots: readonly string[]): Promise<TransferredCasNode[]> {
    const nodes: TransferredCasNode[] = [];
    const known = new Set(roots);
    const queue = [...known];
    while (queue.length) {
      // An answer may stop at its size: what it left out without calling it absent is asked for again
      const asked = queue.splice(0, 64);
      const got = await this.host.service.getContent(logId, publicNames(asked), { links: true });
      const came = new Set(got.nodes.map((node) => node.hash));
      if (!came.size || got.absent.length) throw Error('Incomplete release content tree');
      queue.push(...asked.filter((hash) => !came.has(hash)));
      for (const { links = [], ...node } of got.nodes) {
        nodes.push(node);
        for (const link of links) if (!known.has(link)) { known.add(link); queue.push(link); }
      }
    }
    return nodes;
  }
  async rotate() {
    for (const product of products) {
      const logId = this.pins[product];
      const n = this.epoch(product);
      if (logId && !hostAnchorsLog(await this.host.genesisOf(logId), this.host.service.identity.id)) {
        await this.replace(product, logId);
      } else if (logId) {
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
          now: () => this.t.now(),
        });
        try {
          await app.sync();
          await app.admitMember({ principalHex: newSigner.publicKeyHex, role: 'owner' });
          await app.sync();
        } finally {
          await app.close();
        }
        await this.settle(logId);
      } else {
        this.t.db.set(key('epoch/' + product), n + 1);
      }
    }
  }
  async content(nodes: [string, string][], roots: string[]) {
    await this.store(
      this.pins.tendriller!,
      this.identity('tendriller'),
      [...new Map(nodes)].map(([hash, wire]) => ({ hash, encoded: bytes(wire), partition: 'public' })),
      roots
    );
  }
  private async store(logId: string, signer: LogPrincipalIdentity, nodes: readonly TransferredCasNode[], roots: string[]) {
    const uniqueRoots = [...new Set(roots)];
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
      for (const node of nodes) {
        if (batch.length && (count + node.encoded.length > 1024 * 1024 || batch.length >= 128)) await flush(false);
        batch.push(node);
        count += node.encoded.length;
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
      now: () => cutTimeMs,
    });
    try {
      await app.sync();
      const op = await app.write('releases', 'stage', { action: 'stage', stream: viewName, entries });
      const mat = await op.materialized();
      if (mat.outcome !== 'accepted') throw Error(`RELEASE_STAGE_REFUSED:${mat.rejectionCode ?? mat.outcome}`);
      await app.sync();
    } finally {
      await app.close();
    }
    await this.settle(logId);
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
