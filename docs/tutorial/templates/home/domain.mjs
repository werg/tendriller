import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

const homeProgramSource = `
import { rowsToObjects, withDb } from 'chronolog/sqlite-helpers';

const HEX32 = /^[0-9a-f]{64}$/;
const MAX_LINKS = 2000;
const SAFE_ORIGIN = /^(?:https:\\/\\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\\d{1,5})?|http:\\/\\/(?:localhost|127\\.0\\.0\\.1):\\d{1,5})$/i;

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
      created_by TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
  \`);
  const def = rowsToObjects(db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'home_links'"))[0]?.sql ?? '';
  if (def && !def.includes('created_by')) {
    db.exec("ALTER TABLE home_links ADD COLUMN created_by TEXT NOT NULL DEFAULT ''");
  }
}

function validUrlAndOrigin(url, origin) {
  if (!url || !origin || url.length > 2048 || origin.length > 256) return false;
  if (/[\\s\\u0000-\\u001f]/.test(url) || !SAFE_ORIGIN.test(origin)) return false;
  const parts = url.split('/');
  if (parts.length < 3) return false;
  const authority = parts[2] ?? '';
  if (authority.includes('@')) return false;
  return parts.slice(0, 3).join('/') === origin;
}

function apply(db, input, tx, ctx) {
  const now = Number(tx.authorTimestampMs);
  const action = String(input?.action ?? '');
  const isAdmin = ctx.can('administrator');

  if (action === 'upsert_link' || action === 'connect_link') {
    const id = String(input?.id ?? '').trim();
    const title = String(input?.title ?? '').trim();
    const url = String(input?.url ?? '').trim();
    const origin = String(input?.origin ?? '').trim();
    const logId = String(input?.logId ?? '').trim();
    if (!validUrlAndOrigin(url, origin)) throw new Error('invalid page URL');
    if (logId && !HEX32.test(logId)) throw new Error('invalid logId');
    if (!id || id.length > 64 || !title || title.length > 200) {
      throw new Error('id, title, url and origin are required');
    }
    if (action === 'connect_link') {
      if (!isAdmin || !HEX32.test(logId)) throw new Error('an administrator and exact log ID are required');
      // Linking grants access. Preserve the user's bookmark, including a custom
      // title, deep link, folder and pin, even if another device just edited it.
      const bookmark = rowsToObjects(db.query(
        'SELECT id, origin FROM home_links WHERE origin = ? OR id = ? ORDER BY (origin = ?) DESC, (id = ?) DESC, id LIMIT 1',
        [origin, id, origin, id],
      ))[0];
      if (bookmark) {
        if (bookmark.origin !== origin) throw new Error('this bookmark already points to another origin');
        db.exec('UPDATE home_links SET log_id = ?, updated_at = ? WHERE id = ?', [logId, now, bookmark.id]);
        return {ok:true, id:bookmark.id};
      }
    }
    const existing = rowsToObjects(db.query('SELECT origin, log_id, created_by FROM home_links WHERE id = ?', [id]))[0] ?? null;
    if (existing) {
      const ownsRow = existing.created_by !== '' && existing.created_by === tx.author;
      if (!isAdmin && !ownsRow) {
        if (existing.origin !== origin || (logId && existing.log_id !== logId)) {
          throw new Error('only administrators or the link creator may change origin or logId');
        }
      }
    } else {
      const count = rowsToObjects(db.query('SELECT COUNT(*) AS n FROM home_links'))[0]?.n ?? 0;
      if (count >= MAX_LINKS) throw new Error('home link limit reached');
    }
    db.exec(
      \`INSERT INTO home_links (id, slug, title, url, origin, log_id, folder, notes, pinned, created_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        origin,
        logId,
        String(input?.folder ?? 'General').trim().slice(0, 64) || 'General',
        String(input?.notes ?? '').slice(0, 2000),
        input?.pinned ? 1 : 0,
        tx.author,
        now,
      ],
    );
    return { ok: true, id };
  }

  if (action === 'remove_link') {
    const id = String(input?.id ?? '').trim();
    if (!id) throw new Error('id required');
    const existing = rowsToObjects(db.query('SELECT created_by FROM home_links WHERE id = ?', [id]))[0] ?? null;
    if (existing && !isAdmin && existing.created_by !== tx.author) {
      throw new Error('only administrators or the link creator may remove this link');
    }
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

// Every link, page by page in id order (the directory shows the newest 500), with how many there are
// and how many Home holds
function readLinks(db, args) {
  const size = Number.isSafeInteger(args?.limit) ? Math.min(Math.max(args.limit, 1), 500) : 500;
  const links = rowsToObjects(db.query('SELECT id, slug, title, url, folder, notes, pinned, updated_at FROM home_links WHERE id > ? ORDER BY id LIMIT ?', [String(args?.after ?? ''), size]));
  return { links, total: Number(rowsToObjects(db.query('SELECT COUNT(*) AS n FROM home_links'))[0].n), limit: MAX_LINKS };
}
const applicationProgram = {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    try {
      return withDb(state?.dbRoot, db => {
        ensureSchema(db);
        if (!tx.payload || typeof tx.payload.command !== 'string' || !Object.hasOwn(tx.payload, 'arguments')) throw Error('invalid_command');
        apply(db, { ...tx.payload.arguments, action: tx.payload.command }, tx, ctx);
        return { ok: true, state: { dbRoot: db.commit() } };
      });
    } catch (error) {
      return { ok: false, code: 'invalid_write', detail: String(error.message) };
    }
  },
  query(state, request, ctx) {
    if (request?.query === 'links') return state?.dbRoot ? withDb(state.dbRoot, db => readLinks(db, request.arguments)) : { links: [], total: 0, limit: MAX_LINKS };
    if (request != null && request.query !== 'directory') return ctx.reject('UNKNOWN_QUERY');
    if (!state?.dbRoot) return { links: [], folders: [] };
    return withDb(state.dbRoot, db => read(db, request?.arguments));
  },
};
`;

// Home's links to pages, in its access group (the owner's devices and its recovery code; no
// agents): per page log, its origin and the secret of the keyring `keyring:home` its
// administrator enrolled there. Home hands a secret only to its page's origin.
const homeAccessProgramSource = `
const hex = /^[0-9a-f]{64}$/;
const pageIdRe = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const originRe = /^(?:https:\\/\\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\\d{1,5})?|http:\\/\\/(?:localhost|127\\.0\\.0\\.1):\\d{1,5})$/i;
const MAX_LINKS = 2000;

const applicationProgram = {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator') || ctx.can('agent')) return { ok: false, code: 'admin_required' };
    const {command, arguments:input} = tx.payload;
    if (!input || !hex.test(input.logId)) return { ok: false, code: 'invalid_page' };
    const next = { ...(state ?? {}) };
    if (command === 'link' && hex.test(input.secret) && typeof input.origin === 'string' && originRe.test(input.origin) &&
        typeof input.pageId === 'string' && pageIdRe.test(input.pageId)) {
      if (!next[input.logId] && Object.keys(next).length >= MAX_LINKS) return { ok: false, code: 'too_many_links' };
      next[input.logId] = { origin: input.origin, pageId: input.pageId, secret: input.secret, linkedAtMs: Number(tx.authorTimestampMs) };
      return { ok: true, state: next };
    }
    if (command === 'unlink') { delete next[input.logId]; return { ok: true, state: next }; }
    return { ok: false, code: 'invalid_home_access' };
  },
  query(state, request, ctx) {
    const args = request.arguments ?? {};
    const view = (logId, row) => ({ logId, pageId: row.pageId, origin: row.origin, linkedAtMs: row.linkedAtMs });
    if (request.query === 'list') return Object.entries(state ?? {}).map(([logId, row]) => view(logId, row));
    if (request.query !== 'entry') return ctx.reject('UNKNOWN_QUERY');
    const row = state?.[args.logId];
    if (!row || (args.origin !== undefined && row.origin !== args.origin)) return null;
    return view(args.logId, row);
  },
};
`;

export const topics = {
  home: { module: 'app/home' },
  homeAccess: { module: 'app/home-access' },
};

// Home's access directory is the owner's alone (and its recovery code's): agents never hold it
export const groups = { access: { members: ['owner', 'home-recovery'], agents: false, topics: ['homeAccess'] } };

const homeAccessId = /** @type {const} */ ({type:'string',pattern:'^[0-9a-f]{64}$',minLength:64,maxLength:64});

export const definition = defineApplication({
  id: 'home',
  version: '1',
  commands: {
    linkHomeAccess: defineCommand({
      description:'Keep the secret of the Home keyring a page enrolled (the page log, its origin and Home page id).',
      topic:'homeAccess',command:'link',
      input:{type:'object',properties:{logId:homeAccessId,secret:homeAccessId,origin:{type:'string',maxLength:256},
        pageId:{type:'string',pattern:'^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$',maxLength:64}},required:['logId','secret','origin','pageId']},
    }),
    unlinkHomeAccess: defineCommand({
      description:'Forget a page\'s Home link (its keyring stays on the page until its administrator removes it).',
      topic:'homeAccess',command:'unlink',
      input:{type:'object',properties:{logId:homeAccessId},required:['logId']},
    }),
    upsertLink: defineCommand({
      description: 'Upsert link in the home page.',
      input: { type: 'object', properties: { id: { type: 'string', maxLength: 64 }, slug: { type: 'string', maxLength: 80 }, title: { type: 'string', maxLength: 200 }, url: { type: 'string', maxLength: 2048 }, origin: { type: 'string', maxLength: 256 }, logId: { type: 'string', maxLength: 64 }, folder: { type: 'string', maxLength: 64 }, notes: { type: 'string', maxLength: 2000 }, pinned: { type: 'boolean' } }, required: ['id', 'title', 'url', 'origin'], additionalProperties: false },
      topic: 'home', command: 'upsert_link',
    }),
    connectLink: defineCommand({
      description: 'Record a connected Tendril and preserve existing bookmarks.',
      input: {type:'object', properties:{id:{type:'string',maxLength:64}, title:{type:'string',maxLength:200},
        url:{type:'string',maxLength:2048}, origin:{type:'string',maxLength:256}, logId:{type:'string',maxLength:64}},
        required:['id','title','url','origin','logId'], additionalProperties:false},
      topic: 'home', command: 'connect_link',
    }),
    removeLink: defineCommand({
      description: 'Remove link in the home page.',
      input: { type: 'object', properties: { id: { type: 'string', maxLength: 64 } }, required: ['id'], additionalProperties: false },
      topic: 'home', command: 'remove_link',
    }),
  },
  queries: {
    homeAccessEntry: defineQuery({
      description:'Read one linked page (never its secret), optionally matching its browser origin.',
      topic:'homeAccess',query:'entry',
      input:{type:'object',properties:{logId:homeAccessId,origin:{type:'string',maxLength:256}},required:['logId']},
    }),
    homeAccessEntries: defineQuery({
      description:'List linked pages without their secrets.',
      topic:'homeAccess',query:'list',input:{type:'object',properties:{}},
    }),
    directory: defineQuery({
      description: 'Read the home page.',
      input: { anyOf: [{ type: 'null' }, { type: 'object', properties: { q: { type: 'string', maxLength: 200 }, folder: { type: 'string', maxLength: 64 } }, additionalProperties: false }] },
      topic: 'home', query: 'directory',
    }),
    links: defineQuery({
      description: 'Read every link of the home page, up to 500 at a time in id order (`after`: the last id read), with how many there are.',
      input: { type: 'object', properties: { after: { type: 'string', maxLength: 64 }, limit: { type: 'integer', minimum: 1, maximum: 500 } }, additionalProperties: false },
      topic: 'home', query: 'links',
    }),
  },
});

export const HOME_REDUCER_SOURCE = pinApplicationInterface(homeProgramSource, { topic: 'home', ...definition, diagnosticQuery: true });
export const HOME_ACCESS_REDUCER_SOURCE = pinApplicationInterface(homeAccessProgramSource, { topic: 'homeAccess', ...definition });
export const imports = {
  'app/home': HOME_REDUCER_SOURCE,
  'app/home-access': HOME_ACCESS_REDUCER_SOURCE,
};
