// Multi-Peer SQLite-CAS + Postgres-style Write RLS (`chronolog/rls`) + FTS5 Chaos Suite.
//
// Drives 4 real page-log peers (owner, alice, bob, and a read-only viewer + late cold joiner)
// through seeded concurrent SQL mutations, offline partitions, shuffled syncs, unauthorized
// RLS write spoofing/tampering, dynamic grant elevation, and FTS5 index consistency checks.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRng, parseSeed } from '../../test/chaos/prng.ts';
import { pageLogHost } from './page-log-fixture.ts';

const RLS_SQL_REDUCER = `
import { openDb } from 'chronolog:sqlite';
import { applyRls } from 'chronolog/rls';

export default {
  reduce(state, tx, ctx) {
    const input = tx.payload || {};
    const cur = state || { dbRoot: null, initialized: false };
    const isAdmin = typeof ctx?.can === 'function' ? ctx.can('administrator', tx.author) : false;
    const isWriter = isAdmin || (typeof ctx?.can === 'function' ? ctx.can('writer', tx.author) : true);

    if (input.action === 'migrate') {
      if (!isAdmin) return { ok: false, code: 'admin_required' };
      const db = openDb(cur.dbRoot);
      db.exec(\`
        CREATE TABLE IF NOT EXISTS records (
          id TEXT PRIMARY KEY NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          owner TEXT NOT NULL,
          rev INTEGER NOT NULL DEFAULT 1
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(id, title, body);
        CREATE TABLE IF NOT EXISTS write_grants (
          grantee TEXT PRIMARY KEY NOT NULL,
          granted_by TEXT NOT NULL
        );
      \`, [], { mode: 'admin' });
      applyRls(db, {
        records: {
          insert: 'NEW.owner = actor()',
          update: 'OLD.owner = actor() OR EXISTS (SELECT 1 FROM write_grants WHERE grantee = actor())',
          delete: 'OLD.owner = actor() OR EXISTS (SELECT 1 FROM write_grants WHERE grantee = actor())',
        },
      });
      return { ok: true, state: { dbRoot: db.commit(), initialized: true } };
    }

    if (!cur.initialized) return { ok: false, code: 'not_initialized' };

    if (input.action === 'grant') {
      if (!isAdmin) return { ok: false, code: 'admin_required' };
      const db = openDb(cur.dbRoot);
      db.exec('INSERT OR REPLACE INTO write_grants(grantee, granted_by) VALUES (?, actor())', [String(input.grantee || '')], { mode: 'admin' });
      return { ok: true, state: { ...cur, dbRoot: db.commit() } };
    }

    if (!isWriter) return { ok: false, code: 'writer_required' };

    try {
      const db = openDb(cur.dbRoot);
      if (input.action === 'insert') {
        const owner = input.spoofOwner ?? null;
        if (owner !== null) {
          db.exec('INSERT INTO records(id, title, body, owner, rev) VALUES (?, ?, ?, ?, 1)', [input.id, input.title, input.body, owner]);
        } else {
          db.exec('INSERT INTO records(id, title, body, owner, rev) VALUES (?, ?, ?, actor(), 1)', [input.id, input.title, input.body]);
        }
        db.exec('INSERT INTO records_fts(id, title, body) VALUES (?, ?, ?)', [input.id, input.title, input.body], { mode: 'admin' });
      } else if (input.action === 'update') {
        db.exec('UPDATE records SET title = ?, body = ?, rev = rev + 1 WHERE id = ?', [input.title, input.body, input.id]);
        db.exec('DELETE FROM records_fts WHERE id = ?', [input.id], { mode: 'admin' });
        db.exec('INSERT INTO records_fts(id, title, body) VALUES (?, ?, ?)', [input.id, input.title, input.body], { mode: 'admin' });
      } else if (input.action === 'delete') {
        db.exec('DELETE FROM records WHERE id = ?', [input.id]);
        db.exec('DELETE FROM records_fts WHERE id = ?', [input.id], { mode: 'admin' });
      } else {
        return { ok: false, code: 'unknown_action' };
      }
      return { ok: true, state: { ...cur, dbRoot: db.commit() } };
    } catch (err) {
      return { ok: false, code: 'rls_denied', detail: String(err && err.message ? err.message : err) };
    }
  },
  query(state, req) {
    if (!state?.dbRoot) return { rows: [], ftsCount: 0, matches: [] };
    const db = openDb(state.dbRoot);
    if (req?.match) {
      const hits = db.query('SELECT id FROM records_fts WHERE records_fts MATCH ? ORDER BY id', [req.match]).rows.map(([id]) => id);
      return { matches: hits };
    }
    const rows = db.query('SELECT id, title, body, owner, rev FROM records ORDER BY id').rows
      .map(([id, title, body, owner, rev]) => ({ id, title, body, owner, rev }));
    const ftsCount = Number(db.query('SELECT count(*) FROM records_fts').rows[0]?.[0] ?? 0);
    return { rows, ftsCount, dbRoot: state.dbRoot };
  },
};
`;

const imports = { 'app/rls': RLS_SQL_REDUCER };
const topics = { rls: { module: 'app/rls' } };

type PageLogPeer = Awaited<ReturnType<ReturnType<typeof pageLogHost>['open']>>;
interface RlsQueryView {
  rows: Array<{ id: string; title: string; body: string; owner: string; rev: number }>;
  ftsCount: number;
  dbRoot?: string;
  matches?: string[];
}

const submitRls = async (peer: PageLogPeer, input: Record<string, unknown>) => {
  const op = await peer.app.submit({ updates: [{ topic: 'rls', input }] });
  return op.materialized({ signal: AbortSignal.timeout(20_000) });
};

test('SQLite-CAS + chronolog/rls + FTS5 multi-peer chaos storm enforces write guards and converges bit-identically', { timeout: 120_000 }, async t => {
  const seed = parseSeed(process.env.SQL_RLS_CHAOS_SEED) ?? 20261226;
  const rng = createRng(seed);
  const host = pageLogHost();
  t.after(() => host.close());

  const owner = await host.open({ account: 'acct:owner', imports, topics });
  const alice = await host.open({ account: 'acct:alice', imports, topics });
  const bob = await host.open({ account: 'acct:bob', imports, topics });
  await host.syncAll();

  // Non-admin cannot run migration.
  const nonAdminMigrate = await submitRls(alice, { action: 'migrate' });
  assert.equal(nonAdminMigrate.outcome, 'rejected');

  // Owner initializes schema + RLS triggers.
  const migrated = await submitRls(owner, { action: 'migrate' });
  assert.equal(migrated.outcome, 'accepted');
  await host.syncAll();

  // Resolve actor() identities by inserting one probe row each.
  const initOwner = await submitRls(owner, { action: 'insert', id: 'seed-owner', title: 'Owner Seed', body: 'baseline alpha' });
  const initAlice = await submitRls(alice, { action: 'insert', id: 'seed-alice', title: 'Alice Seed', body: 'baseline beta' });
  const initBob = await submitRls(bob, { action: 'insert', id: 'seed-bob', title: 'Bob Seed', body: 'baseline gamma' });
  assert.equal(initOwner.outcome, 'accepted');
  assert.equal(initAlice.outcome, 'accepted');
  assert.equal(initBob.outcome, 'accepted');
  await host.syncAll();

  const initialView = (await owner.app.query('rls', null)) as RlsQueryView;
  const actorById = Object.fromEntries(initialView.rows.map(r => [r.id, r.owner]));
  const aliceActor = actorById['seed-alice'];
  const bobActor = actorById['seed-bob'];
  assert.ok(aliceActor && bobActor && aliceActor !== bobActor, 'distinct kernel actor() ids required');

  // 1. Adversarial RLS checks: spoofing another author on INSERT, updating/deleting another user's row without grant.
  const spoofed = await submitRls(alice, { action: 'insert', id: 'spoof-1', title: 'Fake', body: 'forged', spoofOwner: bobActor });
  assert.equal(spoofed.outcome, 'rejected', 'RLS must reject INSERT with spoofed owner != actor()');

  const ungrantedUpdate = await submitRls(bob, { action: 'update', id: 'seed-alice', title: 'Hijacked', body: 'nope' });
  assert.equal(ungrantedUpdate.outcome, 'rejected', 'RLS must reject UPDATE of another actor row without grant');

  const ungrantedDelete = await submitRls(bob, { action: 'delete', id: 'seed-alice' });
  assert.equal(ungrantedDelete.outcome, 'rejected', 'RLS must reject DELETE of another actor row without grant');

  // 2. Seeded multi-peer offline + concurrent mutation storm with shuffled syncs.
  const peers = [
    { name: 'owner', peer: owner, ids: ['seed-owner'] },
    { name: 'alice', peer: alice, ids: ['seed-alice'] },
    { name: 'bob', peer: bob, ids: ['seed-bob'] },
  ];
  let seq = 0;
  for (let round = 0; round < 6; round++) {
    // Each peer performs 2-4 local offline mutations before syncing in shuffled order.
    for (const entry of peers) {
      const ops = rng.int(2, 4);
      for (let k = 0; k < ops; k++) {
        const roll = rng.next();
        if (roll < 0.55 || entry.ids.length <= 1) {
          const id = `${entry.name}-r${round}-${seq++}`;
          const res = await submitRls(entry.peer, {
            action: 'insert',
            id,
            title: `Doc ${id}`,
            body: `round_${round} token_${id} shared_term`,
          });
          assert.equal(res.outcome, 'accepted', `legitimate insert ${id} must succeed`);
          entry.ids.push(id);
        } else if (roll < 0.85) {
          const id = rng.pick(entry.ids);
          const res = await submitRls(entry.peer, {
            action: 'update',
            id,
            title: `Updated ${id} r${round}`,
            body: `edited_${round} token_${id} shared_term`,
          });
          assert.equal(res.outcome, 'accepted', `owner update ${id} must succeed`);
        } else {
          const idx = rng.int(1, entry.ids.length - 1);
          const [id] = entry.ids.splice(idx, 1);
          const res = await submitRls(entry.peer, { action: 'delete', id });
          assert.equal(res.outcome, 'accepted', `owner delete ${id} must succeed`);
        }
      }
      // Also inject periodic adversarial cross-actor update attempts that must always be refused.
      const other = peers[(peers.indexOf(entry) + 1) % peers.length]!;
      if (other.ids.length > 0) {
        const bad = await submitRls(entry.peer, { action: 'update', id: other.ids[0], title: 'Illegal', body: 'blocked' });
        assert.equal(bad.outcome, 'rejected', `${entry.name} must not modify ${other.name}'s row without grant`);
      }
    }
    // Shuffled sync order across all peers (two passes for full exchange).
    const order = [...peers];
    for (let pass = 0; pass < 2; pass++) {
      for (let i = order.length - 1; i > 0; i--) {
        const j = rng.int(0, i);
        [order[i], order[j]] = [order[j]!, order[i]!];
      }
      for (const entry of order) await entry.peer.app.sync();
    }
  }

  // 3. Owner grants Bob write_grants privilege; Bob can now legitimately update Alice's row.
  const granted = await submitRls(owner, { action: 'grant', grantee: bobActor });
  assert.equal(granted.outcome, 'accepted');
  await host.syncAll();

  const grantedUpdate = await submitRls(bob, {
    action: 'update',
    id: 'seed-alice',
    title: 'Alice Seed (Co-edited by Bob)',
    body: 'delegated_grant_ok shared_term',
  });
  assert.equal(grantedUpdate.outcome, 'accepted', 'granted collaborator must be allowed to update via RLS grant');
  await host.syncAll();

  // 4. Cold-joining peer replays full history and must match bit-identically (rows + FTS5 + dbRoot).
  const cold = await host.open({ account: 'acct:cold', imports, topics });
  await host.syncAll();
  await cold.app.caughtUp();

  const views = (await Promise.all([owner, alice, bob, cold].map(p => p.app.query('rls', null)))) as RlsQueryView[];
  const ref = views[0]!;
  assert.equal(ref.ftsCount, ref.rows.length, `FTS5 row count (${ref.ftsCount}) must equal live records (${ref.rows.length})`);
  assert.ok(ref.rows.length >= 10, `expected >= 10 surviving rows, got ${ref.rows.length}`);
  assert.equal(ref.rows.some(r => r.id === 'spoof-1'), false, 'spoofed row must never exist');
  assert.equal(ref.rows.find(r => r.id === 'seed-alice')?.title, 'Alice Seed (Co-edited by Bob)');

  for (let i = 1; i < views.length; i++) {
    assert.deepEqual(views[i]!.rows, ref.rows, `peer ${i} SQL rows must match owner identically`);
    assert.equal(views[i]!.ftsCount, ref.ftsCount, `peer ${i} FTS5 count must match owner`);
    assert.equal(views[i]!.dbRoot, ref.dbRoot, `peer ${i} SQLite-CAS Merkle dbRoot must be bit-identical`);
  }

  // Verify FTS5 search agrees across every peer.
  const ftsHits = (await Promise.all([owner, alice, bob, cold].map(p => p.app.query('rls', { match: 'delegated_grant_ok' })))) as RlsQueryView[];
  for (const hit of ftsHits) {
    assert.deepEqual(hit.matches, ['seed-alice']);
  }
});
