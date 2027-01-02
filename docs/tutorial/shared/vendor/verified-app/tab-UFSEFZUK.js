import"./tab-VAHTDZ3G.js";var n=`// chronolog/proc-tree release 29 9c8fbfa52480c38ffb5f4705dc9f8ff4f421ffd80b6eccbaad7a7faf6cb0a858
// packages/materializer/src/std/programs/proc-tree.mjs
import { canonicalJson, sha256 } from "chronolog:crypto";
import { derive } from "chronolog:derive";
import { componentProgram } from "chronolog/reducer";

// packages/canonical/src/own-key.ts
function getOwn(record, key) {
  return record !== void 0 && Object.hasOwn(record, key) ? record[key] : void 0;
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

// packages/materializer/src/std/programs/proc-tree.mjs
var PROC_TREE_FORMAT = "chronolog-proc-tree/v1";
var PROC_SPEC_FORMAT = "chronolog-proc-spec/v1";
var MAX_PROCS = 256;
var MAX_INBOX = 128;
var MAX_REMEMBERED = 128;
function rememberConsumedStep(steps, id, max) {
  let last = 0;
  for (const key of Object.keys(steps)) if (steps[key] > last) last = steps[key];
  steps[id] = last + 1;
  const keys = Object.keys(steps);
  if (keys.length <= max) return;
  keys.sort((a, b) => steps[a] - steps[b] || (a < b ? -1 : a > b ? 1 : 0));
  for (let i = 0; i < keys.length - max; i++) delete steps[keys[i]];
}
var PID_RE = /^[A-Za-z0-9._-]{1,64}$/u;
var CAS_REF_RE = /^cas:sha256-[a-f0-9]{64}$/;
var PERMISSION_KINDS = ["compute", "deliver", "signal", "fork"];
var TERMINAL_SIGNALS = /* @__PURE__ */ new Set(["SIGINT", "SIGQUIT"]);
var MAX_TYPISTS = 64;
var withInput = (proc, tx) => {
  const { [principalOf(tx)]: _before, ...others } = proc.typedOn ?? {};
  return { ...proc, lastInput: tx.opId, typedOn: { ...Object.fromEntries(Object.entries(others).slice(1 - MAX_TYPISTS)), [principalOf(tx)]: String(tx.author) } };
};
var SIGNAL_NUMBERS = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGTERM: 15,
  SIGWINCH: 28
};
function parseTty(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const cols = Number.isSafeInteger(raw.cols) && raw.cols > 0 ? Math.min(512, raw.cols) : 80;
  const rows = Number.isSafeInteger(raw.rows) && raw.rows > 0 ? Math.min(256, raw.rows) : 24;
  return {
    cols,
    rows,
    ...raw.raw === true ? { raw: true } : {},
    ...raw.echo === true ? { echo: true } : {},
    ...raw.blockingStdin === false ? { blockingStdin: false } : {}
  };
}
function withMode(tty, mode) {
  if (!tty || !mode || typeof mode !== "object") return tty;
  return parseTty({
    cols: tty.cols,
    rows: tty.rows,
    raw: mode.raw === true,
    echo: mode.echo === true,
    ...tty.blockingStdin === false ? { blockingStdin: false } : {}
  });
}
function normalizeState(state) {
  if (!state || typeof state !== "object" || state.format !== PROC_TREE_FORMAT) {
    return {
      format: PROC_TREE_FORMAT,
      drive: "vfs",
      procs: {},
      order: []
    };
  }
  return {
    format: PROC_TREE_FORMAT,
    drive: typeof state.drive === "string" ? state.drive : "vfs",
    procs: { ...state.procs || {} },
    order: Array.isArray(state.order) ? state.order.slice() : []
  };
}
var clockOf = (tx, proc) => Math.max(Number(tx.clockMs || 0), proc?.lastTimeMs ?? 0);
function principalOf(tx) {
  return typeof tx.account === "string" && tx.account !== "" ? tx.account : String(tx.author);
}
function parseRule(raw, fallback) {
  if (raw === void 0 || raw === null) return fallback;
  if (raw === "owner" || raw === "writers" || raw === "members" || raw === "binders" || raw === "anyone") return raw;
  if (typeof raw === "object" && !Array.isArray(raw) && Array.isArray(raw.principals)) {
    const list = raw.principals.filter((p) => typeof p === "string" && p.length > 0).slice(0, 64);
    return { principals: list };
  }
  return null;
}
function checkPermission(rule, proc, tx, ctx) {
  if (binds(ctx, tx, ctx.config?.policy)) return true;
  const who = principalOf(tx);
  if (rule === "anyone" || rule === "writers") return true;
  if (rule === "owner") return who === proc.owner || tx.author === proc.ownerKey;
  if (rule === "members") return tx.guest === void 0;
  if (rule && typeof rule === "object" && Array.isArray(rule.principals)) {
    return rule.principals.includes(who) || rule.principals.includes(String(tx.author));
  }
  return false;
}
function resolveDescriptor(ctx, requested) {
  const list = ctx.config && ctx.config.derive && Array.isArray(ctx.config.derive.descriptors) ? ctx.config.derive.descriptors : [];
  if (typeof requested === "string" && requested.length > 0) {
    return list.includes(requested) ? requested : null;
  }
  return typeof list[0] === "string" ? list[0] : null;
}
function parseHalt(raw) {
  const h = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const mode = h.mode === "runToCompletion" ? "runToCompletion" : "quantum";
  const fuelPolicy = h.fuelPolicy === "per-transition" ? "per-transition" : "lifetime";
  const maxFuel = Number.isSafeInteger(h.maxFuel) && h.maxFuel > 0 ? h.maxFuel : mode === "quantum" ? 1e9 : 1e6;
  const quantumFuel = mode === "runToCompletion" ? maxFuel : Number.isSafeInteger(h.quantumFuel) && h.quantumFuel > 0 ? Math.min(h.quantumFuel, maxFuel) : Math.min(5e4, maxFuel);
  const onSuspend = h.onSuspend === "abort" ? "abort" : "checkpoint";
  return { mode, fuelPolicy, maxFuel, quantumFuel, onSuspend };
}
function attenuate(ceiling, request) {
  if (request === void 0) return ceiling;
  if (!request || typeof request !== "object" || Array.isArray(request) || Object.keys(request).some((k) => !["vfsAllow", "topicWrites", "fuelBudget"].includes(k))) return null;
  const result = { ...ceiling };
  for (const kind of ["vfsAllow", "topicWrites"]) {
    if (request[kind] === void 0) continue;
    const list = request[kind];
    if (!Array.isArray(list) || list.length > 64) return null;
    const values = [];
    for (let value of list) {
      if (typeof value !== "string" || !value || value.length > 1024) return null;
      if (kind === "vfsAllow") {
        value = value.replace(/\\/$/u, "");
        if (!(value === "/mnt" || value.startsWith("/mnt/")) || value.includes("\\0") || value.includes("\\\\") || value.slice(1).split("/").some((p) => !p || p === "." || p === ".." || p.length > 255)) return null;
        if (ceiling.vfsAllow && !ceiling.vfsAllow.some((p) => value === p || value.startsWith(p + "/"))) return null;
      } else if (!/^[A-Za-z0-9_.-]+(?:\\/[A-Za-z0-9_.-]+)*$/u.test(value) || ceiling.topicWrites && !ceiling.topicWrites.includes(value)) return null;
      if (!values.includes(value)) values.push(value);
    }
    result[kind] = values.sort();
  }
  if (request.fuelBudget !== void 0) {
    if (!Number.isSafeInteger(request.fuelBudget) || request.fuelBudget < 1 || ceiling.fuelBudget !== void 0 && request.fuelBudget > ceiling.fuelBudget) return null;
    result.fuelBudget = request.fuelBudget;
  }
  return result;
}
var PKG_NAME_RE = /^[A-Za-z0-9._+-]{1,64}$/u;
var MAX_PACKAGES = 256;
function parsePackages(raw) {
  if (raw === void 0) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const names = Object.keys(raw).sort();
  if (names.length > MAX_PACKAGES) return void 0;
  const out = {};
  for (const name of names) {
    if (!PKG_NAME_RE.test(name) || typeof raw[name] !== "string" || !CHECKPOINT_REF.test(raw[name])) return void 0;
    out[name] = raw[name];
  }
  return names.length > 0 ? out : null;
}
var STEP_HISTORY_LIMIT = 64;
var STEP_STDOUT_LIMIT = 8192;
var CHECKPOINT_REF = /^cas:sha256-[a-f0-9]{64}$/;
function lastUnits(text, units) {
  if (text.length <= units) return text;
  const end = text.slice(text.length - units);
  return /^[\\udc00-\\udfff]/.test(end) ? end.slice(1) : end;
}
function stepRecord(proc, tx) {
  const text = proc.stdout;
  const stdout = lastUnits(text, STEP_STDOUT_LIMIT);
  const bytes = proc.stdoutBytes ?? (stdout === text ? void 0 : utf8Length(text));
  return {
    step: proc.step,
    stepId: tx.opId,
    checkpointRoot: proc.checkpointRoot,
    ramRoot: proc.ramRoot,
    frame: proc.frame,
    stdout,
    ...bytes === void 0 ? {} : { stdoutBytes: bytes },
    timeMs: proc.lastTimeMs
  };
}
function rememberStep(proc, tx) {
  proc.stepHistory = [...proc.stepHistory.slice(1 - STEP_HISTORY_LIMIT), stepRecord(proc, tx)];
}
function canStageDriveCommand(c, allowed) {
  const args = c?.arguments;
  const paths = c?.command === "move" ? [args?.from, args?.to] : c?.command === "utimes" && args?.list === void 0 ? Object.keys(args?.times ?? {}) : ["writeFile", "writeTree", "delete", "mkdir", "symlink", "chmod", "utimes"].includes(c?.command) ? [args?.path] : null;
  return paths !== null && paths.every((path) => typeof path === "string" && path.startsWith("/") && !path.includes("\\0") && !path.includes("\\\\") && // A tree of files may go to the drive's root: anywhere on it, so only where all of it is allowed.
  (path === "/" ? c.command === "writeTree" && (allowed === void 0 || allowed.includes("/mnt")) : !path.slice(1).split("/").some((part) => !part || part === "." || part === ".." || part.length > 255) && (allowed === void 0 || allowed.some((prefix) => "/mnt" + path === prefix || ("/mnt" + path).startsWith(prefix + "/")))));
}
var SENT = /* @__PURE__ */ Symbol("sent");
function send(cur, topic, commands) {
  if (commands.length === 0) return;
  cur[SENT] ??= /* @__PURE__ */ new Map();
  cur[SENT].set(topic, [...cur[SENT].get(topic) ?? [], ...commands]);
}
function sendWrites(cur, ran) {
  send(cur, cur.drive, ran.driveCommands);
  for (const [topic, commands] of Object.entries(ran.writes ?? {})) send(cur, topic, commands);
}
function computeProcRoot(p) {
  return sha256(JSON.stringify({
    pid: p.pid,
    status: p.status,
    lifecycle: p.lifecycle,
    incarnation: p.incarnation,
    step: p.step,
    checkpointRoot: p.checkpointRoot,
    ramRoot: p.ramRoot,
    exitCode: p.exitCode,
    inboxLen: p.inbox.length,
    waitReason: p.waitReason,
    ...p.exchanges ? { exchanges: p.exchanges } : {},
    ...p.watching ? { watching: p.watching } : {},
    ...p.waitsFor ? { waitsFor: p.waitsFor } : {},
    ...p.tmpRoot ? { tmpRoot: p.tmpRoot } : {},
    capabilities: p.capabilities,
    ...p.packages ? { packages: p.packages } : {}
  }));
}
function checkExpectedProcess(proc, expected) {
  if (expected === void 0) return null;
  if (!expected || typeof expected !== "object" || Array.isArray(expected) || !Number.isSafeInteger(expected.incarnation) || expected.incarnation < 1 || typeof expected.stateRoot !== "string" || !/^[a-f0-9]{64}$/.test(expected.stateRoot)) {
    return { ok: false, code: "proc:invalid_process_expectation" };
  }
  if (expected.incarnation !== proc.incarnation || expected.stateRoot !== proc.stateRoot) {
    return { ok: false, code: "proc:state_moved" };
  }
  return null;
}
function matchesFence(proc, fence) {
  return proc.pendingContinuation && fence && typeof fence === "object" && fence.incarnation === proc.incarnation && typeof fence.checkpoint === "string" && \`cas:sha256-\${fence.checkpoint}\` === proc.checkpointRoot && fence.consumedStepId === proc.pendingContinuation.stepId && !Object.hasOwn(proc.consumedSteps, fence.consumedStepId);
}
var HTTP_REFUSALS = ["denied", "invalid"];
var HTTP_ROUTES = ["direct", "tendriller-relay"];
var isHttpStatus = (status) => Number.isSafeInteger(status) && status >= 100 && status <= 599;
var EXCHANGE_ERRORS = ["denied", "blocked", "network", "timeout", "too_large", "offline", "uncertain", "invalid"];
var MAX_ANSWERS_BYTES = 32768;
var EXCHANGE_WINDOW_BYTES = 1048576;
var MAX_PART_BYTES = 16777216;
var hasOnly = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((k) => keys.includes(k));
function isAnswerPart(part) {
  if (!hasOnly(part, ["head", "data", "size", "end", "error", "detail"])) return false;
  const only = (keys) => hasOnly(part, keys);
  if (part.head !== void 0) {
    const { head } = part;
    return only(["head"]) && hasOnly(head, ["status", "headers", "url"]) && isHttpStatus(head.status) && typeof head.url === "string" && Array.isArray(head.headers) && head.headers.every((h) => Array.isArray(h) && h.length === 2 && h.every((t) => typeof t === "string"));
  }
  if (part.data !== void 0) {
    if (!only(["data", "size"]) || !Number.isSafeInteger(part.size) || part.size < 1 || part.size > MAX_PART_BYTES) return false;
    if (typeof part.data === "string") {
      return part.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(part.data) && part.size === part.data.length / 4 * 3 - part.data.match(/=*$/)[0].length;
    }
    return hasOnly(part.data, ["bodyRef", "content"]) && typeof part.data.bodyRef === "string" && CAS_REF_RE.test(part.data.bodyRef) && part.data.bodyRef === "cas:sha256-" + (part.data.content?.hash ?? part.data.content?.id);
  }
  if (part.end !== void 0) return only(["end"]) && part.end === true;
  return only(["error", "detail"]) && EXCHANGE_ERRORS.includes(part.error) && (part.detail === void 0 || typeof part.detail === "string" && part.detail.length <= 1024);
}
function isFirstAnswer({ approval, via, signer, parts }, tx) {
  const [first] = parts;
  if (signer !== tx.author || first.head === void 0 && first.error === void 0) return false;
  if (approval === "denied") return via === void 0 && parts.length === 1 && HTTP_REFUSALS.includes(first.error);
  return (approval === "once" || approval === "origin") && (via === void 0 ? first.error !== void 0 : HTTP_ROUTES.includes(via));
}
function takeAnswers(proc, answers, tx) {
  const invalid = { code: "proc:invalid_receipt" };
  if (answers.length === 0 || jsonBytes(answers) > MAX_ANSWERS_BYTES) return invalid;
  const exchanges = proc.exchanges.slice(), fresh = [], content = [];
  for (const answer of answers) {
    if (!hasOnly(answer, ["id", "digest", "n", "parts", "approval", "via", "signer"]) || !Number.isSafeInteger(answer.id) || !Number.isSafeInteger(answer.n) || answer.n < 0 || !Array.isArray(answer.parts) || answer.parts.length === 0 || !answer.parts.every(isAnswerPart)) return invalid;
    const { id, n, parts } = answer, at = exchanges.findIndex((x2) => x2.id === id);
    if (at < 0) continue;
    if (answer.digest !== exchanges[at].digest) return invalid;
    if (n === 0 ? !isFirstAnswer(answer, tx) : ["approval", "via", "signer"].some((k) => answer[k] !== void 0)) return invalid;
    if (parts.some((part, i) => part.head !== void 0 && n + i > 0 || (part.end !== void 0 || part.error !== void 0) && i < parts.length - 1)) return invalid;
    const x = { ...exchanges[at] };
    if (principalOf(tx) !== (x.account ?? proc.owner)) return { code: "proc:http_owner_required" };
    if (x.over) continue;
    if (n > x.n) return { code: "proc:http_gap" };
    const rest = parts.slice(x.n - n);
    for (const part of rest) {
      if (part.data !== void 0) {
        if (x.got - x.taken >= EXCHANGE_WINDOW_BYTES) return { code: "proc:http_window" };
        x.got += part.size;
        if (typeof part.data !== "string") content.push(part.data.content);
      }
      x.n++;
      if (part.end !== void 0 || part.error !== void 0) x.over = true;
    }
    if (rest.length === 0) continue;
    exchanges[at] = x;
    fresh.push({ id, n: x.n - rest.length, parts: rest.map((part) => part.data === void 0 || typeof part.data === "string" ? part : { data: { bodyRef: part.data.bodyRef }, size: part.size }) });
  }
  return { exchanges, fresh, content };
}
function withWaitingAnswers(exchanges, inbox, proc) {
  const deviceOf = (x) => {
    const known = proc.exchanges?.find(({ id }) => id === x.id), device = known === void 0 ? proc.typedOn?.[x.account ?? proc.owner] : known.device;
    return device === void 0 || x.account === void 0 && device === proc.ownerKey ? {} : { device };
  };
  const byId = new Map(exchanges.map((x) => [x.id, { ...x, ...deviceOf(x) }]));
  for (const d of inbox) {
    if (d.kind !== "http" || d.requestId !== void 0) continue;
    for (const { id, parts } of JSON.parse(d.data)) {
      const x = byId.get(id);
      if (x === void 0) continue;
      for (const part of parts) {
        x.n++;
        x.got += part.size ?? 0;
        if (part.end !== void 0 || part.error !== void 0) x.over = true;
      }
    }
  }
  return [...byId.values()];
}
function ended(proc) {
  return proc.status === "exited" || proc.status === "killed";
}
function utf8Length(text, unknown = 3) {
  const wide = text.replace(/[^\\u0080-\\uffff]+/g, "");
  if (wide === "") return text.length;
  const wider = wide.replace(/[\\x80-\\u07ff]+/g, "");
  const pairs = wider.length - wider.replace(/[\\ud800-\\udbff][\\udc00-\\udfff]/g, "-").length;
  return text.length + wide.length + wider.length - 2 * pairs - (3 - unknown) * (wider.split("\\uFFFD").length - 1);
}
var wholeBytes = (value) => Number.isSafeInteger(value) && value > 0 ? value : void 0;
function shownBy(out) {
  const shown = { text: typeof out.stdoutDelta === "string" ? out.stdoutDelta : "" };
  const bytes = wholeBytes(out.stdoutDeltaBytes);
  return bytes !== void 0 && typeof out.stdoutDeltaRef === "string" && CAS_REF_RE.test(out.stdoutDeltaRef) ? { ...shown, bytes, ref: out.stdoutDeltaRef } : shown;
}
function showing(proc, shown, tx) {
  const { stdoutDelta: text, stdoutDeltaBytes: bytes, stdoutDeltaRef: blob, ...rest } = proc;
  const fact = tx.factId ?? tx.opId, before = proc.deltaFact === fact ? { text, bytes, ref: blob } : { text: "" };
  const ref = shown.ref ?? before.ref;
  return {
    ...rest,
    stdoutDelta: before.text + shown.text,
    deltaFact: fact,
    ...ref === void 0 ? {} : {
      stdoutDeltaRef: ref,
      stdoutDeltaBytes: (before.bytes ?? utf8Length(before.text)) + (shown.bytes ?? utf8Length(shown.text))
    }
  };
}
var REQUEST_LIMITS = { maxBytes: 65536, maxNodes: 8192, maxDepth: 32 };
var REQUEST_SPARE = 16384;
var jsonBytes = (value) => {
  try {
    return utf8Length(canonicalJson(value, { maxBytes: 1 << 21, maxNodes: 65536, maxDepth: 32 }));
  } catch {
    return Infinity;
  }
};
var fitsRequest = (inputs) => {
  try {
    canonicalJson(inputs, REQUEST_LIMITS);
    return true;
  } catch {
    return false;
  }
};
function takeInbox(inputs, inbox) {
  if (inbox.length === 0 || fitsRequest(withDeliveries(inputs, inbox))) return { deliveries: inbox, left: [] };
  const receipt = (d) => d.kind === "http" && d.requestId !== void 0;
  const all = [...inbox.filter(receipt), ...inbox.filter((d) => !receipt(d))];
  let free = REQUEST_LIMITS.maxBytes - jsonBytes(withDeliveries(inputs, [{}])), taken = 0;
  while (taken < all.length && (free -= jsonBytes(all[taken]) + 1) >= 0) taken++;
  return { deliveries: all.slice(0, taken), left: all.slice(taken) };
}
var withDeliveries = (inputs, deliveries) => deliveries.length === 0 ? inputs : { ...inputs, quantum: { ...inputs.quantum, deliveries } };
function takesInput(cur, proc, d, tx) {
  const receipt = d.kind === "http" && d.requestId !== void 0;
  if (!receipt && proc.inbox.length >= MAX_INBOX) return false;
  const waiting = receipt ? [d] : [...proc.inbox, d];
  return jsonBytes(withDeliveries(stepInputs(cur, proc, proc.halt.quantumFuel, tx), waiting)) <= REQUEST_LIMITS.maxBytes - (receipt ? 0 : REQUEST_SPARE);
}
var withSignal = (inbox, signal, tx, nowMs) => [
  { kind: "signal", signal, signo: SIGNAL_NUMBERS[signal] ?? Number(signal.slice(3)), author: principalOf(tx), opId: tx.opId, timestampMs: nowMs },
  ...inbox.filter((d) => d.kind !== "signal" || d.signal !== signal)
];
function queueSignal(proc, sig, tx, nowMs) {
  const next = {
    ...proc,
    lastSignal: sig,
    inbox: withSignal(proc.inbox, sig, tx, nowMs),
    lastTimeMs: nowMs
  };
  next.stateRoot = computeProcRoot(next);
  return next;
}
function killProc(proc, sig, signo, nowMs) {
  const { processes, leader, exchanges, watching, waitsFor, ...existing } = proc;
  const killed = {
    ...existing,
    status: "killed",
    waitReason: null,
    openFds: [],
    lastSignal: sig,
    signal: signo,
    exitCode: 128 + signo,
    pendingContinuation: null,
    nextDeadlineMs: null,
    checkpointRoot: null,
    ...existing.lifecycle === "ephemeral" ? { stepHistory: [] } : {},
    lastTimeMs: nowMs,
    step: existing.step + 1
  };
  killed.stateRoot = computeProcRoot(killed);
  return killed;
}
function runStored(cur, proc, tx, ctx, opts, events) {
  const ran = runOneQuantum(cur, proc, tx, ctx, opts);
  if (!ran.ok) return ran;
  cur.procs[proc.pid] = ran.proc;
  events.push(ran.event);
  sendWrites(cur, ran);
  return { ok: true };
}
function stepIf(cur, proc, input, tx, ctx, events) {
  if (input.step === true) {
    if (!checkPermission(proc.permissions.compute, proc, tx, ctx)) {
      return { ok: false, code: "proc:compute_denied" };
    }
    const ran = runStored(cur, proc, tx, ctx, input, events);
    if (!ran.ok) return ran;
    return { ok: true, state: cur, events };
  }
  cur.procs[proc.pid] = proc;
  return { ok: true, state: cur, events };
}
var PATH_FUEL = 200;
var MAX_STEP_PATHS = 5e3;
function stepInputs(cur, proc, quantumFuel, tx) {
  const { capabilities } = proc;
  return {
    quantum: {
      inspect: true,
      ...capabilities,
      // The drive takes its files alone, and a process tree nothing of its own processes.
      ...capabilities.topicWrites ? { topicWrites: capabilities.topicWrites.filter((t) => t !== cur.drive && t !== tx.updates?.[tx.updateIndex]?.topic) } : {},
      entry: proc.entry,
      args: proc.args,
      ...proc.wasi ? {
        wasi: true,
        argv: proc.argv,
        env: proc.env,
        ...proc.tty ? { tty: proc.tty } : {},
        ...proc.checkpointRoot === null && proc.initialStdin ? { stdin: proc.initialStdin } : {},
        ...proc.checkpointRoot === null && proc.initialTmpRoot ? { tmpRoot: proc.initialTmpRoot } : {},
        ...proc.persistTmp ? { persistTmp: true } : {}
      } : {},
      fuelPolicy: proc.halt.fuelPolicy,
      maxFuel: proc.halt.maxFuel,
      quantumFuel,
      // The drive takes a step's changes in this command's part, which must be able to pay for them.
      paths: Math.max(1, Math.min(MAX_STEP_PATHS, Math.floor(tx.factFuel / PATH_FUEL))),
      ...proc.checkpointRoot !== null ? { checkpointRoot: proc.checkpointRoot } : {},
      // What the process it is a fork of had written and not sent yet, that one sends.
      ...proc.forked ? { forked: true } : {},
      // And one that was forked keeps what its files in /src were then.
      ...proc.forks ? { forks: proc.forks } : {},
      // Who started the job, and whose writes this step sends.
      owner: proc.owner,
      signer: principalOf(tx)
    },
    // The packages are inputs: a replay or a fork reads the same \`/pkg\` bytes.
    ...proc.packages ? { packages: proc.packages } : {},
    timeMs: clockOf(tx, proc),
    intentId: tx.opId,
    elapsedMs: clockOf(tx, proc) - proc.startedMs
  };
}
function runOneQuantum(cur, proc, tx, ctx, opts) {
  const nowMs = clockOf(tx, proc);
  const requestedFuel = Number.isSafeInteger(opts?.quantumFuel) && opts.quantumFuel > 0 ? Math.min(opts.quantumFuel, proc.halt.maxFuel) : proc.halt.quantumFuel;
  const { capabilities } = proc;
  const budget = capabilities.fuelBudget;
  const quantumFuel = budget === void 0 ? requestedFuel : Math.min(requestedFuel, Number(BigInt(budget) - BigInt(proc.fuelUsed)));
  if (!(quantumFuel > 0)) return { ok: false, code: "proc:fuel_budget" };
  const driveState = typeof ctx.topic === "function" ? ctx.topic(cur.drive) : void 0;
  const context = driveState != null ? { drive: driveState } : {};
  const inputs = stepInputs(cur, proc, quantumFuel, tx);
  const { deliveries, left } = takeInbox(inputs, proc.inbox);
  const run = withDeliveries(inputs, deliveries);
  const { timeMs: _time, intentId: _id, elapsedMs: _elapsed, ...start } = run;
  const { owner: _owner, signer: _signer, ...anybody } = start.quantum;
  const alone = principalOf(tx) === proc.owner && deliveries.every((d) => d.author === void 0 || d.author === proc.owner);
  let out = proc.checkpointRoot === null ? derive({ fn: proc.descriptorRef, inputs: { ...start, quantum: { ...alone ? anybody : start.quantum, shared: true } }, context }) : void 0;
  if (out === void 0 || out?.rejected === "wasi:needs_time_and_id") out = derive({ fn: proc.descriptorRef, inputs: run, context });
  if (!out || out.rejected !== void 0) {
    return { ok: false, code: "proc:" + String(out?.rejected ?? "quantum_failed") };
  }
  if (typeof out.cumulativeFuelUsed !== "string" || !/^[0-9]+$/.test(out.cumulativeFuelUsed) || !Number.isSafeInteger(out.quantumFuelUsed) || out.quantumFuelUsed < 0) return { ok: false, code: "proc:invalid_fuel" };
  const actual = BigInt(out.cumulativeFuelUsed);
  const accounted = BigInt(proc.fuelUsed) + BigInt(out.quantumFuelUsed);
  const fuelUsed = actual > accounted ? actual : accounted;
  if (budget !== void 0 && fuelUsed > BigInt(budget)) return { ok: false, code: "proc:fuel_budget" };
  const { stdoutBytes, stderrBytes, forked, forks, processes, leader, exchanges, watching, waitsFor, ...kept } = proc;
  const wholeStdout = typeof out.stdout === "string" ? wholeBytes(out.stdoutBytes) : stdoutBytes;
  const wholeStderr = typeof out.stderr === "string" ? wholeBytes(out.stderrBytes) : stderrBytes;
  const next = {
    // What a terminal shows of this fact: also what steps before it in the fact showed.
    ...showing(kept, shownBy(out), tx),
    inbox: left,
    fuelUsed: fuelUsed.toString(),
    openFds: out.status === "suspended" && Array.isArray(out.openFds) ? out.openFds : [],
    step: proc.step + 1,
    lastTimeMs: nowMs,
    ramRoot: typeof out.memoryRoot === "string" ? out.memoryRoot : proc.ramRoot,
    stdout: typeof out.stdout === "string" ? out.stdout : proc.stdout,
    stderr: typeof out.stderr === "string" ? out.stderr : proc.stderr,
    // Of a stream too long for a step's output the text is its end, and this the whole length.
    ...wholeStdout === void 0 ? {} : { stdoutBytes: wholeStdout },
    ...wholeStderr === void 0 ? {} : { stderrBytes: wholeStderr },
    frame: out.frame !== void 0 ? out.frame : proc.frame,
    tty: withMode(proc.tty, out.tty)
  };
  const driveCommands = out.commands ?? [];
  if (!Array.isArray(driveCommands) || !driveCommands.every((c) => canStageDriveCommand(c, capabilities.vfsAllow))) {
    return { ok: false, code: "proc:path_denied" };
  }
  if (out.writes && Object.keys(out.writes).some((topic) => !capabilities.topicWrites?.includes(topic)) || driveCommands.length > 0 && capabilities.topicWrites && !capabilities.topicWrites.includes(cur.drive)) {
    return { ok: false, code: "proc:topic_denied" };
  }
  if (out.status === "suspended") {
    if (proc.halt.mode === "runToCompletion" || proc.halt.onSuspend === "abort") {
      return { ok: false, code: "proc:halt_budget_exceeded" };
    }
    const waitReason = out.waitReason === "stdin" || out.waitReason === "input" || out.waitReason === "writer" ? out.waitReason : "quantum";
    const wakeAtMs = Number.isSafeInteger(out.waitTimeoutMs) && out.waitTimeoutMs > 0 ? nowMs + out.waitTimeoutMs : Number.isSafeInteger(opts?.wakeAtMs) ? opts.wakeAtMs : null;
    if (wakeAtMs !== null && !Number.isSafeInteger(wakeAtMs)) return { ok: false, code: "proc:invalid_deadline" };
    next.status = waitReason === "quantum" ? "yielded" : "waiting";
    next.waitReason = waitReason;
    if (Array.isArray(out.processes)) next.processes = out.processes;
    if (out.leader !== void 0) next.leader = out.leader;
    if (Array.isArray(out.exchanges)) next.exchanges = withWaitingAnswers(out.exchanges, left, proc);
    if (out.watching !== void 0) next.watching = out.watching;
    if (Array.isArray(out.waitsFor)) next.waitsFor = out.waitsFor;
    next.checkpointRoot = out.checkpointRoot;
    next.nextDeadlineMs = wakeAtMs;
    next.pendingContinuation = {
      stepId: tx.opId,
      incarnation: next.incarnation,
      checkpointRoot: next.checkpointRoot,
      reason: waitReason,
      wakeAtMs
    };
    rememberStep(next, tx);
    next.stateRoot = computeProcRoot(next);
    return {
      ok: true,
      proc: next,
      driveCommands,
      writes: out.writes,
      event: { type: "proc.suspended", payload: { pid: next.pid, status: next.status, waitReason, stepId: tx.opId, checkpointRoot: next.checkpointRoot, ramRoot: next.ramRoot } }
    };
  }
  next.status = "exited";
  next.inbox = [];
  next.waitReason = null;
  next.exitCode = Number.isSafeInteger(out.exitCode) ? out.exitCode : 0;
  next.signal = Number.isSafeInteger(out.signal) ? out.signal : null;
  next.resultValue = out.value ?? null;
  next.tmpRoot = typeof out.tmpRoot === "string" && CHECKPOINT_REF.test(out.tmpRoot) ? out.tmpRoot : null;
  next.pendingContinuation = null;
  next.nextDeadlineMs = null;
  if (next.lifecycle === "ephemeral") {
    next.checkpointRoot = null;
    next.stepHistory = [];
  } else {
    next.stepHistory = [...next.stepHistory.slice(1 - STEP_HISTORY_LIMIT), { ...stepRecord(next, tx), checkpointRoot: null }];
  }
  next.stateRoot = computeProcRoot(next);
  return {
    ok: true,
    proc: next,
    driveCommands,
    writes: out.writes,
    event: { type: "proc.exited", payload: { pid: next.pid, exitCode: next.exitCode, value: next.resultValue, ramRoot: next.ramRoot, ...next.tmpRoot !== null ? { tmpRoot: next.tmpRoot } : {} } }
  };
}
var procTreeComponent = {
  reduce(state, tx, ctx) {
    const out = procTreeComponent.run(state, tx, ctx);
    const sent = out.ok === true ? out.state?.[SENT] : void 0;
    if (sent === void 0) return out;
    delete out.state[SENT];
    return { ...out, applies: [...sent.keys()].sort().map((topic) => ({ topic, commands: sent.get(topic) })) };
  },
  run(state, tx, ctx) {
    const input = tx.payload;
    if (!input || typeof input !== "object") return { ok: false, code: "invalid_input" };
    const action = typeof input.action === "string" ? input.action : "step";
    const cur = normalizeState(state);
    if (action === "spawn") {
      const pid2 = typeof input.pid === "string" && input.pid.length > 0 ? input.pid : tx.opId.slice(0, 16);
      if (!PID_RE.test(pid2)) return { ok: false, code: "proc:invalid_pid" };
      if (cur.procs[pid2] !== void 0) return { ok: false, code: "proc:pid_exists" };
      const descriptorRef = resolveDescriptor(ctx, input.descriptorRef);
      if (descriptorRef === null) return { ok: false, code: "proc:no_descriptor" };
      const lifecycle = input.lifecycle === "ephemeral" ? "ephemeral" : "resident";
      const halt = parseHalt(input.halt);
      const rawPerms = input.permissions && typeof input.permissions === "object" ? input.permissions : {};
      const permissions = {
        compute: parseRule(rawPerms.compute, "writers"),
        deliver: parseRule(rawPerms.deliver, "owner"),
        signal: parseRule(rawPerms.signal, "owner"),
        fork: parseRule(rawPerms.fork, "owner")
      };
      if (!permissions.compute || !permissions.deliver || !permissions.signal || !permissions.fork) {
        return { ok: false, code: "proc:invalid_permissions" };
      }
      const parentPid = typeof input.parentPid === "string" && input.parentPid.length > 0 ? input.parentPid : null;
      if (parentPid !== null && !Object.hasOwn(cur.procs, parentPid)) {
        return { ok: false, code: "proc:unknown_parent" };
      }
      if (parentPid !== null && !checkPermission(cur.procs[parentPid].permissions.fork, cur.procs[parentPid], tx, ctx)) {
        return { ok: false, code: "proc:fork_denied" };
      }
      const ceiling = parentPid === null ? attenuate({}, ctx.config?.capabilities) : cur.procs[parentPid].capabilities;
      const capabilities = ceiling && attenuate(ceiling, input.capabilities);
      if (!capabilities) return { ok: false, code: "proc:invalid_capabilities" };
      if (capabilities.fuelBudget !== void 0) {
        halt.maxFuel = Math.min(halt.maxFuel, capabilities.fuelBudget);
        halt.quantumFuel = Math.min(halt.maxFuel, halt.quantumFuel);
        halt.fuelPolicy = "lifetime";
      }
      for (const root of [input.initialCheckpointRoot, input.initialRamRoot, input.tmpRoot]) {
        if (root !== void 0 && root !== null && (typeof root !== "string" || !CHECKPOINT_REF.test(root))) {
          return { ok: false, code: "proc:invalid_initial_root" };
        }
      }
      if (input.persistTmp !== void 0 && typeof input.persistTmp !== "boolean") {
        return { ok: false, code: "proc:invalid_initial_root" };
      }
      const initialElapsedMs = input.initialElapsedMs ?? 0;
      if (!Number.isSafeInteger(initialElapsedMs) || initialElapsedMs < 0) return { ok: false, code: "proc:invalid_initial_elapsed" };
      if (input.initialStdout !== void 0 && (typeof input.initialStdout !== "string" || input.initialStdout.length > STEP_STDOUT_LIMIT)) {
        return { ok: false, code: "proc:invalid_initial_stdout" };
      }
      const packages = parsePackages(input.packages);
      if (packages === void 0) return { ok: false, code: "proc:invalid_packages" };
      const entry = typeof input.entry === "string" && input.entry.length > 0 ? input.entry : "_start";
      const wasi = input.wasi === true || entry === "_start";
      let proc = {
        specFormat: PROC_SPEC_FORMAT,
        pid: pid2,
        parentPid,
        children: [],
        owner: principalOf(tx),
        ownerKey: String(tx.author),
        descriptorRef,
        programRef: typeof input.programRef === "string" ? input.programRef : null,
        lifecycle,
        halt,
        capabilities,
        ...packages !== null ? { packages } : {},
        permissions,
        entry,
        wasi,
        args: Array.isArray(input.args) ? input.args : [],
        argv: Array.isArray(input.argv) ? input.argv.map(String) : [pid2],
        env: input.env && typeof input.env === "object" && !Array.isArray(input.env) ? input.env : {},
        tty: parseTty(input.tty),
        initialStdin: typeof input.stdin === "string" ? input.stdin : "",
        ...typeof input.tmpRoot === "string" ? { initialTmpRoot: input.tmpRoot } : {},
        ...input.persistTmp === true || typeof input.tmpRoot === "string" ? { persistTmp: true } : {},
        tmpRoot: null,
        status: "running",
        waitReason: null,
        fuelUsed: "0",
        openFds: [],
        incarnation: 1,
        step: 0,
        checkpointRoot: input.initialCheckpointRoot !== void 0 ? input.initialCheckpointRoot : typeof input.checkpointRoot === "string" ? input.checkpointRoot : null,
        ramRoot: input.initialRamRoot !== void 0 ? input.initialRamRoot : typeof input.ramRoot === "string" ? input.ramRoot : null,
        stepHistory: [],
        pendingContinuation: null,
        consumedSteps: {},
        inbox: [],
        stdout: typeof input.initialStdout === "string" ? input.initialStdout : "",
        stdoutDelta: "",
        stderr: "",
        frame: input.initialFrame ?? null,
        resultValue: null,
        exitCode: null,
        lastSignal: null,
        nextDeadlineMs: null,
        vmgenid: sha256("vmgenid:" + pid2 + ":" + tx.opId),
        createdAtMs: clockOf(tx),
        // Where its waits and its monotonic clock count from, also in a fork
        startedMs: clockOf(tx) - initialElapsedMs,
        lastTimeMs: clockOf(tx),
        /** @type {string | null} */
        stateRoot: null
      };
      rememberStep(proc, tx);
      proc.stateRoot = computeProcRoot(proc);
      const events = [{ type: "proc.spawned", payload: { pid: pid2, parentPid, lifecycle, haltMode: halt.mode } }];
      const runFirst = input.runFirstQuantum !== false;
      if (runFirst) {
        const ran = runStored(cur, proc, tx, ctx, input, events);
        if (!ran.ok) return ran;
        proc = cur.procs[pid2];
      }
      if (parentPid !== null) {
        const parent = cur.procs[parentPid];
        cur.procs[parentPid] = { ...parent, children: [...parent.children, pid2] };
      }
      cur.procs[pid2] = proc;
      cur.order.push(pid2);
      while (cur.order.length > MAX_PROCS) {
        const oldest = cur.order.shift();
        if (oldest && cur.procs[oldest]?.status === "exited") delete cur.procs[oldest];
      }
      return { ok: true, state: cur, events };
    }
    const pid = typeof input.pid === "string" ? input.pid : "";
    const existing = Object.hasOwn(cur.procs, pid) ? cur.procs[pid] : null;
    if (!existing) return { ok: false, code: "proc:unknown_pid" };
    const nowMs = clockOf(tx, existing);
    if (action === "setPermissions") {
      if (!checkPermission("owner", existing, tx, ctx)) {
        return { ok: false, code: "proc:permissions_denied" };
      }
      if (ended(existing)) return { ok: false, code: "proc:terminated" };
      const raw = input.permissions && typeof input.permissions === "object" && !Array.isArray(input.permissions) ? input.permissions : null;
      if (raw === null || Object.keys(raw).some((k) => !PERMISSION_KINDS.includes(k))) return { ok: false, code: "proc:invalid_permissions" };
      const permissions = { ...existing.permissions };
      for (const k of Object.keys(raw)) {
        const rule = parseRule(raw[k], null);
        if (!rule) return { ok: false, code: "proc:invalid_permissions" };
        permissions[k] = rule;
      }
      cur.procs[pid] = { ...existing, permissions };
      return { ok: true, state: cur, events: [{ type: "proc.permissions", payload: { pid, permissions } }] };
    }
    if (action === "step") {
      if (!checkPermission(existing.permissions.compute, existing, tx, ctx)) {
        return { ok: false, code: "proc:compute_denied" };
      }
      if (input.wake !== void 0) {
        if (input.wake !== "drive") return { ok: false, code: "proc:invalid_wake" };
        if (ended(existing) || !existing.watching || existing.watching.drive === (ctx.topic(cur.drive)?.treeRoot ?? null)) {
          return { ok: true, state, events: [{ type: "proc.ignored", payload: { pid, kind: "wake" } }] };
        }
      }
      if (existing.status === "exited" || existing.status === "killed") {
        return { ok: false, code: "proc:terminated" };
      }
      const refused = checkExpectedProcess(existing, input.expectedProcess);
      if (refused) return refused;
      let proc = { ...existing, consumedSteps: { ...existing.consumedSteps } };
      const awaited = proc.waitsFor?.includes(principalOf(tx)) === true;
      if (input.deadlineMs !== void 0) {
        if (!matchesFence(proc, input.fence)) return { ok: false, code: "proc:continuation_fenced" };
        if (!Number.isSafeInteger(input.deadlineMs) || input.deadlineMs !== proc.nextDeadlineMs || nowMs < input.deadlineMs) {
          return { ok: false, code: "proc:deadline_not_due" };
        }
        if (proc.waitReason === "input") {
          proc.inbox = [...proc.inbox, { kind: "timer", timestampMs: nowMs, deadlineMs: input.deadlineMs }];
        }
      } else if (proc.status === "waiting" && proc.inbox.length === 0 && input.wake === void 0 && !awaited) {
        return { ok: false, code: "proc:input_pending" };
      }
      if (input.fence && typeof input.fence === "object") {
        const fence = input.fence;
        if (!matchesFence(proc, fence)) {
          return { ok: false, code: "proc:continuation_fenced" };
        }
        rememberConsumedStep(proc.consumedSteps, fence.consumedStepId, MAX_REMEMBERED);
      }
      const events = [];
      const ran = runStored(cur, proc, tx, ctx, input, events);
      if (!ran.ok) return ran;
      return { ok: true, state: cur, events };
    }
    if (action === "deliver" && input.kind === "http") {
      if (!Array.isArray(input.answers)) return { ok: false, code: "proc:invalid_receipt" };
      const ignored = { ok: true, state, events: [{ type: "proc.ignored", payload: { pid, kind: "http" } }] };
      if (ended(existing) || input.incarnation !== existing.incarnation || !existing.exchanges) return ignored;
      const taken = takeAnswers(existing, input.answers, tx);
      if (taken.code !== void 0) return { ok: false, code: taken.code };
      if (taken.fresh.length === 0) return ignored;
      const data = canonicalJson(taken.fresh, REQUEST_LIMITS);
      const delivery = { kind: "http", data, ...taken.content.length > 0 ? { content: taken.content } : {}, author: principalOf(tx), opId: tx.opId, timestampMs: nowMs };
      if (!takesInput(cur, existing, delivery, tx)) return { ok: false, code: "proc:inbox_full" };
      const proc = { ...existing, exchanges: taken.exchanges, inbox: [...existing.inbox, delivery], lastTimeMs: nowMs };
      proc.stateRoot = computeProcRoot(proc);
      return stepIf(cur, proc, input, tx, ctx, [{ type: "proc.delivered", payload: { pid, kind: "http", bytes: data.length } }]);
    }
    if (action === "deliver") {
      const kind = input.kind === "message" ? "message" : "stdin";
      if (!checkPermission(existing.permissions.deliver, existing, tx, ctx)) {
        return { ok: false, code: "proc:deliver_denied" };
      }
      if (existing.status === "exited" || existing.status === "killed") {
        return { ok: false, code: "proc:terminated" };
      }
      if (input.inputAfter !== void 0) {
        if (input.inputAfter !== null && typeof input.inputAfter !== "string") return { ok: false, code: "proc:invalid_input_position" };
        if (input.inputAfter !== (existing.lastInput ?? null)) return { ok: false, code: "proc:input_moved" };
      }
      const refused = checkExpectedProcess(existing, input.expectedProcess);
      if (refused) return refused;
      const data = typeof input.data === "string" ? input.data : JSON.stringify(input.data ?? "");
      const delivery = { kind, data, author: principalOf(tx), opId: tx.opId, timestampMs: nowMs };
      if (!takesInput(cur, existing, delivery, tx)) return { ok: false, code: "proc:inbox_full" };
      const proc = {
        ...withInput(existing, tx),
        inbox: [...existing.inbox, delivery],
        lastTimeMs: nowMs
      };
      proc.stateRoot = computeProcRoot(proc);
      const events = [{ type: "proc.delivered", payload: { pid, kind, bytes: data.length } }];
      return stepIf(cur, proc, input, tx, ctx, events);
    }
    if (action === "resize") {
      if (!checkPermission(existing.permissions.deliver, existing, tx, ctx) && !checkPermission(existing.permissions.signal, existing, tx, ctx)) {
        return { ok: false, code: "proc:resize_denied" };
      }
      if (existing.status === "exited" || existing.status === "killed") {
        return { ok: false, code: "proc:terminated" };
      }
      const refused = checkExpectedProcess(existing, input.expectedProcess);
      if (refused) return refused;
      const nextTty = parseTty({ ...existing.tty ?? {}, cols: input.cols, rows: input.rows });
      if (!nextTty) return { ok: false, code: "proc:invalid_tty" };
      const sendSig = input.signal !== false;
      const proc = {
        ...existing,
        tty: nextTty,
        inbox: sendSig ? withSignal(existing.inbox, "SIGWINCH", tx, nowMs) : existing.inbox,
        lastTimeMs: nowMs
      };
      proc.stateRoot = computeProcRoot(proc);
      const events = [{ type: "proc.resized", payload: { pid, cols: nextTty.cols, rows: nextTty.rows } }];
      return stepIf(cur, proc, input, tx, ctx, events);
    }
    if (action === "signal") {
      const sig = typeof input.signal === "string" && Object.hasOwn(SIGNAL_NUMBERS, input.signal) ? input.signal : "SIGTERM";
      const typed = TERMINAL_SIGNALS.has(sig) && input.immediate !== true;
      if (!checkPermission(existing.permissions.signal, existing, tx, ctx) && !(typed && checkPermission(existing.permissions.deliver, existing, tx, ctx))) {
        return { ok: false, code: "proc:signal_denied" };
      }
      if (existing.status === "exited" || existing.status === "killed") {
        return { ok: false, code: "proc:already_terminated" };
      }
      const refused = checkExpectedProcess(existing, input.expectedProcess);
      if (refused) return refused;
      const signo = SIGNAL_NUMBERS[sig];
      if (sig === "SIGKILL" || input.immediate === true) {
        cur.procs[pid] = killProc(existing, sig, signo, nowMs);
        return { ok: true, state: cur, events: [{ type: "proc.killed", payload: { pid, signal: sig, exitCode: 128 + signo } }] };
      }
      const signalled = queueSignal(existing, sig, tx, nowMs);
      return stepIf(cur, typed ? withInput(signalled, tx) : signalled, input, tx, ctx, [{ type: "proc.signaled", payload: { pid, signal: sig, signo } }]);
    }
    if (action === "fork") {
      if (!checkPermission(existing.permissions.fork, existing, tx, ctx)) {
        return { ok: false, code: "proc:fork_denied" };
      }
      const historical = input.fromStep !== void 0 || input.fromCheckpointRoot !== void 0;
      if (!historical && (existing.status === "exited" || existing.status === "killed")) {
        return { ok: false, code: "proc:terminated" };
      }
      if (input.fromStep !== void 0 && (!Number.isSafeInteger(input.fromStep) || input.fromStep < 0) || input.fromCheckpointRoot !== void 0 && (typeof input.fromCheckpointRoot !== "string" || !CHECKPOINT_REF.test(input.fromCheckpointRoot))) {
        return { ok: false, code: "proc:invalid_checkpoint_selector" };
      }
      const { exchanges, watching: _watching, waitsFor: _waitsFor, ...alone } = existing;
      let source = exchanges || existing.waitsFor ? { ...alone, status: "yielded", waitReason: null, nextDeadlineMs: null } : existing, here = true;
      if (historical) {
        const records = existing.stepHistory;
        let selected = null;
        for (let i = records.length - 1; i >= 0; i--) {
          const record = records[i];
          if (record.checkpointRoot !== null && (input.fromStep === void 0 || input.fromStep === record.step) && (input.fromCheckpointRoot === void 0 || input.fromCheckpointRoot === record.checkpointRoot)) {
            selected = record;
            break;
          }
        }
        if (!selected && existing.status !== "exited" && existing.status !== "killed" && existing.checkpointRoot !== null && (input.fromStep === void 0 || input.fromStep === existing.step) && (input.fromCheckpointRoot === void 0 || input.fromCheckpointRoot === existing.checkpointRoot)) selected = existing;
        if (!selected) return { ok: false, code: "proc:unknown_checkpoint" };
        if (selected.step !== existing.step || selected.checkpointRoot !== existing.checkpointRoot) {
          const { stdoutBytes: _stdout, stdoutDeltaBytes: _delta, stdoutDeltaRef: _ref, processes: _processes, leader: _leader, exchanges: _exchanges, watching: _seen, waitsFor: _awaited, ...past } = existing;
          here = false;
          source = {
            ...past,
            step: selected.step,
            checkpointRoot: selected.checkpointRoot,
            ramRoot: selected.ramRoot,
            frame: selected.frame,
            stdout: typeof selected.stdout === "string" ? selected.stdout : "",
            ...selected.stdoutBytes === void 0 ? {} : { stdoutBytes: selected.stdoutBytes },
            status: "yielded",
            waitReason: null,
            nextDeadlineMs: null,
            openFds: [],
            stdoutDelta: "",
            resultValue: null,
            exitCode: null,
            lastSignal: null,
            tmpRoot: null
          };
        }
      }
      const childPid = typeof input.childPid === "string" && PID_RE.test(input.childPid) ? input.childPid : \`\${pid}-\${tx.opId.slice(0, 8)}\`;
      if (cur.procs[childPid] !== void 0) return { ok: false, code: "proc:pid_exists" };
      const capabilities = attenuate(existing.capabilities, input.capabilities);
      if (!capabilities || capabilities.fuelBudget <= Number(existing.fuelUsed)) {
        return { ok: false, code: "proc:invalid_capabilities" };
      }
      const child = {
        ...source,
        capabilities,
        pid: childPid,
        parentPid: pid,
        children: [],
        ...source.checkpointRoot !== null ? { forked: true } : {},
        owner: principalOf(tx),
        ownerKey: String(tx.author),
        incarnation: existing.incarnation + 1,
        consumedSteps: {},
        inbox: [],
        vmgenid: sha256("vmgenid:fork:" + childPid + ":" + tx.opId),
        createdAtMs: nowMs,
        lastTimeMs: nowMs,
        stepHistory: [],
        pendingContinuation: source.checkpointRoot !== null ? {
          stepId: tx.opId,
          incarnation: existing.incarnation + 1,
          checkpointRoot: source.checkpointRoot,
          reason: source.waitReason ?? "forked",
          wakeAtMs: source.nextDeadlineMs
        } : null
      };
      rememberStep(child, tx);
      child.stateRoot = computeProcRoot(child);
      const running = source.checkpointRoot !== null && existing.status !== "exited" && existing.status !== "killed";
      cur.procs[pid] = {
        ...existing,
        children: [...existing.children, childPid],
        ...running ? { forks: { ...existing.forks, [here ? "here" : "earlier"]: true } } : {}
      };
      cur.procs[childPid] = child;
      cur.order.push(childPid);
      return {
        ok: true,
        state: cur,
        events: [{ type: "proc.forked", payload: { parentPid: pid, childPid, checkpointRoot: child.checkpointRoot, ramRoot: child.ramRoot } }]
      };
    }
    return { ok: false, code: "proc:unknown_action" };
  },
  query(state, req) {
    const cur = normalizeState(state);
    const q = req && typeof req === "object" ? req : {};
    const kind = q.query ?? q.kind ?? "list";
    if (kind === "get") {
      return typeof q.pid === "string" ? getOwn(cur.procs, q.pid) ?? null : null;
    }
    if (kind === "tree") {
      return Object.values(cur.procs).map((p) => ({
        pid: p.pid,
        parentPid: p.parentPid,
        children: p.children,
        status: p.status,
        lifecycle: p.lifecycle,
        waitReason: p.waitReason,
        ...p.processes ? { processes: p.processes } : {},
        ...p.leader ? { leader: p.leader } : {},
        ...p.waitsFor ? { waitsFor: p.waitsFor } : {},
        ...p.signal != null ? { signal: p.signal } : {},
        ...p.tmpRoot ? { tmpRoot: p.tmpRoot } : {},
        step: p.step,
        exitCode: p.exitCode,
        nextDeadlineMs: p.nextDeadlineMs,
        inboxLen: p.inbox.length,
        pendingContinuation: p.pendingContinuation,
        openFds: p.openFds,
        fuelUsed: p.fuelUsed ?? "0",
        maxFuel: Math.min(p.halt.maxFuel, p.capabilities?.fuelBudget ?? p.halt.maxFuel),
        capabilities: p.capabilities
      }));
    }
    if (kind === "describe") {
      return {
        format: "chronolog-tool/v1",
        specFormat: PROC_SPEC_FORMAT,
        kind: "wasm-proc-tree",
        profile: "wasi-proc-v3",
        drive: cur.drive,
        processCount: Object.keys(cur.procs).length,
        capabilities: ["spawn", "step", "deliver", "resize", "signal", "fork", "setPermissions", "vfs", "tty", "canvas-frame", "exchanges", "watching", "timers"],
        supportsBranchPreview: true,
        supportsContinuations: true,
        supportsCowFork: true,
        supportsInterrupts: true,
        supportsExpectedProcess: true,
        commands: {
          spawn: { description: "Start an ephemeral or resident process with deterministic halt, tty & permission policies" },
          step: { description: 'Advance a suspended process by one bounded quantum (enforces permissions.compute); \`wake: "drive"\`: because the drive has changed where it is \`watching\`' },
          deliver: { description: "Send stdin or message payload into a suspended process inbox (optional immediate step; \`inputAfter\`: only right after that input), or parts of the answers of its \`exchanges\`" },
          resize: { description: "Resize virtual TTY dimensions (cols, rows) and optionally deliver SIGWINCH + step" },
          signal: { description: "Send SIGKILL or enqueue a catchable interrupt (SIGINT/SIGTERM/SIGUSR1/SIGHUP/SIGWINCH)" },
          fork: { description: "O(1) CoW fork a live process into a child PID sharing checkpointRoot and ramRoot" },
          setPermissions: { description: "Change a running process's permissions (its owner, or who may \`bind\`)" }
        }
      };
    }
    return {
      format: cur.format,
      drive: cur.drive,
      procs: cur.procs,
      order: cur.order
    };
  },
  describe() {
    const anyObj = { type: "object", properties: {}, additionalProperties: true };
    return {
      commands: [
        { name: "spawn", description: "Start an ephemeral or resident process with halt & permission policies", input: anyObj },
        { name: "step", description: "Advance a suspended process by one bounded quantum", input: anyObj },
        { name: "deliver", description: "Deliver stdin or message event into a suspended process inbox", input: anyObj },
        { name: "resize", description: "Resize virtual TTY dimensions (cols, rows) and optionally deliver SIGWINCH", input: anyObj },
        { name: "signal", description: "Deliver SIGKILL or catchable interrupt signal", input: anyObj },
        { name: "fork", description: "O(1) CoW fork a live process into a child PID", input: anyObj },
        { name: "setPermissions", description: "Change a running process's permissions (its owner, or who may \`bind\`)", input: anyObj }
      ],
      queries: [
        { name: "list", description: "List all processes in the tree", input: anyObj },
        { name: "get", description: "Read one process by pid", input: anyObj },
        { name: "tree", description: "Read process hierarchy and lifecycle statuses", input: anyObj },
        { name: "describe", description: "Unified chronolog-tool/v1 descriptor", input: anyObj }
      ]
    };
  }
};
var proc_tree_default = componentProgram(procTreeComponent);
export {
  EXCHANGE_WINDOW_BYTES,
  PROC_SPEC_FORMAT,
  PROC_TREE_FORMAT,
  proc_tree_default as default,
  procTreeComponent
};
`;export{n as default};
