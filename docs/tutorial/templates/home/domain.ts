import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';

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
    if (request != null && request.query !== 'directory') return ctx.reject('UNKNOWN_QUERY');
    if (!state?.dbRoot) return { links: [], folders: [] };
    return withDb(state.dbRoot, db => read(db, request?.arguments));
  },
};
`;

// Home's links to pages, in its access group (the owner's devices and its recovery code; no
// agents): per page log, its origin and the secret of the keyring `keyring:home` its
// administrator enrolled there. Home hands a secret only to its page's origin. Beside them, the
// devices the person said they know (`confirmed`), by the device that signed it: a device goes by
// the word of those it already trusts, and nobody can write under another's key.
const homeAccessProgramSource = `
const hex = /^[0-9a-f]{64}$/;
const pageIdRe = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const originRe = /^(?:https:\\/\\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\\d{1,5})?|http:\\/\\/(?:localhost|127\\.0\\.0\\.1):\\d{1,5})$/i;
const MAX_CONFIRMED = 500;
// The entry of Home's inbox key (HOME_INBOX_ENTRY in session/log-home.mjs), and how many of those before it stay
const INBOX = '9fcf7afba0ae29a3735ac9174a11e58eced830845a2d4fcd804cebf4bf01960e', MAX_EARLIER = 64;
const MAX_LINKS = 2000, MAX_REMOVALS = 16, MAX_KEEP = 512, MAX_OPEN = 500;
const deviceKey = /^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/, browserId = /^[0-9a-f]{32}$/;
const orNull = (value, test) => value === null || (typeof value === 'string' && test.test(value));

// Devices being removed from Home and the pages (session/log-home-removal.mjs), until every page
// has. Several of the person's devices may work on one at once, so each write says only what changed,
// and none brings back a removal another device finished. The device itself has no say in it.
function begin(state, { device, label }, now) {
  if (typeof label !== 'string' || label.length > 200) return { ok: false, code: 'invalid_removal' };
  if (state.removals[device]) return { ok: true, state };
  if (Object.keys(state.removals).length >= MAX_REMOVALS) return { ok: false, code: 'too_many_removals' };
  const begun = { device, label, browser: null, inbox: null, visit: null, keep: [], open: null, startedAtMs: now };
  return { ok: true, state: { ...state, removals: { ...state.removals, [device]: begun } } };
}
function step(state, input, isOut) {
  const before = state.removals[input.device];
  if (!before) return { ok: true, state };
  const { browser = before.browser, open = before.open } = input;
  const keep = input.keep === undefined ? before.keep : [...new Set([...before.keep, ...(Array.isArray(input.keep) ? input.keep : [null])])];
  if (!orNull(browser, browserId) || keep.length > MAX_KEEP || !keep.every(k => typeof k === 'string' && (deviceKey.test(k) || browserId.test(k))) ||
      !(open === null || (Array.isArray(open) && open.length <= MAX_OPEN && open.every(p => pageIdRe.test(p?.id) && typeof p.reason === 'string')))) return { ok: false, code: 'invalid_removal' };
  let { visit, inbox } = before;
  if (input.visit !== undefined) {
    if (typeof input.visit !== 'string' || !hex.test(input.visit)) return { ok: false, code: 'invalid_removal' };
    if (!isOut) return { ok: false, code: 'device_reads_home' };
    // What the device can know of Home's own keys ends here, in the order of the log
    if (visit === null) { visit = input.visit; inbox = state.links[INBOX]?.secret ?? null; }
  }
  return { ok: true, state: { ...state, removals: { ...state.removals, [input.device]: { ...before, browser, keep, open, visit, inbox } } } };
}

const applicationProgram = {
  reduce(state, tx, ctx) {
    if (ctx.can('agent')) return { ok: false, code: 'admin_required' };
    const {command, arguments:input} = tx.payload;
    const { links = {}, confirmed = {}, removals = {} } = state ?? {}, held = { links, confirmed, removals };
    if (command === 'confirm') {
      if (!ctx.can('writer')) return { ok: false, code: 'admin_required' };
      if (!Array.isArray(input?.devices) || input.devices.length > MAX_CONFIRMED || !input.devices.every(key => typeof key === 'string' && hex.test(key))) return { ok: false, code: 'invalid_devices' };
      const mine = [...new Set([...(confirmed[tx.author] ?? []), ...input.devices])].slice(-MAX_CONFIRMED);
      return { ok: true, state: { ...held, confirmed: { ...confirmed, [tx.author]: mine } } };
    }
    if (!ctx.can('administrator')) return { ok: false, code: 'admin_required' };
    if (command === 'removal' || command === 'removal-step' || command === 'removal-done') {
      if (!input || typeof input.device !== 'string' || !deviceKey.test(input.device) || input.device === tx.author) return { ok: false, code: 'invalid_removal' };
      if (command === 'removal') return begin(held, input, Number(tx.authorTimestampMs));
      if (command === 'removal-step') return step(held, input, !ctx.can('reader', input.device));
      const { [input.device]: _done, ...left } = removals;
      return { ok: true, state: { ...held, removals: left } };
    }
    if (!input || !hex.test(input.logId)) return { ok: false, code: 'invalid_page' };
    const next = { ...links };
    if (command === 'link' && hex.test(input.secret) && typeof input.origin === 'string' && originRe.test(input.origin) &&
        typeof input.pageId === 'string' && pageIdRe.test(input.pageId)) {
      if (!next[input.logId] && Object.keys(next).length >= MAX_LINKS) return { ok: false, code: 'too_many_links' };
      const before = next[input.logId];
      next[input.logId] = { origin: input.origin, pageId: input.pageId, secret: input.secret, linkedAtMs: Number(tx.authorTimestampMs) };
      // A page may be sealed to any inbox key there was, also to one that two devices replaced at once
      if (input.logId === INBOX && before) next[INBOX].earlier = [...new Set([before.secret, ...(before.earlier ?? [])])].filter(s => s !== input.secret).slice(0, MAX_EARLIER);
      return { ok: true, state: { ...held, links: next } };
    }
    if (command === 'unlink') { delete next[input.logId]; return { ok: true, state: { ...held, links: next } }; }
    return { ok: false, code: 'invalid_home_access' };
  },
  query(state, request, ctx) {
    const args = request.arguments ?? {};
    const view = (logId, row) => ({ logId, pageId: row.pageId, origin: row.origin, linkedAtMs: row.linkedAtMs });
    if (request.query === 'list') return Object.entries(state?.links ?? {}).map(([logId, row]) => view(logId, row));
    if (request.query !== 'entry') return ctx.reject('UNKNOWN_QUERY');
    const row = state?.links?.[args.logId];
    if (!row || (args.origin !== undefined && row.origin !== args.origin)) return null;
    return view(args.logId, row);
  },
};
`;

// Vault-only Roll secrets (`homeVault`) in the dedicated `vault` key group.
// The boxes are what keeps the secrets from the person's other devices: a device that governs Home
// reads every key group of it, this one too. So only a device the vault was sealed to (`holders`)
// writes it, or an administrator while none of those reads Home. Agents are always rejected.
const homeVaultProgramSource = `
import { sha256, verifyMLDSA65 } from 'chronolog:crypto';
const hex64 = /^[0-9a-f]{64}$/;
const hexPub = /^[0-9a-f]{3904}$/;
const hexSig = /^[0-9a-f]{6618}$/;
const boxKeyRe = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,160}$/;
const hexRe = /^[0-9a-f]+$/;
const ID_HEAD_HEX = '6368726f6e6f6c6f672f7072696e636970616c2f763282696d6c2d6473612d36355907a0';
function hexBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function validRecoveryProof(proof, boxes, ctx, author) {
  if (!proof || typeof proof !== 'object') return false;
  const { publicKeyHex, signatureHex } = proof;
  if (typeof publicKeyHex !== 'string' || !hexPub.test(publicKeyHex)) return false;
  if (typeof signatureHex !== 'string' || !hexSig.test(signatureHex)) return false;
  const id = sha256(hexBytes(ID_HEAD_HEX + publicKeyHex));
  if (!boxes || !Object.hasOwn(boxes, 'recovery:' + id) || !ctx.can('reader', id)) return false;
  return verifyMLDSA65(publicKeyHex, 'chronolog/home-vault-recovery/v1:' + ctx.logId + ':' + author, signatureHex);
}
const applicationProgram = {
  reduce(state, tx, ctx) {
    if (ctx.can('agent')) return { ok: false, code: 'agent_forbidden' };
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    const { command, arguments: input } = tx.payload ?? {};
    const now = Number(tx.authorTimestampMs);
    const holding = (state?.holders ?? []).filter(device => ctx.can('reader', device));
    const recovered = command === 'set' && validRecoveryProof(input?.recoveryProof, state?.boxes, ctx, tx.author);
    if (holding.length > 0 && !holding.includes(tx.author) && !recovered) return { ok: false, code: 'vault_prover_required' };
    if (holding.length === 0 && !ctx.can('administrator')) return { ok: false, code: 'admin_required' };
    if (command === 'clear') return { ok: true, state: null };
    if (command !== 'set' || !input || typeof input !== 'object') {
      return { ok: false, code: 'invalid_home_vault' };
    }
    const rollLogId = typeof input.rollLogId === 'string' ? input.rollLogId.trim() : '';
    const accountId = typeof input.accountId === 'string' ? input.accountId.trim() : '';
    const handle = input.handle === null || input.handle === undefined ? null : String(input.handle).trim().slice(0, 128);
    const seat = input.seat;
    const rotatedAtMs = typeof input.rotatedAtMs === 'number' && Number.isFinite(input.rotatedAtMs) && input.rotatedAtMs >= 0 ? input.rotatedAtMs : now;
    const lastingGeneration = input.lastingGeneration === undefined ? (state?.lastingGeneration ?? 1) : input.lastingGeneration;
    if (!rollLogId || rollLogId.length > 128 || !accountId || accountId.length > 128) {
      return { ok: false, code: 'invalid_vault_identity' };
    }
    if (!Number.isSafeInteger(seat) || seat < 0) return { ok: false, code: 'invalid_vault_seat' };
    if (!Number.isSafeInteger(lastingGeneration) || lastingGeneration < 1 || (state?.lastingGeneration && lastingGeneration < state.lastingGeneration)) {
      return { ok: false, code: 'invalid_lasting_generation' };
    }
    // Raw s_changing & s_lasting NEVER appear in plaintext — ONLY per-prover / per-recovery ML-KEM-768 HPKE boxes!
    const rawBoxes = input.boxes;
    if (!rawBoxes || typeof rawBoxes !== 'object' || Array.isArray(rawBoxes)) {
      return { ok: false, code: 'invalid_vault_boxes' };
    }
    const holders = input.holders;
    if (!Array.isArray(holders) || holders.length === 0 || holders.length > 64 || !holders.every(h => typeof h === 'string' && hex64.test(h))) {
      return { ok: false, code: 'invalid_vault_holders' };
    }
    const entries = Object.entries(rawBoxes);
    if (entries.length === 0 || entries.length > 64) return { ok: false, code: 'invalid_vault_boxes' };
    const boxes = {};
    for (const [k, v] of entries) {
      if (!boxKeyRe.test(k) || !v || typeof v !== 'object') return { ok: false, code: 'invalid_vault_box' };
      const enc = typeof v.encapsulatedKeyHex === 'string' ? v.encapsulatedKeyHex : '';
      const ct = typeof v.ciphertextHex === 'string' ? v.ciphertextHex : '';
      if (!enc || enc.length > 4096 || !hexRe.test(enc) || !ct || ct.length > 16384 || !hexRe.test(ct)) {
        return { ok: false, code: 'invalid_vault_box' };
      }
      boxes[k] = { encapsulatedKeyHex: enc, ciphertextHex: ct };
    }
    return {
      ok: true,
      state: {
        version: 1,
        rollLogId,
        seat,
        accountId,
        handle,
        rotatedAtMs,
        lastingGeneration,
        holders,
        boxes,
      },
    };
  },
  query(state, request, ctx) {
    if (request?.query !== 'summary') return ctx.reject('UNKNOWN_QUERY');
    if (!state) return null;
    return {
      version: state.version,
      rollLogId: state.rollLogId,
      seat: state.seat,
      accountId: state.accountId,
      handle: state.handle ?? null,
      rotatedAtMs: state.rotatedAtMs,
      lastingGeneration: state.lastingGeneration,
      recipientIds: Object.keys(state.boxes ?? {}),
    };
  },
};
`;

// Home's Faceted Device Delegation Matrix & Roll cache (`homeFacets`) in the `access` key group.
// Readable by ALL Home owner devices (including daily `'delegated'` devices); agents excluded.
// Daily devices unwrap ONLY their own HPKE-sealed seasonal credentials without touching `homeVault`.
// The vault is sealed to the devices this list calls `vault_prover`, so only one of those changes who
// is on it, what a device may do and the passes. An administrator does while no such device reads
// Home (none yet, or all lost and removed). Any other device lists itself and its own keys.
const homeFacetsProgramSource = `
import { sha256, verifyMLDSA65 } from 'chronolog:crypto';
const hex64 = /^[0-9a-f]{64}$/;
const hexPub = /^[0-9a-f]{3904}$/;
const hexSig = /^[0-9a-f]{6618}$/;
const hexWrap = /^[0-9a-f]{2368}$/;
const idRe = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const originRe = /^(?:https:\\/\\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\\d{1,5})?|http:\\/\\/(?:localhost|127\\.0\\.0\\.1):\\d{1,5})$/i;
const MAX_DEVICES = 128, MAX_FACETS = 128, MAX_GRANTS = 1024, MAX_DELEGATIONS = 2048, MAX_KEYS = 2048;
const ID_HEAD_HEX = '6368726f6e6f6c6f672f7072696e636970616c2f763282696d6c2d6473612d36355907a0';

function hexBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function validRecoveryProof(proof, recoveryKeyrings, ctx, author) {
  if (!proof || typeof proof !== 'object') return false;
  const { publicKeyHex, signatureHex } = proof;
  if (typeof publicKeyHex !== 'string' || !hexPub.test(publicKeyHex)) return false;
  if (typeof signatureHex !== 'string' || !hexSig.test(signatureHex)) return false;
  const id = sha256(hexBytes(ID_HEAD_HEX + publicKeyHex));
  if (!Array.isArray(recoveryKeyrings) || !recoveryKeyrings.includes(id) || !ctx.can('reader', id)) return false;
  return verifyMLDSA65(publicKeyHex, 'chronolog/home-vault-recovery/v1:' + ctx.logId + ':' + author, signatureHex);
}

function normCaps(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const out = {
    read: Boolean(c.read),
    write: Boolean(c.write),
    share: Boolean(c.share),
    actFor: Boolean(c.actFor),
    cas: Boolean(c.cas),
    push: Boolean(c.push),
  };
  if (typeof c.spendPerPaymentKu === 'number' && Number.isFinite(c.spendPerPaymentKu) && c.spendPerPaymentKu >= 0) out.spendPerPaymentKu = c.spendPerPaymentKu;
  if (typeof c.spendPerDayKu === 'number' && Number.isFinite(c.spendPerDayKu) && c.spendPerDayKu >= 0) out.spendPerDayKu = c.spendPerDayKu;
  if (Array.isArray(c.allowedTables)) out.allowedTables = c.allowedTables.filter(t => typeof t === 'string').slice(0, 64);
  return out;
}

function emptyState() {
  return { roll: null, devices: {}, facets: {}, grants: {}, delegations: {}, deviceKeys: {}, recoveryKeyrings: [] };
}

const applicationProgram = {
  reduce(state, tx, ctx) {
    if (ctx.can('agent')) return { ok: false, code: 'agent_forbidden' };
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    const { command, arguments: input } = tx.payload ?? {};
    const now = Number(tx.authorTimestampMs);
    const cur = state && typeof state === 'object'
      ? {
          roll: state.roll ?? null,
          devices: state.devices ?? {},
          facets: state.facets ?? {},
          grants: state.grants ?? {},
          delegations: state.delegations ?? {},
          deviceKeys: state.deviceKeys ?? {},
          recoveryKeyrings: Array.isArray(state.recoveryKeyrings) ? state.recoveryKeyrings : [],
        }
      : emptyState();
    const listed = Object.values(cur.devices);
    const provers = listed.filter(d => d.tier === 'vault_prover' && !d.revokedAtMs && ctx.can('reader', d.principalHex));
    const manages = provers.length > 0 ? provers.some(d => d.principalHex === tx.author) : ctx.can('administrator');
    const proverRequired = { ok: false, code: 'vault_prover_required' };

    if (command === 'set_recovery_keyrings') {
      if (!manages) return proverRequired;
      const keyrings = input?.keyrings;
      if (!Array.isArray(keyrings) || keyrings.length > 32 || !keyrings.every(k => typeof k === 'string' && hex64.test(k))) {
        return { ok: false, code: 'invalid_recovery_keyrings' };
      }
      return { ok: true, state: { ...cur, recoveryKeyrings: [...new Set(keyrings)].sort() } };
    }

    if (command === 'sync_roll') {
      if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_roll' };
      const origin = typeof input.origin === 'string' ? input.origin.trim() : '';
      const rollLogId = typeof input.rollLogId === 'string' ? input.rollLogId.trim() : '';
      const signerPublicKeyHex = typeof input.signerPublicKeyHex === 'string' ? input.signerPublicKeyHex : '';
      if ((origin && !originRe.test(origin)) || !rollLogId || rollLogId.length > 128) return { ok: false, code: 'invalid_roll' };
      if (signerPublicKeyHex && !hexPub.test(signerPublicKeyHex)) return { ok: false, code: 'invalid_roll_signer' };
      const known = cur.roll;
      if (!manages && known && (known.rollLogId !== rollLogId || (known.signerPublicKeyHex && known.signerPublicKeyHex !== signerPublicKeyHex))) return proverRequired;
      const lastSyncedAtMs = typeof input.lastSyncedAtMs === 'number' && Number.isFinite(input.lastSyncedAtMs) ? input.lastSyncedAtMs : now;
      const publicSeatsBundle = input.publicSeatsBundle ?? null;
      return {
        ok: true,
        state: {
          ...cur,
          roll: { origin, rollLogId, signerPublicKeyHex, lastSyncedAtMs, publicSeatsBundle },
        },
      };
    }

    if (command === 'register_device') {
      if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_device' };
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
      const label = typeof input.label === 'string' ? input.label.trim().slice(0, 128) : '';
      const tier = input.tier;
      const homeKeyIdHex = typeof input.homeKeyIdHex === 'string' ? input.homeKeyIdHex : '';
      const homePublicKeyHex = typeof input.homePublicKeyHex === 'string' ? input.homePublicKeyHex : '';
      const wrapPublicKeyHex = typeof input.wrapPublicKeyHex === 'string' ? input.wrapPublicKeyHex : '';
      const principalHex = input.principalHex ?? cur.devices[deviceId]?.principalHex;
      if (!idRe.test(deviceId) || !label || (tier !== 'vault_prover' && tier !== 'daily_delegated')) {
        return { ok: false, code: 'invalid_device' };
      }
      if (!hex64.test(homeKeyIdHex) || !hexPub.test(homePublicKeyHex) || !hexWrap.test(wrapPublicKeyHex)) {
        return { ok: false, code: 'invalid_device_keys' };
      }
      if (typeof principalHex !== 'string' || !hex64.test(principalHex)) return { ok: false, code: 'invalid_device_principal' };
      const existing = cur.devices[deviceId];
      const recovered = tier === 'vault_prover' && principalHex === tx.author && validRecoveryProof(input.recoveryProof, cur.recoveryKeyrings, ctx, tx.author);
      if (!manages && !recovered) {
        const itself = principalHex === tx.author && (!existing || existing.principalHex === tx.author);
        const wasRevoked = listed.some(d => d.principalHex === tx.author && d.revokedAtMs);
        if (tier !== 'daily_delegated' || !itself || wasRevoked) return proverRequired;
      }
      if (!existing && Object.keys(cur.devices).length >= MAX_DEVICES) return { ok: false, code: 'too_many_devices' };
      const nextDevices = {
        ...cur.devices,
        [deviceId]: {
          deviceId,
          label,
          homeKeyIdHex,
          homePublicKeyHex,
          wrapPublicKeyHex,
          tier,
          principalHex,
          addedAtMs: existing?.addedAtMs ?? now,
        },
      };
      // If downgraded to daily_delegated, downgrade any prover grants on this device to delegated.
      let nextGrants = cur.grants;
      if (tier === 'daily_delegated') {
        nextGrants = { ...cur.grants };
        for (const [k, g] of Object.entries(nextGrants)) {
          if (g.deviceId === deviceId && g.role === 'prover') nextGrants[k] = { ...g, role: 'delegated' };
        }
      }
      return { ok: true, state: { ...cur, devices: nextDevices, grants: nextGrants } };
    }

    if (command === 'revoke_device') {
      const deviceId = typeof input?.deviceId === 'string' ? input.deviceId.trim() : '';
      const existing = cur.devices[deviceId];
      if (!existing) return { ok: false, code: 'unknown_device' };
      if (!manages && existing.principalHex !== tx.author) return proverRequired;
      const revokedAtMs = typeof input?.revokedAtMs === 'number' && Number.isFinite(input.revokedAtMs) ? input.revokedAtMs : now;
      const nextDevices = { ...cur.devices, [deviceId]: { ...existing, revokedAtMs } };
      const nextGrants = { ...cur.grants };
      for (const [k, g] of Object.entries(nextGrants)) {
        if (g.deviceId === deviceId && !g.revokedAtMs) nextGrants[k] = { ...g, revokedAtMs };
      }
      const nextDelegations = {};
      for (const [k, d] of Object.entries(cur.delegations)) {
        if (d.deviceId !== deviceId) nextDelegations[k] = d;
      }
      const nextDeviceKeys = {};
      for (const [k, dk] of Object.entries(cur.deviceKeys)) {
        if (dk.deviceId !== deviceId) nextDeviceKeys[k] = dk;
      }
      return { ok: true, state: { ...cur, devices: nextDevices, grants: nextGrants, delegations: nextDelegations, deviceKeys: nextDeviceKeys } };
    }

    if (command === 'create_facet') {
      if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_facet' };
      const facetId = typeof input.facetId === 'string' ? input.facetId.trim() : '';
      const label = typeof input.label === 'string' ? input.label.trim().slice(0, 128) : '';
      const kind = input.kind;
      const slot = input.slot;
      const saltHex = typeof input.saltHex === 'string' ? input.saltHex : '';
      if (!idRe.test(facetId) || !label || (kind !== 'named' && kind !== 'zk_pseudonym')) {
        return { ok: false, code: 'invalid_facet' };
      }
      if (!Number.isSafeInteger(slot) || slot < 0 || !hex64.test(saltHex)) {
        return { ok: false, code: 'invalid_facet_params' };
      }
      const existing = cur.facets[facetId];
      if (existing && !manages) return proverRequired;
      if (!existing && Object.keys(cur.facets).length >= MAX_FACETS) return { ok: false, code: 'too_many_facets' };
      const nextFacets = {
        ...cur.facets,
        [facetId]: {
          facetId,
          label,
          kind,
          slot,
          saltHex: existing?.saltHex ?? saltHex,
          defaultCaps: normCaps(input.defaultCaps),
          createdAtMs: existing?.createdAtMs ?? now,
        },
      };
      return { ok: true, state: { ...cur, facets: nextFacets } };
    }

    if (command === 'set_grant') {
      if (!manages) return proverRequired;
      if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_grant' };
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
      const facetId = typeof input.facetId === 'string' ? input.facetId.trim() : '';
      const role = input.role;
      const device = cur.devices[deviceId];
      const facet = cur.facets[facetId];
      if (!device || device.revokedAtMs) return { ok: false, code: 'unknown_or_revoked_device' };
      if (!facet) return { ok: false, code: 'unknown_facet' };
      if (role !== 'prover' && role !== 'delegated') return { ok: false, code: 'invalid_grant_role' };
      if (device.tier === 'daily_delegated' && role === 'prover') {
        return { ok: false, code: 'delegated_device_cannot_prove' };
      }
      const key = deviceId + ':' + facetId;
      if (!cur.grants[key] && Object.keys(cur.grants).length >= MAX_GRANTS) return { ok: false, code: 'too_many_grants' };
      const record = {
        deviceId,
        facetId,
        role,
        caps: normCaps(input.caps ?? facet.defaultCaps),
        grantedAtMs: now,
      };
      if (typeof input.expiresAtMs === 'number' && Number.isFinite(input.expiresAtMs)) record.expiresAtMs = input.expiresAtMs;
      if (typeof input.revokedAtMs === 'number' && Number.isFinite(input.revokedAtMs)) record.revokedAtMs = input.revokedAtMs;
      return { ok: true, state: { ...cur, grants: { ...cur.grants, [key]: record } } };
    }

    if (command === 'put_device_key') {
      if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_device_key' };
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
      const facetId = typeof input.facetId === 'string' ? input.facetId.trim() : '';
      const place = typeof input.place === 'string' ? input.place.trim() : '';
      const season = typeof input.season === 'string' ? input.season.trim() : '';
      const publicKeyHex = typeof input.publicKeyHex === 'string' ? input.publicKeyHex : '';
      const keyIdHex = typeof input.keyIdHex === 'string' ? input.keyIdHex : '';
      const device = cur.devices[deviceId];
      if (!device || device.revokedAtMs) return { ok: false, code: 'unknown_or_revoked_device' };
      if (!manages && device.principalHex !== tx.author) return proverRequired;
      if (!cur.facets[facetId] || !place || place.length > 256 || !season || season.length > 64) {
        return { ok: false, code: 'invalid_device_key' };
      }
      if (!hexPub.test(publicKeyHex) || !hex64.test(keyIdHex)) return { ok: false, code: 'invalid_device_key' };
      const key = deviceId + ':' + facetId + ':' + place + ':' + season;
      if (!cur.deviceKeys[key] && Object.keys(cur.deviceKeys).length >= MAX_KEYS) return { ok: false, code: 'too_many_device_keys' };
      return {
        ok: true,
        state: {
          ...cur,
          deviceKeys: {
            ...cur.deviceKeys,
            [key]: { deviceId, facetId, place, season, publicKeyHex, keyIdHex, updatedAtMs: now },
          },
        },
      };
    }

    if (command === 'put_delegation') {
      if (!manages) return proverRequired;
      if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_delegation' };
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
      const facetId = typeof input.facetId === 'string' ? input.facetId.trim() : '';
      const place = typeof input.place === 'string' ? input.place.trim() : '';
      const season = typeof input.season === 'string' ? input.season.trim() : '';
      const seasonEndMs = input.seasonEndMs;
      const markHex = typeof input.markHex === 'string' ? input.markHex : '';
      const pseudonymUuid = typeof input.pseudonymUuid === 'string' ? input.pseudonymUuid : '';
      const envelope = input.envelope;
      const device = cur.devices[deviceId];
      if (!device || device.revokedAtMs || !cur.facets[facetId]) return { ok: false, code: 'invalid_delegation_target' };
      if (!place || place.length > 256 || !season || season.length > 64 || !Number.isFinite(seasonEndMs)) {
        return { ok: false, code: 'invalid_delegation' };
      }
      if (!hex64.test(markHex) || !pseudonymUuid || pseudonymUuid.length > 64) {
        return { ok: false, code: 'invalid_delegation' };
      }
      if (!envelope || typeof envelope.encapsulatedKeyHex !== 'string' || typeof envelope.ciphertextHex !== 'string') {
        return { ok: false, code: 'invalid_delegation_envelope' };
      }
      const key = deviceId + ':' + facetId + ':' + place + ':' + season;
      if (!cur.delegations[key] && Object.keys(cur.delegations).length >= MAX_DELEGATIONS) {
        return { ok: false, code: 'too_many_delegations' };
      }
      return {
        ok: true,
        state: {
          ...cur,
          delegations: {
            ...cur.delegations,
            [key]: {
              deviceId,
              facetId,
              place,
              season,
              seasonEndMs,
              markHex,
              pseudonymUuid,
              caps: normCaps(input.caps),
              envelope: {
                encapsulatedKeyHex: envelope.encapsulatedKeyHex,
                ciphertextHex: envelope.ciphertextHex,
              },
            },
          },
        },
      };
    }

    if (command === 'clear_delegations') {
      if (!manages) return proverRequired;
      const filterDeviceId = typeof input?.deviceId === 'string' ? input.deviceId : null;
      const filterFacetId = typeof input?.facetId === 'string' ? input.facetId : null;
      const nextDelegations = {};
      for (const [k, d] of Object.entries(cur.delegations)) {
        const matchDevice = !filterDeviceId || d.deviceId === filterDeviceId;
        const matchFacet = !filterFacetId || d.facetId === filterFacetId;
        if (!(matchDevice && matchFacet)) nextDelegations[k] = d;
      }
      return { ok: true, state: { ...cur, delegations: nextDelegations } };
    }

    return { ok: false, code: 'invalid_home_facets' };
  },
  query(state, request, ctx) {
    if (request?.query !== 'state') return ctx.reject('UNKNOWN_QUERY');
    const cur = state && typeof state === 'object' ? state : emptyState();
    const includeSeats = request.arguments?.includeSeats === true;
    const roll = cur.roll
      ? {
          origin: cur.roll.origin,
          rollLogId: cur.roll.rollLogId,
          signerPublicKeyHex: cur.roll.signerPublicKeyHex,
          lastSyncedAtMs: cur.roll.lastSyncedAtMs,
          publicSeatsBundle: includeSeats
            ? cur.roll.publicSeatsBundle
            : cur.roll.publicSeatsBundle
              ? { version: cur.roll.publicSeatsBundle.version, point: cur.roll.publicSeatsBundle.point, seatsCount: cur.roll.publicSeatsBundle.seats?.length ?? 0 }
              : null,
        }
      : null;
    return {
      roll,
      devices: cur.devices ?? {},
      facets: cur.facets ?? {},
      grants: cur.grants ?? {},
      delegations: cur.delegations ?? {},
      deviceKeys: cur.deviceKeys ?? {},
      recoveryKeyrings: cur.recoveryKeyrings ?? [],
    };
  },
};
`;

export const topics = {
  home: { module: 'app/home' },
  homeAccess: { module: 'app/home-access' },
  homeFacets: { module: 'app/home-facets', builtins: { 'chronolog:crypto': 'crypto@6' } },
  homeVault: { module: 'app/home-vault', builtins: { 'chronolog:crypto': 'crypto@6' } },
};

// Home's access directory & facets matrix are shared across the owner's devices (no agents).
// Home's Roll vault (`homeVault`) is in a key group of its own, for the owner's devices (they govern
// Home) and its recovery; its secrets are sealed once more, to the devices that hold the vault.
export const groups = {
  access: { members: ['owner', 'home-recovery'], agents: false, topics: ['homeAccess', 'homeFacets'] },
  vault: { members: ['home-recovery'], agents: false, topics: ['homeVault'] },
};

const homeAccessId = { type: 'string', pattern: '^[0-9a-f]{64}$', minLength: 64, maxLength: 64 } as const satisfies ApplicationInputSchema;

const removedDevice = { type: 'string', pattern: '^[0-9a-f]{64}$', minLength: 64, maxLength: 64 } as const satisfies ApplicationInputSchema;

export interface HomeAccessEntry {
  logId: string;
  pageId: string;
  origin: string;
  linkedAtMs: number;
}

export interface HomeVaultSummary {
  version: number;
  rollLogId: string;
  seat: number;
  accountId: string;
  handle: string | null;
  rotatedAtMs: number;
  lastingGeneration: number;
  recipientIds: string[];
}

export interface HomeFacetsRollSummary {
  origin: string;
  rollLogId: string;
  signerPublicKeyHex: string;
  lastSyncedAtMs: number;
  publicSeatsBundle: Record<string, unknown> | null;
}

export interface HomeFacetsState {
  roll: HomeFacetsRollSummary | null;
  devices: Record<string, Record<string, unknown>>;
  facets: Record<string, Record<string, unknown>>;
  grants: Record<string, Record<string, unknown>>;
  delegations: Record<string, Record<string, unknown>>;
  deviceKeys: Record<string, Record<string, unknown>>;
  recoveryKeyrings: string[];
}

export interface HomeLinkRow {
  id: string;
  slug: string;
  title: string;
  url: string;
  origin: string;
  log_id: string;
  folder: string;
  notes: string;
  pinned: number;
  updated_at: number;
}

export interface HomeDirectoryResult {
  links: HomeLinkRow[];
  folders: string[];
}

const homeAccessEntryInput = {
  type: 'object',
  properties: { logId: homeAccessId, origin: { type: 'string', maxLength: 256 } },
  required: ['logId'],
} as const satisfies ApplicationInputSchema;

const homeAccessEntriesInput = {
  type: 'object',
  properties: {},
} as const satisfies ApplicationInputSchema;

const homeVaultSummaryInput = {
  anyOf: [{ type: 'null' }, { type: 'object', properties: {} }],
} as const satisfies ApplicationInputSchema;

const homeFacetsStateInput = {
  anyOf: [{ type: 'null' }, { type: 'object', properties: { includeSeats: { type: 'boolean' } } }],
} as const satisfies ApplicationInputSchema;

const homeDirectoryInput = {
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      properties: { q: { type: 'string', maxLength: 200 }, folder: { type: 'string', maxLength: 64 } },
      additionalProperties: false,
    },
  ],
} as const satisfies ApplicationInputSchema;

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
    confirmHomeDevices: defineCommand({
      description:'Say that these devices of the account are the person\'s own, so their other devices do not ask again.',
      topic:'homeAccess',command:'confirm',
      input:{type:'object',properties:{devices:{type:'array',items:homeAccessId,maxItems:500}},required:['devices']},
    }),
    keepDeviceRemoval: defineCommand({
      description:'Keep that a device of the owner is being removed from Home and the pages, until every page has.',
      topic:'homeAccess',command:'removal',
      input:{type:'object',properties:{device:removedDevice,label:{type:'string',maxLength:200}},required:['device','label']},
    }),
    noteDeviceRemoval: defineCommand({
      description:'Note how far the removal of a device is: what changed. Nothing once it is finished.',
      topic:'homeAccess',command:'removal-step',
      input:{type:'object',properties:{device:removedDevice,
        browser:{anyOf:[{type:'null'},{type:'string',pattern:'^[0-9a-f]{32}$'}]},visit:homeAccessId,
        keep:{type:'array',maxItems:512,items:{type:'string',maxLength:3904}},
        open:{anyOf:[{type:'null'},{type:'array',maxItems:500,items:{type:'object',properties:{id:{type:'string',maxLength:64},title:{anyOf:[{type:'null'},{type:'string',maxLength:200}]},url:{type:'string',maxLength:512},reason:{type:'string',maxLength:32}},required:['id','title','url','reason']}}]}},
        required:['device']},
    }),
    finishDeviceRemoval: defineCommand({
      description:'Every page has removed the device.',
      topic:'homeAccess',command:'removal-done',
      input:{type:'object',properties:{device:removedDevice},required:['device']},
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
    setHomeVault: defineCommand({
      description: 'Store ML-KEM-768 HPKE-sealed Membership Roll secrets inside the vault key group (per-prover + recovery recipients only).',
      topic: 'homeVault', command: 'set',
      input: {
        type: 'object',
        properties: {
          version: { type: 'integer' },
          rollLogId: { type: 'string', maxLength: 128 },
          seat: { type: 'integer', minimum: 0 },
          accountId: { type: 'string', maxLength: 128 },
          handle: { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 128 }] },
          rotatedAtMs: { type: 'number' },
          lastingGeneration: { type: 'integer', minimum: 1 },
          holders: { type: 'array', minItems: 1, maxItems: 64, items: homeAccessId },
          recoveryProof: {
            type: 'object',
            properties: {
              publicKeyHex: { type: 'string', maxLength: 3904 },
              signatureHex: { type: 'string', maxLength: 6618 },
            },
            required: ['publicKeyHex', 'signatureHex'],
          },
          boxes: {
            type: 'object',
            properties: {},
            additionalProperties: {
              type: 'object',
              properties: {
                encapsulatedKeyHex: { type: 'string', maxLength: 4096 },
                ciphertextHex: { type: 'string', maxLength: 16384 },
              },
              required: ['encapsulatedKeyHex', 'ciphertextHex'],
            },
          },
        },
        required: ['rollLogId', 'seat', 'accountId', 'holders', 'boxes'],
      },
    }),
    clearHomeVault: defineCommand({
      description: 'Clear encrypted Membership Roll secrets from the vault key group.',
      topic: 'homeVault', command: 'clear',
      input: { type: 'object', properties: {} },
    }),
    syncHomeRoll: defineCommand({
      description: 'Store verified zero-leak Membership Roll public seats bundle and metadata.',
      topic: 'homeFacets', command: 'sync_roll',
      input: {
        type: 'object',
        properties: {
          origin: { type: 'string', maxLength: 256 },
          rollLogId: { type: 'string', maxLength: 128 },
          signerPublicKeyHex: { type: 'string', maxLength: 3904 },
          lastSyncedAtMs: { type: 'number' },
          publicSeatsBundle: {
            anyOf: [
              { type: 'null' },
              {
                type: 'object',
                properties: {
                  version: { type: 'integer', minimum: 1, maximum: 1 },
                  point: {
                    type: 'object',
                    properties: {
                      version: { type: 'integer', minimum: 1, maximum: 1 },
                      rollLogId: { type: 'string', maxLength: 128 },
                      epoch: { type: 'integer', minimum: 0 },
                      placeMs: { type: 'number' },
                      atMs: { type: 'number' },
                      authorityRootHex: homeAccessId,
                      seatsRootHex: homeAccessId,
                      seatsDepth: { type: 'integer', minimum: 0 },
                      seatsCount: { type: 'integer', minimum: 0 },
                      signerPublicKeyHex: { type: 'string', maxLength: 3904 },
                      signatureHex: { type: 'string', maxLength: 8192 },
                    },
                    required: ['version', 'rollLogId', 'epoch', 'placeMs', 'atMs', 'authorityRootHex', 'seatsRootHex', 'seatsDepth', 'seatsCount', 'signerPublicKeyHex', 'signatureHex'],
                  },
                  seats: {
                    type: 'array',
                    maxItems: 65536,
                    items: {
                      type: 'object',
                      properties: {
                        seat: { type: 'integer', minimum: 0 },
                        record64Hex: { type: 'string', pattern: '^[0-9a-f]{128}$' },
                        unnamed: {
                          type: 'object',
                          properties: {
                            whoHex: homeAccessId,
                            cohorts: { type: 'string', maxLength: 64 },
                            ending: { type: 'string', maxLength: 64 },
                            end: { type: 'integer', minimum: 0 },
                            secretSince: { type: 'integer', minimum: 0 },
                            memberSince: { type: 'integer', minimum: 0 },
                          },
                          required: ['whoHex', 'cohorts', 'ending', 'end', 'secretSince', 'memberSince'],
                        },
                      },
                      required: ['seat', 'record64Hex', 'unnamed'],
                    },
                  },
                },
                required: ['version', 'point', 'seats'],
              },
            ],
          },
        },
        required: ['rollLogId'],
      },
    }),
    registerFacetDevice: defineCommand({
      description: 'Register a Home device and its security tier (vault_prover or daily_delegated).',
      topic: 'homeFacets', command: 'register_device',
      input: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', maxLength: 128 },
          label: { type: 'string', maxLength: 128 },
          homeKeyIdHex: homeAccessId,
          homePublicKeyHex: { type: 'string', maxLength: 3904 },
          wrapPublicKeyHex: { type: 'string', maxLength: 2368 },
          tier: { type: 'string', enum: ['vault_prover', 'daily_delegated'] },
          principalHex: homeAccessId,
          recoveryProof: {
            type: 'object',
            properties: {
              publicKeyHex: { type: 'string', maxLength: 3904 },
              signatureHex: { type: 'string', maxLength: 6618 },
            },
            required: ['publicKeyHex', 'signatureHex'],
          },
        },
        required: ['deviceId', 'label', 'homeKeyIdHex', 'homePublicKeyHex', 'wrapPublicKeyHex', 'tier', 'principalHex'],
      },
    }),
    setVaultRecoveryKeyrings: defineCommand({
      description: 'Record the authorized guardian and recovery keyring ids that hold sealed boxes in homeVault.',
      topic: 'homeFacets', command: 'set_recovery_keyrings',
      input: {
        type: 'object',
        properties: {
          keyrings: { type: 'array', maxItems: 32, items: homeAccessId },
        },
        required: ['keyrings'],
      },
    }),
    revokeFacetDevice: defineCommand({
      description: 'Revoke a device and clear its facet grants and seasonal delegations.',
      topic: 'homeFacets', command: 'revoke_device',
      input: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', maxLength: 128 },
          revokedAtMs: { type: 'number' },
        },
        required: ['deviceId'],
      },
    }),
    createHomeFacet: defineCommand({
      description: 'Create or update a Named or Keyless ZK Pseudonym facet.',
      topic: 'homeFacets', command: 'create_facet',
      input: {
        type: 'object',
        properties: {
          facetId: { type: 'string', maxLength: 128 },
          label: { type: 'string', maxLength: 128 },
          kind: { type: 'string', enum: ['named', 'zk_pseudonym'] },
          slot: { type: 'integer', minimum: 0 },
          saltHex: homeAccessId,
          defaultCaps: {
            type: 'object',
            properties: {
              read: { type: 'boolean' },
              write: { type: 'boolean' },
              share: { type: 'boolean' },
              actFor: { type: 'boolean' },
              cas: { type: 'boolean' },
              push: { type: 'boolean' },
              spendPerPaymentKu: { type: 'number', minimum: 0 },
              spendPerDayKu: { type: 'number', minimum: 0 },
              allowedTables: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 128 } },
            },
          },
        },
        required: ['facetId', 'label', 'kind', 'slot', 'saltHex'],
      },
    }),
    setDeviceFacetGrant: defineCommand({
      description: 'Grant or update a device capability role on a facet.',
      topic: 'homeFacets', command: 'set_grant',
      input: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', maxLength: 128 },
          facetId: { type: 'string', maxLength: 128 },
          role: { type: 'string', enum: ['prover', 'delegated'] },
          caps: {
            type: 'object',
            properties: {
              read: { type: 'boolean' },
              write: { type: 'boolean' },
              share: { type: 'boolean' },
              actFor: { type: 'boolean' },
              cas: { type: 'boolean' },
              push: { type: 'boolean' },
              spendPerPaymentKu: { type: 'number', minimum: 0 },
              spendPerDayKu: { type: 'number', minimum: 0 },
              allowedTables: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 128 } },
            },
          },
          expiresAtMs: { type: 'number' },
          revokedAtMs: { type: 'number' },
        },
        required: ['deviceId', 'facetId', 'role'],
      },
    }),
    putFacetDeviceKey: defineCommand({
      description: 'Publish a device derived public key for a facet, place, and season.',
      topic: 'homeFacets', command: 'put_device_key',
      input: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', maxLength: 128 },
          facetId: { type: 'string', maxLength: 128 },
          place: { type: 'string', maxLength: 256 },
          season: { type: 'string', maxLength: 64 },
          publicKeyHex: { type: 'string', maxLength: 3904 },
          keyIdHex: homeAccessId,
        },
        required: ['deviceId', 'facetId', 'place', 'season', 'publicKeyHex', 'keyIdHex'],
      },
    }),
    putFacetDelegation: defineCommand({
      description: 'Store an HPKE-sealed seasonal ZK facet credential for a device.',
      topic: 'homeFacets', command: 'put_delegation',
      input: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', maxLength: 128 },
          facetId: { type: 'string', maxLength: 128 },
          place: { type: 'string', maxLength: 256 },
          season: { type: 'string', maxLength: 64 },
          seasonEndMs: { type: 'number' },
          markHex: homeAccessId,
          pseudonymUuid: { type: 'string', maxLength: 64 },
          caps: {
            type: 'object',
            properties: {
              read: { type: 'boolean' },
              write: { type: 'boolean' },
              share: { type: 'boolean' },
              actFor: { type: 'boolean' },
              cas: { type: 'boolean' },
              push: { type: 'boolean' },
              spendPerPaymentKu: { type: 'number', minimum: 0 },
              spendPerDayKu: { type: 'number', minimum: 0 },
              allowedTables: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 128 } },
            },
          },
          envelope: {
            type: 'object',
            properties: {
              encapsulatedKeyHex: { type: 'string', maxLength: 4096 },
              ciphertextHex: { type: 'string', maxLength: 4194304 },
            },
            required: ['encapsulatedKeyHex', 'ciphertextHex'],
          },
        },
        required: ['deviceId', 'facetId', 'place', 'season', 'seasonEndMs', 'markHex', 'pseudonymUuid', 'envelope'],
      },
    }),
    clearFacetDelegations: defineCommand({
      description: 'Clear seasonal delegations (e.g. after emergency lasting secret rotation).',
      topic: 'homeFacets', command: 'clear_delegations',
      input: {
        type: 'object',
        properties: {
          deviceId: { type: 'string', maxLength: 128 },
          facetId: { type: 'string', maxLength: 128 },
        },
      },
    }),
  },
  queries: {
    homeAccessEntry: defineQuery<typeof homeAccessEntryInput, HomeAccessEntry | null>({
      description:'Read one linked page (never its secret), optionally matching its browser origin.',
      topic:'homeAccess',query:'entry',
      input: homeAccessEntryInput,
    }),
    homeAccessEntries: defineQuery<typeof homeAccessEntriesInput, HomeAccessEntry[]>({
      description:'List linked pages without their secrets.',
      topic:'homeAccess',query:'list',
      input: homeAccessEntriesInput,
    }),
    homeVaultSummary: defineQuery<typeof homeVaultSummaryInput, HomeVaultSummary | null>({
      description: 'Read vault metadata (never raw secrets).',
      topic: 'homeVault', query: 'summary',
      input: homeVaultSummaryInput,
    }),
    homeFacetsState: defineQuery<typeof homeFacetsStateInput, HomeFacetsState>({
      description: 'Read Home facets, devices, grants, and seasonal delegation metadata.',
      topic: 'homeFacets', query: 'state',
      input: homeFacetsStateInput,
    }),
    directory: defineQuery<typeof homeDirectoryInput, HomeDirectoryResult>({
      description: 'Read the home page.',
      input: homeDirectoryInput,
      topic: 'home', query: 'directory',
    }),
  },
});

export const HOME_REDUCER_SOURCE = pinApplicationInterface(homeProgramSource, { topic: 'home', ...definition, diagnosticQuery: true });
export const HOME_ACCESS_REDUCER_SOURCE = pinApplicationInterface(homeAccessProgramSource, { topic: 'homeAccess', ...definition });
export const HOME_VAULT_REDUCER_SOURCE = pinApplicationInterface(homeVaultProgramSource, { topic: 'homeVault', ...definition });
export const HOME_FACETS_REDUCER_SOURCE = pinApplicationInterface(homeFacetsProgramSource, { topic: 'homeFacets', ...definition });
export const imports = {
  'app/home': HOME_REDUCER_SOURCE,
  'app/home-access': HOME_ACCESS_REDUCER_SOURCE,
  'app/home-vault': HOME_VAULT_REDUCER_SOURCE,
  'app/home-facets': HOME_FACETS_REDUCER_SOURCE,
};
