import"./tab-VAHTDZ3G.js";var e=`// chronolog/private-state release 11 eca5362cb16e3bfd7cf1d7742b5b815895179af01321d3a42c8d8f4dfd2dcace
// packages/materializer/src/std/programs/private-state.mjs
import { canonicalJson, sha256 } from "chronolog:crypto";
import { read, size } from "chronolog:blob";
import { derive } from "chronolog:derive";
import { createEmpty, get, mutate, range } from "chronolog:prolly";

// packages/canonical/src/private-state.ts
var PRIVATE_STATE_FORMAT = "chronolog-private-state/v1";
var NOTE_DEPTH = 32;
var DIGITS = "0123456789abcdef";
var bytesOf = (hex) => Uint8Array.from({ length: hex.length / 2 }, (_, i) => DIGITS.indexOf(hex[2 * i]) * 16 + DIGITS.indexOf(hex[2 * i + 1]));
function hashOf(sha2562, use, parts) {
  const all = parts.map((part) => typeof part === "string" ? bytesOf(part) : part), out = new Uint8Array(1 + all.reduce((n, part) => n + part.length, 0));
  out[0] = use;
  let at = 1;
  for (const part of all) {
    out.set(part, at);
    at += part.length;
  }
  return sha2562(out);
}
var place4 = (place) => Uint8Array.from([place & 255, place >>> 8 & 255, place >>> 16 & 255, place >>> 24 & 255]);
var node = (sha2562, left, right) => hashOf(sha2562, 1, [left, right]);
var NO_NOTES = { count: 0, halves: [] };
function addNote(sha2562, tree, note) {
  if (tree.count >= 2 ** NOTE_DEPTH) return null;
  const halves = [...tree.halves];
  let at = note, empty = "0".repeat(64);
  for (let level = 0, place = tree.count; level < NOTE_DEPTH; level++, place = Math.floor(place / 2)) {
    if (place % 2 === 1) at = node(sha2562, halves[level], at);
    else {
      halves[level] = at;
      at = node(sha2562, at, empty);
    }
    empty = node(sha2562, empty, empty);
  }
  return { tree: { count: tree.count + 1, halves }, root: at };
}
var privateStatePlace = (log, topic) => JSON.stringify(["chronolog/private-state/v1", log, topic]);
var privateStateArgs = (author, says, axioms) => ["private-state", author, says, ...axioms === void 0 ? [] : [axioms]];
var textOf = (bytes) => decodeURIComponent(Array.from(bytes, (b) => \`%\${b.toString(16).padStart(2, "0")}\`).join(""));
var ENDS = ["exit", "signal", "trapped", "fuel_exhausted", "stack_exhausted", "module_rejected", "deadlock"];
function seeRun(sha2562, bytes) {
  const number = (at2) => (bytes[at2] | bytes[at2 + 1] << 8 | bytes[at2 + 2] << 16) + bytes[at2 + 3] * 2 ** 24;
  const hex = (of) => Array.from(of, (b) => b.toString(16).padStart(2, "0")).join("");
  const join = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    parts.reduce((at2, part) => {
      out.set(part, at2);
      return at2 + part.length;
    }, 0);
    return out;
  };
  if (bytes.length < 516) return null;
  const form = Uint8Array.from("chronolog/run/v1", (c) => c.charCodeAt(0)), open = /* @__PURE__ */ new Map(), none = new Uint8Array(4);
  let at = 516, from = 0;
  for (let n = number(512); n > 0; n--) {
    if (bytes.length < at + 40) return null;
    const field = number(at), length = number(at + 36), end = at + 40 + length;
    if (field > 15 || field < from || end > bytes.length) return null;
    const value = bytes.subarray(at + 40, end);
    if (sha2562(join(bytes.subarray(at + 4, at + 36), form, place4(field), none, place4(length), none, value)) !== hex(bytes.subarray(32 * field, 32 * field + 32))) return null;
    open.set(field, value);
    at = end;
    from = field + 1;
  }
  const [program, rules, args, place, outcome, stdout] = [0, 1, 2, 7, 8, 9].map((field) => open.get(field));
  if (at !== bytes.length || place === void 0) return null;
  const half = (of) => bytesOf(sha2562(bytes.subarray(256 * of, 256 * of + 256)));
  return {
    run: sha2562(join(half(0), half(1))),
    place: hex(place),
    opened: {
      ...program === void 0 ? {} : { program: \`cas:sha256-\${hex(program)}\` },
      ...rules === void 0 ? {} : { rules: textOf(rules) },
      ...args === void 0 ? {} : { args: textOf(args).split("\\0").slice(0, -1) },
      ...outcome === void 0 ? {} : { outcome: { end: ENDS[outcome[0]] ?? "", code: outcome[1] | outcome[2] << 8 | outcome[3] << 16 | outcome[4] << 24, signal: outcome[5] } },
      ...stdout === void 0 ? {} : { stdout: textOf(stdout) }
    }
  };
}

// packages/canonical/src/process-rules.ts
var PROCESS_RULES = "wasi-proc-v3.2 chronolog-wasm-rules/v3";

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

// packages/materializer/src/std/programs/private-state.mjs
var no = (code, detail) => ({ ok: false, code: \`private-state:\${code}\`, ...detail === void 0 ? {} : { detail } });
var HASH = /^[0-9a-f]{64}$/u;
var MOST_PROOF_BYTES = 3.5 * 1024 * 1024;
var MOST_UNPROVEN = 16;
var areHashes = (list) => Array.isArray(list) && list.length <= 16 && list.every((h) => typeof h === "string" && HASH.test(h)) && new Set(list).size === list.length;
function proven(proof, place, checker, image) {
  const bytes = typeof proof === "string" ? size(proof) : null;
  if (bytes === null || bytes > MOST_PROOF_BYTES) return no("proof", "the command names no proof, or one that is too large");
  const run = derive({
    fn: checker,
    inputs: { args: ["zk", "verify", "-", "--json", "--place", place, ...image === void 0 ? [] : ["--trust", image]], stdinRef: proof, timeMs: 0, intentId: "private-state" },
    context: {}
  });
  return run.rejected || run.exitCode !== 0 ? no("proof", String(run.rejected ?? run.stderr).slice(0, 200)) : { ok: true, ...JSON.parse(run.stdout ?? "") };
}
var same = (a, b) => a !== void 0 && canonicalJson(a) === canonicalJson(b);
var byTheRules = (opened) => opened.rules === PROCESS_RULES ? null : no("rules", "the run went by other rules than those of today, or does not say by which");
var ENDED = { code: 0, end: "exit", signal: 0 };
function saidIn(opened, { program, code, axioms }, author, says) {
  const other = byTheRules(opened);
  if (other !== null) return other;
  if (opened.program !== program) return no("program", "the run is by another program, or does not say by which");
  if (!same(opened.args, privateStateArgs(author, canonicalJson(says), axioms === void 0 ? void 0 : canonicalJson(axioms)))) return no("args", "the run is by somebody else, or for other words");
  if (!same(opened.outcome, ENDED) || typeof opened.stdout !== "string") return no("refused", "the program refused, or the run does not show what it said");
  const said = JSON.parse(opened.stdout);
  if (said.format !== PRIVATE_STATE_FORMAT) return no("program", "the program keeps no private state");
  return (code !== void 0 || axioms !== void 0) && said.code !== code ? no("code", "the run is by another hidden program than the topic's") : { ok: true, said };
}
var placeOf = (tx) => sha256(privateStatePlace(tx.logId, tx.updates[tx.updateIndex].topic));
function bytesOf2(ref) {
  const bytes = typeof ref === "string" ? size(ref) : null;
  return bytes === null || bytes > MOST_PROOF_BYTES ? null : read(ref, 0, bytes);
}
function sealedRun(tx, ctx, { proof, says = null }) {
  const { program, checker, image, code, axioms } = ctx.config ?? {}, hidden = code !== void 0 || axioms !== void 0;
  if (typeof program !== "string" || typeof checker !== "string") return no("config", "the config names no \`program\` or \`checker\`");
  if (hidden && (!HASH.test(code) || !Array.isArray(axioms))) return no("config", "a hidden program has its \`code\` and its \`axioms\`");
  const shown = proven(proof, placeOf(tx), checker, image);
  if (!shown.ok) return shown;
  return { ...saidIn(shown.opened, ctx.config, tx.author, says), run: shown.run };
}
function announce(state, tx, ctx, input) {
  const run = shownRun(tx, ctx.config, input);
  if (!run.ok) return run;
  const before = (state?.unproven?.[tx.author] ?? []).filter((other) => other.run !== run.run);
  return { ok: true, state: { ...state, unproven: { ...state?.unproven, [tx.author]: [...before, { run: run.run, does: tx.intent, said: run.said }].slice(-MOST_UNPROVEN) } }, result: { run: run.run } };
}
function settled(state, author, run) {
  const { [author]: runs, ...others } = state?.unproven ?? {}, left = runs?.filter((other) => other.run !== run) ?? [];
  if (runs === void 0) return state;
  const { unproven: _, ...rest } = state, unproven = { ...others, ...left.length === 0 ? {} : { [author]: left } };
  return Object.keys(unproven).length === 0 ? rest : { ...rest, unproven };
}
var lawId = ({ code, keeper }, law) => sha256(canonicalJson([code, keeper.program, lawText(law)]));
var lawText = ({ checker, statement, shell, image }) => canonicalJson({ checker, statement, shell, ...image === void 0 ? {} : { image } });
function lawless(state, ctx) {
  const { laws, keeper, code, checker } = ctx.config ?? {};
  if (laws === void 0 && keeper === void 0) return null;
  const isLaw = (law) => typeof law?.checker === "string" && typeof law.statement === "string" && (law.shell === null || typeof law.shell === "string");
  if (!Array.isArray(laws) || laws.length === 0 || !laws.every(isLaw) || typeof keeper?.program !== "string" || !HASH.test(code) || typeof checker !== "string") return no("config", "\`laws\` go with \`keeper\`, \`code\` and \`checker\`");
  return laws.every((law) => state?.kept?.includes(lawId(ctx.config, law))) ? null : no("law", "the hidden program was not shown to keep each of the topic's laws yet: \`keep\`");
}
function keep(state, tx, ctx, { law: at, proof }) {
  const refused = lawless(null, ctx), { laws, keeper, checker, code } = ctx.config ?? {}, law = laws?.[at];
  if (refused === null || refused.code === "private-state:config") return refused ?? no("config", "the topic has no laws");
  if (!Number.isSafeInteger(at) || law === void 0) return no("input", "\`law\` is the place of a law in the config");
  const shown = proven(proof, placeOf(tx), checker, keeper.image);
  if (!shown.ok) return shown;
  const other = byTheRules(shown.opened);
  if (other !== null) return other;
  if (shown.opened.program !== keeper.program) return no("program", "the run is by another program, or does not say by which");
  if (!same(shown.opened.args, ["kept-code", lawText(law)])) return no("args", "the run is about another law");
  if (!same(shown.opened.outcome, ENDED) || typeof shown.opened.stdout !== "string") return no("refused", "the program refused, or the run does not show what it said");
  const { format, codes } = JSON.parse(shown.opened.stdout);
  if (format !== "chronolog-kept-code/v1" || !codes.includes(code)) return no("code", "another hidden program than the topic's was shown to keep the law");
  return { ok: true, state: { ...state, kept: [.../* @__PURE__ */ new Set([...state?.kept ?? [], lawId(ctx.config, law)])].sort() } };
}
function vouching(ctx) {
  const { checker, members, needs, code, axioms, laws, keeper } = ctx.config ?? {};
  if (members === void 0) return { ok: true, members: null };
  if (checker !== void 0 || code !== void 0 || axioms !== void 0 || laws !== void 0 || keeper !== void 0 || !Array.isArray(members) || !Number.isSafeInteger(needs) || needs < 1 || needs > new Set(members).size) return no("config", "a topic has a \`checker\`, or \`members\` and how many of them it \`needs\`");
  return { ok: true, members, needs };
}
function shownRun(tx, config, { run, says = null }) {
  const bytes = bytesOf2(run);
  let shown = null;
  try {
    shown = bytes === null ? null : seeRun(sha256, bytes);
  } catch {
  }
  if (!shown || shown.place !== placeOf(tx)) return no("run", "there is no such run, it is for something else, or it does not open what it says");
  return { ...saidIn(shown.opened, config, tx.author, says), run: shown.run };
}
function ask(state, tx, config, input) {
  const { ok, said, run, ...why } = shownRun(tx, config, input);
  return ok ? { ok, state: { ...state, waits: { ...state?.waits, [tx.author]: { run, does: tx.intent, said, vouched: [] } } }, result: { run } } : { ok, ...why };
}
function vouch(state, tx, { members, needs }, { author, run }) {
  if (!members.includes(tx.author)) return no("not_allowed", "only a member vouches for a run");
  const { [author]: waits, ...others } = state?.waits ?? {};
  if (waits === void 0 || waits.run !== run) return no("run", "no such run of theirs waits");
  const vouched = [.../* @__PURE__ */ new Set([...waits.vouched, tx.author])].sort();
  if (vouched.length < needs) return { ok: true, state: { ...state, waits: { ...state.waits, [author]: { ...waits, vouched } } } };
  const next = STEPS[waits.does](state, waits.said);
  return next.ok ? { ...next, state: { ...next.state, waits: others, by: vouched }, result: waits.said.says } : next;
}
function advance(state, said) {
  if (typeof said.is !== "string" || !HASH.test(said.is)) return no("program", "the run is no step of a state with one head");
  if (said.was !== state?.head) return no("stale", "the state has moved on since the run began");
  return { ok: true, state: { ...state, head: said.is, steps: (state.steps ?? 0) + 1, says: said.says } };
}
var noteKey = (place) => \`n/\${place.toString(16).padStart(8, "0")}\`;
function addNotes(state, notes, more = []) {
  let tree = state?.tree ?? NO_NOTES;
  const ops = [...more];
  for (const note of notes) {
    const next = addNote(sha256, tree, note);
    if (next === null) return no("full");
    ops.push({ type: "set", key: noteKey(tree.count), value: note }, { type: "set", key: \`r/\${next.root}\`, value: "1" });
    tree = next.tree;
  }
  return { ok: true, state: { ...state, tree, rows: mutate(state?.rows ?? createEmpty(), ops) } };
}
function spend(state, said) {
  if (!areHashes(said.marks) || !areHashes(said.notes) || typeof said.root !== "string") return no("program", "the run spends no notes");
  if (!HASH.test(said.root) || typeof state?.rows !== "string" || get(state.rows, \`r/\${said.root}\`) === null) return no("root", "these notes were never in this topic");
  if (said.marks.some((mark) => get(state.rows, \`m/\${mark}\`) !== null)) return no("spent");
  return addNotes({ ...state, says: said.says }, said.notes, said.marks.map((mark) => ({ type: "set", key: \`m/\${mark}\`, value: "1" })));
}
var STEPS = { advance, spend };
var private_state_default = {
  reduce(state, tx, ctx) {
    const input = tx.payload ?? {};
    if (tx.intent === "add") {
      const { adds, guests } = ctx.config ?? {};
      if (typeof adds !== "string" || !holds(ctx, tx, adds, {}, guests === true)) {
        needWord(ctx, adds);
        return no("not_allowed", "only whom the config names as \`adds\` puts in notes without a proof");
      }
      return areHashes(input.notes) && input.notes.length > 0 ? addNotes(state, input.notes) : no("input", "\`notes\` are 1 to 16 commitments");
    }
    const by = vouching(ctx);
    if (!by.ok) return by;
    if (tx.intent === "vouch" && by.members !== null) return vouch(state, tx, by, input);
    if (tx.intent === "keep") return keep(state, tx, ctx, input);
    if (tx.intent !== "advance" && tx.intent !== "spend") return no("unknown_command");
    if (by.members !== null) return ask(state, tx, ctx.config, input);
    if (input.proof === void 0 && input.run !== void 0) return lawless(state, ctx) ?? announce(state, tx, ctx, input);
    const run = lawless(state, ctx) ?? sealedRun(tx, ctx, input);
    if (!run.ok) return run;
    const next = STEPS[tx.intent](settled(state, tx.author, run.run), run.said);
    return next.ok ? { ...next, result: run.said.says } : next;
  },
  /** \`{ notes: from }\`: up to 1000 notes from that place on, for the way up to one's own. */
  query: (state, asks) => {
    if (!Number.isSafeInteger(asks?.notes)) return state ?? null;
    return typeof state?.rows !== "string" ? [] : range(state.rows, { prefix: "n/", start: noteKey(asks.notes), limit: 1e3 }).map((row) => row.value);
  },
  describe: () => ({
    commands: [
      { name: "advance", description: "Move the state on by a proven run. \`proof\`: a sealed proof as a blob (\`run\`, the hidden run itself as its owner hands it over, where members vouch or while its proof is still being made). \`says\`: the public words it was made for.", input: { type: "object" } },
      { name: "spend", description: "Spend notes and make others by a proven run. Nobody sees which were spent.", input: { type: "object" } },
      { name: "keep", description: "Show that the topic's hidden program was proved to keep a law. \`law\`: its place in the config. \`proof\`: of the run of \`kept-code\`.", input: { type: "object", required: ["law", "proof"] } },
      { name: "vouch", description: "Where the topic goes by its members: say that you ran it too. \`author\`: whose run waits. \`run\`: the name of the run that came out for you.", input: { type: "object", required: ["author", "run"] } },
      { name: "add", description: "Put in notes without a proof, as somebody whom the config names as \`adds\`.", input: { type: "object", required: ["notes"] } }
    ]
  })
};
export {
  addNotes,
  advance,
  private_state_default as default,
  lawless,
  sealedRun,
  spend
};
`;export{e as default};
