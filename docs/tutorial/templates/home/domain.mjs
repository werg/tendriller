const REDUCER = `
import { openDb } from 'chronolog:sqlite';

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
    CREATE TABLE IF NOT EXISTS home_keyring (
      id TEXT PRIMARY KEY,
      seed TEXT NOT NULL,
      rotated_at INTEGER NOT NULL
    );
  \`);
}

export function apply(ctx, input) {
  const db = openDb(ctx);
  ensureSchema(db);
  const now = Number(ctx.timestamp ?? 0);
  const action = String(input?.action ?? '');

  if (action === 'upsert_link') {
    if (!ctx.can('writer')) throw new Error('writer permission required');
    const id = String(input?.id ?? '').trim();
    const title = String(input?.title ?? '').trim();
    const url = String(input?.url ?? '').trim();
    const origin = String(input?.origin ?? '').trim();
    if (!id || id.length > 64 || !title || title.length > 200 || !url || !origin) {
      throw new Error('id, title, url and origin are required');
    }
    db.run(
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
        url.slice(0, 512),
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
    if (!ctx.can('writer')) throw new Error('writer permission required');
    const id = String(input?.id ?? '').trim();
    if (!id) throw new Error('id required');
    db.run('DELETE FROM home_links WHERE id = ?', [id]);
    return { ok: true, id };
  }

  if (action === 'set_keyring_seed') {
    if (!ctx.can('administrator') && !ctx.can('writer')) throw new Error('writer or administrator permission required');
    const seed = String(input?.seed ?? '').trim();
    if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error('64-hex keyring seed required');
    db.run(
      \`INSERT INTO home_keyring (id, seed, rotated_at) VALUES ('primary', ?, ?)
       ON CONFLICT(id) DO UPDATE SET seed = excluded.seed, rotated_at = excluded.rotated_at\`,
      [seed, now],
    );
    return { ok: true, rotatedAt: now };
  }

  throw new Error('unknown action: ' + action);
}

export function query(ctx, args) {
  const db = openDb(ctx);
  ensureSchema(db);
  if (args?.kind === 'keyring') {
    const row = db.get("SELECT seed, rotated_at FROM home_keyring WHERE id = 'primary'");
    return { seed: row?.seed ?? null, rotatedAt: row?.rotated_at ?? null };
  }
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
  const links = db.all(sql, params);
  const folders = db.all('SELECT DISTINCT folder FROM home_links ORDER BY folder ASC').map(r => r.folder);
  const keyring = db.get("SELECT rotated_at FROM home_keyring WHERE id = 'primary'");
  return { links, folders, keyringReady: Boolean(keyring) };
}
`;

export const imports = { 'app/home': REDUCER };
export const topics = {
  home: { module: 'app/home' },
};
export const definition = {
  topics,
  commands: {
    upsertLink: { topic: 'home', input: payload => ({ action: 'upsert_link', ...payload }) },
    removeLink: { topic: 'home', input: payload => ({ action: 'remove_link', ...payload }) },
    setKeyringSeed: { topic: 'home', input: payload => ({ action: 'set_keyring_seed', ...payload }) },
  },
  queries: {
    directory: { topic: 'home' },
    keyring: { topic: 'home', args: () => ({ kind: 'keyring' }) },
  },
};
