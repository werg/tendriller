import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

// Composable custom `$admission` overlay built on Chronolog's `attestedAdmission`:
// 1. Enforces a hard privilege ceiling on `scope:steward` members (never administrator or writer).
// 2. Restricts `scope:steward` operations strictly to `$admission`, `$keys`, and `$publications`
//    (and `$publications` further locks Steward out permanently after the single rev 0 -> 1 bootstrap).
// 3. Blocks removing Cloud Steward until at least one human `subject: 'device'` administrator is admitted.
// 4. Once a human device administrator exists, blocks removing or demoting the last human device administrator.
const HOME_ADMISSION = `
import { createAdmission, attestedAdmission } from 'chronolog/admission';

const hasScope = (m, s) => Array.isArray(m?.scopes) && m.scopes.includes(s);
const isHumanAdmin = m => Boolean(m && m.administrator && m.subject === 'device' && !hasScope(m, 'steward'));

export default createAdmission({
  base: attestedAdmission,
  authorize(state, tx, ctx) {
    const members = attestedAdmission.query(state, { kind: 'roster' }, ctx)?.members ?? [];
    const actor = members.find(m => m.publicKey === tx.author) ?? null;
    if (hasScope(actor, 'steward')) {
      const updates = Array.isArray(tx.updates) ? tx.updates : [];
      for (const u of updates) {
        if (u.topic !== '$admission' && u.topic !== '$keys' && u.topic !== '$publications') {
          return { ok: false, code: 'steward_control_topics_only' };
        }
      }
    }
    return { ok: true };
  },
  reduce(state, tx, ctx, base) {
    const input = tx.payload;
    if (!input || typeof input !== 'object') return base.reduce(state, tx, ctx);
    const beforeMembers = base.query(state, { kind: 'roster' }, ctx)?.members ?? [];

    if (input.action === 'setMember' && input.member && typeof input.member === 'object') {
      const prev = beforeMembers.find(m => m.publicKey === input.member.publicKey) ?? null;
      if (hasScope(prev, 'steward') || hasScope(input.member, 'steward')) {
        if (input.member.administrator || input.member.writer) {
          return { ok: false, code: 'steward_privilege_escalation_forbidden' };
        }
      }
    }

    if (input.action === 'removeMember' && typeof input.publicKey === 'string') {
      const target = beforeMembers.find(m => m.publicKey === input.publicKey) ?? null;
      if (hasScope(target, 'steward') && !beforeMembers.some(m => m.publicKey !== input.publicKey && isHumanAdmin(m))) {
        return { ok: false, code: 'steward_exit_requires_device_admin' };
      }
    }

    const res = base.reduce(state, tx, ctx);
    if (!res || !res.ok) return res;

    if (input.action === 'removeMember' || input.action === 'setMember') {
      const hadHumanAdmin = beforeMembers.some(isHumanAdmin);
      const afterMembers = base.query(res.state, { kind: 'roster' }, ctx)?.members ?? [];
      if (hadHumanAdmin && !afterMembers.some(isHumanAdmin)) {
        return { ok: false, code: 'last_human_admin_required' };
      }
    }
    return res;
  },
});
`;

// Composable custom `$publications` overlay wrapping `chronolog/publications:signedReleases`:
// 1. Keeps the default (`main`) branch strictly `admins`-only so agents/non-admins can never overwrite Home's UI.
// 2. Grants a one-shot bootstrap publish (`revision === 0`) to `scope:steward`; after rev 1, Steward is locked out.
// 3. Rejects incomplete `main` releases missing `index.html`, `configuration.json`, or `worker.mjs`.
const HOME_PUBLICATIONS = `
import { signedReleases } from 'chronolog/publications';

const REQUIRED_MAIN_FILES = ['index.html', 'configuration.json', 'worker.mjs'];

export default {
  reduce(state, tx, ctx) {
    const input = tx.payload;
    if (!input || typeof input !== 'object') return signedReleases.reduce(state, tx, ctx);
    const cur = state && typeof state === 'object' ? state : { defaultBranch: 'main', branches: {} };
    const defaultBranch = typeof cur.defaultBranch === 'string' ? cur.defaultBranch : 'main';
    const branch = input.branch === undefined ? defaultBranch : input.branch;
    const isSteward = !ctx.can('administrator', tx.author) && ctx.can('scope:steward', tx.author);

    if (input.action === 'configureBranch' && branch === defaultBranch) {
      if (input.policy?.write?.mode !== 'admins') {
        return { ok: false, code: 'home_main_admins_only' };
      }
    }

    if (input.action === 'publish' && branch === defaultBranch) {
      const files = Array.isArray(input.files) ? input.files : [];
      const paths = new Set(files.map(f => f?.path));
      if (input.entry !== 'index.html' || !REQUIRED_MAIN_FILES.every(p => paths.has(p))) {
        return { ok: false, code: 'home_release_incomplete' };
      }
      const existing = cur.branches?.[branch];
      const revision = existing && Number.isSafeInteger(existing.revision) ? existing.revision : 0;
      if (isSteward) {
        if (revision > 0) return { ok: false, code: 'steward_bootstrap_publish_only' };
        const bootstrapCtx = Object.create(ctx, {
          can: {
            value(cap, actor) {
              if ((actor === undefined || actor === tx.author) && (cap === 'administrator' || cap === 'publisher')) return true;
              return ctx.can(cap, actor);
            },
          },
        });
        return signedReleases.reduce(state, tx, bootstrapCtx);
      }
    }

    if (isSteward) return { ok: false, code: 'steward_bootstrap_publish_only' };
    return signedReleases.reduce(state, tx, ctx);
  },
  query(state, input, ctx) {
    return signedReleases.query(state, input, ctx);
  },
};
`;

// Composable custom `$keys` overlay wrapping `chronolog/groups:keyGroups`:
// Allows a zero-admin `scope:steward` member to perform the ONE-SHOT initial epoch-0 announcement
// (`default` group while `currentEpoch < 0`) when admitting the first human device; thereafter
// `scope:steward` can only call `grantGroupBoxes` for attested members it admits (never rotate).
const HOME_KEYS = `
import { keyGroups } from 'chronolog/groups';

export default {
  reduce(state, tx, ctx) {
    const input = tx.payload;
    const isSteward = !ctx.can('administrator', tx.author) && ctx.can('scope:steward', tx.author);
    if (isSteward && input && typeof input === 'object' && input.action === 'rotateGroupEpoch') {
      const gid = input.group === undefined ? 'default' : input.group;
      const curEpoch = state?.groups?.[gid]?.currentEpoch ?? -1;
      if (gid === 'default' && curEpoch < 0) {
        const bootstrapCtx = Object.create(ctx, {
          can: {
            value(cap, actor) {
              if ((actor === undefined || actor === tx.author) && cap === 'administrator') return true;
              return ctx.can(cap, actor);
            },
          },
        });
        return keyGroups.reduce(state, tx, bootstrapCtx);
      }
    }
    return keyGroups.reduce(state, tx, ctx);
  },
  query(state, input, ctx) {
    return keyGroups.query(state, input, ctx);
  },
};
`;

const REDUCER = `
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

  if (action === 'upsert_link') {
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
    const existing = rowsToObjects(db.query('SELECT origin, log_id, created_by FROM home_links WHERE id = ?', [id]))[0] ?? null;
    if (existing) {
      const ownsRow = existing.created_by !== '' && existing.created_by === tx.author;
      if (!isAdmin && !ownsRow) {
        if (existing.origin !== origin || (logId && existing.log_id && existing.log_id !== logId)) {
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
export default {
  reduce(state, tx, ctx) {
    const isSteward = !ctx.can('administrator') && ctx.can('scope:steward');
    if (!ctx.can('writer') || isSteward) return { ok: false, code: 'writer_required' };
    try {
      return withDb(state?.dbRoot, db => {
        ensureSchema(db);
        apply(db, tx.payload, tx, ctx);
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

// Each child has its own recovery credential. This reducer belongs to the owner-only group in tendril.json (`agents: false`).
const RECOVERY = `
const hex = /^[0-9a-f]{64}$/;
const pageIdRe = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const originRe = /^(?:https:\\/\\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\\d{1,5})?|http:\\/\\/(?:localhost|127\\.0\\.0\\.1):\\d{1,5})$/i;

export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator')) return { ok: false, code: 'admin_required' };
    const member = ctx.query('$admission', { publicKey: tx.author });
    if (Array.isArray(member?.scopes) && member.scopes.includes('steward')) return { ok: false, code: 'steward_forbidden' };
    const input = tx.payload;
    if (!input || !hex.test(input.logId)) return { ok: false, code: 'invalid_child' };
    const current = state?.[input.logId] ?? null;
    if ((current?.version ?? null) !== input.expected) return { ok: false, code: 'recovery_changed' };
    if (input.action === 'prepare' && hex.test(input.secret) &&
        typeof input.origin === 'string' && originRe.test(input.origin) &&
        typeof input.pageId === 'string' && pageIdRe.test(input.pageId)) {
      const priorKeyring = current?.pending ? (current.previous ?? null) : (current?.keyring ?? null);
      const next = {
        origin: input.origin,
        pageId: input.pageId,
        secret: input.secret,
        version: tx.opId,
        previous: priorKeyring,
        pending: true,
        ...(current?.pending && current.previousSecret ? { previousSecret: current.previousSecret } : current?.keyring ? { previousSecret: current.secret } : {}),
      };
      return { ok: true, state: { ...state, [input.logId]: next } };
    }
    if (input.action === 'activate' && current?.pending && /^[0-9a-f]{3904}$/.test(input.keyring)) {
      const next = {
        origin: current.origin,
        pageId: current.pageId,
        secret: current.secret,
        version: current.version,
        previous: null,
        pending: false,
        keyring: input.keyring,
      };
      return { ok: true, state: { ...state, [input.logId]: next } };
    }
    if (input.action === 'abort' && current?.pending) {
      const nextState = { ...state };
      if (current.previous && current.previousSecret) {
        nextState[input.logId] = {
          origin: current.origin,
          pageId: current.pageId,
          secret: current.previousSecret,
          version: tx.opId,
          previous: null,
          pending: false,
          keyring: current.previous,
        };
      } else {
        delete nextState[input.logId];
      }
      return { ok: true, state: nextState };
    }
    return { ok: false, code: 'invalid_recovery_transition' };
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

export const agentGrant = { reader: true, writer: true, administrator: false, publisher: false };

export const imports = {
  'app/home-admission': HOME_ADMISSION,
  'app/home-publications': HOME_PUBLICATIONS,
  'app/home-keys': HOME_KEYS,
  'app/home': REDUCER,
  'app/home-recovery': RECOVERY,
};

export const topics = {
  $admission: { module: 'app/home-admission', export: 'default' },
  $keys: { module: 'app/home-keys', export: 'default' },
  $publications: {
    module: 'app/home-publications',
    export: 'default',
    initialState: {
      format: 'chronolog-publications/v2',
      defaultBranch: 'main',
      branches: {
        main: {
          name: 'main',
          revision: 0,
          current: null,
          history: [],
          policy: { kind: 'shared', write: { mode: 'admins' }, read: { mode: 'all' } },
        },
      },
      routes: {},
    },
  },
  home: { module: 'app/home' },
  homeRecovery: { module: 'app/home-recovery' },
};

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
