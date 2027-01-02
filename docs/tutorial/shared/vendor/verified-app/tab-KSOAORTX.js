import"./tab-VAHTDZ3G.js";var n=`// chronolog/publications release 11 40fd50509fc95cf8a188647aaf6d731c3f7e16fa56fb6128ef03eb73edd22f87
// packages/materializer/src/std/programs/shared/key-id.mjs
var KEY_ID = /^[0-9a-f]{64}$/;

// packages/materializer/src/std/programs/shared/drv-node.mjs
import { get as casGet } from "chronolog:cas";

// packages/records/src/derivation-shape.ts
var DERIVATION_PROFILES = Object.freeze(["quickjs-inline", "wasi-cas-v1", "wasi-proc-v3", "external"]);
var MAX_DERIVATION_INPUTS = 256;
var CAS_REF = /^cas:sha256-[0-9a-f]{64}$/u;
var HASH = /^[0-9a-f]{64}$/u;
var SEALED = /^[0-9a-f]{96}$/u;
var GROUP = /^(?:default|[0-9a-f]{64})$/u;
var isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function derivationNodeShapeError(node) {
  if (!isRecord(node) || node.format !== "chronolog-drv/v2") return "DRV_FORMAT_INVALID";
  if (typeof node.profile !== "string" || !DERIVATION_PROFILES.includes(node.profile)) return \`DRV_PROFILE_INVALID:\${String(node.profile)}\`;
  if (typeof node.fn !== "string" || !CAS_REF.test(node.fn)) return \`CAS_REF_INVALID:\${String(node.fn)}\`;
  const inputs = node.inputs;
  if (!Array.isArray(inputs) || inputs.length > MAX_DERIVATION_INPUTS) return "DRV_INPUTS_INVALID";
  let previous = null;
  for (const input of inputs) {
    if (!isRecord(input) || typeof input.name !== "string" || input.name.length === 0 || input.name.length > 256 || previous !== null && !(previous < input.name)) {
      return \`DRV_INPUT_KEY_INVALID:\${String(isRecord(input) ? input.name : input)}\`;
    }
    previous = input.name;
    if ("salted" in input) {
      if (Object.keys(input).length !== 5 || typeof input.salted !== "string" || !HASH.test(input.salted) || typeof input.sealed !== "string" || !SEALED.test(input.sealed) || typeof input.group !== "string" || !GROUP.test(input.group) || typeof input.epoch !== "string" || !HASH.test(input.epoch)) return \`DRV_INPUT_SALT_INVALID:\${input.name}\`;
    } else if (Object.keys(input).length !== 2 || typeof input.ref !== "string" || !CAS_REF.test(input.ref)) {
      return \`DRV_INPUT_INVALID:\${input.name}\`;
    }
  }
  if (!isRecord(node.params)) return "DRV_PARAMS_INVALID";
  const limits = node.limits;
  if (!isRecord(limits) || !Number.isSafeInteger(limits.maxMemoryBytes) || limits.maxMemoryBytes <= 0 || !Number.isSafeInteger(limits.maxFuel) || limits.maxFuel <= 0) return "DRV_LIMITS_INVALID";
  if (typeof node.verifiable !== "boolean" || node.profile === "external" && node.verifiable) return "DRV_VERIFIABLE_INVALID";
  return null;
}

// packages/materializer/src/std/programs/shared/drv-node.mjs
var DRV_CAS_REF = /^cas:sha256-[0-9a-f]{64}$/;
var DRV_MAX_BYTES = 65536;
function drvHexBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || hex.length > DRV_MAX_BYTES * 2) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const v = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (!(v >= 0 && v <= 255)) return null;
    out[i] = v;
  }
  return out;
}
function drvUtf8(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i];
    let cp, n;
    if (b < 128) {
      cp = b;
      n = 1;
    } else if (b >= 194 && b < 224) {
      cp = b & 31;
      n = 2;
    } else if (b >= 224 && b < 240) {
      cp = b & 15;
      n = 3;
    } else if (b >= 240 && b < 245) {
      cp = b & 7;
      n = 4;
    } else throw new Error("utf8");
    if (i + n > bytes.length) throw new Error("utf8");
    for (let k = 1; k < n; k++) {
      const c = bytes[i + k];
      if ((c & 192) !== 128) throw new Error("utf8");
      cp = cp << 6 | c & 63;
    }
    out += String.fromCodePoint(cp);
    i += n;
  }
  return out;
}
function drvCbor(bytes, state, depth) {
  if (depth > 32 || state.i >= bytes.length) throw new Error("cbor");
  const head = bytes[state.i++];
  const major = head >> 5, info = head & 31;
  let arg;
  if (major === 7) {
    if (info === 20) return false;
    if (info === 21) return true;
    if (info === 22) return null;
    if (info === 27) {
      if (state.i + 8 > bytes.length) throw new Error("cbor");
      const view = new DataView(bytes.buffer, bytes.byteOffset + state.i, 8);
      state.i += 8;
      return view.getFloat64(0);
    }
    throw new Error("cbor");
  }
  if (info < 24) arg = info;
  else if (info >= 24 && info <= 27) {
    const len = 1 << info - 24;
    if (state.i + len > bytes.length) throw new Error("cbor");
    arg = 0;
    for (let k = 0; k < len; k++) arg = arg * 256 + bytes[state.i++];
    if (!Number.isSafeInteger(arg)) throw new Error("cbor");
  } else throw new Error("cbor");
  if (major === 0) return arg;
  if (major === 1) return -1 - arg;
  if (major === 2 || major === 3) {
    if (state.i + arg > bytes.length) throw new Error("cbor");
    const slice = bytes.subarray(state.i, state.i + arg);
    state.i += arg;
    return major === 3 ? drvUtf8(slice) : { bytes: slice };
  }
  if (major === 4) {
    if (arg > 4096) throw new Error("cbor");
    const list = [];
    for (let k = 0; k < arg; k++) list.push(drvCbor(bytes, state, depth + 1));
    return list;
  }
  if (major === 5) {
    if (arg > 4096) throw new Error("cbor");
    const obj = {};
    for (let k = 0; k < arg; k++) {
      const key = drvCbor(bytes, state, depth + 1);
      if (typeof key !== "string" || Object.prototype.hasOwnProperty.call(obj, key)) throw new Error("cbor");
      obj[key] = drvCbor(bytes, state, depth + 1);
    }
    return obj;
  }
  throw new Error("cbor");
}
function drvKeys(obj, keys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const own2 = Object.keys(obj).sort();
  return own2.length === keys.length && own2.every((k, i) => k === keys[i]);
}
function readDerivationNode(drvRef) {
  if (typeof drvRef !== "string" || !DRV_CAS_REF.test(drvRef)) return null;
  let raw;
  try {
    raw = JSON.parse(casGet(drvRef));
  } catch {
    return null;
  }
  const bytes = drvHexBytes(raw && raw.bytesHex);
  if (bytes === null) return null;
  let node;
  try {
    const state = { i: 0 };
    node = drvCbor(bytes, state, 0);
    if (state.i !== bytes.length) return null;
  } catch {
    return null;
  }
  if (!drvKeys(node, ["fn", "format", "inputs", "limits", "params", "profile", "verifiable"])) return null;
  if (!drvKeys(node.limits, ["maxFuel", "maxMemoryBytes"])) return null;
  if (derivationNodeShapeError(node) !== null) return null;
  return node;
}
function derivationVerifiable(drvRef) {
  const node = readDerivationNode(drvRef);
  return node !== null && node.verifiable === true;
}

// packages/protocol/src/branch-policy.ts
function branchAdmissionOf(ctx) {
  return {
    binds: (id) => typeof ctx?.can === "function" && ctx.can("bind", { who: id }),
    member: () => void 0,
    visit: () => {
    }
  };
}
var own = (obj, key) => obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : void 0;
var strings = (value) => Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
var nonEmpty = (value) => typeof value === "string" && value.length > 0 ? value : null;
var objectOr = (value, fallback) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : fallback;
function branchAttestedAccount(admission, author) {
  return nonEmpty(admission.member(author)?.accountId);
}
function branchAttestedGroups(admission, principal) {
  const held = /* @__PURE__ */ new Set();
  const keys = strings(principal.keys);
  const accountId = nonEmpty(principal.accountId);
  admission.visit(({ id, accountId: account, groups }) => {
    if (keys.includes(id) || accountId !== null && account === accountId) {
      for (const g of strings(groups)) if (g) held.add(g.toLowerCase());
    }
    return false;
  });
  return held;
}
function evaluateBranchRead(state, branch, rawPrincipal, admission) {
  const entry = own(state.branches, branch);
  if (!entry || typeof entry !== "object") return { allowed: false, hidden: true };
  const policy = objectOr(entry.policy, { kind: "shared", read: { mode: "all" } });
  const read = objectOr(policy.read, { mode: "all" });
  const hidden = read.hidden === true;
  const p = objectOr(rawPrincipal, {});
  const keys = strings(p.keys);
  if (p.isOwner === true || keys.some((k) => admission.binds(k))) return { allowed: true, hidden };
  if (read.mode === "all") return { allowed: true, hidden };
  if (read.mode === "members") return { allowed: p.isAnonymous !== true, hidden };
  const accountId = nonEmpty(p.accountId);
  const owner = objectOr(policy.owner, null);
  if (accountId !== null && (owner?.accountId === accountId || strings(read.accounts).includes(accountId))) return { allowed: true, hidden };
  const links = strings(read.links);
  if (links.length > 0) {
    const linkId = nonEmpty(p.linkId);
    if (linkId !== null && links.includes(linkId)) return { allowed: true, hidden };
    for (const inv of strings(p.inviteIds)) if (inv && links.includes("invite:" + inv)) return { allowed: true, hidden };
  }
  const readKeys = strings(read.keys);
  if (keys.some((k) => owner?.key === k || readKeys.includes(k))) return { allowed: true, hidden };
  const groups = strings(read.groups);
  if (groups.length > 0) {
    const held = branchAttestedGroups(admission, p);
    if (groups.some((g) => held.has(g.toLowerCase()))) return { allowed: true, hidden };
  }
  return { allowed: false, hidden };
}
function resolveBranchForPrincipal(state, rawPrincipal, admission, availableBranches) {
  const defaultBranch = nonEmpty(state.defaultBranch) ?? "main";
  const branches = objectOr(state.branches, {});
  const routes = objectOr(state.routes, {});
  const p = objectOr(rawPrincipal, {});
  const avail = availableBranches ? new Set(availableBranches) : null;
  const canRead = (name) => evaluateBranchRead(state, name, p, admission).allowed;
  const readable = Object.keys(branches).filter(canRead).sort((a, b) => a === defaultBranch ? -1 : b === defaultBranch ? 1 : a < b ? -1 : a > b ? 1 : 0);
  const tryBranch = (candidate) => {
    if (typeof candidate !== "string" || !candidate || !own(branches, candidate)) return null;
    if (!canRead(candidate)) return null;
    if (avail !== null && !avail.has(candidate)) return null;
    return candidate;
  };
  const landed = (branch) => ({ branch, defaultBranch, personalized: branch !== defaultBranch, readable });
  const accountId = nonEmpty(p.accountId);
  const routed = [
    ...accountId !== null ? ["acct:" + accountId] : [],
    ...strings(p.keys).map((id) => "pid:" + id),
    ...strings(p.inviteIds).map((inv) => "invite:" + inv),
    ...nonEmpty(p.linkId) !== null ? ["link:" + p.linkId] : []
  ];
  for (const route of routed) {
    const branch = tryBranch(own(routes, route));
    if (branch !== null) return landed(branch);
  }
  if (accountId !== null) {
    for (const name of Object.keys(branches).sort()) {
      const policy = own(branches, name)?.policy;
      if (policy?.kind === "personal" && policy.owner?.accountId === accountId) {
        const branch = tryBranch(name);
        if (branch !== null) return landed(branch);
      }
    }
  }
  if (own(branches, defaultBranch) && !canRead(defaultBranch)) return { branch: null, defaultBranch, personalized: false, readable };
  return { branch: defaultBranch, defaultBranch, personalized: false, readable };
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
var SIGNING_PUBLIC_KEY_HEX = new RegExp(\`^[0-9a-f]{\${MLDSA65_PUBLIC_KEY_BYTES * 2}}$\`, "u");
var SIGNATURE_HEX = new RegExp(\`^[0-9a-f]{\${MLDSA65_SIGNATURE_BYTES * 2}}$\`, "u");
var WRAP_KEY_HEX = new RegExp(\`^[0-9a-f]{\${MLKEM768_PUBLIC_KEY_BYTES * 2}}$\`, "u");

// packages/materializer/src/std/programs/shared/holds.mjs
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

// packages/materializer/src/std/programs/publications.mjs
var branchOwn = (obj, key) => obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : void 0;
var HEX32 = /^[0-9a-f]{64}$/;
var CAS_REF2 = /^cas:sha256-[0-9a-f]{64}$/;
var BRANCH_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
var ROUTE_TARGET = /^(?:acct:[A-Za-z0-9_.:-]{1,128}|pid:[0-9a-f]{64}|invite:[0-9a-f]{32}|link:[A-Za-z0-9_.:-]{1,128})$/;
var OPAQUE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
var GROUP_ID = /^[a-z0-9][a-z0-9_.:/-]{0,191}$/;
var MAX_BRANCHES = 64;
var MAX_ROUTES = 512;
var MAX_HISTORY_DEFAULT = 128;
var MAX_HISTORY_BRANCH = 32;
var CONTENT_REF_KEYS = /* @__PURE__ */ new Set(["profile", "applicationId", "id", "epoch", "bytes", "mediaType", "group", "releaseKey"]);
function buildersPolicy(ctx) {
  const b = ctx.topic("$builders");
  return b && typeof b === "object" && !Array.isArray(b) ? b : null;
}
function checkProvenance(input, tx, builders) {
  if (input.derivation === void 0) return input.claim === void 0 ? null : { ok: false, code: "invalid_publication_derivation" };
  if (typeof input.derivation !== "string" || !CAS_REF2.test(input.derivation) || typeof input.treeRoot !== "string") {
    return { ok: false, code: "invalid_publication_derivation" };
  }
  if (builders === null) return input.claim === void 0 ? null : { ok: false, code: "publication_claim_not_found" };
  if (typeof input.claim !== "string") return { ok: false, code: "publication_claim_required" };
  const said = branchOwn(builders.claims, input.claim);
  if (said === void 0) return { ok: false, code: "publication_claim_not_found" };
  if (said.kind !== "publication" || said.drvRef !== input.derivation || said.outputRef !== input.treeRoot) return { ok: false, code: "publication_claim_mismatch" };
  if (said.signer !== tx.author && !(Array.isArray(builders.builders) && builders.builders.includes(said.signer))) return { ok: false, code: "publication_claim_signer" };
  if (branchOwn(builders.distrusted, said.signer) !== void 0) return { ok: false, code: "publication_claim_signer_distrusted" };
  return null;
}
function defaultBranchPolicy(kind) {
  return kind === "personal" ? { kind: "personal", write: { mode: "restricted" }, read: { mode: "restricted" } } : { kind: "shared", write: { mode: "bind" }, read: { mode: "all" } };
}
function cleanStringList(raw, re, max) {
  if (raw === void 0) return void 0;
  if (!Array.isArray(raw) || raw.length > max) return null;
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string" || !re.test(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  out.sort();
  return out;
}
function cleanBranchPolicy(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = raw.kind === void 0 ? "shared" : raw.kind;
  if (kind !== "shared" && kind !== "personal") return null;
  const out = { kind };
  if (raw.owner !== void 0 && raw.owner !== null) {
    if (typeof raw.owner !== "object" || Array.isArray(raw.owner)) return null;
    const owner = {};
    if (raw.owner.accountId !== void 0) {
      if (typeof raw.owner.accountId !== "string" || !OPAQUE_ID.test(raw.owner.accountId)) return null;
      owner.accountId = raw.owner.accountId;
    }
    if (raw.owner.key !== void 0) {
      if (typeof raw.owner.key !== "string" || !KEY_ID.test(raw.owner.key)) return null;
      owner.key = raw.owner.key;
    }
    if (Object.keys(owner).length > 0) out.owner = owner;
  }
  if (raw.label !== void 0 && raw.label !== null) {
    if (typeof raw.label !== "string" || raw.label.length > 128) return null;
    if (raw.label.trim()) out.label = raw.label.trim();
  }
  if (raw.description !== void 0 && raw.description !== null) {
    if (typeof raw.description !== "string" || raw.description.length > 512) return null;
    if (raw.description.trim()) out.description = raw.description.trim();
  }
  const wIn = raw.write && typeof raw.write === "object" && !Array.isArray(raw.write) ? raw.write : defaultBranchPolicy(kind).write;
  if (!["bind", "restricted"].includes(wIn.mode)) return null;
  const write = { mode: wIn.mode };
  const wKeys = cleanStringList(wIn.keys, KEY_ID, 64);
  if (wKeys === null) return null;
  if (wKeys && wKeys.length) write.keys = wKeys;
  const words = cleanStringList(wIn.words, /./, 32);
  if (words === null || words?.some((word) => !isWord(word))) return null;
  if (words && words.length) write.words = words;
  if (wIn.allowOwnerAccount === false) write.allowOwnerAccount = false;
  out.write = write;
  const rIn = raw.read && typeof raw.read === "object" && !Array.isArray(raw.read) ? raw.read : defaultBranchPolicy(kind).read;
  if (!["all", "members", "restricted"].includes(rIn.mode)) return null;
  const read = { mode: rIn.mode };
  const rKeys = cleanStringList(rIn.keys, KEY_ID, 128);
  if (rKeys === null) return null;
  if (rKeys && rKeys.length) read.keys = rKeys;
  const rAccounts = cleanStringList(rIn.accounts, OPAQUE_ID, 128);
  if (rAccounts === null) return null;
  if (rAccounts && rAccounts.length) read.accounts = rAccounts;
  const rLinks = cleanStringList(rIn.links, OPAQUE_ID, 128);
  if (rLinks === null) return null;
  if (rLinks && rLinks.length) read.links = rLinks;
  const rGroups = cleanStringList(Array.isArray(rIn.groups) ? rIn.groups.map((g) => typeof g === "string" ? g.toLowerCase() : g) : rIn.groups, GROUP_ID, 64);
  if (rGroups === null) return null;
  if (rGroups && rGroups.length) read.groups = rGroups;
  if (rIn.hidden === true) read.hidden = true;
  out.read = read;
  return out;
}
var EMPTY = { defaultBranch: "main", branches: {}, routes: {} };
function stateView(cur) {
  const def = branchOwn(cur.branches, cur.defaultBranch) || null;
  return {
    defaultBranch: cur.defaultBranch,
    revision: def ? def.revision : 0,
    current: def ? def.current : null,
    history: def && Array.isArray(def.history) ? def.history : [],
    branches: cur.branches,
    routes: cur.routes
  };
}
function validPublicationPath(path, reservedRoots) {
  if (typeof path !== "string" || path.length === 0 || path.length > 512 || path.startsWith("/")) return false;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 32 || code === 127 || code === 92) return false;
  }
  const parts = path.split("/");
  if (reservedRoots.some((rule) => rule.endsWith("*") ? parts[0].startsWith(rule.slice(0, -1)) : parts[0] === rule)) return false;
  return !parts.some((p) => p.length === 0 || p === "." || p === "..");
}
function guarded(cur, input) {
  if (["setDefaultBranch", "setRoute", "deleteRoute"].includes(input.action)) return true;
  return (input.branch === void 0 ? cur.defaultBranch : input.branch) === cur.defaultBranch;
}
var signedReleases = {
  reduce(state, tx, ctx) {
    const builders = buildersPolicy(ctx);
    if (branchOwn(builders?.distrusted, tx.author) !== void 0) {
      return { ok: false, code: "publisher_distrusted" };
    }
    const cur = state ?? EMPTY;
    const input = tx.payload;
    if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, code: "invalid_publication" };
    const word = adminWord(ctx.config);
    if (word === null) return { ok: false, code: "invalid_publication_policy" };
    if (tx.approved === false && guarded(cur, input)) return { ok: false, code: "publication_approval_required" };
    const contentGroup = ctx.config && typeof ctx.config === "object" && typeof ctx.config.contentGroup === "string" ? ctx.config.contentGroup : null;
    if (input.action === "configureBranch") {
      if (typeof input.branch !== "string" || !BRANCH_NAME.test(input.branch)) return { ok: false, code: "invalid_branch" };
      const existing2 = branchOwn(cur.branches, input.branch) || null;
      if (!ctx.can(word)) {
        const p = input.policy && typeof input.policy === "object" ? input.policy : null;
        if (!existing2 || !p || Object.keys(p).some((k) => k !== "label" && k !== "description") || !branchWrite(ctx, tx, existing2.policy, input.branch).ok) return ctx.need(word);
        const merged = cleanBranchPolicy({ ...existing2.policy, ...p });
        if (!merged) return { ok: false, code: "invalid_branch_policy" };
        const branches3 = { ...cur.branches, [input.branch]: { ...existing2, policy: merged } };
        return {
          ok: true,
          state: { defaultBranch: cur.defaultBranch, branches: branches3, routes: cur.routes },
          events: [{ topic: "$publications.branch_configured", payload: { branch: input.branch } }]
        };
      }
      if (!existing2 && Object.keys(cur.branches).length >= MAX_BRANCHES) return { ok: false, code: "too_many_branches" };
      const policy = cleanBranchPolicy(input.policy);
      if (!policy) return { ok: false, code: "invalid_branch_policy" };
      const nextEntry = existing2 ? { ...existing2, policy } : { name: input.branch, revision: 0, current: null, history: [], policy };
      const branches2 = { ...cur.branches, [input.branch]: nextEntry };
      return {
        ok: true,
        state: { defaultBranch: cur.defaultBranch, branches: branches2, routes: cur.routes },
        events: [{ topic: "$publications.branch_configured", payload: { branch: input.branch } }]
      };
    }
    if (input.action === "deleteBranch") {
      if (typeof input.branch !== "string" || !BRANCH_NAME.test(input.branch)) return { ok: false, code: "invalid_branch" };
      if (input.branch === cur.defaultBranch) return { ok: false, code: "cannot_delete_default_branch" };
      if (!Object.prototype.hasOwnProperty.call(cur.branches, input.branch)) return { ok: false, code: "branch_not_found" };
      const branches2 = {};
      for (const k of Object.keys(cur.branches)) if (k !== input.branch) branches2[k] = cur.branches[k];
      const routes = {};
      for (const k of Object.keys(cur.routes)) if (cur.routes[k] !== input.branch) routes[k] = cur.routes[k];
      return {
        ok: true,
        state: { defaultBranch: cur.defaultBranch, branches: branches2, routes },
        events: [{ topic: "$publications.branch_deleted", payload: { branch: input.branch } }]
      };
    }
    if (input.action === "setDefaultBranch") {
      if (typeof input.branch !== "string" || !BRANCH_NAME.test(input.branch)) return { ok: false, code: "invalid_branch" };
      if (!Object.prototype.hasOwnProperty.call(cur.branches, input.branch)) return { ok: false, code: "branch_not_found" };
      return {
        ok: true,
        state: { defaultBranch: input.branch, branches: cur.branches, routes: cur.routes },
        events: [{ topic: "$publications.default_branch", payload: { branch: input.branch } }]
      };
    }
    if (input.action === "setRoute" || input.action === "deleteRoute") {
      if (typeof input.target !== "string" || !ROUTE_TARGET.test(input.target)) return { ok: false, code: "invalid_route_target" };
      if (input.action === "deleteRoute") {
        const routes2 = {};
        for (const k of Object.keys(cur.routes)) if (k !== input.target) routes2[k] = cur.routes[k];
        return {
          ok: true,
          state: { defaultBranch: cur.defaultBranch, branches: cur.branches, routes: routes2 },
          events: [{ topic: "$publications.route_updated", payload: { target: input.target, branch: null } }]
        };
      }
      if (typeof input.branch !== "string" || !BRANCH_NAME.test(input.branch)) return { ok: false, code: "invalid_branch" };
      if (!Object.prototype.hasOwnProperty.call(cur.branches, input.branch)) return { ok: false, code: "branch_not_found" };
      if (!Object.prototype.hasOwnProperty.call(cur.routes, input.target) && Object.keys(cur.routes).length >= MAX_ROUTES) {
        return { ok: false, code: "too_many_routes" };
      }
      const routes = { ...cur.routes, [input.target]: input.branch };
      return {
        ok: true,
        state: { defaultBranch: cur.defaultBranch, branches: cur.branches, routes },
        events: [{ topic: "$publications.route_updated", payload: { target: input.target, branch: input.branch } }]
      };
    }
    const branch = input.branch === void 0 ? cur.defaultBranch : input.branch;
    if (typeof branch !== "string" || !BRANCH_NAME.test(branch)) return { ok: false, code: "invalid_branch" };
    const existing = branchOwn(cur.branches, branch) || null;
    if (!existing && Object.keys(cur.branches).length >= MAX_BRANCHES) return { ok: false, code: "too_many_branches" };
    const branchEntry = existing || { name: branch, revision: 0, current: null, history: [], policy: defaultBranchPolicy("shared") };
    const auth = branchWrite(ctx, tx, branchEntry.policy, branch);
    if (!auth.ok) return branchRefusal(ctx, auth);
    const maxHistory = branch === cur.defaultBranch ? MAX_HISTORY_DEFAULT : MAX_HISTORY_BRANCH;
    if (input.action === "rollback") {
      const hist = Array.isArray(branchEntry.history) ? branchEntry.history : [];
      const target = input.opId !== void 0 ? hist.find((r) => r.opId === input.opId) : Number.isSafeInteger(input.revision) ? hist.find((r) => r.revision === input.revision) : null;
      if (!target || !Array.isArray(target.files)) return { ok: false, code: "publication_not_found" };
      const revision2 = branchEntry.revision + 1;
      const release2 = {
        revision: revision2,
        branch,
        opId: tx.opId,
        author: tx.author,
        timestampMs: tx.authorTimestampMs,
        entry: target.entry,
        files: target.files,
        ...typeof target.treeRoot === "string" ? { treeRoot: target.treeRoot } : {},
        ...typeof target.derivation === "string" ? { derivation: target.derivation, ...typeof target.claim === "string" ? { claim: target.claim } : {} } : {},
        rollbackOf: target.revision
      };
      const history2 = hist.concat([release2]).slice(-maxHistory);
      const branches2 = { ...cur.branches, [branch]: { ...branchEntry, revision: revision2, current: release2, history: history2 } };
      return {
        ok: true,
        state: { defaultBranch: cur.defaultBranch, branches: branches2, routes: cur.routes },
        events: [{ topic: "$publications.published", payload: { branch, revision: revision2, opId: tx.opId, rollbackOf: target.revision } }]
      };
    }
    if (input.action !== "publish" || typeof input.entry !== "string" || !Array.isArray(input.files) || input.files.length === 0) {
      return { ok: false, code: "invalid_publication" };
    }
    if (input.expectedRevision !== void 0 && input.expectedRevision !== branchEntry.revision) {
      return { ok: false, code: "publication_revision_conflict" };
    }
    if (input.treeRoot === void 0) return { ok: false, code: "publication_tree_root_required" };
    if (typeof input.treeRoot !== "string" || !/^cas:sha256-[0-9a-f]{64}$/.test(input.treeRoot)) {
      return { ok: false, code: "invalid_publication_tree_root" };
    }
    const provenance = checkProvenance(input, tx, builders);
    if (provenance !== null) return provenance;
    if (branchOwn(builders?.requireVerifiable, "publications") === true) {
      if (input.derivation === void 0) return { ok: false, code: "publication_derivation_required" };
      if (!derivationVerifiable(input.derivation)) return { ok: false, code: "publication_derivation_not_verifiable" };
    }
    const reservedRoots = ctx.config?.reservedPathRoots ?? [];
    if (!Array.isArray(reservedRoots) || reservedRoots.some((rule) => typeof rule !== "string" || !rule.length || rule.includes("/") || rule.slice(0, -1).includes("*"))) {
      return { ok: false, code: "invalid_publication_path_policy" };
    }
    const files = [];
    const seenPaths = /* @__PURE__ */ new Set();
    for (const f of input.files) {
      if (!f || !validPublicationPath(f.path, reservedRoots) || seenPaths.has(f.path) || !HEX32.test(f.hash || "") || !Number.isSafeInteger(f.size) || f.size < 0 || typeof f.type !== "string" || f.type.length === 0) {
        return { ok: false, code: "invalid_publication_file" };
      }
      seenPaths.add(f.path);
      if (contentGroup === null) {
        if (f.content !== void 0) return { ok: false, code: "invalid_publication_file" };
        files.push({ path: f.path, hash: f.hash, size: f.size, type: f.type });
        continue;
      }
      const c = f.content;
      if (!c || typeof c !== "object" || Array.isArray(c) || c.profile !== "authored-content-v1" || !HEX32.test(c.applicationId || "") || !HEX32.test(c.releaseKey || "") || !HEX32.test(c.id || "") || !Number.isSafeInteger(c.epoch) || c.epoch < 0 || c.bytes !== f.size || typeof c.mediaType !== "string" || c.mediaType.length === 0 || c.mediaType.length > 256 || c.group !== void 0 && !HEX32.test(c.group || "") || Object.keys(c).some((k) => !CONTENT_REF_KEYS.has(k))) {
        return { ok: false, code: "invalid_publication_file" };
      }
      if ((c.group === void 0 ? "default" : c.group) !== contentGroup) return { ok: false, code: "publication_content_group_mismatch" };
      files.push({ path: f.path, hash: f.hash, size: f.size, type: f.type, content: { ...c } });
    }
    if (!files.some((f) => f.path === input.entry)) return { ok: false, code: "publication_entry_missing" };
    const revision = branchEntry.revision + 1;
    const release = {
      revision,
      branch,
      opId: tx.opId,
      author: tx.author,
      timestampMs: tx.authorTimestampMs,
      entry: input.entry,
      files,
      treeRoot: input.treeRoot,
      ...typeof input.derivation === "string" ? { derivation: input.derivation, ...input.claim === void 0 ? {} : { claim: input.claim } } : {}
    };
    const history = (Array.isArray(branchEntry.history) ? branchEntry.history : []).concat([release]).slice(-maxHistory);
    const branches = { ...cur.branches, [branch]: { ...branchEntry, revision, current: release, history } };
    return {
      ok: true,
      state: { defaultBranch: cur.defaultBranch, branches, routes: cur.routes },
      events: [{ topic: "$publications.published", payload: { branch, revision, opId: tx.opId } }]
    };
  },
  query(state, input, ctx) {
    const cur = state ?? EMPTY;
    if (input && typeof input === "object") {
      if (input.kind === "canRead") {
        if (typeof input.branch !== "string") return { allowed: false, hidden: true };
        return evaluateBranchRead(cur, input.branch, input.principal, branchAdmissionOf(ctx));
      }
      if (input.kind === "resolveBranch") {
        return resolveBranchForPrincipal(cur, input.principal, branchAdmissionOf(ctx), Array.isArray(input.availableBranches) ? input.availableBranches : null);
      }
      if (input.kind === "branches") {
        const list = Object.keys(cur.branches).sort().map((name) => {
          const b = cur.branches[name];
          return { name: b.name, revision: b.revision, current: b.current, policy: b.policy };
        });
        return { defaultBranch: cur.defaultBranch, branches: list, routes: cur.routes };
      }
      if (typeof input.opId === "string") {
        const branchNames = typeof input.branch === "string" ? [input.branch] : [cur.defaultBranch, ...Object.keys(cur.branches).filter((n) => n !== cur.defaultBranch)];
        for (const name of branchNames) {
          const b = branchOwn(cur.branches, name);
          if (!b) continue;
          if (b.current && b.current.opId === input.opId) return b.current;
          const found = (Array.isArray(b.history) ? b.history : []).find((r) => r.opId === input.opId);
          if (found) return found;
        }
        return null;
      }
      const targetName = typeof input.branch === "string" ? input.branch : cur.defaultBranch;
      const entry = branchOwn(cur.branches, targetName) || null;
      const hist = entry && Array.isArray(entry.history) ? entry.history : [];
      if (Number.isSafeInteger(input.revision)) {
        if (entry && entry.current && entry.current.revision === input.revision) return entry.current;
        return hist.find((r) => r.revision === input.revision) || null;
      }
      if (input.history === true) return hist;
      if (typeof input.branch === "string") {
        return entry ? { defaultBranch: cur.defaultBranch, branch: targetName, revision: entry.revision, current: entry.current, history: hist, policy: entry.policy } : { defaultBranch: cur.defaultBranch, branch: targetName, revision: 0, current: null, history: [], policy: null };
      }
    }
    return stateView(cur);
  },
  describe(_state, ctx) {
    const text = { type: "string" }, open = { type: "object", properties: {}, additionalProperties: true };
    const command = (name, description, properties, required, needs) => ({
      name,
      description,
      ...needs === void 0 ? {} : { needs },
      input: { type: "object", properties: { action: { type: "string", enum: [name] }, ...properties }, required: ["action", ...required] }
    });
    return withAdminWord({
      commands: [
        command(
          "publish",
          "Release files on a branch (default: the default one).",
          { branch: text, entry: text, files: { type: "array", items: open }, treeRoot: text, derivation: text, claim: text, expectedRevision: { type: "integer" } },
          ["entry", "files", "treeRoot"]
        ),
        command("rollback", "Release again what was out before, by its revision or \`opId\`.", { branch: text, revision: { type: "integer" }, opId: text }, []),
        command("configureBranch", "Make a branch, or change its policy. That needs \`bind\`; who writes the branch may change its label and description.", { branch: text, policy: open }, ["branch", "policy"]),
        command("deleteBranch", "Delete a branch and the routes to it.", { branch: text }, ["branch"], "bind"),
        command("setDefaultBranch", "Choose the branch that everybody gets.", { branch: text }, ["branch"], "bind"),
        command("setRoute", "Give somebody a branch of their own: \`acct:\`, \`pid:\`, \`invite:\` or \`link:\` with an id.", { target: text, branch: text }, ["target", "branch"], "bind"),
        command("deleteRoute", "Take a route away.", { target: text }, ["target"], "bind")
      ],
      queries: []
    }, ctx);
  }
};
export {
  signedReleases
};
`;export{n as default};
