import"./tab-VAHTDZ3G.js";var e=`// chronolog/quotas release 3 ae678aa21144c10cb47a8c497ed97a3fbf7d775152a4c790c1428b6b5de7d5d9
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

// packages/materializer/src/std/programs/quotas.mjs
function consumeTokenBucket(buckets, actor, nowMs, { capacity = 60, refillPerSec = 1, cost = 1, maxBuckets = 2048 } = {}) {
  const cur = getOwn(buckets, actor) || { tokens: capacity, lastMs: nowMs };
  const elapsedSec = Math.max(0, (nowMs - cur.lastMs) / 1e3);
  const replenished = Math.min(capacity, cur.tokens + elapsedSec * refillPerSec);
  if (replenished < cost) {
    return {
      ok: false,
      code: "quota:rate_limited",
      retryAfterMs: Math.ceil((cost - replenished) / Math.max(refillPerSec, 1e-4) * 1e3),
      remaining: replenished
    };
  }
  const nextTokens = replenished - cost;
  const next = { ...buckets || {}, [actor]: { tokens: nextTokens, lastMs: nowMs } };
  const keys = Object.keys(next);
  if (keys.length > maxBuckets) {
    keys.sort((a, b) => next[a].lastMs - next[b].lastMs || (a < b ? -1 : a > b ? 1 : 0));
    const drop = keys.length - maxBuckets;
    for (let i = 0; i < drop; i++) {
      if (keys[i] !== actor) delete next[keys[i]];
    }
  }
  return {
    ok: true,
    remaining: nextTokens,
    buckets: next
  };
}
function enforcePublicQuota(buckets, tx, ctx, { maxPayloadBytes = 16384, minIntervalMs = 0, capacity = 0, refillPerSec = 1, maxBuckets = 2048, moderator = "moderate", guests = false } = {}) {
  if (ctx.can("bind")) return { ok: true, buckets: buckets || {} };
  if (maxPayloadBytes > 0 && JSON.stringify(tx.payload ?? null).length > maxPayloadBytes) {
    return { ok: false, code: "quota:payload_too_large" };
  }
  const isMod = typeof moderator === "string" && holds(ctx, tx, moderator, {}, guests);
  const nowMs = Number(tx.authorTimestampMs || 0);
  if (!isMod && minIntervalMs > 0 && typeof ctx.authorLastOpTime === "function") {
    const prev = ctx.authorLastOpTime(tx.author);
    if (prev !== null && nowMs - prev < minIntervalMs) {
      return { ok: false, code: "quota:rate_limited", retryAfterMs: minIntervalMs - (nowMs - prev) };
    }
  }
  if (!isMod && capacity > 0) {
    return consumeTokenBucket(buckets, tx.author, nowMs, { capacity, refillPerSec, cost: 1, maxBuckets });
  }
  return { ok: true, buckets: buckets || {} };
}
function moderateItem(hidden, itemId, hide, tx, ctx, reason = "", { moderator = "moderate", guests = false } = {}) {
  if (!ctx.can("bind") && !(typeof moderator === "string" && holds(ctx, tx, moderator, {}, guests))) {
    needWord(ctx, moderator ?? "bind");
    return { ok: false, code: "moderator_required" };
  }
  if (typeof itemId !== "string" || itemId.length === 0) return { ok: false, code: "invalid_item_id" };
  const next = { ...hidden || {} };
  if (hide === false) delete next[itemId];
  else next[itemId] = { by: tx.author, atMs: Number(tx.authorTimestampMs || 0), ...typeof reason === "string" && reason ? { reason: reason.slice(0, 160) } : {} };
  return { ok: true, hidden: next };
}
var tokenBucketQuotas = {
  reduce(state, tx, ctx) {
    const cfg = ctx.config && typeof ctx.config === "object" ? ctx.config : {};
    const cur = state && typeof state === "object" ? state : { buckets: {}, usage: {} };
    const input = tx.payload || {};
    const action = input.action || "consume";
    const nowMs = Number(tx.authorTimestampMs || 0);
    if (action === "consume") {
      const cost = Number(input.cost === void 0 ? 1 : input.cost);
      if (!Number.isFinite(cost) || cost <= 0) return { ok: false, code: "quota:invalid_cost" };
      const res = consumeTokenBucket(cur.buckets, tx.author, nowMs, {
        capacity: Number(cfg.capacity || 60),
        refillPerSec: Number(cfg.refillPerSec || 1),
        cost,
        maxBuckets: Number(cfg.maxBuckets || 2048)
      });
      if (!res.ok) return { ok: false, code: res.code, detail: "Retry after " + res.retryAfterMs + "ms" };
      const prevUsage = Number(getOwn(cur.usage, tx.author) || 0);
      return {
        ok: true,
        state: { buckets: res.buckets, usage: { ...cur.usage || {}, [tx.author]: prevUsage + cost } },
        events: [{ topic: "quota.consumed", payload: { actor: tx.author, cost, remaining: res.remaining } }]
      };
    }
    return { ok: false, code: "quota:unknown_action" };
  },
  query(state, input) {
    const cur = state && typeof state === "object" ? state : { buckets: {}, usage: {} };
    if (input && typeof input.actor === "string") {
      return {
        bucket: getOwn(cur.buckets, input.actor) || null,
        usage: Number(getOwn(cur.usage, input.actor) || 0)
      };
    }
    return cur;
  },
  describe() {
    return {
      commands: [{ name: "consume", description: "Take \`cost\` tokens (default 1) out of your bucket.", input: { type: "object", properties: { cost: { type: "number" } } } }],
      queries: []
    };
  }
};
var quotas_default = tokenBucketQuotas;
export {
  consumeTokenBucket,
  quotas_default as default,
  enforcePublicQuota,
  moderateItem,
  tokenBucketQuotas
};
`;export{e as default};
