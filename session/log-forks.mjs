// Page forks on the page log: a copy of a page starts a new log seeded with the parent's data.
//
// The source device captures what it can read (each bound topic's state; a SQLite topic's
// database as its schema and rows), seals it to the target device's ML-KEM key, and hands it
// over in the browser (session/browser-forks.mjs) or the workspace (tools/cli). The target
// creates the child log, binds each seeded topic to a seed program, writes one `seed` command per
// topic (encrypted like any write: the data never leaves the log's key groups), then binds the
// app's own programs, which keep the seeded state. Replay is deterministic: each command folds
// under the bindings its authority height names.
//
// A fork that follows its parent, merges back and announcements on the parent are not on the
// log yet (docs/design/CUTOVER.md).
import { bytesToHex, hexToBytes } from '@chronolog/peer-session';
import { decodeLogWire, encodeLogWire } from '@chronolog/peer-session/log-service';
import { openKeyBytes, sealKeyBytes } from '../contract/key-envelope.mjs';

export const FORK_SEED_MODULE = 'tendriller/fork-seed';
const HEX64 = /^[0-9a-f]{64}$/u;
const SIGNING = /^[0-9a-f]{3904}$/u;
const WRAP = /^[0-9a-f]{2368}$/u;
const REQUEST = /^[A-Za-z0-9-]{8,96}$/u;
const SEAL_DOMAIN = 'tendriller/page-fork-seed/v1';
/** Bounds of one copy: the seed command of a topic, all topics, and a database's pages. */
export const FORK_TOPIC_MAX_BYTES = 4 * 1024 * 1024;
export const FORK_MAX_BYTES = 16 * 1024 * 1024;
const FORK_MAX_PAGES = 16_384;
const refused = (code, message) => Object.assign(new Error(message), { code });
const textEncoder = new TextEncoder();

/**
 * The seed program: an administrator's `seed` command sets the topic's state (JSON), or builds its
 * database from a schema and rows. The app's own program is bound right after and keeps the state.
 */
export const FORK_SEED_SOURCE = `import { withDb } from 'chronolog/sqlite-helpers';
const quote = name => '"' + String(name).replace(/"/g, '""') + '"';
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator')) return { ok: false, code: 'fork_seed_administrator' };
    const seed = tx.payload;
    if (!seed || seed.command !== 'seed') return { ok: false, code: 'fork_seed_only' };
    if (seed.kind === 'json') return { ok: true, state: seed.state };
    if (seed.kind !== 'sql' || !Array.isArray(seed.schema) || !Array.isArray(seed.tables)) return { ok: false, code: 'fork_seed_invalid' };
    const dbRoot = withDb(null, db => {
      for (const sql of seed.schema) db.exec(sql, [], { mode: 'admin' });
      for (const table of seed.tables) {
        const insert = 'INSERT INTO ' + quote(table.name) + ' (' + table.columns.map(quote).join(', ') + ') VALUES (' + table.columns.map(() => '?').join(', ') + ')';
        for (const row of table.rows) db.exec(insert, row, { mode: 'admin' });
      }
      for (const name of seed.rebuild ?? []) db.exec('INSERT INTO ' + quote(name) + ' (' + quote(name) + ') VALUES (\\'rebuild\\')', [], { mode: 'admin' });
      return db.commit();
    });
    return { ok: true, state: { ...(seed.rest ?? {}), dbRoot } };
  },
  query(state) { return state; },
};
`;

/** Content-addressed references in a state other than a database root (attachments, blobs). */
function resourceRefs(value) {
  const pending = [value], seen = new Set();
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string' && /^cas:sha256-[0-9a-f]{64}$/u.test(next)) return true;
    if (!next || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    if (!Array.isArray(next) && (next.profile === 'authored-content-v1' || next.profile === 'chronolog-blob-v2' || Array.isArray(next.casRoots))) return true;
    for (const child of Array.isArray(next) ? next : Object.values(next)) pending.push(child);
  }
  return false;
}

/** A SQLite topic's database as its schema and rows (virtual tables' shadow tables are rebuilt, not copied). */
async function dumpDatabase(app, sqliteDriver, dbRoot, rootHash, partition) {
  if (!sqliteDriver) throw refused('PAGE_FORK_SQL_UNAVAILABLE', 'This page cannot read its databases here.');
  const cas = app.cas;
  const release = cas.retainReads?.() ?? (() => {});
  try {
    const pages = await cas.reachable([rootHash]);
    if (pages.size > FORK_MAX_PAGES) throw refused('PAGE_FORK_TOO_LARGE', 'This page is too large to copy. Start a clean copy instead.');
    for (const hash of pages) await cas.ensureLoaded(hash);
    const db = sqliteDriver.openDb({ dbRoot: rootHash, cas, partition, actor: '0'.repeat(64), opId: 'page-fork', opTimeMs: 0n, readOnly: true,
      onMissingCas: hash => { throw refused('PAGE_FORK_DATA_MISSING', `This device lacks part of the page's data (${hash.slice(0, 12)}). Open the page until it finishes syncing, then copy it.`); } });
    try {
      const master = db.query("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid", []).rows
        .map(([type, name, sql]) => ({ type: String(type), name: String(name), sql: String(sql) }));
      const virtual = master.filter(e => e.type === 'table' && /^CREATE\s+VIRTUAL\s+TABLE/iu.test(e.sql));
      const shadow = name => virtual.some(v => name.startsWith(v.name + '_'));
      const external = new Set(virtual.filter(v => /content\s*=\s*'?[A-Za-z_]/iu.test(v.sql)).map(v => v.name));
      const schema = master.filter(e => !shadow(e.name)).map(e => e.sql);
      const tables = [];
      for (const e of master) {
        if (e.type !== 'table' || shadow(e.name) || external.has(e.name)) continue;
        const result = db.query(`SELECT * FROM "${e.name.replace(/"/gu, '""')}"`, []);
        tables.push({ name: e.name, columns: [...result.columns], rows: result.rows.map(row => [...row]) });
      }
      return { schema, tables, rebuild: [...external] };
    } finally { db.close(); }
  } finally { release(); }
}

/**
 * What this device can copy of the page (`starter: 'state'`), or nothing (`'clean'`): each topic
 * it can read, as a seed command. Topics of key groups it does not hold start empty in the copy.
 */
export async function captureForkSeed(app, { starter = 'state', sqliteDriver } = {}) {
  if (!['state', 'clean'].includes(starter)) throw refused('PAGE_FORK_FOLLOW_UNPORTED', 'A copy that follows this page’s later changes is not available yet. Make an independent copy.');
  const seeds = {}, skipped = [];
  let total = 0;
  if (starter === 'state') {
    const bindings = app.session.authority?.latest().registers.bindings ?? new Map();
    for (const topic of [...bindings.keys()].sort()) {
      const group = app.groupOfTopic(topic);
      if (group !== null && !app.holdsGroup(group)) { skipped.push(topic); continue; }
      const state = app.topic(topic);
      if (state === undefined || state === null) continue;
      let seed;
      const root = typeof state === 'object' && !Array.isArray(state) ? /^(?:cas:sha256-)?([0-9a-f]{64})$/u.exec(state.dbRoot ?? '')?.[1] : undefined;
      if (root) {
        const { dbRoot, ...rest } = state;
        if (resourceRefs(rest)) throw refused('PAGE_FORK_RESOURCES_UNPORTED', `Topic ${topic} has attachments, which a copy cannot carry yet. Start a clean copy instead.`);
        seed = { command: 'seed', kind: 'sql', ...(await dumpDatabase(app, sqliteDriver, dbRoot, root, group === null ? 'public' : 'private')), rest };
      } else {
        if (resourceRefs(state)) throw refused('PAGE_FORK_RESOURCES_UNPORTED', `Topic ${topic} has attachments, which a copy cannot carry yet. Start a clean copy instead.`);
        seed = { command: 'seed', kind: 'json', state };
      }
      const bytes = textEncoder.encode(JSON.stringify(seed)).byteLength;
      if (bytes > FORK_TOPIC_MAX_BYTES) throw refused('PAGE_FORK_TOO_LARGE', `Topic ${topic} is too large to copy (${Math.ceil(bytes / 1024)} KiB). Start a clean copy instead.`);
      total += bytes;
      if (total > FORK_MAX_BYTES) throw refused('PAGE_FORK_TOO_LARGE', 'This page is too large to copy. Start a clean copy instead.');
      seeds[topic] = seed;
    }
  }
  return { v: 1, parentLogId: app.logId, starter, seeds, skipped };
}

/** Seal a seed to a device's ML-KEM key: a fresh AES-256-GCM key in an ML-KEM envelope, and the seed under it. */
export async function sealForkSeed(seed, wrapKeyHex, context) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = textEncoder.encode(JSON.stringify([SEAL_DOMAIN, context]));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, textEncoder.encode(encodeLogWire(seed))));
    return { v: 1, key: await sealKeyBytes(wrapKeyHex, raw, SEAL_DOMAIN, context), iv: bytesToHex(iv), ct: ciphertext };
  } finally { raw.fill(0); }
}

/** Open a seed sealed to this device (`identity` is its log identity). */
export async function openForkSeed(sealed, identity, context) {
  if (sealed?.v !== 1 || !/^[0-9a-f]{24}$/u.test(sealed.iv ?? '') || !(sealed.ct instanceof Uint8Array)) throw refused('PAGE_FORK_SEED_INVALID', 'The copy’s data is damaged. Retry from the source page.');
  const raw = await openKeyBytes(identity.wrapSecretKey, bytesToHex(identity.wrapPublicKey), sealed.key, SEAL_DOMAIN, context);
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    const aad = textEncoder.encode(JSON.stringify([SEAL_DOMAIN, context]));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexToBytes(sealed.iv), additionalData: aad }, key, sealed.ct);
    const seed = decodeLogWire(new TextDecoder().decode(plain));
    if (seed?.v !== 1 || !HEX64.test(seed.parentLogId ?? '') || !seed.seeds || typeof seed.seeds !== 'object') throw refused('PAGE_FORK_SEED_INVALID', 'The copy’s data is damaged. Retry from the source page.');
    return seed;
  } finally { raw.fill(0); }
}

const seedKey = logId => `tendriller/fork-seed/${logId}`;

/**
 * Seed a child log this device just created: bind each seeded topic to the seed program, write
 * its seed, and leave the app's bindings to `bindPageTopics` (they keep the seeded state). The
 * seed is kept on the device until every topic is seeded, so an interrupted copy resumes.
 */
export async function seedForkLog(app, store, seed, { contentImports } = {}) {
  if (seed) await store.put(seedKey(app.logId), textEncoder.encode(encodeLogWire(seed)));
  const kept = await store.get(seedKey(app.logId));
  if (!kept) return { seeded: [] };
  const pending = decodeLogWire(new TextDecoder().decode(kept));
  const map = await contentImports(app.cas, { [FORK_SEED_MODULE]: FORK_SEED_SOURCE });
  const module = map[FORK_SEED_MODULE];
  const seeded = [];
  for (const [topic, input] of Object.entries(pending.seeds).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (pending.done?.includes(topic)) continue;
    const domain = app.session.domainOfTopic(topic), group = app.groupOfTopic(topic);
    // A topic the copy lacks, or of a key group this device is not in (an agent's copy), starts empty
    if (!domain || (group !== null && !app.holdsGroup(group))) continue;
    const bound = await app.session.bindTopic({ domain, topic, module, exportName: 'default', imports: map });
    if (!bound.ok) throw refused(bound.code, `Seeding ${topic} was refused: ${bound.code}`);
    const result = await (await app.write(topic, 'seed', input)).finalized();
    if (result.outcome !== 'accepted') throw refused(result.rejectionCode ?? 'PAGE_FORK_SEED_REJECTED', `Seeding ${topic} was rejected: ${result.rejectionCode}`);
    pending.done = [...(pending.done ?? []), topic];
    await store.put(seedKey(app.logId), textEncoder.encode(encodeLogWire(pending)));
    seeded.push(topic);
  }
  return { seeded, finish: () => store.delete(seedKey(app.logId)) };
}

/**
 * The fork methods of a page's owner (`forks.describe`, `page.branch.prepare`): this page's
 * lineage (from its fork handoff) and sealing a copy of it to a target device.
 */
export function forkExtensions(app, { configuration = null, sqliteDriver } = {}) {
  const prepared = new Map();
  return {
    methods: {
      'forks.describe': () => {
        const handoff = configuration?.forkHandoff ?? null;
        return { logId: app.logId, parentLogId: handoff?.parentLogId ?? null, label: handoff?.label ?? null,
          starter: handoff?.starter ?? null, canFollow: false, forks: [] };
      },
      'page.branch.prepare': async request => {
        if (!REQUEST.test(request?.requestId ?? '') || !SIGNING.test(request.publicKey ?? '') || !WRAP.test(request.wrapKey ?? '')) {
          throw refused('PAGE_FORK_HANDOFF_INVALID', 'The copy request is invalid. Retry from this page.');
        }
        if (request.mode === 'open' || request.starter === 'follow') throw refused('PAGE_FORK_FOLLOW_UNPORTED', 'A copy that follows this page’s later changes is not available yet. Make an independent copy.');
        const key = `${request.requestId}/${request.publicKey}/${request.starter}`;
        if (!prepared.has(key)) {
          prepared.set(key, (async () => {
            const seed = await captureForkSeed(app, { starter: request.starter ?? 'state', sqliteDriver });
            return { sealed: await sealForkSeed(seed, request.wrapKey, `${request.requestId}/${request.publicKey}`), skipped: seed.skipped };
          })().catch(error => { prepared.delete(key); throw error; }));
        }
        return prepared.get(key);
      },
    },
    access: { 'forks.describe': 'read', 'page.branch.prepare': 'read' },
  };
}
