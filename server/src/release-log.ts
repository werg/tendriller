// Each team has one isolated Durable Object. Its three logs have independent
// creator and signing identities. The public RPC surface is read-only.
import {
  createLog,
  createSqlLogStorage,
  deriveLogPrincipal,
  openLogServiceHost,
  signHostRequest,
  createLogServiceHandler,
  type TransferredCasNode,
  type LogPrincipalIdentity,
} from '@chronolog/peer-session/log-service';
import { signExportedViewCutQuorum, signQuorumRotationCert } from '@chronolog/peer-session';
import { products, initial, type State, type Candidate } from '../../contract/release-plan.mjs';
import type { Tendril } from './tendril';

const DAY = 86400000;
export const readMethods = [
  'genesisOf',
  'readExportedView',
  'proveExportedViewRange',
  'proveExportedViewLookup',
  'getContent',
  'holdsContent',
] as const;
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const key = (n: string) => 'releases:' + n;
const bodyView = (value: Uint8Array) => Uint8Array.from(value).buffer;
type Pins = Record<string, string>;
type Cert = ReturnType<typeof signQuorumRotationCert>;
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
    this.host = openLogServiceHost({ identity: this.identity('host'), store, now: () => t.now() });
  }
  identity(label: string): LogPrincipalIdentity {
    return deriveLogPrincipal(this.root, 'team-release/v1/' + label);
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
      const genesis = await createLog(this.host, {
        creator: this.identity(product),
        finality: {
          signers: { keys: [this.identity(product + '/0').publicKeyHex] },
          quorum: 1,
          intervalMs: 0,
          slackMs: 5000,
        },
        domains: [{ domain: 'release', isDefaultDomain: true, topics: ['releases'] }],
      });
      this.t.db.set(key('pins'), { ...this.pins, [product]: genesis.logId });
    }
  }
  chain(product: string): Cert[] {
    return this.t.db
      .get<Cert[]>(key('chain/' + product), [])
      .map((cert) => ({
        ...cert,
        signatures: cert.signatures.map((s) => ({ ...s, signature: Uint8Array.from(Object.values(s.signature)) })),
      }));
  }
  rotate() {
    for (const product of products) {
      const chain = this.chain(product);
      const n = chain.length;
      const cert = signQuorumRotationCert([this.identity(product + '/' + n)], {
        logId: this.pins[product]!,
        authoritySeq: n + 1,
        nextThreshold: 1,
        effectiveAtMs: this.t.now(),
        nextSigners: [this.identity(product + '/' + (n + 1)).publicKeyHex],
      });
      this.t.db.set(key('chain/' + product), [...chain, cert]);
    }
  }
  async home(nodes: [string, string][], root: string) {
    const logId = this.pins.tendriller!;
    const signer = this.identity('tendriller');
    let batch: TransferredCasNode[] = [],
      count = 0;
    const flush = async (last: boolean) => {
      await this.host.putContent(
        signHostRequest({
          logId,
          signer,
          action: 'put_content',
          issuedAtMs: this.t.now(),
          body: { nodes: batch, roots: last ? [root] : [] },
        })
      );
      batch = [];
      count = 0;
    };
    try {
      for (const [hash, wire] of nodes) {
        const encoded = bytes(wire);
        if (batch.length && (count + encoded.length > 1024 * 1024 || batch.length >= 128)) await flush(false);
        batch.push({ hash, encoded, partition: 'public' });
        count += encoded.length;
      }
      await flush(true);
    } catch (error) {
      if (String(error instanceof Error ? error.message : error).includes('CONTENT_UNAVAILABLE')) {
        throw Error('Incomplete Home tree', { cause: error });
      }
      throw error;
    }
    if (!(await this.host.holdsContent(logId, [root])).held.includes(root)) throw Error('Incomplete Home tree');
  }
  async sign(product: string, stream: string, entries: Row[]) {
    const logId = this.pins[product]!;
    const signer = this.identity(product);
    const domain = 'release',
      viewName = 'channel/' + stream;
    const path = key(product + '/' + stream);
    const last = this.t.db.get<View | null>(path, null);
    const cutTimeMs = Math.max(this.t.now(), (last?.time ?? 0) + 1);
    const body = {
      domain,
      viewName,
      keyMode: 'order-keyed' as const,
      entries: entries.map(({ key, ...row }) => [key, encode(row)] as const),
    };
    const { viewRoot } = await this.host.draftExportedView(
      logId,
      signHostRequest({ logId, signer, action: 'publish_export', issuedAtMs: cutTimeMs, body })
    );
    const rotationChain = this.chain(product);
    const authoritySeq = rotationChain.length;
    const cut = signExportedViewCutQuorum([this.identity(product + '/' + authoritySeq)], {
      domain,
      viewName,
      logId,
      cutTimeMs,
      viewRoot,
      authoritySeq,
      rotationChain,
    });
    await this.host.publishExportedView(
      logId,
      signHostRequest({ logId, signer, action: 'publish_export', issuedAtMs: cutTimeMs, body: { ...body, cut } })
    );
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
