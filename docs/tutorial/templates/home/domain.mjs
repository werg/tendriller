import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { AUTHORITY_PROGRAM_REF, OUTBOX_PROGRAM_REF, defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import { STANDARD_MODULE_IMPORTS } from '@chronolog/peer-session/kernel';

// Composable custom `$admission` overlay built on Chronolog's `attestedAdmission`:
// 1. Enforces a hard privilege ceiling on `scope:steward` members (never administrator or writer).
// 2. Restricts `scope:steward` operations strictly to `$admission`, `$keys`, and `$publications`
//    (and `$publications` further locks Steward out permanently after the single rev 0 -> 1 bootstrap).
// 3. Blocks removing Cloud Steward until at least one human `subject: 'device'` administrator is admitted.
// 4. Once a human device administrator exists, blocks removing or demoting the last human device administrator.
const HOME_ADMISSION = `
import { createAdmission, attestedAdmission } from '${STANDARD_MODULE_IMPORTS['chronolog/admission']}';
import { withAuthorityAdmission } from '${AUTHORITY_PROGRAM_REF}';
import { withOutboxAdmission } from '${OUTBOX_PROGRAM_REF}';

const hasScope = (m, s) => Array.isArray(m?.scopes) && m.scopes.includes(s);
const isHumanAdmin = m => Boolean(m && m.administrator && m.subject === 'device' && !hasScope(m, 'steward'));

export default withAuthorityAdmission(createAdmission({
  base: withOutboxAdmission(attestedAdmission),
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
}));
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
const applicationProgram = {
  reduce(state, tx, ctx) {
    const isSteward = !ctx.can('administrator') && ctx.can('scope:steward');
    if (!ctx.can('writer') || isSteward) return { ok: false, code: 'writer_required' };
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
    if (request != null && request.query !== 'directory') return ctx.reject('UNKNOWN_QUERY');
    if (!state?.dbRoot) return { links: [], folders: [] };
    return withDb(state.dbRoot, db => read(db, request?.arguments));
  },
};
`;

// Home stores target receive-bridge descriptors, never bearer secrets or shared
// signing identities. The actual receive permission lives in the target's $keys.
// Personal Homes select owner devices; organization Homes select administrators.
// Both private access groups exclude agents.
const homeAccessProgramSource = `
const hex = /^[0-9a-f]{64}$/;
const pageIdRe = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const originRe = /^(?:https:\\/\\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\\d{1,5})?|http:\\/\\/(?:localhost|127\\.0\\.0\\.1):\\d{1,5})$/i;

const applicationProgram = {
  reduce(state, tx, ctx) {
    if (!ctx.can('administrator')) return { ok: false, code: 'admin_required' };
    const member = ctx.query('$admission', { publicKey: tx.author });
    if (Array.isArray(member?.scopes) && member.scopes.includes('steward')) return { ok: false, code: 'steward_forbidden' };
    const {command, arguments:input} = tx.payload;
    if (!input || !hex.test(input.logId)) return { ok: false, code: 'invalid_child' };
    const current = state?.[input.logId] ?? null;
    if ((current?.version ?? null) !== input.expected) return { ok: false, code: 'home_access_changed' };
    if (command === 'prepare' && hex.test(input.bridgeId) && (input.sourceGroup === 'recovery' || hex.test(input.sourceGroup)) &&
        typeof input.origin === 'string' && originRe.test(input.origin) &&
        typeof input.pageId === 'string' && pageIdRe.test(input.pageId)) {
      const next = {
        origin: input.origin,
        pageId: input.pageId,
        bridgeId: input.bridgeId,
        sourceGroup: input.sourceGroup,
        version: ctx.effectId('home-access/' + input.logId),
        previous: current?.pending ? current.previous : current,
        pending: true,
      };
      return { ok: true, state: { ...state, [input.logId]: next } };
    }
    if (command === 'activate' && current?.pending && input.bridgeId === current.bridgeId) {
      const next = {
        origin: current.origin,
        pageId: current.pageId,
        bridgeId: current.bridgeId,
        sourceGroup: current.sourceGroup,
        version: ctx.effectId('home-access/' + input.logId),
        previous: null,
        pending: false,
      };
      return { ok: true, state: { ...state, [input.logId]: next } };
    }
    if (command === 'abort' && current?.pending) {
      const nextState = { ...state };
      if (current.previous) {
        nextState[input.logId] = { ...current.previous, version: ctx.effectId('home-access/' + input.logId) };
      } else {
        delete nextState[input.logId];
      }
      return { ok: true, state: nextState };
    }
    return { ok: false, code: 'invalid_home_access_transition' };
  },
  query(state, request, ctx) {
    const args = request.arguments;
    if (request.query === 'list') return Object.entries(state ?? {}).map(([logId, row]) =>
      ({ logId, pageId: row.pageId, pending: row.pending, origin: row.origin, bridgeId: row.bridgeId, sourceGroup: row.sourceGroup }));
    if (request.query !== 'entry') return ctx.reject('UNKNOWN_QUERY');
    const row = state?.[args.logId];
    if (!row || (args.origin !== undefined && row.origin !== args.origin)) return null;
    return row;
  },
};
`;

export const agentGrant = { reader: true, writer: true, administrator: false, publisher: false };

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
  homeAccess: { module: 'app/home-access' },
};

// An explicit construction contract: the owner compiles this program with the
// selected controller/outbox policies before hashing and signing genesis.
export const homeGovernance = {admission:topics.$admission};

const homeAccessId = {type:'string',pattern:'^[0-9a-f]{64}$',minLength:64,maxLength:64};
const homeAccessExpected = {anyOf:[{type:'null'},homeAccessId]};
const homeAccessIdentity = {logId:homeAccessId,expected:homeAccessExpected};

export const definition = defineApplication({
  id: 'home',
  version: '1',
  commands: {
    prepareHomeAccess: defineCommand({
      description:'Prepare a private receive bridge for a linked page.',
      topic:'homeAccess',command:'prepare',
      input:{type:'object',properties:{...homeAccessIdentity,bridgeId:homeAccessId,
        sourceGroup:{anyOf:[{type:'string',enum:['recovery']},homeAccessId]},
        origin:{type:'string',maxLength:256},pageId:{type:'string',pattern:'^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$',maxLength:64}},
        required:['logId','expected','bridgeId','sourceGroup','origin','pageId']},
    }),
    activateHomeAccess: defineCommand({
      description:'Activate the exact prepared bridge after its page confirms enrollment.',
      topic:'homeAccess',command:'activate',
      input:{type:'object',properties:{...homeAccessIdentity,bridgeId:homeAccessId},required:['logId','expected','bridgeId']},
    }),
    abortHomeAccess: defineCommand({
      description:'Cancel a prepared bridge and restore its previous active descriptor.',
      topic:'homeAccess',command:'abort',
      input:{type:'object',properties:homeAccessIdentity,required:['logId','expected']},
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
      description:'Read one private page bridge, optionally matching its browser origin.',
      topic:'homeAccess',query:'entry',
      input:{type:'object',properties:{logId:homeAccessId,origin:{type:'string',maxLength:256}},required:['logId']},
    }),
    homeAccessEntries: defineQuery({
      description:'List private receive-bridge descriptors without exposing any key material.',
      topic:'homeAccess',query:'list',input:{type:'object',properties:{}},
    }),
    directory: defineQuery({
      description: 'Read the home page.',
      input: { anyOf: [{ type: 'null' }, { type: 'object', properties: { q: { type: 'string', maxLength: 200 }, folder: { type: 'string', maxLength: 64 } }, additionalProperties: false }] },
      topic: 'home', query: 'directory',
    }),
  },
});

export const HOME_REDUCER_SOURCE = pinApplicationInterface(homeProgramSource, { topic: 'home', ...definition, diagnosticQuery: true });
export const HOME_ACCESS_REDUCER_SOURCE = pinApplicationInterface(homeAccessProgramSource, { topic: 'homeAccess', ...definition });
export const imports = {
  'app/home-admission': HOME_ADMISSION,
  'app/home-publications': HOME_PUBLICATIONS,
  'app/home-keys': HOME_KEYS,
  'app/home': HOME_REDUCER_SOURCE,
  'app/home-access': HOME_ACCESS_REDUCER_SOURCE,
};
