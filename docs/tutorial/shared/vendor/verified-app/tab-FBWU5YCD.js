import"./tab-VAHTDZ3G.js";var e=`// chronolog/builders release 9 17f5b5de86d5a7aaa357a5ac21a709f50a8baaa484cdd947a045b95b61b9a07a
// packages/materializer/src/std/programs/builders.mjs
import { canonicalJson as canonicalJson2, sha256 as sha2562 } from "chronolog:crypto";

// packages/authority/src/deciding.ts
var MAX_VOTE_MS = 21 * 864e5;
var closesMs = ({ voteMs }, openedMs) => voteMs === void 0 ? null : openedMs + voteMs;
function tally(voices) {
  const out = { yes: 0, no: 0, abstain: 0 }, words = /* @__PURE__ */ new Map();
  for (const name of voices.keys()) {
    const path = [];
    let at = name, word;
    for (; ; ) {
      if (words.has(at)) {
        word = words.get(at);
        break;
      }
      words.set(at, null);
      path.push(at);
      const says = voices.get(at);
      if (typeof says !== "object") {
        word = says ?? null;
        break;
      }
      at = says.for;
    }
    for (const p of path) words.set(p, word);
    if (word !== null) out[word]++;
  }
  return out;
}
function decide(rule, { people, openedMs, nowMs, voices }) {
  const { need, of, least = 0 } = rule, closes = closesMs(rule, openedMs);
  if (closes !== null && nowMs < closes) return "open";
  const { yes, no: no2, abstain } = tally(voices), took = yes + no2 + abstain;
  const met = (typeof need === "number" ? yes >= need : yes * need[1] > (of === "voices" ? yes + no2 : people) * need[0]) && (typeof least === "number" ? took >= least : took * least[1] >= people * least[0]);
  return met ? "passed" : closes === null ? "open" : "refused";
}
var fewest = ({ need, of, least = 0 }, people) => Math.max(
  typeof need === "number" ? need : of === "voices" ? 1 : Math.floor(people * need[0] / need[1]) + 1,
  typeof least === "number" ? least : Math.ceil(people * least[0] / least[1])
);
var isCount = (v) => Number.isSafeInteger(v) && v >= 1 && v <= 1e6;
var readPart = (v) => {
  if (isCount(v)) return v;
  const [n, d, ...more] = Array.isArray(v) ? v : [];
  return isCount(n) && isCount(d) && d <= 1e3 && n < d && more.length === 0 ? [n, d] : null;
};
var RULE = ["need", "of", "least", "voteMs"];
function readDecidingRule(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some((k) => !RULE.includes(k))) return null;
  const given = v, need = readPart(given["need"]), least = given["least"] === void 0 ? void 0 : readPart(given["least"]), { of, voteMs } = given;
  if (need === null || least === null || of !== void 0 && (of !== "voices" || typeof need === "number")) return null;
  if (voteMs !== void 0 && (!isCount(Number(voteMs) / 6e4) || typeof voteMs !== "number" || voteMs > MAX_VOTE_MS)) return null;
  if ((of !== void 0 || least !== void 0) && voteMs === void 0) return null;
  return { need, ...of === void 0 ? {} : { of: "voices" }, ...least === void 0 ? {} : { least }, ...voteMs === void 0 ? {} : { voteMs } };
}

// packages/derivations/src/execution-rules.ts
var MAX_REQUEST_MINUTES = 43200;
var MAX_OPEN_EACH = 64;
var MAX_UNCLAIMED = 1024;
var MAX_RUNS_EACH = 256;
var LEAST_VOICES = 2;
function standing(phase, inTime) {
  if (phase === "none") return "none";
  if (phase === "claimed") return "claimed";
  return phase === "open" && inTime ? "open" : "ended";
}
function requestRefusal(a, inTime) {
  if (Math.floor((a.spanMs - 1) / 6e4) >= MAX_REQUEST_MINUTES) return "invalid_request";
  if (!a.served) return "executor_unknown";
  if (!a.trusted) return "executor_distrusted";
  if (a.maxFuel > a.offeredFuel) return "fuel_over";
  if (!inTime) return "deadline_passed";
  if (a.was === "open" || a.was === "claimed") return "request_exists";
  return a.openOfAsker >= MAX_OPEN_EACH || a.openInAll >= MAX_UNCLAIMED ? "request_limit" : null;
}
function claimRefusal(request2, said, inTime) {
  if (said.by !== request2.executor) return "not_the_executor";
  if (request2.phase === "refused") return "request_refused";
  if (request2.phase === "claimed") return "claimed_already";
  if (said.mode !== request2.mode) return "other_mode";
  if (!inTime) return "late";
  return said.units > request2.maxFuel ? "units_over" : null;
}
function declineRefusal(request2, by, inTime) {
  if (by !== request2.executor) return "not_the_executor";
  if (request2.phase === "refused") return "request_refused";
  if (request2.phase === "claimed") return "claimed_already";
  return inTime ? null : "late";
}
function missingRefusal(phase, byAsker, asked, beforeEnd) {
  if (!byAsker) return "not_a_party";
  if (phase !== "claimed") return "not_claimed";
  if (asked !== "no") return "asked_already";
  return beforeEnd ? null : "late";
}
function showRefusal(byExecutor, asked, beforeEnd) {
  if (!byExecutor) return "not_the_executor";
  if (asked !== "open") return "not_asked";
  return beforeEnd ? null : "late";
}
function endsAfter(untilMs, dateMs, windowMs) {
  return Math.max(untilMs, dateMs + windowMs);
}
function stateOf(r, beforeDeadline, beforeEnd) {
  if (r.phase === "refused") return "refused";
  if (r.phase === "open") return beforeDeadline ? "open" : "late";
  if (r.dispute === "open") return "disputed";
  if (r.dispute === "refuted") return "refuted";
  if (r.asked === "open" && !beforeEnd) return "withheld";
  if (!r.trusted) return "doubted";
  return beforeEnd ? "claimed" : "accepted";
}
function makesRoom(beforeEnd, dispute) {
  return !beforeEnd && dispute !== "open";
}
function roomFor(held, most, oldestGoes) {
  if (held < most) return "free";
  return oldestGoes ? "instead" : "full";
}
function voteRefusal(party, eligible) {
  if (party) return "party_cannot_verify";
  return eligible ? null : "verifier_not_eligible";
}
function settles(passed, agree) {
  return passed && agree >= LEAST_VOICES;
}

// packages/materializer/src/std/programs/shared/key-id.mjs
var KEY_ID = /^[0-9a-f]{64}$/;
var idList = (list) => [...new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === "string" && KEY_ID.test(x)))].sort();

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
function withAdminWord(described2, ctx) {
  const word = adminWord(ctx?.config) ?? "bind";
  return { ...described2, commands: described2.commands.map((command) => command.needs === "bind" ? { ...command, needs: word } : command) };
}

// packages/materializer/src/std/programs/shared/execution.mjs
import { canonicalJson, sha256 } from "chronolog:crypto";
var REQUEST_FORMAT = "chronolog-run-request/v1";
var REF = /^cas:sha256-[0-9a-f]{64}$/;
var SAID = /^[0-9a-f]{80}$/;
var UNDELIVERED = "f".repeat(80);
var KEM_KEY = /^[A-Za-z0-9+/]{1578}[AEIMQUYcgkosw048]=$/;
var REFUSALS = ["unreadable", "other_run", "incomplete", "too_much", "terms", "busy"];
var MAX_EXECUTORS = 256;
var MINUTE = 6e4;
var DAY = 24 * 3600 * 1e3;
var WINDOW_MS = { least: MINUTE, usual: DAY, most: 30 * DAY };
var no = (code) => ({ ok: false, code });
var own = (of, key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(of, key);
var isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
var isRef = (v) => typeof v === "string" && REF.test(v);
var isCount2 = (v) => Number.isSafeInteger(v) && v >= 1;
var exactly = (v, names) => isObject(v) && Object.keys(v).length === names.length && names.every((name) => own(v, name));
var isSaid = (v) => typeof v === "string" && SAID.test(v);
var unitsIn = (said) => parseInt(said.slice(64, 72), 16) * 2 ** 32 + parseInt(said.slice(72), 16);
function readRequest(v) {
  if (!exactly(v, ["format", "run", "work", "sealed", "maxFuel", "runs"]) || !exactly(v.runs, ["mode", "executor"])) return null;
  const { format, run, work, sealed, maxFuel, runs: { mode, executor } } = v;
  if (format !== REQUEST_FORMAT || typeof run !== "string" || !KEY_ID.test(run) || !isRef(work) || typeof sealed !== "boolean" || !isCount2(maxFuel)) return null;
  return mode === "trusted" && typeof executor === "string" && KEY_ID.test(executor) ? { format, run, work, sealed, maxFuel, runs: { mode, executor } } : null;
}
var requestIdOf = ({ format, ...rest }) => sha256(\`\${format}\\0\${canonicalJson(rest)}\`);
var trusted = (cur, id) => !own(cur.distrusted, id);
var isOpen = (row, ctx) => row.phase === "open" && ctx.before(row.deadlineMs);
var termsOf = ({ phase, request: { maxFuel, runs: { mode, executor } } }) => ({ phase, executor, mode, maxFuel });
var DISPUTES = { open: "open", "claim-upheld": "upheld", "claim-refuted": "refuted", "both-refuted": "refuted", faulted: "none" };
var disputeOf = (cur, claim2) => own(cur.challenges, claim2) ? DISPUTES[cur.challenges[claim2].status] : "none";
function without(cur, claimId) {
  const claims = { ...cur.claims }, requests = { ...cur.requests };
  delete requests[claims[claimId].drvRef];
  delete claims[claimId];
  return { ...cur, claims, requests };
}
function serve(cur, input, tx) {
  if (!trusted(cur, tx.author)) return no("signer_distrusted");
  const { key, maxFuel } = input, executors = { ...cur.executors };
  if (key === null) delete executors[tx.author];
  else {
    if (typeof key !== "string" || !KEM_KEY.test(key) || !isCount2(maxFuel)) return no("invalid_executor");
    if (!own(executors, tx.author)) {
      const gone = Object.keys(executors).sort().find((id) => !trusted(cur, id));
      const room = roomFor(Object.keys(executors).length, MAX_EXECUTORS, gone !== void 0);
      if (room === "full") return no("executor_limit");
      if (room === "instead" && gone !== void 0) delete executors[gone];
    }
    executors[tx.author] = { key, maxFuel, atMs: tx.authorTimestampMs, opId: tx.opId };
  }
  return { ok: true, state: { ...cur, executors }, events: [{ topic: "$builders.served", payload: { executor: tx.author, maxFuel: key === null ? null : maxFuel } }] };
}
function request(cur, input, tx, ctx) {
  if (!trusted(cur, tx.author)) return no("signer_distrusted");
  const asked = readRequest(input.request), { deadlineMs } = input;
  if (asked === null || !isCount2(deadlineMs)) return no("invalid_request");
  const id = requestIdOf(asked), { executor } = asked.runs, offer = own(cur.executors, executor) ? cur.executors[executor] : null;
  const others = Object.entries(cur.requests).filter(([other, row]) => other !== id && row.phase !== "claimed");
  const mine = others.filter(([, row]) => row.phase === "open" && row.asker === tx.author);
  const openOfAsker = mine.length < MAX_OPEN_EACH ? mine.length : mine.filter(([, row]) => isOpen(row, ctx)).length;
  const ended = others.length < MAX_UNCLAIMED ? [] : others.filter(([, row]) => !isOpen(row, ctx)).sort(([a, x], [b, y]) => x.askedAtMs - y.askedAtMs || (a < b ? -1 : 1));
  const room = roomFor(others.length, MAX_UNCLAIMED, ended.length > 0);
  const before = own(cur.requests, id) ? cur.requests[id] : null;
  const refused = requestRefusal({
    served: offer !== null,
    trusted: trusted(cur, executor),
    offeredFuel: offer?.maxFuel ?? 0,
    maxFuel: asked.maxFuel,
    spanMs: deadlineMs - tx.authorTimestampMs,
    was: before === null ? "none" : standing(before.phase, before.phase === "open" && isOpen(before, ctx)),
    openOfAsker,
    openInAll: room === "full" ? MAX_UNCLAIMED : 0
  }, ctx.before(deadlineMs));
  if (refused !== null) return no(refused);
  const requests = { ...cur.requests, [id]: { request: asked, asker: tx.author, deadlineMs, askedAtMs: tx.authorTimestampMs, opId: tx.opId, openings: {}, phase: "open" } };
  if (room === "instead") delete requests[ended[0][0]];
  return { ok: true, state: { ...cur, requests }, events: [{ topic: "$builders.requested", payload: { request: id, asker: tx.author, executor, deadlineMs } }] };
}
function claimRun(cur, input, tx, ctx, claimIdOf2) {
  const { kind, drvRef, outputRef, runtime, mode, output } = input;
  if (typeof drvRef !== "string" || !KEY_ID.test(drvRef) || !isSaid(outputRef) || outputRef === UNDELIVERED || typeof mode !== "string" || !isRef(output)) return no("invalid_claim");
  if (!own(cur.requests, drvRef)) return no("request_not_found");
  const row = cur.requests[drvRef], said = { signer: tx.author, kind, drvRef, outputRef, runtime }, id = claimIdOf2(said);
  if (row.claim === id && own(cur.claims, id) && cur.claims[id].output === output) return { ok: true, state: cur };
  const refused = claimRefusal(termsOf(row), { by: tx.author, mode, units: unitsIn(outputRef) }, ctx.before(row.deadlineMs));
  if (refused !== null) return no(refused);
  const mine = Object.entries(cur.claims).filter(([, c]) => c.kind === "execution" && c.signer === tx.author).sort(([a, x], [b, y]) => x.atMs - y.atMs || (a < b ? -1 : 1));
  const goes = mine.length < MAX_RUNS_EACH ? void 0 : mine.find(([old, c]) => makesRoom(ctx.before(c.untilMs), disputeOf(cur, old)));
  const room = roomFor(mine.length, MAX_RUNS_EACH, goes !== void 0);
  if (room === "full") return no("claim_limit");
  const next = room === "instead" && goes !== void 0 ? without(cur, goes[0]) : cur;
  const atMs = Object.values(cur.claims).reduce((at, c) => Math.max(at, c.atMs), tx.authorTimestampMs), untilMs = ctx.deadline(endsAfter(0, atMs, cur.executionWindowMs));
  return {
    ok: true,
    state: {
      ...next,
      claims: { ...next.claims, [id]: { ...said, atMs, opId: tx.opId, mode, output, untilMs, asked: "no" } },
      requests: { ...next.requests, [drvRef]: { ...row, phase: "claimed", claim: id } }
    },
    events: [{ topic: "$builders.claimed", payload: { claim: id, ...said, mode, output } }]
  };
}
function refuse(cur, input, tx, ctx) {
  const { request: id, code } = input;
  if (!own(cur.requests, id)) return no("request_not_found");
  const row = cur.requests[id], refused = declineRefusal(termsOf(row), tx.author, ctx.before(row.deadlineMs));
  if (refused !== null) return no(refused);
  if (!REFUSALS.includes(code)) return no("invalid_refusal");
  return { ok: true, state: { ...cur, requests: { ...cur.requests, [id]: { ...row, phase: "refused", code } } }, events: [{ topic: "$builders.refused", payload: { request: id, code } }] };
}
function open(cur, input, tx) {
  const { request: id, opening } = input;
  if (!own(cur.requests, id)) return no("request_not_found");
  const row = cur.requests[id], party = tx.author === row.asker ? "asker" : tx.author === row.request.runs.executor ? "executor" : null;
  if (party === null) return no("not_a_party");
  if (!row.request.sealed || !isRef(opening)) return no("invalid_opening");
  return { ok: true, state: { ...cur, requests: { ...cur.requests, [id]: { ...row, openings: { ...row.openings, [party]: opening } } } }, events: [{ topic: "$builders.opened", payload: { request: id, by: party, opening } }] };
}
function asks(cur, row, more, tx, ctx) {
  const c = cur.claims[row.claim], untilMs = ctx.deadline(endsAfter(c.untilMs, tx.authorTimestampMs, cur.executionWindowMs));
  return { state: { ...cur, claims: { ...cur.claims, [row.claim]: { ...c, ...more, untilMs } } }, untilMs };
}
function missing(cur, input, tx, ctx) {
  const { request: id } = input;
  if (!own(cur.requests, id)) return no("request_not_found");
  const row = cur.requests[id], c = row.phase === "claimed" ? cur.claims[row.claim] : null;
  const refused = missingRefusal(row.phase, tx.author === row.asker, c === null ? "no" : c.asked, c !== null && ctx.before(c.untilMs));
  if (refused !== null) return no(refused);
  const { state, untilMs } = asks(cur, row, { asked: "open" }, tx, ctx);
  return { ok: true, state, events: [{ topic: "$builders.missing", payload: { request: id, claim: row.claim, untilMs } }] };
}
function show(cur, input, tx, ctx) {
  const { request: id, output } = input;
  if (!own(cur.requests, id)) return no("request_not_found");
  const row = cur.requests[id], c = row.phase === "claimed" ? cur.claims[row.claim] : null;
  const refused = showRefusal(tx.author === row.request.runs.executor, c === null ? "no" : c.asked, c !== null && ctx.before(c.untilMs));
  if (refused !== null) return no(refused);
  if (!isRef(output)) return no("invalid_output");
  const { state, untilMs } = asks(cur, row, { asked: "answered", output }, tx, ctx);
  return { ok: true, state, events: [{ topic: "$builders.shown", payload: { request: id, claim: row.claim, output, untilMs } }] };
}
function forgetDispute(cur, id) {
  return own(cur.claims, id) && cur.claims[id].kind === "execution" && disputeOf(cur, id) === "refuted" ? without(cur, id) : cur;
}
var TIMED = ["late", "withheld", "accepted"];
function stateAt(cur, row, atMs) {
  const before = (t) => atMs === void 0 || atMs < t, c = row.phase === "claimed" ? cur.claims[row.claim] : null;
  return stateOf({
    phase: row.phase,
    asked: c === null ? "no" : c.asked,
    dispute: c === null ? "none" : disputeOf(cur, row.claim),
    trusted: trusted(cur, row.request.runs.executor)
  }, before(row.deadlineMs), c === null || before(c.untilMs));
}
function requestAt(cur, { id, atMs }) {
  if (!own(cur.requests, id)) return null;
  const row = cur.requests[id];
  return { id, ...row, state: stateAt(cur, row, atMs), ...row.phase === "claimed" ? { said: cur.claims[row.claim] } : {} };
}
function requestsAt(cur, { state, atMs }) {
  if (atMs === void 0 && TIMED.includes(state)) return null;
  return Object.keys(cur.requests).sort().map((id) => {
    const row = cur.requests[id];
    return { id, state: stateAt(cur, row, atMs), asker: row.asker, executor: row.request.runs.executor, deadlineMs: row.deadlineMs, ...row.claim === void 0 ? {} : { claim: row.claim } };
  }).filter((row) => state === void 0 || row.state === state);
}
function described(object) {
  const id = { type: "string", pattern: "^[0-9a-f]{64}$" }, ref = { type: "string", pattern: REF.source }, count = { type: "integer", minimum: 1 };
  return [
    {
      name: "serve",
      description: "Run things for others, as they ask: your ML-KEM-768 key for their inputs, and the most fuel for a run. A key of null ends it.",
      input: object({ key: { anyOf: [{ type: "string", pattern: KEM_KEY.source }, { type: "null" }] }, maxFuel: count }, ["key"])
    },
    {
      name: "request",
      description: "Ask a named executor for a run, up to a deadline.",
      input: object({
        request: object({
          format: { type: "string", enum: [REQUEST_FORMAT] },
          run: id,
          work: ref,
          sealed: { type: "boolean" },
          maxFuel: count,
          runs: object({ mode: { type: "string", enum: ["trusted"] }, executor: id }, ["mode", "executor"])
        }, ["format", "run", "work", "sealed", "maxFuel", "runs"]),
        deadlineMs: count
      }, ["request", "deadlineMs"])
    },
    { name: "refuse", description: "As the executor, say why you won't do a run.", input: object({ request: id, code: { type: "string", enum: REFUSALS } }, ["request", "code"]) },
    { name: "open", description: "Show a sealed request to checkers. They then read its input and its output.", input: object({ request: id, opening: ref }, ["request", "opening"]) },
    { name: "missing", description: "As the asker, say that the claimed output can't be had or opened. The executor has to show it in time.", input: object({ request: id }, ["request"]) },
    { name: "show", description: "As the executor, show an output that the asker couldn't get.", input: object({ request: id, output: ref }, ["request", "output"]) }
  ];
}

// packages/materializer/src/std/programs/builders.mjs
var CAS_REF = /^cas:sha256-[0-9a-f]{64}$/;
var DERIVATION_KINDS = ["build", "publication"];
var CLAIM_KINDS = [...DERIVATION_KINDS, "execution"];
var SANCTIONS = ["distrust", "revoke-role"];
var MAX_RESOLVED = 256;
var MAX_VOTES = 64;
var MAX_CLAIMS_EACH = 256;
var CLAIM_STANDS_MS = 30 * 24 * 3600 * 1e3;
var MAX_DISTRUSTED = 4096;
var MAX_ROUNDS = 8;
var MAX_FAULTS = 256;
var MAX_SANCTION_LOG = 512;
var barred = (ctx, tx) => tx.guest !== void 0 && ctx.config?.guests !== true ? { ok: false, code: "guests" } : null;
var own2 = (of, key) => typeof key === "string" && Object.prototype.hasOwnProperty.call(of, key);
var isRuntime = (v) => typeof v === "string" && v.length > 0 && v.length <= 256;
var isOutput = (kind, v) => kind === "execution" ? isSaid(v) : typeof v === "string" && CAS_REF.test(v);
var isWindow = (v) => Number.isSafeInteger(v) && v >= WINDOW_MS.least && v <= WINDOW_MS.most;
var claimIdOf = ({ signer, kind, drvRef, outputRef, runtime }) => sha2562("chronolog/claim/v2:" + canonicalJson2([signer, kind, drvRef, outputRef, runtime]));
function claim(cur, input, tx, ctx) {
  if (isDistrusted(cur, tx.author)) return { ok: false, code: "signer_distrusted" };
  const { kind, drvRef, outputRef, runtime } = input;
  if (!isRuntime(runtime)) return { ok: false, code: "invalid_claim" };
  if (kind === "execution") return claimRun(cur, input, tx, ctx, claimIdOf);
  if (!DERIVATION_KINDS.includes(kind) || typeof drvRef !== "string" || !CAS_REF.test(drvRef) || !isOutput(kind, outputRef)) return { ok: false, code: "invalid_claim" };
  const said = { signer: tx.author, kind, drvRef, outputRef, runtime };
  const id = claimIdOf(said);
  if (own2(cur.claims, id)) return { ok: true, state: cur };
  const atMs = Object.values(cur.claims).reduce((at, c) => Math.max(at, c.atMs), tx.authorTimestampMs);
  const claims = { ...cur.claims, [id]: { ...said, atMs, opId: tx.opId } };
  const mine = Object.keys(claims).filter((k) => claims[k].signer === tx.author && claims[k].kind !== "execution");
  if (mine.length > MAX_CLAIMS_EACH) {
    const oldest = mine.sort((a, b) => claims[a].atMs - claims[b].atMs || (a < b ? -1 : 1))[0];
    if (atMs - claims[oldest].atMs < CLAIM_STANDS_MS) return { ok: false, code: "claim_limit" };
    delete claims[oldest];
  }
  return { ok: true, state: { ...cur, claims }, events: [{ topic: "$builders.claimed", payload: { claim: id, ...said } }] };
}
function readVerdict(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const { kinds, ...usual } = v, listed = kinds === void 0 ? {} : kinds;
  if (listed === null || typeof listed !== "object" || Array.isArray(listed)) return null;
  const rules = [usual, ...Object.values(listed)].map(readDecidingRule);
  if (!Object.keys(listed).every((kind) => CLAIM_KINDS.includes(kind))) return null;
  if (!rules.every((rule) => rule !== null && rule.voteMs === void 0 && (typeof rule.need !== "number" || rule.need >= LEAST_VOICES && rule.need <= MAX_VOTES))) return null;
  const names = Object.keys(listed);
  return { ...rules[0], ...names.length === 0 ? {} : { kinds: Object.fromEntries(names.map((kind, i) => [kind, rules[i + 1]])) } };
}
var listedIn = (cfg) => [.../* @__PURE__ */ new Set([...cfg.builders, ...cfg.auditors, ...cfg.verifiers])];
var enoughIn = (verdict, listed) => [verdict, ...Object.values(verdict.kinds ?? {})].every((rule) => {
  const few = fewest(rule, Math.max(listed, LEAST_VOICES));
  return few >= LEAST_VOICES && few <= MAX_VOTES;
});
function normalize(state) {
  const s = state && typeof state === "object" && !Array.isArray(state) ? state : {};
  const rv = s.requireVerifiable && typeof s.requireVerifiable === "object" ? s.requireVerifiable : {};
  const sanctions = s.sanctions && typeof s.sanctions === "object" ? s.sanctions : {};
  return {
    builders: idList(s.builders),
    auditors: idList(s.auditors),
    verifiers: idList(s.verifiers),
    threshold: typeof s.threshold === "number" && s.threshold >= 1 ? Math.floor(s.threshold) : 1,
    requireAudit: Boolean(s.requireAudit),
    requireVerifiable: { publications: rv.publications === true },
    verdict: readVerdict(s.verdict) ?? { need: LEAST_VOICES },
    sanctions: {
      onRefuted: SANCTIONS.includes(sanctions.onRefuted) ? sanctions.onRefuted : "distrust",
      onFalseChallenge: SANCTIONS.includes(sanctions.onFalseChallenge) ? sanctions.onFalseChallenge : "distrust"
    },
    maxOpenChallenges: Number.isSafeInteger(s.maxOpenChallenges) && s.maxOpenChallenges >= 1 ? s.maxOpenChallenges : 8,
    executionWindowMs: isWindow(s.executionWindowMs) ? s.executionWindowMs : WINDOW_MS.usual,
    executors: s.executors && typeof s.executors === "object" && !Array.isArray(s.executors) ? s.executors : {},
    requests: s.requests && typeof s.requests === "object" && !Array.isArray(s.requests) ? s.requests : {},
    claims: s.claims && typeof s.claims === "object" && !Array.isArray(s.claims) ? s.claims : {},
    challenges: s.challenges && typeof s.challenges === "object" && !Array.isArray(s.challenges) ? s.challenges : {},
    distrusted: s.distrusted && typeof s.distrusted === "object" && !Array.isArray(s.distrusted) ? s.distrusted : {},
    faults: s.faults && typeof s.faults === "object" && !Array.isArray(s.faults) ? s.faults : {},
    sanctionLog: Array.isArray(s.sanctionLog) ? s.sanctionLog : []
  };
}
function isDistrusted(cfg, pk) {
  return Object.prototype.hasOwnProperty.call(cfg.distrusted, pk);
}
function eligibleVerifier(cfg, ctx, pk) {
  if (isDistrusted(cfg, pk)) return false;
  return cfg.builders.includes(pk) || cfg.auditors.includes(pk) || cfg.verifiers.includes(pk) || ctx.can(adminWord(ctx.config), { who: pk });
}
function configure(cur, input) {
  const next = { ...cur };
  if (Array.isArray(input.builders)) next.builders = idList(input.builders);
  if (Array.isArray(input.auditors)) next.auditors = idList(input.auditors);
  if (Array.isArray(input.verifiers)) next.verifiers = idList(input.verifiers);
  if (typeof input.threshold === "number" && Number.isInteger(input.threshold) && input.threshold >= 1) next.threshold = input.threshold;
  if (typeof input.requireAudit === "boolean") next.requireAudit = input.requireAudit;
  if (input.requireVerifiable !== void 0) {
    const rv = input.requireVerifiable;
    if (!rv || typeof rv !== "object" || Array.isArray(rv)) return null;
    next.requireVerifiable = { publications: typeof rv.publications === "boolean" ? rv.publications : cur.requireVerifiable.publications };
  }
  if (input.verdict !== void 0) {
    const verdict = readVerdict(input.verdict);
    if (verdict === null || !enoughIn(verdict, listedIn(next).length)) return null;
    next.verdict = verdict;
  }
  if (input.executionWindowMs !== void 0) {
    if (!isWindow(input.executionWindowMs)) return null;
    next.executionWindowMs = input.executionWindowMs;
  }
  if (input.sanctions !== void 0) {
    const s = input.sanctions;
    if (!s || typeof s !== "object" || Array.isArray(s)) return null;
    if (s.onRefuted !== void 0 && !SANCTIONS.includes(s.onRefuted)) return null;
    if (s.onFalseChallenge !== void 0 && !SANCTIONS.includes(s.onFalseChallenge)) return null;
    next.sanctions = { onRefuted: s.onRefuted || cur.sanctions.onRefuted, onFalseChallenge: s.onFalseChallenge || cur.sanctions.onFalseChallenge };
  }
  if (input.maxOpenChallenges !== void 0) {
    if (!Number.isSafeInteger(input.maxOpenChallenges) || input.maxOpenChallenges < 1 || input.maxOpenChallenges > 256) return null;
    next.maxOpenChallenges = input.maxOpenChallenges;
  }
  return next;
}
function logSanction(next, entry) {
  next.sanctionLog = next.sanctionLog.concat([entry]).slice(-MAX_SANCTION_LOG);
}
function sanction(next, events, pk, reason, challenge2, tx) {
  const prev = isDistrusted(next, pk) ? next.distrusted[pk] : null;
  if (prev !== null && prev.by.includes(challenge2.id)) return;
  if (prev === null && Object.keys(next.distrusted).length >= MAX_DISTRUSTED) return;
  const mode = reason === "false-challenge" ? next.sanctions.onFalseChallenge : next.sanctions.onRefuted;
  const revokedRoles = prev !== null ? prev.revokedRoles.slice() : [];
  if (mode === "revoke-role") {
    for (const role of ["builders", "auditors", "verifiers"]) {
      if (next[role].includes(pk)) {
        next[role] = next[role].filter((k) => k !== pk);
        if (!revokedRoles.includes(role)) revokedRoles.push(role);
      }
    }
  }
  next.distrusted = { ...next.distrusted, [pk]: {
    reason,
    challenge: challenge2.id,
    kind: challenge2.kind,
    atMs: tx.authorTimestampMs,
    opId: tx.opId,
    by: (prev !== null ? prev.by : []).concat([challenge2.id]).sort(),
    revokedRoles: revokedRoles.sort()
  } };
  logSanction(next, { action: "sanction", signer: pk, reason, challenge: challenge2.id, atMs: tx.authorTimestampMs, opId: tx.opId });
  events.push({ topic: "$builders.sanctioned", payload: { signer: pk, reason, challenge: challenge2.id, kind: challenge2.kind, revokedRole: revokedRoles.length > 0 } });
}
function lift(next, events, pk, id, why, tx) {
  if (!isDistrusted(next, pk)) return;
  const prev = next.distrusted[pk];
  if (!prev.by.includes(id)) return;
  const by = prev.by.filter((k) => k !== id);
  const distrusted = { ...next.distrusted };
  if (by.length > 0) distrusted[pk] = { ...prev, by };
  else {
    delete distrusted[pk];
    for (const role of prev.revokedRoles) next[role] = idList(next[role].concat([pk]));
  }
  next.distrusted = distrusted;
  logSanction(next, { action: "lift", signer: pk, why, challenge: id, atMs: tx.authorTimestampMs, opId: tx.opId });
  events.push({ topic: "$builders.lifted", payload: { signer: pk, challenge: id, why, cleared: by.length === 0 } });
}
function liftVerdict(next, events, c, why, tx) {
  for (const s of Array.isArray(c.sanctioned) ? c.sanctioned : []) lift(next, events, s.signer, c.id, why, tx);
}
function tryResolve(next, events, id, tx) {
  const c = next.challenges[id];
  const rule = next.verdict.kinds?.[c.kind] ?? next.verdict;
  const people = listedIn(next).filter((id2) => id2 !== c.signer && id2 !== c.challenger && !isDistrusted(next, id2)).length;
  const resolved = [...new Set(Object.values(c.votes))].sort().find((out) => {
    const voices = /* @__PURE__ */ new Map();
    for (const [voter, says] of Object.entries(c.votes)) if (says === out) voices.set(voter, "yes");
    return settles(decide(rule, { people, openedMs: c.openedAtMs, nowMs: tx.authorTimestampMs, voices }) === "passed", voices.size);
  });
  if (resolved === void 0) return;
  const previous = Array.isArray(c.rounds) && c.rounds.length > 0 ? c.rounds[c.rounds.length - 1] : null;
  if (previous !== null) liftVerdict(next, events, { id, sanctioned: previous.sanctioned }, "reopened", tx);
  const sanctioned = [];
  if (c.claimedOutput !== resolved) sanctioned.push({ signer: c.signer, reason: "refuted-claim" });
  if (c.recomputedOutput !== resolved) sanctioned.push({ signer: c.challenger, reason: "false-challenge" });
  const ballots = {};
  for (const r of Array.isArray(c.rounds) ? c.rounds : []) Object.assign(ballots, r.votes);
  Object.assign(ballots, c.votes);
  for (const [voter, out] of Object.entries(ballots).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (out !== resolved && voter !== c.signer && voter !== c.challenger) sanctioned.push({ signer: voter, reason: "refuted-claim" });
  }
  const done = {
    ...c,
    status: resolved === c.claimedOutput ? "claim-upheld" : resolved === c.recomputedOutput ? "claim-refuted" : "both-refuted",
    resolvedOutput: resolved,
    resolvedAtMs: tx.authorTimestampMs,
    basis: "claimed",
    sanctioned
  };
  next.challenges = { ...next.challenges, [id]: done };
  for (const s of sanctioned) sanction(next, events, s.signer, s.reason, done, tx);
  events.push({ topic: "$builders.resolved", payload: { challenge: id, status: done.status, output: resolved, basis: done.basis } });
  const evictableIds = Object.keys(next.challenges).filter((k) => next.challenges[k].status !== "open").sort((a, b) => next.challenges[a].resolvedAtMs - next.challenges[b].resolvedAtMs || (a < b ? -1 : 1));
  if (evictableIds.length > MAX_RESOLVED) {
    const keep = { ...next.challenges };
    for (const k of evictableIds.slice(0, evictableIds.length - MAX_RESOLVED)) {
      const { claims, requests } = forgetDispute(next, k);
      Object.assign(next, { claims, requests });
      delete keep[k];
    }
    next.challenges = keep;
  }
}
function challenge(cur, input, tx) {
  if (isDistrusted(cur, tx.author)) return { ok: false, code: "challenger_distrusted" };
  const id = input.claim;
  if (!own2(cur.claims, id)) return { ok: false, code: "claim_not_found" };
  const said = cur.claims[id];
  if (!isOutput(said.kind, input.recomputedOutput) || input.recomputedOutput === said.outputRef) {
    return { ok: false, code: "invalid_recomputed_output" };
  }
  if (said.signer === tx.author) return { ok: false, code: "self_challenge" };
  if (own2(cur.challenges, id)) return { ok: false, code: "challenge_exists" };
  const open2 = Object.values(cur.challenges).filter((c) => c.status === "open" && c.challenger === tx.author).length;
  if (open2 >= cur.maxOpenChallenges) return { ok: false, code: "challenge_limit" };
  const entry = {
    id,
    kind: said.kind,
    drvRef: said.drvRef,
    signer: said.signer,
    challenger: tx.author,
    claimedOutput: said.outputRef,
    recomputedOutput: input.recomputedOutput,
    status: "open",
    openedAtMs: tx.authorTimestampMs,
    opId: tx.opId,
    votes: {},
    runtimes: [],
    evidence: [],
    rounds: []
  };
  const next = { ...cur, challenges: { ...cur.challenges, [id]: entry } };
  return {
    ok: true,
    state: next,
    events: [{ topic: "$builders.challenged", payload: { challenge: id, kind: entry.kind, signer: entry.signer, challenger: tx.author, drvRef: entry.drvRef } }]
  };
}
function cannotVote(cur, c, input, tx, ctx) {
  if (!isOutput(c.kind, input.outputRef) || !isRuntime(input.runtime)) return { ok: false, code: "invalid_vote" };
  const party = tx.author === c.signer || tx.author === c.challenger, code = voteRefusal(party, !party && eligibleVerifier(cur, ctx, tx.author));
  return code === null ? null : { ok: false, code };
}
function vote(cur, input, tx, ctx) {
  const id = input.challenge;
  if (!own2(cur.challenges, id)) return { ok: false, code: "challenge_not_found" };
  const c = cur.challenges[id];
  if (c.status !== "open") return { ok: false, code: "challenge_resolved" };
  const no2 = cannotVote(cur, c, input, tx, ctx);
  if (no2 !== null) return no2;
  if (own2(c.votes, tx.author)) return { ok: false, code: "voted_already" };
  if (Object.keys(c.votes).length >= MAX_VOTES) return { ok: false, code: "vote_limit" };
  const votes = { ...c.votes, [tx.author]: input.outputRef };
  const runtimes = [.../* @__PURE__ */ new Set([...Array.isArray(c.runtimes) ? c.runtimes : [], input.runtime])].sort();
  const next = { ...cur, challenges: { ...cur.challenges, [id]: { ...c, votes, runtimes } } };
  const events = [{ topic: "$builders.voted", payload: { challenge: id, votes: Object.keys(votes).length } }];
  tryResolve(next, events, id, tx);
  return { ok: true, state: next, events };
}
function reopen(cur, input, tx, ctx) {
  const id = input.challenge;
  if (!own2(cur.challenges, id)) return { ok: false, code: "challenge_not_found" };
  const c = cur.challenges[id];
  if (c.status === "open") return { ok: false, code: "challenge_open" };
  const rounds = Array.isArray(c.rounds) ? c.rounds : [];
  if (rounds.length >= MAX_ROUNDS) return { ok: false, code: "reopen_limit" };
  if (input.evidence !== void 0 && (typeof input.evidence !== "string" || !CAS_REF.test(input.evidence))) return { ok: false, code: "invalid_evidence" };
  const seenSigners = new Set(Object.keys(c.votes));
  const seenRuntimes = new Set(Array.isArray(c.runtimes) ? c.runtimes : []);
  for (const r of rounds) {
    for (const k of Object.keys(r.votes)) seenSigners.add(k);
    for (const rt of r.runtimes) seenRuntimes.add(rt);
  }
  const seenEvidence = new Set(Array.isArray(c.evidence) ? c.evidence : []);
  const votes = {};
  const runtimes = [];
  let fresh = input.evidence !== void 0 && !seenEvidence.has(input.evidence);
  if (input.outputRef !== void 0) {
    const no2 = cannotVote(cur, c, input, tx, ctx);
    if (no2 !== null) return no2;
    votes[tx.author] = input.outputRef;
    runtimes.push(input.runtime);
    if (!seenSigners.has(tx.author) || !seenRuntimes.has(input.runtime)) fresh = true;
  }
  if (!fresh) return { ok: false, code: "reopen_not_new" };
  const round = { votes: c.votes, runtimes: Array.isArray(c.runtimes) ? c.runtimes : [], status: c.status, resolvedOutput: c.resolvedOutput === void 0 ? null : c.resolvedOutput, sanctioned: Array.isArray(c.sanctioned) ? c.sanctioned : [], closedAtMs: tx.authorTimestampMs };
  const reopened = {
    ...c,
    status: "open",
    votes,
    runtimes,
    rounds: rounds.concat([round]),
    evidence: input.evidence === void 0 ? Array.isArray(c.evidence) ? c.evidence : [] : (Array.isArray(c.evidence) ? c.evidence : []).concat([input.evidence]),
    sanctioned: [],
    reopenedAtMs: tx.authorTimestampMs
  };
  delete reopened.resolvedOutput;
  delete reopened.basis;
  delete reopened.fault;
  const next = { ...cur, challenges: { ...cur.challenges, [id]: reopened } };
  const events = [{ topic: "$builders.reopened", payload: { challenge: id, round: rounds.length + 1, by: tx.author } }];
  tryResolve(next, events, id, tx);
  return { ok: true, state: next, events };
}
function fault(cur, input, tx) {
  if (typeof input.fn !== "string" || !CAS_REF.test(input.fn)) return { ok: false, code: "invalid_fault_fn" };
  const ids = Array.isArray(input.challenges) ? input.challenges : [];
  if (ids.length > 256) return { ok: false, code: "invalid_fault_challenges" };
  if (input.notes !== void 0 && (typeof input.notes !== "string" || input.notes.length > 1024)) return { ok: false, code: "invalid_fault_notes" };
  if (Object.keys(cur.faults).length >= MAX_FAULTS && !Object.prototype.hasOwnProperty.call(cur.faults, input.fn)) return { ok: false, code: "fault_limit" };
  const next = { ...cur, challenges: { ...cur.challenges } };
  const events = [];
  for (const id of ids) {
    if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(next.challenges, id)) return { ok: false, code: "challenge_not_found" };
    const c = next.challenges[id];
    if (c.status === "open") return { ok: false, code: "challenge_open" };
    if (c.status === "faulted") continue;
    liftVerdict(next, events, c, "fault", tx);
    const prevRounds = Array.isArray(c.rounds) ? c.rounds : [];
    const archivedRound = {
      votes: c.votes,
      runtimes: Array.isArray(c.runtimes) ? c.runtimes : [],
      status: c.status,
      resolvedOutput: c.resolvedOutput === void 0 ? null : c.resolvedOutput,
      sanctioned: Array.isArray(c.sanctioned) ? c.sanctioned : [],
      closedAtMs: tx.authorTimestampMs
    };
    next.challenges[id] = {
      ...c,
      status: "faulted",
      fault: input.fn,
      faultedAtMs: tx.authorTimestampMs,
      sanctioned: [],
      rounds: prevRounds.concat([archivedRound])
    };
  }
  const prior = Object.prototype.hasOwnProperty.call(cur.faults, input.fn) ? cur.faults[input.fn].challenges : [];
  next.faults = { ...cur.faults, [input.fn]: {
    atMs: tx.authorTimestampMs,
    opId: tx.opId,
    by: tx.author,
    challenges: Array.from(new Set(prior.concat(ids))).sort(),
    ...input.notes === void 0 ? {} : { notes: input.notes }
  } };
  events.push({ topic: "$builders.faulted", payload: { fn: input.fn, challenges: ids.length } });
  return { ok: true, state: next, events };
}
var attestedBuilders = {
  reduce(state, tx, ctx) {
    const cur = normalize(state);
    const input = tx.payload;
    if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, code: "invalid_builders_input" };
    if (adminWord(ctx.config) === null) return { ok: false, code: "invalid_builders_policy" };
    const action = input.action ?? tx.intent;
    if (action === "claim") return barred(ctx, tx) ?? claim(cur, input, tx, ctx);
    if (action === "challenge") return barred(ctx, tx) ?? challenge(cur, input, tx);
    if (action === "vote") return barred(ctx, tx) ?? vote(cur, input, tx, ctx);
    if (action === "reopen") return barred(ctx, tx) ?? reopen(cur, input, tx, ctx);
    if (action === "serve") return barred(ctx, tx) ?? serve(cur, input, tx);
    if (action === "request") return barred(ctx, tx) ?? request(cur, input, tx, ctx);
    if (action === "refuse") return barred(ctx, tx) ?? refuse(cur, input, tx, ctx);
    if (action === "open") return barred(ctx, tx) ?? open(cur, input, tx);
    if (action === "missing") return barred(ctx, tx) ?? missing(cur, input, tx, ctx);
    if (action === "show") return barred(ctx, tx) ?? show(cur, input, tx, ctx);
    if (action === "fault") return fault(cur, input, tx);
    if (action === "pardon") {
      if (typeof input.signer !== "string" || !isDistrusted(cur, input.signer)) return { ok: false, code: "not_distrusted" };
      const next2 = { ...cur };
      const entry = cur.distrusted[input.signer];
      const distrusted = { ...cur.distrusted };
      delete distrusted[input.signer];
      next2.distrusted = distrusted;
      for (const role of Array.isArray(entry.revokedRoles) ? entry.revokedRoles : []) next2[role] = idList(next2[role].concat([input.signer]));
      logSanction(next2, { action: "pardon", signer: input.signer, by: tx.author, atMs: tx.authorTimestampMs, opId: tx.opId });
      return { ok: true, state: next2, events: [{ topic: "$builders.pardoned", payload: { signer: input.signer } }] };
    }
    if (action === "addBuilder" || action === "removeBuilder") {
      if (typeof input.id !== "string" || !KEY_ID.test(input.id)) return { ok: false, code: "invalid_builder_id" };
      const builders = action === "addBuilder" ? idList(cur.builders.concat([input.id])) : cur.builders.filter((k) => k !== input.id);
      return { ok: true, state: { ...cur, builders }, events: [{ topic: "$builders.updated", payload: { threshold: cur.threshold, verdict: cur.verdict } }] };
    }
    if (action !== "configure") return { ok: false, code: "unknown_builders_action" };
    const next = configure(cur, input);
    if (next === null) return { ok: false, code: "invalid_builders_input" };
    return { ok: true, state: next, events: [{ topic: "$builders.updated", payload: { threshold: next.threshold, verdict: next.verdict } }] };
  },
  query(state, input) {
    const cur = normalize(state);
    if (input && typeof input === "object") {
      if (input.kind === "distrusted") {
        if (typeof input.signer === "string") return isDistrusted(cur, input.signer);
        return Object.keys(cur.distrusted).sort();
      }
      if (input.kind === "claim") return own2(cur.claims, input.id) ? cur.claims[input.id] : null;
      if (input.kind === "challenge") return own2(cur.challenges, input.id) ? cur.challenges[input.id] : null;
      if (input.kind === "faults") return cur.faults;
      if (input.kind === "executors") return Object.fromEntries(Object.entries(cur.executors).filter(([id]) => !isDistrusted(cur, id)));
      if (input.kind === "request") return requestAt(cur, input);
      if (input.kind === "requests") return requestsAt(cur, input);
      if (input.kind === "openChallenges") {
        return Object.keys(cur.challenges).filter((k) => cur.challenges[k].status === "open").sort();
      }
    }
    return cur;
  },
  describe(_state, ctx) {
    const text = { type: "string" }, ids = { type: "array", items: { type: "string", pattern: "^[0-9a-f]{64}$" } };
    const ref = { type: "string", pattern: "^cas:sha256-[0-9a-f]{64}$" };
    const object = (properties, required = []) => ({ type: "object", properties, required });
    const sanction2 = { type: "string", enum: SANCTIONS }, id = { type: "string", pattern: "^[0-9a-f]{64}$" };
    const output = { anyOf: [ref, { type: "string", pattern: "^[0-9a-f]{80}$" }] }, part = { type: "integer", minimum: 1 };
    const need = { anyOf: [{ type: "integer", minimum: LEAST_VOICES, maximum: MAX_VOTES }, { type: "array", items: part, minItems: 2, maxItems: 2 }] };
    const rule = object({ need }, ["need"]);
    return withAdminWord({
      commands: [
        {
          name: "configure",
          needs: "bind",
          description: "Say who builds, audits and verifies, and what a verdict takes and brings.",
          input: object({
            builders: ids,
            auditors: ids,
            verifiers: ids,
            threshold: { type: "integer", minimum: 1 },
            requireAudit: { type: "boolean" },
            requireVerifiable: object({ publications: { type: "boolean" } }),
            verdict: object({ need, kinds: object(Object.fromEntries(CLAIM_KINDS.map((kind) => [kind, rule]))) }, ["need"]),
            executionWindowMs: { type: "integer", minimum: WINDOW_MS.least, maximum: WINDOW_MS.most },
            sanctions: object({ onRefuted: sanction2, onFalseChallenge: sanction2 }),
            maxOpenChallenges: { type: "integer", minimum: 1, maximum: 256 }
          })
        },
        { name: "addBuilder", needs: "bind", description: "Name one more builder.", input: object({ id: text }, ["id"]) },
        { name: "removeBuilder", needs: "bind", description: "Take a builder off the list.", input: object({ id: text }, ["id"]) },
        {
          name: "claim",
          description: "Say that a derivation has an output, or as its executor what a requested run gave (\`mode\` and the content \`output\` go with that).",
          input: object({ kind: { type: "string", enum: CLAIM_KINDS }, drvRef: { anyOf: [ref, id] }, outputRef: output, runtime: text, mode: text, output: ref }, ["kind", "drvRef", "outputRef", "runtime"])
        },
        ...described(object),
        { name: "challenge", description: "Say that a claim is wrong: you derived it again and got something else.", input: object({ claim: text, recomputedOutput: output }, ["claim", "recomputedOutput"]) },
        { name: "vote", description: "As a verifier, say what the disputed derivation gave you.", input: object({ challenge: text, outputRef: output, runtime: text }, ["challenge", "outputRef", "runtime"]) },
        { name: "reopen", description: "Open a settled verdict again with something new.", input: object({ challenge: text, outputRef: output, runtime: text, evidence: ref }, ["challenge"]) },
        {
          name: "fault",
          needs: "bind",
          description: "Say that verdicts came of a known bug, and pardon whom they hit.",
          input: object({ fn: ref, challenges: { type: "array", items: text }, notes: text }, ["fn"])
        },
        { name: "pardon", needs: "bind", description: "Trust somebody again.", input: object({ signer: text }, ["signer"]) }
      ],
      queries: []
    }, ctx);
  }
};
export {
  attestedBuilders
};
`;export{e as default};
