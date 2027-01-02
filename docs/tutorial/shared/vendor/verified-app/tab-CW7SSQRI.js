import"./tab-VAHTDZ3G.js";var e=`// chronolog/vfs release 13 b58983011fe13af9b4cd0857ca724f443b37494eaf2a71cac51bc13a88d3abbd
// packages/materializer/src/std/programs/vfs.mjs
import { read as blobRead, size as blobSize } from "chronolog:blob";
import { open as openPageFile } from "chronolog:pages";
import {
  changedKeys as prollyChangedKeys,
  createEmpty as prollyEmpty,
  get as prollyGet,
  mutate as prollyMutate,
  range as prollyRange,
  spliceTree as prollySpliceTree
} from "chronolog:prolly";
import { sha256 } from "chronolog:crypto";
import { componentProgram } from "chronolog/reducer";

// packages/materializer/src/std/programs/shared/cause.mjs
var causeOf = (tx) => tx.from?.opId ?? tx.opId;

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
function binds(ctx, tx, policy) {
  const asking = policy?.at === void 0 ? {} : { at: policy.at };
  return policy?.word === void 0 ? ctx.can("bind", asking) : holds(ctx, tx, policy.word, asking);
}

// packages/materializer/src/std/programs/vfs.mjs
var VFS_FORMAT = "chronolog-vfs/v2";
var VFS_PROLLY_DOMAIN = "chronolog/vfs/dentry/v1";
var VALID_CONCURRENCY = /* @__PURE__ */ new Set(["conflict-fork", "strict-cas", "append-only", "lww"]);
var TREE_ROOT_REF = /^cas:sha256-[0-9a-f]{64}$/;
var REF_COPY_BYTES = 1024 * 1024;
var PATH_LIST_BYTES = 4 * 1024 * 1024;
var STAGED = /* @__PURE__ */ Symbol("staged");
function normalizePath(raw) {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.includes("\\0") || raw.includes("\\\\")) return null;
  const parts = raw.split("/").filter(Boolean);
  if (parts.length === 0) return "/";
  for (const p of parts) {
    if (p === "." || p === ".." || p.length > 255) return null;
  }
  return "/" + parts.join("/");
}
function beneath(path, prefix) {
  return prefix === "/" || path === prefix || path.startsWith(prefix + "/");
}
var CHANGED_PATHS = 4096;
function changedPaths(since, treeRoot, dir, deep, most) {
  const prefix = dir === "/" ? "/" : dir + "/";
  const own = dir === "/" ? [] : prollyChangedKeys(since, treeRoot, { start: dir, end: dir + "\\0" });
  if (own === null) return null;
  const found = [...own];
  const end = prefix.slice(0, -1) + "0";
  for (let start = prefix, limit = most; found.length < most; limit = Math.min(CHANGED_PATHS, 4 * limit)) {
    const keys = prollyChangedKeys(since, treeRoot, { start, end, limit });
    if (keys === null) return null;
    for (const key of keys) {
      const below = deep ? -1 : key.indexOf("/", prefix.length);
      if (below < 0) found.push(key);
      start = below < 0 ? key + "\\0" : key.slice(0, below) + "0";
    }
    if (keys.length < limit) break;
  }
  return found;
}
function pathPolicy(ctx) {
  const policy = ctx.config?.policy;
  if (policy === void 0) return {};
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const home = policy.homePrefix === void 0 ? void 0 : normalizePath(policy.homePrefix);
  if (home === null || home === "/" || home !== void 0 && typeof policy.accountsTopic !== "string") return null;
  const admins = policy.adminPaths === void 0 ? [] : Array.isArray(policy.adminPaths) ? policy.adminPaths.map(normalizePath) : null;
  if (!admins || admins.includes(null)) return null;
  const locks = [];
  if (policy.lockedPaths !== void 0) {
    if (!Array.isArray(policy.lockedPaths)) return null;
    for (const entry of policy.lockedPaths) {
      const prefix = normalizePath(entry?.prefix);
      if (!prefix || typeof entry.topic !== "string" || !entry.topic || typeof entry.flag !== "string" || !entry.flag) return null;
      locks.push({ prefix, topic: entry.topic, flag: entry.flag });
    }
  }
  if (policy.at !== void 0 && (typeof policy.at !== "string" || policy.at === "")) return null;
  if (policy.word !== void 0 && typeof policy.word !== "string") return null;
  const max = policy.maxFileBytes;
  if (max !== void 0 && (!Number.isSafeInteger(max) || max < 0)) return null;
  return { home, accountsTopic: policy.accountsTopic, admins, locks, max, at: policy.at, word: policy.word };
}
function pathDenial(policy, path, tx, ctx, action) {
  if (policy.admins === void 0 || binds(ctx, tx, policy)) return null;
  const subtree = action === "delete" || action === "move";
  const touches = (prefix) => beneath(path, prefix) || subtree && beneath(prefix, path);
  if (policy.admins.some(touches)) return "vfs:admin_only";
  if (policy.locks.some(({ prefix, topic, flag }) => {
    if (!touches(prefix)) return false;
    const source = ctx.topic(topic);
    return source != null && Object.hasOwn(source, flag) && Boolean(source[flag]);
  })) return "vfs:path_locked";
  if (policy.home && touches(policy.home)) {
    if (path === policy.home && action === "mkdir") return null;
    const id = typeof tx.account === "string" && tx.account !== "" ? tx.account : String(tx.author);
    const principal = /^[A-Za-z0-9_.-]{1,128}$/.test(id) ? id : "sha256-" + sha256(id);
    const accounts = ctx.topic(policy.accountsTopic)?.accounts;
    const user = accounts && Object.hasOwn(accounts, principal) ? accounts[principal]?.user : null;
    if (typeof user !== "string" || !user || normalizePath("/" + user) !== "/" + user || user.includes("/") || !beneath(path, policy.home + "/" + user)) return "vfs:home_denied";
  }
  return null;
}
function readList(ref, path, format, name) {
  if (typeof ref !== "string" || !TREE_ROOT_REF.test(ref)) return null;
  const size = blobSize(ref);
  if (size === null || size > PATH_LIST_BYTES) return null;
  const bytes = blobRead(ref, 0, size);
  let text = "";
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode.apply(null, bytes.subarray(at, at + 8192));
  let list;
  try {
    list = JSON.parse(text);
  } catch {
    return null;
  }
  if (list === null || typeof list !== "object" || list.format !== format || !Array.isArray(list[name]) || list[name].length === 0) return null;
  const base = path === "/" ? "/" : path + "/", found = [];
  let previous = "";
  for (const row of list[name]) {
    const relative = Array.isArray(row) ? row[0] : row;
    if (typeof relative !== "string" || !(previous < relative) || normalizePath(base + relative) !== base + relative) return null;
    previous = relative;
    found.push(Array.isArray(row) ? [base + relative, ...row.slice(1)] : base + relative);
  }
  return found;
}
function parentPath(p) {
  if (p === "/") return null;
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}
function conflictPathFor(path, author, opId) {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const tag = " (conflict-" + String(author).slice(0, 8) + "-" + String(opId).slice(0, 6) + ")";
  if (dot > 0) return dir + name.slice(0, dot) + tag + name.slice(dot);
  return dir + name + tag;
}
function rawEntry(cur, path) {
  if (!cur.treeRoot) return null;
  const staged = cur[STAGED]?.get(path);
  if (staged !== void 0) return staged.value;
  const value = prollyGet(cur.treeRoot, path);
  if (cur[STAGED]) cur[STAGED].set(path, { value, changed: false });
  return value;
}
function getEntry(cur, path) {
  const raw = rawEntry(cur, path);
  return raw === null ? null : JSON.parse(raw);
}
function mutate(cur, ops) {
  if (!cur[STAGED]) {
    cur.treeRoot = prollyMutate(cur.treeRoot, ops);
    return;
  }
  for (const op of ops) cur[STAGED].set(op.key, { value: op.type === "set" ? op.value : null, changed: true });
}
function settle(cur) {
  if (!cur[STAGED]) return cur.treeRoot;
  const ops = [];
  for (const [key, { value, changed }] of cur[STAGED]) {
    if (changed) ops.push(value === null ? { type: "delete", key } : { type: "set", key, value });
  }
  if (ops.length > 0) cur.treeRoot = prollyMutate(cur.treeRoot, ops);
  cur[STAGED].clear();
  return cur.treeRoot;
}
function normalizeState(state, readOnly) {
  if (state && typeof state === "object" && typeof state.treeRoot === "string" && TREE_ROOT_REF.test(state.treeRoot)) {
    return {
      format: VFS_FORMAT,
      treeRoot: state.treeRoot,
      nextIno: Number.isSafeInteger(state.nextIno) && state.nextIno > 1 ? state.nextIno : 2,
      ...state[STAGED] === void 0 ? {} : { [STAGED]: state[STAGED] }
    };
  }
  if (readOnly) {
    return { format: VFS_FORMAT, treeRoot: null, nextIno: 2 };
  }
  const emptyRoot = prollyEmpty({ keyMode: "order-keyed", domain: VFS_PROLLY_DOMAIN });
  const rootEntry = { kind: "dir", ino: 1, path: "/", mode: 493, version: 1, createdAtMs: 0, updatedAtMs: 0 };
  const treeRoot = prollyMutate(emptyRoot, [{ type: "set", key: "/", value: JSON.stringify(rootEntry) }]);
  return { format: VFS_FORMAT, treeRoot, nextIno: 2 };
}
function planEnsureParents(cur, path, nowMs, author, ops) {
  let p = parentPath(path);
  const missing = [];
  while (p) {
    const existing = getEntry(cur, p);
    if (existing) {
      if (existing.kind !== "dir") return false;
      break;
    }
    missing.push(p);
    p = parentPath(p);
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    const dirPath = missing[i];
    const entry = {
      kind: "dir",
      ino: cur.nextIno++,
      path: dirPath,
      mode: 493,
      version: 1,
      createdBy: author,
      createdAtMs: nowMs,
      updatedBy: author,
      updatedAtMs: nowMs
    };
    ops.push({ type: "set", key: dirPath, value: JSON.stringify(entry) });
  }
  return true;
}
function hasChildren(cur, path) {
  return prollyRange(settle(cur), { prefix: path + "/", limit: 1 }).length > 0;
}
function inputData(input) {
  if (typeof input.base64 === "string") return { base64: input.base64 };
  if (input.bytes !== void 0 && input.bytes !== null && typeof input.bytes !== "number") return input.bytes;
  if (typeof input.text === "string") return input.text;
  return null;
}
function validAssertion(reads) {
  if (!reads || typeof reads !== "object" || Array.isArray(reads)) return false;
  const paths = Object.keys(reads);
  if (!paths.length) return false;
  for (const path of paths) {
    if (normalizePath(path) !== path) return false;
    const token = reads[path];
    if (token === null || typeof token === "string" && token || Number.isSafeInteger(token) && token > 0) continue;
    if (!token || typeof token !== "object" || Array.isArray(token)) return false;
    const keys = Object.keys(token);
    if (!keys.length) return false;
    for (const key of keys) {
      if (key === "version" && Number.isSafeInteger(token.version) && token.version > 0) continue;
      if (key === "pageRoot" && typeof token.pageRoot === "string" && TREE_ROOT_REF.test(token.pageRoot)) continue;
      if (key === "opId" && typeof token.opId === "string" && token.opId) continue;
      return false;
    }
  }
  return true;
}
function checkReadSet(cur, basedOnReads) {
  if (!basedOnReads || typeof basedOnReads !== "object") return null;
  for (const rawPath of Object.keys(basedOnReads)) {
    const path = normalizePath(rawPath);
    if (!path) return rawPath;
    const expected = basedOnReads[rawPath];
    const current = cur.treeRoot === null && path === "/" ? { version: 1 } : getEntry(cur, path);
    if (expected === null) {
      if (current !== null) return path;
      continue;
    }
    if (current === null) return path;
    if (typeof expected === "string") {
      if (current.pageRoot !== expected && current.opId !== expected) return path;
    } else if (typeof expected === "number") {
      if (current.version !== expected) return path;
    } else if (expected && typeof expected === "object") {
      if (expected.version !== void 0 && current.version !== expected.version) return path;
      if (expected.pageRoot !== void 0 && current.pageRoot !== expected.pageRoot) return path;
      if (expected.opId !== void 0 && current.opId !== expected.opId) return path;
    }
  }
  return null;
}
var vfsComponent = {
  reduce(state, tx, ctx) {
    const input = tx.payload;
    if (!input || typeof input !== "object") return { ok: false, code: "invalid_input" };
    const nowMs = Number(tx.clockMs || 0), since = (...before) => Math.max(nowMs, ...before.map((e) => Number(e?.updatedAtMs) || 0));
    const action = typeof input.action === "string" ? input.action : "writeRange";
    if (action === "assertReads") {
      if (!validAssertion(input.basedOnReads)) return { ok: false, code: "vfs:invalid_read_set" };
      const mismatch = checkReadSet(normalizeState(state, true), input.basedOnReads);
      if (mismatch !== null) return { ok: false, code: "vfs:stale_read", detail: mismatch };
      return { ok: true, state };
    }
    const cur = normalizeState(state, false);
    if (action === "applyFrom") {
      if (!Array.isArray(input.commands)) return { ok: false, code: "vfs:invalid_input" };
      cur[STAGED] = /* @__PURE__ */ new Map();
      let next = cur;
      const events = [];
      for (const c of input.commands) {
        if (!c || typeof c.command !== "string" || c.command === "applyFrom") return { ok: false, code: "vfs:invalid_input" };
        const out = vfsComponent.reduce(next, { ...tx, payload: { ...c.arguments || {}, action: c.command } }, ctx);
        if (!out || out.ok !== true) return out || { ok: false, code: "vfs:rejected" };
        next = out.state;
        if (Array.isArray(out.events)) for (const e of out.events) events.push(e);
      }
      settle(next);
      delete next[STAGED];
      return { ok: true, state: next, events };
    }
    const stalePath = checkReadSet(cur, input.basedOnReads);
    if (stalePath !== null) {
      return { ok: false, code: "vfs:stale_read", detail: stalePath };
    }
    const policy = pathPolicy(ctx);
    if (policy === null) return { ok: false, code: "vfs:invalid_policy" };
    const denied = (path) => {
      const code = pathDenial(policy, path, tx, ctx, action);
      return code === null ? null : { ok: false, code };
    };
    const ops = [];
    if (input.ino != null && !(Number.isSafeInteger(input.ino) && input.ino > 1)) return { ok: false, code: "vfs:invalid_inode" };
    if (action === "mkdir") {
      const path = normalizePath(input.path);
      if (!path || path === "/") return { ok: false, code: "vfs:invalid_path" };
      const refusal = denied(path);
      if (refusal) return refusal;
      const existing = getEntry(cur, path);
      if (existing) {
        if (existing.kind !== "dir") return { ok: false, code: "vfs:path_is_file" };
        return { ok: true, state: cur };
      }
      if (!planEnsureParents(cur, path, nowMs, tx.author, ops)) return { ok: false, code: "vfs:parent_not_dir" };
      ops.push({
        type: "set",
        key: path,
        value: JSON.stringify({
          kind: "dir",
          ino: input.ino ?? cur.nextIno++,
          path,
          mode: Number.isSafeInteger(input.mode) ? input.mode : 493,
          label: typeof input.label === "string" ? input.label : null,
          version: 1,
          createdBy: tx.author,
          createdAtMs: nowMs,
          updatedBy: tx.author,
          updatedAtMs: nowMs
        })
      });
      mutate(cur, ops);
      return { ok: true, state: cur, events: [{ type: "vfs.mkdir", payload: { path } }] };
    }
    if (action === "writeTree") {
      const path = normalizePath(input.path);
      if (!path) return { ok: false, code: "vfs:invalid_path" };
      if (typeof input.tree !== "string" || !TREE_ROOT_REF.test(input.tree)) return { ok: false, code: "vfs:invalid_ref" };
      const refusal = denied(path);
      if (refusal) return refusal;
      const above = policy.admins === void 0 || binds(ctx, tx, policy);
      const adminPrefixes = above ? [] : policy.admins.filter((p) => beneath(p, path));
      const lockedPrefixes = above ? [] : policy.locks.filter(({ prefix, topic, flag }) => {
        if (!beneath(prefix, path)) return false;
        const source = ctx.topic(topic);
        return source != null && Object.hasOwn(source, flag) && Boolean(source[flag]);
      }).map((l) => l.prefix);
      let homePrefix = null;
      let homeUserPrefix = null;
      if (!above && policy.home !== void 0 && beneath(policy.home, path)) {
        homePrefix = policy.home;
        const id = typeof tx.account === "string" && tx.account !== "" ? tx.account : String(tx.author);
        const principal = /^[A-Za-z0-9_.-]{1,128}$/.test(id) ? id : "sha256-" + sha256(id);
        const accounts = ctx.topic(policy.accountsTopic)?.accounts;
        const user = accounts && Object.hasOwn(accounts, principal) ? accounts[principal]?.user : null;
        if (typeof user === "string" && user && normalizePath("/" + user) === "/" + user && !user.includes("/")) {
          homeUserPrefix = policy.home + "/" + user;
        }
      }
      const res = prollySpliceTree(settle(cur), {
        path,
        tree: input.tree,
        nextIno: cur.nextIno,
        author: tx.author,
        opId: causeOf(tx),
        nowMs,
        ...policy.max !== void 0 ? { maxFileBytes: policy.max } : {},
        ...adminPrefixes.length > 0 ? { adminPrefixes } : {},
        ...lockedPrefixes.length > 0 ? { lockedPrefixes } : {},
        ...homePrefix !== null ? { homePrefix, homeUserPrefix } : {}
      });
      if (!res || !res.ok) {
        return { ok: false, code: res?.code ?? "vfs:invalid_tree", ...res?.detail !== void 0 ? { detail: res.detail } : {} };
      }
      cur.treeRoot = res.treeRoot;
      cur.nextIno = res.nextIno;
      return { ok: true, state: cur, events: [{ type: "vfs.write_tree", payload: { path, tree: input.tree, files: res.files } }] };
    }
    if (action === "writeFile" || action === "writeRange" || action === "append" || action === "truncate") {
      const path = normalizePath(input.path);
      if (!path || path === "/") return { ok: false, code: "vfs:invalid_path" };
      const refusal = denied(path);
      if (refusal) return refusal;
      const existing = getEntry(cur, path);
      if (existing && existing.kind === "dir") return { ok: false, code: "vfs:path_is_dir" };
      if (!planEnsureParents(cur, path, nowMs, tx.author, ops)) return { ok: false, code: "vfs:parent_not_dir" };
      const concurrency = VALID_CONCURRENCY.has(input.concurrency) ? input.concurrency : existing && VALID_CONCURRENCY.has(existing.concurrency) ? existing.concurrency : "conflict-fork";
      const expectedVersion = input.expectedVersion;
      const expectedPageRoot = input.expectedPageRoot;
      const expectedOpId = input.expectedOpId;
      const versionMismatch = expectedVersion !== void 0 && (existing && existing.version !== expectedVersion || !existing && expectedVersion !== 0 && expectedVersion !== null);
      const rootMismatch = expectedPageRoot !== void 0 && (existing && existing.pageRoot !== expectedPageRoot || !existing && expectedPageRoot !== null);
      const opMismatch = expectedOpId !== void 0 && (existing && existing.opId !== expectedOpId || !existing && expectedOpId !== null);
      const hasConflict = versionMismatch || rootMismatch || opMismatch;
      if (hasConflict && (concurrency === "strict-cas" || input.onConflict === "reject")) {
        return { ok: false, code: "vfs:version_conflict", detail: path };
      }
      const forkTarget = hasConflict && concurrency === "conflict-fork";
      const targetPath = forkTarget ? conflictPathFor(path, tx.author, tx.opId) : path;
      if (forkTarget) {
        if (normalizePath(targetPath) !== targetPath) return { ok: false, code: "vfs:invalid_path" };
        const refusal2 = denied(targetPath);
        if (refusal2) return refusal2;
      }
      const baseEntry = forkTarget ? null : existing;
      const baseRoot = action === "writeFile" && input.replace !== false ? null : baseEntry?.pageRoot ?? null;
      let pageRoot;
      let size;
      let pageSize = Number.isSafeInteger(input.pageSize) ? input.pageSize : baseEntry?.pageSize ?? 4096;
      const data = inputData(input);
      if (input.casRef !== void 0 && (typeof input.casRef !== "string" || !TREE_ROOT_REF.test(input.casRef) || input.ref !== void 0) || (input.casRef !== void 0 || policy.max !== void 0 && input.ref !== void 0) && (data !== null || action !== "writeFile")) {
        return { ok: false, code: "vfs:invalid_ref" };
      }
      const ref = input.casRef ?? input.ref;
      if (input.pageRoot !== void 0 && (typeof input.pageRoot !== "string" || !TREE_ROOT_REF.test(input.pageRoot) || action !== "writeFile" || input.replace === false || ref !== void 0 || data !== null)) {
        return { ok: false, code: "vfs:invalid_ref" };
      }
      if (input.pageRoot !== void 0) {
        const pf = openPageFile(input.pageRoot, { readOnly: true });
        try {
          size = pf.size();
          if (Number.isSafeInteger(input.pageSize) && input.pageSize !== pf.pageSize()) {
            return { ok: false, code: "vfs:page_size_mismatch", detail: path };
          }
          pageSize = pf.pageSize();
        } finally {
          pf.close();
        }
        if (policy.max !== void 0 && size > policy.max) return { ok: false, code: "vfs:file_too_large" };
        pageRoot = input.pageRoot;
      } else if (action === "writeFile" && ref !== void 0 && data === null) {
        pageRoot = null;
        size = Number.isSafeInteger(input.size) ? input.size : Number.isSafeInteger(input.bytes) ? input.bytes : 0;
        if (typeof ref === "string" && TREE_ROOT_REF.test(ref) && (policy.max !== void 0 || input.casRef !== void 0)) size = blobSize(ref) ?? size;
        if (size < 0) return { ok: false, code: "vfs:invalid_size" };
        if (policy.max !== void 0 && size > policy.max) return { ok: false, code: "vfs:file_too_large" };
      } else {
        const fromRef = baseRoot === null && !!baseEntry && !baseEntry.pageRoot && typeof baseEntry.ref === "string" && !(action === "writeFile" && input.replace !== false) && (baseEntry.size ?? 0) > 0;
        if (fromRef) {
          const have = TREE_ROOT_REF.test(baseEntry.ref) ? blobSize(baseEntry.ref) : null;
          if (typeof have !== "number") return { ok: false, code: "vfs:ref_unreadable", detail: path };
          if (have !== baseEntry.size) return { ok: false, code: "vfs:ref_size_mismatch", detail: path };
        }
        const pf = openPageFile(baseRoot, baseRoot === null ? { pageSize } : {});
        try {
          if (fromRef) {
            for (let at = 0; at < baseEntry.size; at += REF_COPY_BYTES) {
              pf.write(at, blobRead(baseEntry.ref, at, Math.min(REF_COPY_BYTES, baseEntry.size - at)));
            }
          }
          if (baseRoot !== null) {
            if (Number.isSafeInteger(input.pageSize) && input.pageSize !== pf.pageSize()) {
              return { ok: false, code: "vfs:page_size_mismatch", detail: path };
            }
            pageSize = pf.pageSize();
          }
          if (action === "truncate") {
            const nextSize = Number(input.size ?? 0);
            if (!Number.isSafeInteger(nextSize) || nextSize < 0) return { ok: false, code: "vfs:invalid_size" };
            pf.truncate(nextSize);
          } else if (action === "append" || concurrency === "append-only") {
            if (data !== null) pf.write(pf.size(), data);
          } else if (action === "writeFile") {
            if (data !== null) pf.write(0, data);
          } else {
            const offset = Number(input.offset ?? 0);
            if (!Number.isSafeInteger(offset) || offset < 0) return { ok: false, code: "vfs:invalid_offset" };
            if (data !== null) pf.write(offset, data);
          }
          size = pf.size();
          if (policy.max !== void 0 && size > policy.max) return { ok: false, code: "vfs:file_too_large" };
          pageRoot = pf.commit();
        } finally {
          pf.close();
        }
      }
      const nextVersion = (baseEntry ? Number(baseEntry.version) || 0 : 0) + 1;
      const entry = {
        kind: "file",
        ino: input.ino ?? (baseEntry ? baseEntry.ino : cur.nextIno++),
        path: targetPath,
        ...forkTarget ? { conflictOf: path } : {},
        ...ref !== void 0 ? { ref } : {},
        pageRoot,
        pageSize,
        size,
        mode: Number.isSafeInteger(input.mode) ? input.mode : baseEntry?.mode ?? 420,
        concurrency,
        label: typeof input.label === "string" ? input.label : baseEntry?.label ?? null,
        mediaType: typeof input.mediaType === "string" ? input.mediaType : baseEntry?.mediaType ?? "application/octet-stream",
        version: nextVersion,
        opId: causeOf(tx),
        createdBy: baseEntry ? baseEntry.createdBy : tx.author,
        createdAtMs: baseEntry ? baseEntry.createdAtMs : nowMs,
        updatedBy: tx.author,
        updatedAtMs: since(baseEntry)
      };
      ops.push({ type: "set", key: targetPath, value: JSON.stringify(entry) });
      mutate(cur, ops);
      return {
        ok: true,
        state: cur,
        events: [{
          type: forkTarget ? "vfs.conflict_fork" : "vfs.write",
          payload: { path: targetPath, ...forkTarget ? { conflictOf: path } : {}, pageRoot, size, version: nextVersion }
        }]
      };
    }
    if (action === "symlink") {
      const path = normalizePath(input.path);
      const target = typeof input.target === "string" ? input.target : "";
      if (!path || path === "/" || target.length === 0) return { ok: false, code: "vfs:invalid_path" };
      const refusal = denied(path);
      if (refusal) return refusal;
      const existing = getEntry(cur, path);
      if (existing && existing.kind === "dir") return { ok: false, code: "vfs:path_is_dir", detail: path };
      if (!planEnsureParents(cur, path, nowMs, tx.author, ops)) return { ok: false, code: "vfs:parent_not_dir" };
      ops.push({
        type: "set",
        key: path,
        value: JSON.stringify({
          kind: "symlink",
          ino: input.ino ?? (existing ? existing.ino : cur.nextIno++),
          path,
          target,
          mode: 511,
          version: (existing ? Number(existing.version) || 0 : 0) + 1,
          opId: causeOf(tx),
          createdBy: existing ? existing.createdBy : tx.author,
          createdAtMs: existing ? existing.createdAtMs : nowMs,
          updatedBy: tx.author,
          updatedAtMs: since(existing)
        })
      });
      mutate(cur, ops);
      return { ok: true, state: cur, events: [{ type: "vfs.symlink", payload: { path, target } }] };
    }
    if (action === "chmod") {
      const path = normalizePath(input.path);
      if (!path) return { ok: false, code: "vfs:invalid_path" };
      const refusal = denied(path);
      if (refusal) return refusal;
      const e = getEntry(cur, path);
      if (!e) return { ok: false, code: "vfs:not_found" };
      if (!Number.isSafeInteger(input.mode)) return { ok: false, code: "vfs:invalid_mode" };
      ops.push({
        type: "set",
        key: path,
        value: JSON.stringify({ ...e, mode: input.mode, version: (Number(e.version) || 0) + 1, updatedBy: tx.author, updatedAtMs: since(e) })
      });
      mutate(cur, ops);
      return { ok: true, state: cur, events: [{ type: "vfs.chmod", payload: { path, mode: input.mode } }] };
    }
    if (action === "utimes") {
      const below = input.list === void 0 ? null : normalizePath(input.path);
      if (input.list !== void 0 && !below) return { ok: false, code: "vfs:invalid_path" };
      const times = below ? readList(input.list, below, "chronolog-time-list/v1", "times") : input.times !== null && typeof input.times === "object" ? Object.entries(input.times) : [];
      if (times === null || times.some((row) => !Array.isArray(row) || row.length !== 2)) return { ok: false, code: "vfs:invalid_list" };
      if (times.length === 0) return { ok: false, code: "vfs:invalid_time" };
      for (const [raw, time] of times) {
        const path = normalizePath(raw);
        if (!path || path === "/") return { ok: false, code: "vfs:invalid_path" };
        const refusal = denied(path);
        if (refusal) return refusal;
        if (typeof time !== "string" || !/^(?:0|[1-9][0-9]{0,18})$/.test(time)) return { ok: false, code: "vfs:invalid_time", detail: path };
        const e = getEntry(cur, path);
        if (!e) return { ok: false, code: "vfs:not_found", detail: path };
        ops.push({
          type: "set",
          key: path,
          value: JSON.stringify({ ...e, mtimeNs: time, version: (Number(e.version) || 0) + 1, updatedBy: tx.author, updatedAtMs: since(e) })
        });
      }
      mutate(cur, ops);
      return { ok: true, state: cur, events: [{ type: "vfs.utimes", payload: { paths: times.length } }] };
    }
    if (action === "move") {
      const from = normalizePath(input.from);
      const to = normalizePath(input.to);
      if (!from || !to || from === "/" || to === "/") return { ok: false, code: "vfs:invalid_path" };
      const refusal = denied(from) || denied(to);
      if (refusal) return refusal;
      const entry = getEntry(cur, from);
      if (!entry) return { ok: false, code: "vfs:not_found" };
      if (entry.kind === "dir" && (to === from || to.startsWith(from + "/"))) {
        return { ok: false, code: "vfs:cycle_detected", detail: from + "->" + to };
      }
      const destination = to === from ? null : getEntry(cur, to);
      if (destination && input.overwrite !== true) {
        return { ok: false, code: "vfs:destination_exists" };
      }
      if (destination && destination.kind === "dir" && hasChildren(cur, to)) {
        return { ok: false, code: "vfs:destination_not_empty", detail: to };
      }
      if (!planEnsureParents(cur, to, nowMs, tx.author, ops)) return { ok: false, code: "vfs:parent_not_dir" };
      if (entry.kind !== "dir") {
        ops.push({ type: "delete", key: from });
        ops.push({
          type: "set",
          key: to,
          value: JSON.stringify({ ...entry, path: to, version: (Number(entry.version) || 0) + 1, updatedBy: tx.author, updatedAtMs: since(entry, destination) })
        });
      } else {
        ops.push({ type: "delete", key: from });
        ops.push({
          type: "set",
          key: to,
          value: JSON.stringify({ ...entry, path: to, version: (Number(entry.version) || 0) + 1, updatedBy: tx.author, updatedAtMs: since(entry, destination) })
        });
        const children = prollyRange(settle(cur), { prefix: from + "/" });
        for (const item of children) {
          const parsed = JSON.parse(item.value);
          const nextP = to + item.key.slice(from.length);
          const refusal2 = denied(item.key) || denied(nextP);
          if (refusal2) return refusal2;
          ops.push({ type: "delete", key: item.key });
          ops.push({
            type: "set",
            key: nextP,
            value: JSON.stringify({ ...parsed, path: nextP, version: (Number(parsed.version) || 0) + 1, updatedBy: tx.author, updatedAtMs: since(parsed) })
          });
        }
      }
      mutate(cur, ops);
      return { ok: true, state: cur, events: [{ type: "vfs.move", payload: { from, to } }] };
    }
    if (action === "delete") {
      const path = normalizePath(input.path);
      const listed = input.paths !== void 0;
      if (!path || path === "/" && !listed) return { ok: false, code: "vfs:invalid_path" };
      const gone = listed ? readList(input.paths, path, "chronolog-path-list/v1", "paths") : [path];
      if (gone === null) return { ok: false, code: "vfs:invalid_list" };
      const keys = /* @__PURE__ */ new Set();
      for (const at of gone) {
        const refusal = denied(at);
        if (refusal) return refusal;
        const entry = getEntry(cur, at);
        if (!entry) return { ok: false, code: "vfs:not_found", ...listed ? { detail: at } : {} };
        keys.add(at);
        if (entry.kind === "dir") for (const item of prollyRange(settle(cur), { prefix: at + "/" })) keys.add(item.key);
      }
      for (const key of keys) ops.push({ type: "delete", key });
      mutate(cur, ops);
      return { ok: true, state: cur, events: [{ type: "vfs.delete", payload: { path, ...listed ? { paths: input.paths, count: gone.length } : {} } }] };
    }
    if (action === "resolveConflict") {
      const conflictPath = normalizePath(input.conflictPath);
      if (!conflictPath) return { ok: false, code: "vfs:invalid_path" };
      const refusal = denied(conflictPath);
      if (refusal) return refusal;
      const conflictEntry = getEntry(cur, conflictPath);
      if (!conflictEntry || !conflictEntry.conflictOf) return { ok: false, code: "vfs:conflict_not_found" };
      const originalPath = conflictEntry.conflictOf;
      const strategy = input.strategy || "keep_original";
      if (strategy === "keep_original") {
        ops.push({ type: "delete", key: conflictPath });
      } else if (strategy === "replace_original") {
        if (normalizePath(originalPath) !== originalPath) return { ok: false, code: "vfs:invalid_path" };
        const refusal2 = denied(originalPath);
        if (refusal2) return refusal2;
        const prev = getEntry(cur, originalPath);
        if (prev?.kind === "dir") return { ok: false, code: "vfs:path_is_dir" };
        const nextVersion = prev ? (Number(prev.version) || 0) + 1 : 1;
        const { conflictOf: _drop, ...clean } = conflictEntry;
        ops.push({ type: "delete", key: conflictPath });
        ops.push({
          type: "set",
          key: originalPath,
          value: JSON.stringify({ ...clean, path: originalPath, version: nextVersion, opId: causeOf(tx), updatedBy: tx.author, updatedAtMs: since(clean, prev) })
        });
      } else if (strategy === "keep_both") {
        const { conflictOf: _drop, ...clean } = conflictEntry;
        ops.push({ type: "set", key: conflictPath, value: JSON.stringify(clean) });
      } else {
        return { ok: false, code: "vfs:invalid_strategy" };
      }
      mutate(cur, ops);
      return { ok: true, state: cur, events: [{ type: "vfs.conflict_resolved", payload: { conflictPath, originalPath, strategy } }] };
    }
    return { ok: false, code: "vfs:unknown_action" };
  },
  query(state, req) {
    const cur = normalizeState(state, true);
    const q = req && typeof req === "object" ? req : {};
    const qKind = q.query ?? q.kind;
    if (qKind === "describe") return { supportsAssertReads: true };
    if (qKind === "treeRoot") return cur.treeRoot;
    if (qKind === "changed") {
      const since = q.since ?? null, limit = Number.isSafeInteger(q.limit) && q.limit > 0 ? Math.min(q.limit, CHANGED_PATHS) : 64;
      const paths = Array.isArray(q.paths) ? q.paths.map((path) => ({ dir: path === "" ? "/" : normalizePath(path), deep: typeof path === "string" && path.endsWith("/") })) : [];
      if (since !== null && !TREE_ROOT_REF.test(since) || paths.length === 0 || paths.some(({ dir }) => dir === null)) return null;
      const changed = /* @__PURE__ */ new Set();
      for (const { dir, deep } of since === cur.treeRoot ? [] : paths) {
        const found = changedPaths(since, cur.treeRoot, dir, deep, limit + 1);
        if (found === null) return { treeRoot: cur.treeRoot, changed: null, more: false };
        for (const path of found) changed.add(path);
        if (changed.size > limit) break;
      }
      return { treeRoot: cur.treeRoot, changed: [...changed].slice(0, limit), more: changed.size > limit };
    }
    if (qKind === "stat") {
      const path = normalizePath(q.path);
      if (!path) return null;
      if (cur.treeRoot === null) {
        return path === "/" ? { kind: "dir", ino: 1, path: "/", mode: 493, version: 1, createdAtMs: 0, updatedAtMs: 0 } : null;
      }
      return getEntry(cur, path);
    }
    if (qKind === "readRange") {
      const path = normalizePath(q.path);
      const entry = path && cur.treeRoot !== null ? getEntry(cur, path) : null;
      if (!entry || entry.kind !== "file") return null;
      if (!entry.pageRoot) return { size: entry.size ?? 0, offset: 0, length: 0, pageRoot: null, ref: entry.ref ?? null, version: entry.version };
      const pf = openPageFile(entry.pageRoot, { readOnly: true });
      try {
        const size = pf.size();
        const offset = Number.isSafeInteger(q.offset) && q.offset >= 0 ? Math.min(q.offset, size) : 0;
        const wanted = Number.isSafeInteger(q.length) && q.length >= 0 ? q.length : size - offset;
        const length = Math.min(wanted, size - offset);
        const base = { size, offset, length, pageRoot: entry.pageRoot, version: entry.version };
        if (q.encoding === "utf8" || q.encoding === "text") return { ...base, text: pf.readText(offset, length) };
        return { ...base, base64: pf.readBase64(offset, length) };
      } finally {
        pf.close();
      }
    }
    if (qKind === "readdir") {
      const dir = normalizePath(q.path ?? "/");
      if (!dir || cur.treeRoot === null) return [];
      const prefix = dir === "/" ? "/" : dir + "/";
      const items = prollyRange(cur.treeRoot, { prefix });
      const out = [];
      for (const item of items) {
        if (item.key === dir) continue;
        const rest = item.key.slice(prefix.length);
        if (!rest.includes("/")) out.push(JSON.parse(item.value));
      }
      return out;
    }
    if (qKind === "conflicts") {
      if (cur.treeRoot === null) return { conflicts: [] };
      const conflicts = [];
      for (const item of prollyRange(cur.treeRoot, {})) {
        const e = JSON.parse(item.value);
        if (e.kind === "file" && e.conflictOf) conflicts.push(e);
      }
      return { conflicts };
    }
    if (qKind === "tree") {
      if (cur.treeRoot === null) return { entries: [] };
      const entries = prollyRange(cur.treeRoot, {}).map((item) => JSON.parse(item.value));
      return { entries, treeRoot: cur.treeRoot };
    }
    if (qKind === "treeDigest") {
      return cur.treeRoot ? sha256(cur.treeRoot) : sha256("empty");
    }
    return cur;
  },
  describe() {
    const anyObj = { type: "object", properties: {}, additionalProperties: true };
    return {
      commands: [
        { name: "assertReads", description: "Check basedOnReads against the named paths without changing the filesystem", input: anyObj },
        { name: "mkdir", description: "Create a directory (with parent creation)", input: anyObj },
        { name: "writeFile", description: "Write/replace a Merkle-paged file (base64, text or bytes) with concurrency policy and read-set guards", input: anyObj },
        { name: "writeRange", description: "Write a sparse byte range (base64, text or bytes) into a Merkle-paged file", input: anyObj },
        { name: "append", description: "Atomically append bytes to EOF of a Merkle-paged file", input: anyObj },
        { name: "truncate", description: "Truncate or extend a Merkle-paged file", input: anyObj },
        { name: "writeTree", description: "Write many files by reference: { path, tree } puts each file of the content list \`tree\` (chronolog-file-list/v1) below path", input: anyObj },
        { name: "symlink", description: "Create a symbolic link", input: anyObj },
        { name: "chmod", description: "Update POSIX mode bits (metadata only: projected to Git and guests, never enforced)", input: anyObj },
        { name: "utimes", description: "Set modification times: { times: { path: nanoseconds as a decimal string } }, or { path, list } with a blob (chronolog-time-list/v1) of those below path", input: anyObj },
        { name: "move", description: "Cycle-checked move/rename of file or directory (overwrite: true replaces a file or empty directory, never a non-empty one)", input: anyObj },
        { name: "delete", description: "Remove a file or directory subtree; with \`paths\`, a blob (chronolog-path-list/v1), what it lists below path", input: anyObj },
        { name: "resolveConflict", description: "Resolve an auto-forked conflict file", input: anyObj },
        { name: "applyFrom", description: "What another topic of this domain sends (\`applies\`): only the fold hands it over", input: anyObj }
      ],
      queries: [
        { name: "describe", description: "Report supported VFS features", input: anyObj },
        { name: "stat", description: "Read entry metadata for a path", input: anyObj },
        { name: "readRange", description: "Read a byte range: { base64, size, length } (or { text } with encoding: utf8)", input: anyObj },
        { name: "readdir", description: "List direct children of a directory (O(k + log N) Prolly prefix scan)", input: anyObj },
        { name: "conflicts", description: "List unresolved conflict forks", input: anyObj },
        { name: "tree", description: "List directory entries and Prolly tree root", input: anyObj },
        { name: "treeDigest", description: "Compute canonical SHA-256 digest of the VFS Prolly root", input: anyObj },
        { name: "changed", description: "Paths that differ from the tree \`since\` (null: from nothing): { since, paths, limit? } \\u2192 { treeRoot, changed, more }. \`/a\` in \`paths\` is itself and what is in it, \`/a/\` also all below that; the root is \`\` and \`/\`. \`changed\` is null where nodes of \`since\` are not here any more", input: anyObj },
        { name: "treeRoot", description: "Return the order-keyed Prolly tree root (a cas:sha256- reference)", input: anyObj }
      ]
    };
  }
};
var vfs_default = componentProgram(vfsComponent);
export {
  vfs_default as default,
  vfsComponent
};
`;export{e as default};
