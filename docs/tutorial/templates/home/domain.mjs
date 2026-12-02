import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

const REDUCER = `
import { rowsToObjects, withDb } from 'chronolog/sqlite-helpers';

function ensureSchema(db) {
  db.exec(\`
    CREATE TABLE IF NOT EXISTS home_links (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      origin TEXT NOT NULL,
      log_id TEXT NOT NULL DEFAULT '',
      folder TEXT NOT NULL DEFAULT 'General',
      notes TEXT NOT NULL DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
  \`);
}

function apply(db, input, tx) {
  const now = Number(tx.authorTimestampMs);
  const action = String(input?.action ?? '');

  if (action === 'upsert_link') {
    const id = String(input?.id ?? '').trim();
    const title = String(input?.title ?? '').trim();
    const url = String(input?.url ?? '').trim();
    const origin = String(input?.origin ?? '').trim();
    if (!(url.startsWith('https://') || url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:')) || url.split('/').slice(0, 3).join('/') !== origin) throw new Error('invalid page URL');
    if (!id || id.length > 64 || !title || title.length > 200 || !url || !origin) {
      throw new Error('id, title, url and origin are required');
    }
    db.exec(
      \`INSERT INTO home_links (id, slug, title, url, origin, log_id, folder, notes, pinned, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         slug = excluded.slug,
         title = excluded.title,
         url = excluded.url,
         origin = excluded.origin,
         log_id = CASE WHEN excluded.log_id != '' THEN excluded.log_id ELSE home_links.log_id END,
         folder = excluded.folder,
         notes = excluded.notes,
         pinned = excluded.pinned,
         updated_at = excluded.updated_at\`,
      [
        id,
        String(input?.slug ?? '').slice(0, 80),
        title,
        url,
        origin.slice(0, 256),
        String(input?.logId ?? '').slice(0, 64),
        String(input?.folder ?? 'General').trim().slice(0, 64) || 'General',
        String(input?.notes ?? '').slice(0, 2000),
        input?.pinned ? 1 : 0,
        now,
      ],
    );
    return { ok: true, id };
  }

  if (action === 'remove_link') {
    const id = String(input?.id ?? '').trim();
    if (!id) throw new Error('id required');
    db.exec('DELETE FROM home_links WHERE id = ?', [id]);
    return { ok: true, id };
  }

  throw new Error('unknown action: ' + action);
}

function read(db, args) {
  const q = String(args?.q ?? '').trim().toLowerCase();
  const folder = String(args?.folder ?? '').trim();
  let sql = 'SELECT id, slug, title, url, origin, log_id, folder, notes, pinned, updated_at FROM home_links WHERE 1=1';
  const params = [];
  if (folder) {
    sql += ' AND folder = ?';
    params.push(folder);
  }
  if (q) {
    sql += ' AND (lower(title) LIKE ? OR lower(slug) LIKE ? OR lower(folder) LIKE ? OR lower(notes) LIKE ?)';
    const like = '%' + q + '%';
    params.push(like, like, like, like);
  }
  sql += ' ORDER BY pinned DESC, updated_at DESC, title ASC LIMIT 500';
  const links = rowsToObjects(db.query(sql, params));
  const folders = rowsToObjects(db.query('SELECT DISTINCT folder FROM home_links ORDER BY folder ASC')).map(r => r.folder);
  return { links, folders };
}
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    try {
      return withDb(state?.dbRoot, db => {
        if (!state?.dbRoot) ensureSchema(db);
        apply(db, tx.payload, tx);
        return { ok: true, state: { dbRoot: db.commit() } };
      });
    } catch (error) {
      return { ok: false, code: 'invalid_write', detail: String(error.message) };
    }
  },
  query(state, args) {
    if (!state?.dbRoot) return { links: [], folders: [] };
    return withDb(state.dbRoot, db => read(db, args));
  },
};
`;

// Each child has its own recovery credential. This reducer belongs to the owner-only group in tendril.json.
const RECOVERY = `
const hex = /^[0-9a-f]{64}$/;
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator')) return { ok: false, code: 'admin_required' };
    const input = tx.payload;
    if (!input || !hex.test(input.logId)) return { ok: false, code: 'invalid_child' };
    const current = state?.[input.logId] ?? null;
    if ((current?.version ?? null) !== input.expected) return { ok: false, code: 'recovery_changed' };
    let next;
    if (input.action === 'prepare' && !current?.pending && hex.test(input.secret) &&
        typeof input.origin === 'string' && typeof input.pageId === 'string') {
      next = { origin: input.origin, pageId: input.pageId, secret: input.secret, version: tx.opId,
        previous: current?.keyring ?? null, pending: true };
    } else if (input.action === 'activate' && current?.pending && hex.test(input.keyring)) {
      next = { ...current, pending: false, previous: null, keyring: input.keyring };
    } else return { ok: false, code: 'invalid_recovery_transition' };
    return { ok: true, state: { ...state, [input.logId]: next } };
  },
  query(state, args) {
    if (args?.list) return Object.entries(state ?? {}).map(([logId, row]) =>
      ({ logId, pageId: row.pageId, pending: row.pending, origin: row.origin }));
    const row = state?.[args?.logId];
    if (!row || (args.origin !== undefined && row.origin !== args.origin)) return null;
    return row;
  },
};
`;

export const imports = { 'app/home': REDUCER, 'app/home-recovery': RECOVERY };
export const topics = { home: { module: 'app/home' }, homeRecovery: { module: 'app/home-recovery' } };
export const definition = defineApplication({
  id: 'home',
  version: '1',
  commands: {
    upsertLink: defineCommand({
      description: 'Upsert link in the home page.',
      input: { type: 'object', properties: { id: { type: 'string', maxLength: 64 }, slug: { type: 'string', maxLength: 80 }, title: { type: 'string', maxLength: 200 }, url: { type: 'string', maxLength: 2048 }, origin: { type: 'string', maxLength: 256 }, logId: { type: 'string', maxLength: 64 }, folder: { type: 'string', maxLength: 64 }, notes: { type: 'string', maxLength: 2000 }, pinned: { type: 'boolean' } }, required: ['id', 'title', 'url', 'origin'], additionalProperties: false },
      prepare: input => [{ topic: 'home', input: { ...input, action: 'upsert_link' } }],
    }),
    removeLink: defineCommand({
      description: 'Remove link in the home page.',
      input: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'], additionalProperties: false },
      prepare: input => [{ topic: 'home', input: { ...input, action: 'remove_link' } }],
    }),
  },
  queries: {
    directory: defineQuery({
      description: 'Read the home page.',
      input: { anyOf: [{ type: 'null' }, { type: 'object', properties: { q: { type: 'string', maxLength: 200 }, folder: { type: 'string', maxLength: 64 } }, additionalProperties: false }] },
      read: (view, input) => view.query('home', input),
    }),
  },
});
