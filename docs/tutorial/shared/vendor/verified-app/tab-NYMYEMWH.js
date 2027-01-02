import"./tab-VAHTDZ3G.js";var e=`// chronolog/votes release 4 3ec122e31f5168630c38ce81cfbadab16bdfab52358205523e5c19bbba57c787
// packages/authority/src/deciding.ts
var MAX_VOTE_MS = 21 * 864e5;
var voiceShard = (voter, people) => voter.slice(0, people > 4096 ? 2 : 1);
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

// packages/materializer/src/std/programs/votes.mjs
var no = (code, detail) => ({ ok: false, code: \`votes:\${code}\`, ...detail === void 0 ? {} : { detail } });
var DIGITS = "0123456789abcdef";
var shards = (digits) => digits === 1 ? [...DIGITS] : [...DIGITS].flatMap((a) => [...DIGITS].map((b) => a + b));
var isWord = (says) => says === "yes" || says === "no" || says === "abstain";
var votes_default = {
  reduce(state, tx, ctx) {
    const { ballot } = tx, rule = readDecidingRule(ctx.config?.rule), topic = tx.updates[tx.updateIndex].topic;
    if (rule === null) return no("no_rule", "the config of this program has no \`rule\`");
    if (ballot === void 0) return no("unknown", "no such proposal is open");
    const vote = \`\${topic.split("/").slice(0, tx.intent === "voice" ? -2 : -1).join("/")}/\${ballot.vote}\`;
    const closes = closesMs(rule, ballot.openedMs), over = closes !== null && !ctx.before(ctx.deadline(closes));
    if (tx.intent === "voice") {
      const { voter } = ballot, says = tx.payload?.says;
      if (voter === null) return no("no_voice", "only who could vote when the ballot was opened has a voice");
      if (topic !== \`\${vote}/\${voiceShard(voter, ballot.people)}\`) return no("elsewhere", "this voter's word stands in another topic");
      if (over) return no("over");
      if (!isWord(says) && !(/^[0-9a-f]{64}$/u.test(says?.for ?? "") && says.for !== voter && Object.keys(says).length === 1)) return no("no_word", "yes, no, abstain, or { for } another voter");
      return { ok: true, state: { ...state, [voter]: isWord(says) ? says : { for: says.for } } };
    }
    if (tx.intent !== "count" || topic !== vote) return no("unknown_command");
    if (state?.outcome !== void 0) return no("decided");
    if (closes !== null && !over) return no("open");
    const voices = /* @__PURE__ */ new Map();
    for (const shard of shards(voiceShard("00", ballot.people).length)) {
      for (const [voter, says] of Object.entries(ctx.topic(\`\${vote}/\${shard}\`) ?? {})) voices.set(voter, says);
    }
    const { people, openedMs } = ballot, outcome = decide(rule, { people, openedMs, nowMs: closes ?? tx.authorTimestampMs, voices });
    return outcome === "open" ? no("open") : { ok: true, state: { outcome, people, ...tally(voices) }, result: outcome };
  },
  query: (state) => state ?? null,
  describe: () => ({
    commands: [
      { name: "voice", description: "Say yes, no or abstain, or whose word counts for one's own. The last word counts.", input: { type: "object", required: ["says"] } },
      { name: "count", description: "Count the voices of a vote that is over, or has enough of them.", input: { type: "object" } }
    ]
  })
};
export {
  votes_default as default
};
`;export{e as default};
