import"./tab-VAHTDZ3G.js";var e=`// chronolog/source release 10 4c4ddc231ec51c29efa9039d357879bd3ba9486e9f8c30f7c0b71526df7221c4
// packages/materializer/src/std/programs/source.mjs
import { sha256 } from "chronolog:crypto";

// packages/protocol/src/branch-policy.ts
function branchAdmissionOf(ctx) {
  return {
    binds: (id) => typeof ctx?.can === "function" && ctx.can("bind", { who: id }),
    member: () => void 0,
    visit: () => {
    }
  };
}
var strings = (value) => Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
var nonEmpty = (value) => typeof value === "string" && value.length > 0 ? value : null;
var objectOr = (value, fallback) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : fallback;
function branchAttestedAccount(admission, author) {
  return nonEmpty(admission.member(author)?.accountId);
}
function branchWriteAllowed(ctx, admission, author, rawPolicy, branch) {
  const at = \`branch:\${branch}\`;
  if (ctx.can("bind", { who: author }) || ctx.can("bind", { who: author, at })) return { ok: true };
  const policy = objectOr(rawPolicy, null);
  const write = objectOr(policy?.write, {});
  if (write.mode !== "restricted") return { ok: false, lacks: { word: "bind", at } };
  if (strings(write.keys).includes(author) || strings(write.words).some((word) => ctx.can(word, { who: author, at }))) return { ok: true };
  const owner = objectOr(policy?.owner, null);
  if (owner?.key === author) return { ok: true };
  if (typeof owner?.accountId === "string" && write.allowOwnerAccount !== false && branchAttestedAccount(admission, author) === owner.accountId) return { ok: true };
  return { ok: false, code: "branch_write_forbidden" };
}

// packages/materializer/src/std/programs/shared/branch-write.mjs
function branchWrite(ctx, tx, policy, branch) {
  if (tx.guest !== void 0 && ctx.config?.guests !== true) return { ok: false, code: "guests" };
  return branchWriteAllowed(ctx, branchAdmissionOf(ctx), tx.author, policy, branch);
}
function branchRefusal(ctx, no) {
  if (no.lacks !== void 0) ctx.need(no.lacks.word, { at: no.lacks.at });
  return { ok: false, code: no.code ?? "branch_write_forbidden" };
}

// packages/materializer/src/std/programs/shared/cause.mjs
var causeOf = (tx) => tx.from?.opId ?? tx.opId;

// packages/materializer/src/std/programs/shared/content-map.mjs
import { count, createEmpty, get, mutate, range } from "chronolog:prolly";
var PROFILE = "chronolog-content-map/v1";
var RECENT = 32;
var REF = /cas:sha256-([0-9a-f]{64})/g;
function eachNamed(cell, each) {
  if (typeof cell !== "string") return;
  for (const [, hash] of cell.matchAll(REF)) each(hash);
  if (!cell.includes('"profile"')) return;
  const scan = (item) => {
    if (item === null || typeof item !== "object") return;
    const hash = item.profile === "authored-content-v1" ? item.id : item.profile === "chronolog-blob-v2" ? item.hash : null;
    if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) each(hash);
    for (const child of Object.values(item)) scan(child);
  };
  try {
    scan(JSON.parse(cell));
  } catch {
  }
}
function nameContent(content, changes, input) {
  const by = /* @__PURE__ */ new Map(), told = /* @__PURE__ */ new Set(), add = (hash, who, times) => {
    const key = hash + "/" + who;
    by.set(key, (by.get(key) ?? 0) + times);
  };
  for (const [ref, who, times] of content?.recent ?? []) {
    told.add(ref.slice(-64));
    add(ref.slice(-64), who, times);
  }
  for (const [who, times, cell] of changes) eachNamed(cell, (hash) => {
    add(hash, who, times);
  });
  for (const [key, times] of by) if (times === 0) by.delete(key);
  eachNamed(JSON.stringify(input), (hash) => {
    told.add(hash);
  });
  if (by.size > RECENT || [...by].some(([key, times]) => times < 0 || !told.has(key.slice(0, 64)))) return named(merged(content?.map, by), []);
  return named(content?.map, [...by].sort(([a], [b]) => a < b ? -1 : 1).map(([key, times]) => ["cas:sha256-" + key.slice(0, 64), key.slice(65), times]));
}
var named = (map, recent) => map || recent.length > 0 ? { ...map ? { map } : {}, recent } : null;
function merged(map, by) {
  const root = map ? "cas:sha256-" + map.hash : null, ops = [];
  for (const [key, more] of by) {
    const times = (root === null ? 0 : parseInt(get(root, key) ?? "0", 10)) + more;
    if (times > 0) ops.push({ type: "set", key, value: times + " cas:sha256-" + key.slice(0, 64) });
    else ops.push({ type: "delete", key });
  }
  return changed(map, ops);
}
function changed(map, ops) {
  if (ops.length === 0) return map;
  const next = mutate(map ? "cas:sha256-" + map.hash : createEmpty({ keyMode: "order-keyed", domain: "chronolog/content/v1" }), ops);
  return count(next) === 0 ? void 0 : { profile: PROFILE, hash: next.slice("cas:sha256-".length) };
}

// packages/protocol/src/standard-constants.ts
var MLDSA65_PUBLIC_KEY_BYTES = 1952;
var MLDSA65_SIGNATURE_BYTES = 3309;
var MLKEM768_PUBLIC_KEY_BYTES = 1184;
var LOG_WORDS = Object.freeze([
  "read",
  "write",
  "introduce",
  "admit",
  "courier",
  "bind",
  "govern",
  "seal",
  "anchor",
  "decide",
  "moderate"
]);
var PROGRAM_WORD = /^[a-z][a-z0-9]{0,31}\\.[a-z][a-z0-9_.-]{0,63}$/u;
var COMMAND_WORD = /^do:[A-Za-z][A-Za-z0-9_./-]{0,127}$/u;
var isLogWord = (word) => LOG_WORDS.includes(word);
var isWord = (word) => isLogWord(word) || PROGRAM_WORD.test(word) || COMMAND_WORD.test(word);
var isCircle = (name) => /^circle:[0-9a-f]{64}:[0-9a-f]{32}$/u.test(name);
var SIGNING_PUBLIC_KEY_HEX = new RegExp(\`^[0-9a-f]{\${MLDSA65_PUBLIC_KEY_BYTES * 2}}$\`, "u");
var SIGNATURE_HEX = new RegExp(\`^[0-9a-f]{\${MLDSA65_SIGNATURE_BYTES * 2}}$\`, "u");
var WRAP_KEY_HEX = new RegExp(\`^[0-9a-f]{\${MLKEM768_PUBLIC_KEY_BYTES * 2}}$\`, "u");

// packages/materializer/src/std/programs/shared/holds.mjs
function holds(ctx, tx, name, asking = {}, guests = false) {
  if (tx.guest !== void 0 && !guests) return false;
  if (name === "agent") return tx.agent === true;
  if (name === "confirmed") return tx.confirmed === true;
  return isCircle(name) ? ctx.inCircle(name) : ctx.can(name, asking);
}
function needWord(ctx, name, asking = {}) {
  if (isWord(name)) ctx.need(name, asking);
}
function adminWord(config) {
  const policy = config?.policy;
  if (policy === void 0) return "bind";
  if (policy === null || typeof policy !== "object" || Array.isArray(policy)) return null;
  const { word } = policy;
  if (word === void 0) return "bind";
  return typeof word === "string" && isWord(word) && !word.startsWith("do:") ? word : null;
}
function withAdminWord(described, ctx) {
  const word = adminWord(ctx?.config) ?? "bind";
  return { ...described, commands: described.commands.map((command) => command.needs === "bind" ? { ...command, needs: word } : command) };
}

// packages/materializer/src/std/programs/shared/sqlite-db.mjs
import { openDb } from "chronolog:sqlite";
function withDb(dbRoot, fn, options) {
  const db = openDb(dbRoot || null);
  try {
    const value = fn(db);
    if (options && options.commit === true) return { value, dbRoot: db.commit() };
    return value;
  } finally {
    db.close();
  }
}

// packages/materializer/src/std/programs/source.mjs
var FORMAT = "chronolog-source/v4";
var SHA1_HEX = /^[0-9a-f]{40}$/;
var LIST_REF = /^cas:sha256-([0-9a-f]{64})$/;
var B64 = /^[A-Za-z0-9+/]*={0,2}$/;
var MAX_COMMITS_PER_PUSH = 64;
var MAX_COMMIT_BYTES = 256 * 1024;
var MAX_TREE_FILES = 1e5;
var MAX_TREE_BYTES = 4 * 1024 * 1024 * 1024;
var MAX_REFS = 4096;
var MAX_PAGE = 256;
var MAX_LIST = 1024;
var CONFLICT_PREFIX = "refs/conflicts/";
var publicPush = (ctx) => ctx.config?.allowPublicPush === true;
function branchOfRef(ref) {
  if (typeof ref !== "string") return null;
  if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
  if (ref.startsWith(CONFLICT_PREFIX)) {
    const rest = ref.slice(CONFLICT_PREFIX.length);
    const slash = rest.lastIndexOf("/");
    if (slash > 0) return rest.slice(0, slash);
  }
  return null;
}
var byRelease = (ctx, tx) => tx.from !== void 0 && tx.from.topic === ctx.config?.releaseTopic;
function checkRefWriteAuth(ctx, tx, ref) {
  const cfg = ctx && ctx.config && typeof ctx.config === "object" ? ctx.config : {};
  if (cfg.releaseTopic && !byRelease(ctx, tx) && typeof ref === "string" && /^(?:refs\\/(?:heads|releases)\\/(?:staging|production)$|refs\\/tags\\/v)/.test(ref)) {
    return { ok: false, code: "source:release_approval_required" };
  }
  const pub = ref === void 0 ? null : ctx.topic("$publications");
  const branches = pub && typeof pub === "object" && pub.branches && typeof pub.branches === "object" ? pub.branches : null;
  const branch = branchOfRef(ref);
  if (branch && branches && branches[branch] && branches[branch].policy) {
    const { policy } = branches[branch];
    if (publicPush(ctx) && policy.write?.mode !== "restricted") return { ok: true };
    const may = branchWrite(ctx, tx, policy, branch);
    return may.ok ? { ok: true } : branchRefusal(ctx, may);
  }
  const protectedBranches = cfg.protectedBranches && typeof cfg.protectedBranches === "object" ? cfg.protectedBranches : null;
  if (branch && protectedBranches && protectedBranches[branch]) {
    const word = protectedBranches[branch];
    if (typeof word === "string" && word.length > 0) {
      const at = "branch:" + branch;
      if (publicPush(ctx) || ctx.can(adminWord(cfg)) || holds(ctx, tx, word, { at }, cfg.guests === true)) return { ok: true };
      needWord(ctx, word, { at });
      return { ok: false, code: "branch_protected" };
    }
  }
  if (typeof ref === "string" && ref.startsWith("refs/releases/") && !publicPush(ctx)) ctx.need(adminWord(cfg));
  return { ok: true };
}
function conflictRefFor(ref, opId) {
  const shortId = String(opId || "").slice(0, 12);
  let candidate;
  if (ref.startsWith("refs/heads/")) candidate = CONFLICT_PREFIX + ref.slice("refs/heads/".length) + "/" + shortId;
  else if (ref.startsWith("refs/tags/")) candidate = CONFLICT_PREFIX + "tags/" + ref.slice("refs/tags/".length) + "/" + shortId;
  else candidate = CONFLICT_PREFIX + opId;
  return validRefName(candidate) ? candidate : CONFLICT_PREFIX + opId;
}
function configuredDefaultBranch(ctx) {
  const cfg = ctx && ctx.config && typeof ctx.config === "object" ? ctx.config : {};
  return typeof cfg.defaultBranch === "string" && validRefName("refs/heads/" + cfg.defaultBranch) ? cfg.defaultBranch : "main";
}
function validRefName(ref) {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 256) return false;
  if (!ref.startsWith("refs/heads/") && !ref.startsWith("refs/tags/") && !ref.startsWith("refs/proposals/") && !ref.startsWith("refs/releases/") && !ref.startsWith("refs/notes/") && !ref.startsWith(CONFLICT_PREFIX)) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.endsWith(".") || ref.endsWith("/")) return false;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c <= 32 || c === 127 || c === 126 || c === 94 || c === 58 || c === 63 || c === 42 || c === 91 || c === 92) return false;
  }
  return !ref.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"));
}
var B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
var B64_INDEX = (() => {
  const t = new Array(128).fill(-1);
  for (let i = 0; i < 64; i++) t[B64_ALPHABET.charCodeAt(i)] = i;
  return t;
})();
function base64Bytes(text) {
  if (typeof text !== "string" || text.length % 4 !== 0 || !B64.test(text)) return null;
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array(text.length / 4 * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const a = B64_INDEX[text.charCodeAt(i)], b = B64_INDEX[text.charCodeAt(i + 1)];
    const c = text[i + 2] === "=" ? 0 : B64_INDEX[text.charCodeAt(i + 2)];
    const d = text[i + 3] === "=" ? 0 : B64_INDEX[text.charCodeAt(i + 3)];
    const n = a << 18 | b << 12 | c << 6 | d;
    if (o < out.length) out[o++] = n >>> 16 & 255;
    if (o < out.length) out[o++] = n >>> 8 & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}
function sha1Hex(bytes) {
  const len = bytes.length;
  const padded = new Uint8Array(len + 9 + 63 >>> 6 << 6);
  padded.set(bytes);
  padded[len] = 128;
  const bits = len * 8;
  const end = padded.length;
  padded[end - 4] = bits >>> 24 & 255;
  padded[end - 3] = bits >>> 16 & 255;
  padded[end - 2] = bits >>> 8 & 255;
  padded[end - 1] = bits & 255;
  padded[end - 5] = Math.floor(bits / 4294967296) & 255;
  let h0 = 1732584193, h1 = 4023233417, h2 = 2562383102, h3 = 271733878, h4 = 3285377520;
  const w = new Int32Array(80);
  for (let off = 0; off < end; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = padded[j] << 24 | padded[j + 1] << 16 | padded[j + 2] << 8 | padded[j + 3];
    }
    for (let i = 16; i < 80; i++) {
      const v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = v << 1 | v >>> 31;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (b & c | ~b & d) + 1518500249 : i < 40 ? (b ^ c ^ d) + 1859775393 : i < 60 ? (b & c | b & d | c & d) + 2400959708 : (b ^ c ^ d) + 3395469782;
      const t = (a << 5 | a >>> 27) + f + e + w[i] | 0;
      e = d;
      d = c;
      c = b << 30 | b >>> 2;
      b = a;
      a = t;
    }
    h0 = h0 + a | 0;
    h1 = h1 + b | 0;
    h2 = h2 + c | 0;
    h3 = h3 + d | 0;
    h4 = h4 + e | 0;
  }
  let hex = "";
  for (const h of [h0, h1, h2, h3, h4]) hex += (h >>> 0).toString(16).padStart(8, "0");
  return hex;
}
function asciiPrefix(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}
function parseCommit(raw) {
  if (raw.length === 0 || raw.length > MAX_COMMIT_BYTES) return null;
  const header = asciiPrefix("commit " + raw.length + "\\0");
  const full = new Uint8Array(header.length + raw.length);
  full.set(header);
  full.set(raw, header.length);
  const sha = sha1Hex(full);
  let headerEnd = -1;
  for (let i2 = 0; i2 + 1 < raw.length; i2++) if (raw[i2] === 10 && raw[i2 + 1] === 10) {
    headerEnd = i2;
    break;
  }
  if (headerEnd < 0) return null;
  let text = "";
  for (let i2 = 0; i2 < headerEnd; i2++) text += String.fromCharCode(raw[i2]);
  const lines = text.split("\\n");
  const tree = /^tree ([0-9a-f]{40})$/.exec(lines[0] || "");
  if (!tree) return null;
  const parents = [];
  let i = 1;
  for (; i < lines.length && lines[i].startsWith("parent "); i++) {
    const p = lines[i].slice(7);
    if (!SHA1_HEX.test(p) || parents.includes(p)) return null;
    parents.push(p);
  }
  if (parents.length > 64) return null;
  if (!(lines[i] || "").startsWith("author ")) return null;
  const committer = /^committer [^\\n<>]*<[^\\n<>]*> (\\d{1,12}) [+-]\\d{4}$/.exec(lines[i + 1] || "");
  if (!committer) return null;
  return { sha, treeSha: tree[1], parents, committedAt: Number(committer[1]) };
}
function parseTag(raw) {
  if (raw.length === 0 || raw.length > MAX_COMMIT_BYTES) return null;
  const header = asciiPrefix("tag " + raw.length + "\\0");
  const full = new Uint8Array(header.length + raw.length);
  full.set(header);
  full.set(raw, header.length);
  const sha = sha1Hex(full);
  let headerEnd = raw.length;
  for (let i = 0; i + 1 < raw.length; i++) if (raw[i] === 10 && raw[i + 1] === 10) {
    headerEnd = i;
    break;
  }
  let text = "";
  for (let i = 0; i < headerEnd; i++) text += String.fromCharCode(raw[i]);
  const lines = text.split("\\n");
  const obj = /^object ([0-9a-f]{40})$/.exec(lines[0] || "");
  const type = /^type (commit|tag|tree|blob)$/.exec(lines[1] || "");
  const tag = /^tag (.+)$/.exec(lines[2] || "");
  if (!obj || !type || !tag) return null;
  return { sha, targetSha: obj[1], targetType: type[1] };
}
function ensureSchema(db) {
  db.exec(\`
    CREATE TABLE IF NOT EXISTS commits (
      sha TEXT PRIMARY KEY,
      raw TEXT NOT NULL,
      tree_sha TEXT NOT NULL,
      tree_ref TEXT NOT NULL,
      files INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      committed_at INTEGER NOT NULL,
      listed_at INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      op_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS commits_time ON commits(listed_at DESC, sha DESC);
    CREATE TABLE IF NOT EXISTS parents (
      child TEXT NOT NULL,
      idx INTEGER NOT NULL,
      parent TEXT NOT NULL,
      PRIMARY KEY (child, idx)
    );
    CREATE INDEX IF NOT EXISTS parents_parent ON parents(parent);
    CREATE TABLE IF NOT EXISTS tags (
      sha TEXT PRIMARY KEY,
      raw TEXT NOT NULL,
      target_sha TEXT NOT NULL,
      target_type TEXT NOT NULL,
      op_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS refs (
      name TEXT PRIMARY KEY,
      sha TEXT NOT NULL,
      op_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS requests (
      author TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      op_id TEXT NOT NULL,
      ref TEXT,
      sha TEXT,
      outcome TEXT NOT NULL,
      conflict_ref TEXT,
      PRIMARY KEY (author, operation_id)
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  \`, [], { mode: "admin" });
}
function rootOf(state) {
  return state && typeof state === "object" && state.format === FORMAT && typeof state.dbRoot === "string" ? state.dbRoot : null;
}
var one = (db, sql, params) => {
  const r = db.query(sql, params);
  return r.rows.length ? r.rows[0] : null;
};
var setting = (db, key) => {
  const row = one(db, "SELECT value FROM settings WHERE key = ?", [key]);
  return row ? row[0] : null;
};
var refSha = (db, name) => {
  const row = one(db, "SELECT sha FROM refs WHERE name = ?", [name]);
  return row ? row[0] : null;
};
var generationOf = (db, sha) => {
  const row = one(db, "SELECT generation FROM commits WHERE sha = ?", [sha]);
  return row ? row[0] : null;
};
var tagRowOf = (db, sha) => one(db, "SELECT sha, raw, target_sha, target_type FROM tags WHERE sha = ?", [sha]);
var objectExists = (db, sha) => generationOf(db, sha) !== null || tagRowOf(db, sha) !== null;
function peelToCommit(db, sha) {
  let cur = sha;
  for (let i = 0; i < 8 && cur; i++) {
    if (generationOf(db, cur) !== null) return cur;
    const tag = tagRowOf(db, cur);
    if (!tag) return null;
    cur = tag[2];
  }
  return null;
}
function isAncestor(db, ancestor, descendant) {
  if (ancestor === descendant) return true;
  const gen = generationOf(db, ancestor);
  const top = generationOf(db, descendant);
  if (gen === null || top === null || gen >= top) return false;
  return one(db, \`WITH RECURSIVE walk(sha) AS (
      SELECT ? UNION
      SELECT p.parent FROM parents p JOIN walk w ON p.child = w.sha JOIN commits c ON c.sha = p.parent WHERE c.generation >= ?
    ) SELECT 1 FROM walk WHERE sha = ? LIMIT 1\`, [descendant, gen, ancestor]) !== null;
}
function defaultBranch(db, ctx) {
  return setting(db, "defaultBranch") || configuredDefaultBranch(ctx);
}
function resolve(db, ctx, name, peel) {
  let sha = null;
  if (name === void 0 || name === null || name === "" || name === "HEAD") sha = refSha(db, "refs/heads/" + defaultBranch(db, ctx));
  else if (typeof name === "string" && name.length <= 256) {
    for (const candidate of [name, "refs/heads/" + name, "refs/tags/" + name]) {
      const found = refSha(db, candidate);
      if (found) {
        sha = found;
        break;
      }
    }
    if (!sha && SHA1_HEX.test(name) && objectExists(db, name)) sha = name;
  }
  if (!sha) return null;
  return peel ? peelToCommit(db, sha) : sha;
}
var COMMIT_COLUMNS = "c.sha, c.raw, c.tree_sha, c.tree_ref, c.files, c.bytes, c.committed_at, c.generation";
function commitRow(db, row) {
  const parents = db.query("SELECT parent FROM parents WHERE child = ? ORDER BY idx", [row[0]]).rows.map((r) => r[0]);
  return { sha: row[0], raw: row[1], treeSha: row[2], treeRef: row[3], treeHash: row[3].slice("cas:sha256-".length), files: row[4], bytes: row[5], committedAt: row[6], generation: row[7], parents };
}
function boundedLimit(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, MAX_PAGE) : fallback;
}
function push(db, ctx, tx, input) {
  const batch = input.commits === void 0 ? [] : input.commits;
  if (!Array.isArray(batch) || batch.length > MAX_COMMITS_PER_PUSH) return { ok: false, code: "source:batch_too_large" };
  const added = [], trees = [];
  for (const item of batch) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, code: "source:invalid_commit" };
    const raw = base64Bytes(item.raw);
    const parsed = raw && parseCommit(raw);
    if (!parsed) return { ok: false, code: "source:invalid_commit" };
    if (item.sha !== void 0 && item.sha !== parsed.sha) return { ok: false, code: "source:commit_hash_mismatch", detail: parsed.sha };
    if (item.treeRef && typeof item.treeRef === "object") {
      return { ok: false, code: "source:tree_not_a_list", detail: \`Commit \${parsed.sha} names its directories in a form that is not read here. Update the tool that pushed it, then push again.\` };
    }
    const tree = LIST_REF.exec(typeof item.treeRef === "string" ? item.treeRef : "");
    if (!tree) return { ok: false, code: "source:invalid_tree_ref", detail: parsed.sha };
    if (!Number.isSafeInteger(item.files) || item.files < 0 || item.files > MAX_TREE_FILES) return { ok: false, code: "source:tree_too_large", detail: parsed.sha };
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > MAX_TREE_BYTES) return { ok: false, code: "source:tree_too_large", detail: parsed.sha };
    if (one(db, "SELECT 1 FROM commits WHERE sha = ?", [parsed.sha])) continue;
    let generation = 1, listedAt = parsed.committedAt;
    for (const p of parsed.parents) {
      const row = one(db, "SELECT generation, listed_at FROM commits WHERE sha = ?", [p]);
      if (!row) return { ok: false, code: "source:missing_parent", detail: p };
      generation = Math.max(generation, row[0] + 1);
      listedAt = Math.max(listedAt, row[1] + 1);
    }
    db.exec(
      "INSERT INTO commits(sha, raw, tree_sha, tree_ref, files, bytes, committed_at, listed_at, generation, op_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [parsed.sha, item.raw, parsed.treeSha, item.treeRef, item.files, item.bytes, parsed.committedAt, listedAt, generation, causeOf(tx)],
      { mode: "admin" }
    );
    parsed.parents.forEach((p, idx) => db.exec("INSERT INTO parents(child, idx, parent) VALUES(?, ?, ?)", [parsed.sha, idx, p], { mode: "admin" }));
    added.push(parsed.sha);
    trees.push(["commits", 1, item.treeRef]);
  }
  const tagBatch = input.tags === void 0 ? [] : input.tags;
  if (!Array.isArray(tagBatch) || tagBatch.length > MAX_COMMITS_PER_PUSH) return { ok: false, code: "source:batch_too_large" };
  for (const item of tagBatch) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, code: "source:invalid_tag" };
    const raw = base64Bytes(item.raw);
    const parsed = raw && parseTag(raw);
    if (!parsed) return { ok: false, code: "source:invalid_tag" };
    if (item.sha !== void 0 && item.sha !== parsed.sha) return { ok: false, code: "source:tag_hash_mismatch", detail: parsed.sha };
    if (tagRowOf(db, parsed.sha)) continue;
    if (parsed.targetType !== "commit" && parsed.targetType !== "tag") return { ok: false, code: "source:unsupported_tag_target", detail: parsed.targetSha };
    if (parsed.targetType === "commit" && generationOf(db, parsed.targetSha) === null || parsed.targetType === "tag" && !tagRowOf(db, parsed.targetSha)) {
      return { ok: false, code: "source:missing_tag_target", detail: parsed.targetSha };
    }
    db.exec(
      "INSERT INTO tags(sha, raw, target_sha, target_type, op_id) VALUES(?, ?, ?, ?, ?)",
      [parsed.sha, item.raw, parsed.targetSha, parsed.targetType, causeOf(tx)],
      { mode: "admin" }
    );
    added.push(parsed.sha);
  }
  if (input.ref === void 0) return { ok: true, ref: null, sha: null, outcome: "stored", conflictRef: null, oldSha: null, added, trees };
  const ref = input.ref;
  if (!validRefName(ref) || ref.startsWith(CONFLICT_PREFIX)) return { ok: false, code: "source:invalid_ref" };
  const newSha = input.newSha;
  const allowTagTarget = ref.startsWith("refs/tags/");
  if (!SHA1_HEX.test(newSha || "") || (allowTagTarget ? !objectExists(db, newSha) : generationOf(db, newSha) === null)) {
    return { ok: false, code: "source:missing_target_commit", detail: newSha };
  }
  const expected = input.expectedOldSha === void 0 ? null : input.expectedOldSha;
  if (expected !== null && !SHA1_HEX.test(expected)) return { ok: false, code: "source:invalid_sha" };
  const force = input.force === true;
  const cas = input.cas === true;
  if (force && ref === "refs/heads/" + defaultBranch(db, ctx)) ctx.need(adminWord(ctx.config));
  const current = refSha(db, ref);
  if (ctx.config?.releaseTopic && ref.startsWith("refs/tags/v") && current !== null && current !== newSha) {
    return { ok: false, code: "source:immutable_release_tag" };
  }
  let outcome;
  if (current === newSha) outcome = "unchanged";
  else if (cas && current !== expected) outcome = "conflict";
  else if (current === expected || force) {
    if (!force && current !== null && !isAncestor(db, current, newSha)) return { ok: false, code: "non_fast_forward", detail: ref };
    outcome = "updated";
  } else outcome = current === null || isAncestor(db, current, newSha) ? "updated" : "conflict";
  let conflictRef = null;
  const target = outcome === "conflict" ? conflictRef = conflictRefFor(ref, tx.opId) : ref;
  if (outcome !== "unchanged") {
    if (!refSha(db, target) && one(db, "SELECT COUNT(*) FROM refs", [])[0] >= MAX_REFS) {
      if (outcome !== "conflict") return { ok: false, code: "source:too_many_refs" };
      conflictRef = null;
    } else {
      db.exec("INSERT INTO refs(name, sha, op_id) VALUES(?, ?, ?) ON CONFLICT(name) DO UPDATE SET sha = excluded.sha, op_id = excluded.op_id", [target, newSha, causeOf(tx)], { mode: "admin" });
    }
  }
  return { ok: true, ref, sha: newSha, outcome, conflictRef, oldSha: current, added, trees };
}
function requestOf(db, author, operationId) {
  if (typeof operationId !== "string" || operationId.length === 0 || operationId.length > 512) return null;
  return one(db, "SELECT op_id, ref, sha, outcome, conflict_ref FROM requests WHERE author = ? AND operation_id = ?", [author, operationId]);
}
function recordRequest(db, tx, result) {
  if (typeof tx.operationId !== "string" || tx.operationId.length === 0 || tx.operationId.length > 512) return;
  db.exec(
    "INSERT OR REPLACE INTO requests(author, operation_id, op_id, ref, sha, outcome, conflict_ref) VALUES(?, ?, ?, ?, ?, ?, ?)",
    [tx.author, tx.operationId, tx.opId, result.ref, result.sha, result.outcome, result.conflictRef],
    { mode: "admin" }
  );
}
function cleanMirrorUrl(url) {
  if (typeof url !== "string" || url.length === 0 || url.length > 2048 || /[\\s\\u0000-\\u001f\\u007f?#]/.test(url)) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\\/\\/([^/]*)/i.exec(url);
  return scheme && scheme[2].includes("@") ? null : url;
}
function unapproved(db, ctx, tx, action, input) {
  if (tx.approved === void 0) return null;
  const guarded = action === "setDefaultBranch" || (action === "push" || action === "deleteRef") && input.ref === "refs/heads/" + defaultBranch(db, ctx);
  if (!guarded) return null;
  if (!tx.approved) return { ok: false, code: "source:approval_required" };
  if (action !== "push") return null;
  const tip = one(db, "SELECT op_id FROM refs WHERE name = ?", [input.ref]);
  return input.expectedRevision === (tip ? tip[0] : null) ? null : { ok: false, code: "source:review_changed", detail: input.ref };
}
var sourceRepo = {
  reduce(state, tx, ctx) {
    const input = tx.payload;
    if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, code: "source:invalid_input" };
    const word = adminWord(ctx.config);
    if (word === null) return { ok: false, code: "source:invalid_policy" };
    const action = typeof input.action === "string" ? input.action : typeof input.command === "string" ? input.command : typeof tx.intent === "string" ? tx.intent : "";
    if (action === "applyFrom") {
      const commands = input.commands ?? input.arguments?.commands;
      if (!Array.isArray(commands)) return { ok: false, code: "source:invalid_input" };
      let next = state;
      const events = [];
      for (const [i, c] of commands.entries()) {
        if (!c || typeof c.command !== "string" || c.command === "applyFrom") return { ok: false, code: "source:invalid_input" };
        const out = sourceRepo.reduce(next, { ...tx, opId: sha256(tx.opId + ":" + i), operationId: \`\${tx.operationId}:\${i}\`, payload: { ...c.arguments || {}, action: c.command } }, ctx);
        if (!out || out.ok !== true) return out || { ok: false, code: "source:rejected" };
        next = out.state;
        if (Array.isArray(out.events)) for (const e of out.events) events.push(e);
      }
      return { ok: true, state: next, events };
    }
    if (!["push", "deleteRef", "setDefaultBranch", "setMirror"].includes(action)) return { ok: false, code: "source:unknown_action" };
    if (action === "setMirror") {
      if (!publicPush(ctx)) ctx.need(word);
    } else if (action !== "setDefaultBranch") {
      const auth = checkRefWriteAuth(ctx, tx, input.ref);
      if (!auth.ok) return auth;
    }
    return withDb(rootOf(state), (db) => {
      ensureSchema(db);
      const earlier = (action === "push" || action === "deleteRef") && rootOf(state) !== null ? requestOf(db, tx.author, tx.operationId) : null;
      if (earlier !== null && (tx.from === void 0 || earlier[0] === tx.opId)) {
        return { ok: true, state };
      }
      let events;
      let trees = [];
      const refused = unapproved(db, ctx, tx, action, input);
      if (refused !== null) return refused;
      if (action === "push") {
        const result = push(db, ctx, tx, input);
        if (!result.ok) return result;
        if (byRelease(ctx, tx) && result.outcome === "conflict") return { ok: false, code: "source:release_conflict" };
        recordRequest(db, tx, result);
        trees = result.trees;
        events = [{ topic: "source.push", payload: { ref: result.ref, oldSha: result.oldSha, newSha: result.sha, outcome: result.outcome, conflictRef: result.conflictRef, added: result.added.length } }];
      } else if (action === "deleteRef") {
        const ref = input.ref;
        if (!validRefName(ref)) return { ok: false, code: "source:invalid_ref" };
        if (ref === "refs/heads/" + defaultBranch(db, ctx)) return { ok: false, code: "source:cannot_delete_default_branch" };
        const current = refSha(db, ref);
        if (!current) return { ok: false, code: "source:ref_not_found" };
        if (input.expectedOldSha !== void 0 && input.expectedOldSha !== current) return { ok: false, code: "non_fast_forward", detail: ref };
        db.exec("DELETE FROM refs WHERE name = ?", [ref], { mode: "admin" });
        recordRequest(db, tx, { ref, sha: null, outcome: "deleted", conflictRef: null });
        events = [{ topic: "source.delete_ref", payload: { ref, oldSha: current } }];
      } else if (action === "setDefaultBranch") {
        if (typeof input.branch !== "string" || !validRefName("refs/heads/" + input.branch)) return { ok: false, code: "source:invalid_branch" };
        db.exec("INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)", ["defaultBranch", input.branch], { mode: "admin" });
        events = [{ topic: "source.default_branch", payload: { branch: input.branch } }];
      } else {
        const mirror = {};
        if (input.url !== null) {
          const url = cleanMirrorUrl(input.url);
          if (!url) return { ok: false, code: "source:invalid_mirror" };
          if (input.lastSha !== void 0 && !SHA1_HEX.test(input.lastSha)) return { ok: false, code: "source:invalid_mirror" };
          mirror.url = url;
          if (input.lastSha !== void 0) mirror.lastSha = input.lastSha;
          db.exec("INSERT OR REPLACE INTO settings(key, value) VALUES(?, ?)", ["mirror", JSON.stringify(mirror)], { mode: "admin" });
        } else db.exec("DELETE FROM settings WHERE key = ?", ["mirror"], { mode: "admin" });
        events = [{ topic: "source.mirror", payload: mirror }];
      }
      const content = nameContent(rootOf(state) === null ? null : state.content ?? null, trees, input);
      return { ok: true, state: { format: FORMAT, dbRoot: db.commit(), ...content === null ? {} : { content } }, events };
    });
  },
  /**
   * Bounded, paginated reads (every listing takes \\\`limit\\\` up to 256 and returns \\\`cursor\\\`):
   * summary | refs | resolve | commits | log | ancestry | has | request.
   */
  query(state, query, ctx) {
    const q = query && typeof query === "object" ? query : {};
    const kind = typeof q.kind === "string" ? q.kind : "summary";
    const root = rootOf(state);
    if (!root) {
      const branch = configuredDefaultBranch(ctx);
      if (kind === "summary") return { format: FORMAT, defaultBranch: branch, head: null, refCount: 0, commitCount: 0, mirror: null };
      if (kind === "refs") return { defaultBranch: branch, refs: [], cursor: null };
      if (kind === "log" || kind === "commits") return { head: null, commits: [], cursor: null };
      if (kind === "tags") return { tags: [] };
      if (kind === "has") return { present: [] };
      return null;
    }
    return withDb(root, (db) => {
      if (kind === "summary") {
        const mirror = setting(db, "mirror");
        return {
          format: FORMAT,
          defaultBranch: defaultBranch(db, ctx),
          head: resolve(db, ctx, null),
          refCount: one(db, "SELECT COUNT(*) FROM refs", [])[0],
          commitCount: one(db, "SELECT COUNT(*) FROM commits", [])[0],
          mirror: mirror ? JSON.parse(mirror) : null
        };
      }
      if (kind === "refs") {
        const limit = boundedLimit(q.limit, MAX_PAGE);
        const after = typeof q.cursor === "string" ? q.cursor : "";
        const prefix = typeof q.prefix === "string" ? q.prefix : "refs/";
        const rows = db.query("SELECT name, sha, op_id FROM refs WHERE name > ? AND substr(name, 1, ?) = ? ORDER BY name LIMIT ?", [after, prefix.length, prefix, limit + 1]).rows;
        const page = rows.slice(0, limit);
        return { defaultBranch: defaultBranch(db, ctx), refs: page.map((r) => ({ name: r[0], sha: r[1], opId: r[2] })), cursor: rows.length > limit ? page[page.length - 1][0] : null };
      }
      if (kind === "resolve") return { sha: resolve(db, ctx, q.ref, q.peel === true) };
      if (kind === "commits") {
        const shas = Array.isArray(q.shas) ? q.shas.filter((s) => typeof s === "string" && SHA1_HEX.test(s)).slice(0, MAX_PAGE) : [];
        const commits = [];
        for (const sha of shas) {
          const row = one(db, "SELECT " + COMMIT_COLUMNS + " FROM commits c WHERE c.sha = ?", [sha]);
          if (row) commits.push(commitRow(db, row));
        }
        return { commits };
      }
      if (kind === "tags") {
        const shas = Array.isArray(q.shas) ? q.shas.filter((s) => typeof s === "string" && SHA1_HEX.test(s)).slice(0, MAX_PAGE) : [];
        const tags = [];
        for (const sha of shas) {
          const row = tagRowOf(db, sha);
          if (row) tags.push({ sha: row[0], raw: row[1], targetSha: row[2], targetType: row[3] });
        }
        return { tags };
      }
      if (kind === "log") {
        const head = resolve(db, ctx, q.ref, true);
        const limit = boundedLimit(q.limit, 32);
        if (!head) return { head: null, commits: [], cursor: null };
        const cursor = typeof q.cursor === "string" && /^\\d{1,12}:[0-9a-f]{40}$/.test(q.cursor) ? q.cursor.split(":") : null;
        const rows = db.query(
          \`WITH RECURSIVE walk(sha) AS (
            SELECT ? UNION SELECT p.parent FROM parents p JOIN walk w ON p.child = w.sha
          ) SELECT \${COMMIT_COLUMNS}, c.listed_at FROM commits c JOIN walk w ON w.sha = c.sha
          \${cursor ? "WHERE (c.listed_at < ? OR (c.listed_at = ? AND c.sha < ?))" : ""}
          ORDER BY c.listed_at DESC, c.sha DESC LIMIT ?\`,
          cursor ? [head, Number(cursor[0]), Number(cursor[0]), cursor[1], limit + 1] : [head, limit + 1]
        ).rows;
        const page = rows.slice(0, limit).map((row) => commitRow(db, row));
        const last = rows[page.length - 1];
        return { head, commits: page, cursor: rows.length > limit ? last[8] + ":" + last[0] : null };
      }
      if (kind === "ancestry") {
        const ancestor = resolve(db, ctx, q.ancestor, true), descendant = resolve(db, ctx, q.descendant, true);
        return { ancestor, descendant, isAncestor: Boolean(ancestor && descendant && isAncestor(db, ancestor, descendant)) };
      }
      if (kind === "has") {
        const shas = Array.isArray(q.shas) ? q.shas.filter((s) => typeof s === "string" && SHA1_HEX.test(s)).slice(0, MAX_LIST) : [];
        return { present: shas.filter((sha) => objectExists(db, sha)) };
      }
      if (kind === "request") {
        if (typeof q.author !== "string" || typeof q.operationId !== "string") return null;
        const row = requestOf(db, q.author, q.operationId);
        return row ? { opId: row[0], ref: row[1], sha: row[2], outcome: row[3], conflictRef: row[4] } : null;
      }
      return null;
    });
  },
  describe(_state, ctx) {
    const text = { type: "string" }, flag = { type: "boolean" }, list = { type: "array", items: true };
    const nullable = { anyOf: [text, { type: "null" }] };
    const command = (name, description, properties, required, needs) => ({
      name,
      description,
      ...needs === void 0 ? {} : { needs },
      input: { type: "object", properties: { action: { type: "string", enum: [name] }, ...properties }, required: ["action", ...required] }
    });
    return withAdminWord({
      commands: [
        command(
          "push",
          "Store commits and move a ref to one of them. Forcing the default branch and \`refs/releases/\` need \`bind\`; a branch may have rules of its own.",
          { ref: text, newSha: text, expectedOldSha: nullable, expectedRevision: nullable, force: flag, cas: flag, commits: list, tags: list },
          []
        ),
        command("deleteRef", "Delete a ref, by the rules for pushing to it.", { ref: text, expectedOldSha: text }, ["ref"]),
        command("setDefaultBranch", "Choose the branch that everybody gets.", { branch: text }, ["branch"], "bind"),
        command("setMirror", "Say of which remote this is a mirror, or with null of none. That needs \`bind\`, unless the config says \`allowPublicPush\`.", { url: nullable, lastSha: text }, ["url"]),
        command("applyFrom", "What another topic of this domain sends (\`applies\`): only the fold hands it over", { commands: list }, ["commands"])
      ],
      queries: []
    }, ctx);
  }
};
export {
  sourceRepo
};
`;export{e as default};
