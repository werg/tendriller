import"./tab-VAHTDZ3G.js";var e=`// packages/materializer/src/std/programs/shared/sqlite-db.mjs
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

// pinned:chronolog/schema
var JSON_VALUE_LIMITS = Object.freeze({ maxBytes: 16 * 1024 * 1024, maxNodes: 1e6, maxDepth: 32 });
var JSON_MAX_VALUES = JSON_VALUE_LIMITS.maxNodes;
var own = (value, key) => Object.hasOwn(value, key);
var fail = (code = "APPLICATION_SCHEMA_INVALID") => {
  throw new Error(code);
};
var record = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
var SCHEMA_LIMITS = Object.freeze({ maxBytes: 65536, maxNodes: 4096, maxDepth: 32 });
function isJson(value, limits = JSON_VALUE_LIMITS) {
  let nodes = 0, bytes = 0;
  const text = (value2) => {
    if (bytes + value2.length + 2 > limits.maxBytes) return false;
    bytes += 2;
    for (let index = 0; index < value2.length; index++) {
      const code = value2.charCodeAt(index);
      if (code === 34 || code === 92) bytes += 2;
      else if (code < 32) bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
      else if (code < 128) bytes++;
      else if (code < 2048) bytes += 2;
      else if (code >= 55296 && code <= 56319 && value2.charCodeAt(index + 1) >= 56320 && value2.charCodeAt(index + 1) <= 57343) {
        bytes += 4;
        index++;
      } else bytes += code >= 55296 && code <= 57343 ? 6 : 3;
      if (bytes > limits.maxBytes) return false;
    }
    return bytes <= limits.maxBytes;
  };
  const visit = (item, depth) => {
    if (++nodes > limits.maxNodes || depth > limits.maxDepth || bytes > limits.maxBytes) return false;
    if (item === null || typeof item === "boolean") {
      bytes += item === false ? 5 : 4;
      return bytes <= limits.maxBytes;
    }
    if (typeof item === "string") return text(item);
    if (typeof item === "number") {
      bytes += String(item).length;
      return Number.isFinite(item) && bytes <= limits.maxBytes;
    }
    if (Array.isArray(item)) {
      if (item.length >= limits.maxNodes || Reflect.ownKeys(item).length !== item.length + 1) return false;
      bytes += 2 + Math.max(0, item.length - 1);
      for (let index = 0; index < item.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, index);
        if (descriptor === void 0 || !own(descriptor, "value") || descriptor.enumerable !== true || !visit(descriptor.value, depth + 1)) return false;
      }
      return bytes <= limits.maxBytes;
    }
    if (!record(item)) return false;
    const keys = Object.keys(item);
    if (Reflect.ownKeys(item).length !== keys.length) return false;
    bytes += 2 + Math.max(0, keys.length - 1) + keys.length;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!own(descriptor, "value") || !text(key) || !visit(descriptor.value, depth + 1)) return false;
    }
    return bytes <= limits.maxBytes;
  };
  return visit(value, 0);
}
function checkedPattern(value) {
  if (typeof value !== "string" || value.length < 2 || value.length > 512 || value[0] !== "^" || value.at(-1) !== "$") return fail();
  let variable = 0;
  for (let index = 1; index < value.length - 1; index++) {
    const character = value[index];
    if ("()|^$*+?{}".includes(character)) return fail();
    if (character === "\\\\") {
      if (++index >= value.length - 1 || /[1-9k]/u.test(value[index])) return fail();
    } else if (character === "[") {
      let closed = false;
      for (++index; index < value.length - 1; index++) {
        if (value[index] === "\\\\") {
          index++;
          continue;
        }
        if (value[index] === "]") {
          closed = true;
          break;
        }
      }
      if (!closed) return fail();
    }
    const next = value[index + 1];
    if (next === "*" || next === "+" || next === "?") {
      variable++;
      index++;
    } else if (next === "{") {
      const match = /^\\{(\\d+)(?:,(\\d*))?\\}/u.exec(value.slice(index + 1));
      if (match === null) return fail();
      const minimum = Number(match[1]), maximum = match[2] === void 0 ? minimum : match[2] === "" ? 65536 : Number(match[2]);
      if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum > maximum || maximum > 65536) return fail();
      if (minimum !== maximum) variable++;
      index += match[0].length;
    }
    if (variable > 1) return fail();
  }
  try {
    new RegExp(value, "u");
  } catch {
    return fail();
  }
  return value;
}
function checkedInputSchema(value) {
  if (!isJson(value, SCHEMA_LIMITS)) return fail();
  let nodes = 0;
  const visit = (schema, depth) => {
    if (++nodes > 256 || depth > 16) return fail();
    if (schema === true) return true;
    if (!record(schema)) return fail();
    const keys = /* @__PURE__ */ new Set(["description"]), normalized = { ...schema };
    const allow = (...names) => {
      for (const name of names) keys.add(name);
    };
    const bound = (value2, max) => {
      if (value2 !== void 0 && (typeof value2 !== "number" || !Number.isSafeInteger(value2) || value2 < 0 || value2 > max)) fail();
    };
    if (schema.description !== void 0 && (typeof schema.description !== "string" || schema.description.length > 4096)) return fail();
    if (own(schema, "anyOf")) {
      allow("anyOf");
      if (!Array.isArray(schema.anyOf) || schema.anyOf.length < 1 || schema.anyOf.length > 16) return fail();
      normalized.anyOf = schema.anyOf.map((option) => visit(option, depth + 1));
    } else {
      allow("type");
      switch (schema.type) {
        case "string":
          allow("minLength", "maxLength", "enum", "pattern");
          bound(schema.minLength, JSON_VALUE_LIMITS.maxBytes);
          bound(schema.maxLength, JSON_VALUE_LIMITS.maxBytes);
          if (Number(schema.minLength ?? 0) > Number(schema.maxLength ?? JSON_VALUE_LIMITS.maxBytes)) return fail();
          if (schema.enum !== void 0 && (!Array.isArray(schema.enum) || schema.enum.length === 0 || schema.enum.length > 256 || schema.enum.some((item) => typeof item !== "string"))) return fail();
          if (Array.isArray(schema.enum)) normalized.enum = [...schema.enum];
          if (schema.pattern !== void 0) normalized.pattern = checkedPattern(schema.pattern);
          break;
        case "number":
        case "integer":
          allow("minimum", "maximum");
          if ([schema.minimum, schema.maximum].some((value2) => value2 !== void 0 && (typeof value2 !== "number" || !Number.isFinite(value2))) || Number(schema.minimum ?? -Infinity) > Number(schema.maximum ?? Infinity)) return fail();
          break;
        case "boolean":
        case "null":
          break;
        case "array":
          allow("items", "minItems", "maxItems");
          bound(schema.minItems, JSON_VALUE_LIMITS.maxNodes);
          bound(schema.maxItems, JSON_VALUE_LIMITS.maxNodes);
          if (Number(schema.minItems ?? 0) > Number(schema.maxItems ?? JSON_VALUE_LIMITS.maxNodes)) return fail();
          normalized.items = visit(schema.items, depth + 1);
          break;
        case "object":
          allow("properties", "required", "additionalProperties");
          if (!record(schema.properties)) return fail();
          normalized.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, child]) => [name, visit(child, depth + 1)]));
          if (schema.required !== void 0 && (!Array.isArray(schema.required) || schema.required.some((name) => typeof name !== "string" || !own(schema.properties, name)) || new Set(schema.required).size !== schema.required.length)) return fail();
          if (Array.isArray(schema.required)) normalized.required = [...schema.required];
          normalized.additionalProperties = schema.additionalProperties === void 0 || schema.additionalProperties === false ? false : visit(schema.additionalProperties, depth + 1);
          break;
        default:
          return fail("APPLICATION_SCHEMA_UNSUPPORTED");
      }
    }
    if (Object.keys(schema).some((key) => !keys.has(key))) return fail("APPLICATION_SCHEMA_UNSUPPORTED");
    return normalized;
  };
  return visit(value, 0);
}
function validateInput(schema, value, path = "$") {
  let checked;
  try {
    checked = checkedInputSchema(schema);
  } catch {
    return { ok: false, code: "schema:invalid", detail: "Invalid application input schema" };
  }
  if (!isJson(value)) return { ok: false, code: "schema:json", detail: path + " must be bounded canonical JSON" };
  let visits = 0;
  const visit = (spec, item, path2) => {
    const invalid = (code, message) => ({ ok: false, code: "schema:" + code, detail: path2 + " " + message });
    if (++visits > JSON_VALUE_LIMITS.maxNodes * 16) return invalid("complexity", "exceeds the validation work limit");
    if (spec === true) return { ok: true };
    if ("anyOf" in spec) {
      for (const alternative of spec.anyOf) if (visit(alternative, item, path2).ok) return { ok: true };
      return invalid("any_of", "does not match a declared alternative");
    }
    const actual = item === null ? "null" : Array.isArray(item) ? "array" : typeof item;
    if (spec.type !== actual && !(spec.type === "integer" && typeof item === "number" && Number.isSafeInteger(item))) return invalid("type", "expected " + spec.type + ", got " + actual);
    if (spec.type === "string") {
      const text = item;
      let length = 0;
      for (let index = 0; index < text.length; index++, length++) if (text.codePointAt(index) > 65535) index++;
      if (length < (spec.minLength ?? 0)) return invalid("min_length", "is too short");
      if (length > (spec.maxLength ?? JSON_VALUE_LIMITS.maxBytes)) return invalid("max_length", "is too long");
      if (spec.enum !== void 0 && !spec.enum.includes(text)) return invalid("enum", "must be one of enum values");
      if (spec.pattern !== void 0 && !new RegExp(spec.pattern, "u").test(text)) return invalid("pattern", "does not match pattern");
    } else if (spec.type === "number" || spec.type === "integer") {
      if (item < (spec.minimum ?? -Infinity)) return invalid("minimum", "is below minimum");
      if (item > (spec.maximum ?? Infinity)) return invalid("maximum", "is above maximum");
    } else if (spec.type === "array") {
      const items = item;
      if (items.length < (spec.minItems ?? 0)) return invalid("min_items", "has too few items");
      if (items.length > (spec.maxItems ?? JSON_VALUE_LIMITS.maxNodes)) return invalid("max_items", "has too many items");
      for (let index = 0; index < items.length; index++) {
        const result = visit(spec.items, items[index], \`\${path2}[\${index}]\`);
        if (!result.ok) return result;
      }
    } else if (spec.type === "object") {
      const object3 = item;
      for (const required of spec.required ?? []) if (!own(object3, required)) return invalid("required", required + " is required");
      for (const [name, child] of Object.entries(object3)) {
        const rule = own(spec.properties, name) ? spec.properties[name] : spec.additionalProperties ?? false;
        if (rule === false) return invalid("additional_property", name + " is not allowed");
        const result = visit(rule, child, \`\${path2}.\${name}\`);
        if (!result.ok) return result;
      }
    }
    return { ok: true };
  };
  return visit(checked, value, path);
}
var validate = validateInput;

// pinned:chronolog/reducer
var own2 = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
var object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var list = (value) => Array.isArray(value) ? value : value ? [value] : [];
var COMMAND_FIELDS = ["description", "input", "needs", "pre", "post", "run"];
var QUERY_FIELDS = ["description", "input", "run"];
function invocation(envelope, field, entries, ctx) {
  if (!object(envelope) || Object.keys(envelope).length !== 2 || !own2(envelope, field) || !own2(envelope, "arguments"))
    ctx.reject("invalid_invocation");
  const name = envelope[field];
  if (typeof name !== "string" || !own2(entries, name)) ctx.reject("unknown_" + field, String(name));
  const entry = entries[name];
  const run = typeof entry === "function" ? entry : entry && entry.run;
  if (typeof run !== "function") ctx.reject("invalid_" + field);
  const result = validate(entry.input === void 0 ? { type: "object", properties: {} } : entry.input, envelope.arguments);
  if (!result.ok) ctx.reject(result.code, result.detail);
  return { entry, run, args: envelope.arguments };
}
function defineReducer(spec) {
  if (!object(spec) || Object.keys(spec).some((key) => !["initialState", "commands", "queries", "pre", "post"].includes(key))) throw new Error("REDUCER_SPEC_INVALID");
  const initialState = spec.initialState === void 0 ? {} : spec.initialState;
  const commands = object(spec.commands) ? spec.commands : {};
  const queries = object(spec.queries) ? spec.queries : {};
  for (const [entries, fields] of [[commands, COMMAND_FIELDS], [queries, QUERY_FIELDS]]) {
    for (const [name, entry] of Object.entries(entries)) {
      const unknown = object(entry) ? Object.keys(entry).find((key) => !fields.includes(key)) : void 0;
      if (unknown !== void 0) throw new Error("REDUCER_SPEC_INVALID: " + name + "." + unknown);
    }
  }
  return {
    reduce(state, tx, ctx) {
      const current = state === null || state === void 0 ? initialState : state;
      const { entry, run, args } = invocation(tx.payload, "command", commands, ctx);
      for (const check of list(spec.pre).concat(list(entry.pre))) {
        const result2 = check(current, args, tx, ctx);
        if (result2 === false) ctx.reject("precondition_failed");
        if (result2 && result2.ok === false) return result2;
      }
      const result = run(current, args, tx, ctx);
      if (result && result.ok === false) return result;
      const nextState = object(result) && own2(result, "state") ? result.state : result;
      const events = object(result) && Array.isArray(result.events) ? result.events : [];
      for (const check of list(spec.post).concat(list(entry.post))) {
        const checked = check(nextState, args, tx, ctx, current);
        if (checked === false) ctx.reject("postcondition_failed");
        if (checked && checked.ok === false) return checked;
      }
      const applies = object(result) && own2(result, "state") && Array.isArray(result.applies) ? result.applies : [];
      const outbox = object(result) && own2(result, "state") && Array.isArray(result.outbox) ? result.outbox : [];
      return { ok: true, state: nextState, ...events.length ? { events } : {}, ...applies.length ? { applies } : {}, ...outbox.length ? { outbox } : {} };
    },
    query(state, envelope, ctx) {
      const current = state === null || state === void 0 ? initialState : state;
      if (envelope === null || envelope === void 0) {
        if (!own2(queries, "default")) return current;
        envelope = { query: "default", arguments: {} };
      }
      const { run, args } = invocation(envelope, "query", queries, ctx);
      return run(current, args, ctx);
    },
    describe() {
      const describe = (entries) => Object.entries(entries).map(([name, entry]) => ({
        name,
        description: entry.description || "",
        input: entry.input || { type: "object", properties: {} },
        ...entry.needs === void 0 ? {} : { needs: entry.needs }
      }));
      return { commands: describe(commands), queries: describe(queries) };
    }
  };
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

// packages/protocol/src/effect-primitives.ts
import { canonicalJson, sha256 } from "chronolog:crypto";
function effectCanonical(value) {
  return canonicalJson(value, { "maxBytes": 65536, "maxNodes": 65536, "maxDepth": 32 });
}
function effectHash(domain, value) {
  return sha256("chronolog/effects/v1/" + domain + ":" + effectCanonical(value));
}

// packages/protocol/src/effect-errors.ts
var EffectReleaseError = class extends Error {
  constructor(code, detail) {
    super(detail === void 0 ? code : code + ":" + detail);
    this.code = code;
    this.detail = detail;
    this.name = "EffectReleaseError";
  }
  code;
  detail;
};

// packages/protocol/src/effect-values.ts
var hash = /^[0-9a-f]{64}$/u;
var list2 = (value) => Array.isArray(value);
function object2(value, fields) {
  if (value === null || typeof value !== "object" || list2(value) || Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field))) throw new EffectReleaseError("EFFECT_VALUE_INVALID", "fields");
  return value;
}
function label(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 256 || [...value].some((char) => char.charCodeAt(0) < 33 || char.charCodeAt(0) === 127))
    throw new EffectReleaseError("EFFECT_VALUE_INVALID", "label");
  return value;
}
function reference(value) {
  if (typeof value !== "string" || !hash.test(value)) throw new EffectReleaseError("EFFECT_VALUE_INVALID", "reference");
  return value;
}
function normalizeEffectIntention(value) {
  const entry = object2(value, ["id", "topic", "payload"]);
  const payload = JSON.parse(effectCanonical(entry.payload));
  return { id: reference(entry.id), topic: label(entry.topic), payload };
}
function normalizeEffectProgram(value) {
  const open = value !== null && typeof value === "object" && Object.hasOwn(value, "guests");
  const entry = object2(value, ["format", "source", "word", "destinations", ...open ? ["guests"] : []]);
  if (open && entry.guests !== true) throw new EffectReleaseError("EFFECT_VALUE_INVALID", "guests");
  if (entry.format !== "chronolog-effect-program/v1") throw new EffectReleaseError("EFFECT_VALUE_INVALID", "program");
  const source = object2(entry.source, ["topic", "query"]);
  if (!list2(entry.destinations) || entry.destinations.length < 1 || entry.destinations.length > 256)
    throw new EffectReleaseError("EFFECT_VALUE_INVALID", "destinations");
  const destinations = entry.destinations.map(label);
  if (destinations.some((value2, index) => index > 0 && destinations[index - 1] >= value2))
    throw new EffectReleaseError("EFFECT_VALUE_INVALID", "destinations-order");
  return {
    format: entry.format,
    source: { topic: label(source.topic), query: label(source.query) },
    word: label(entry.word),
    ...open ? { guests: true } : {},
    destinations
  };
}
function effectPayloadDigest(payload) {
  return effectHash("payload", payload);
}

// packages/materializer/src/std/programs/effects.mjs
var withDb2 = (state, run) => withDb(state?.dbRoot, run);
var hash2 = { type: "string", pattern: "^[0-9a-f]{64}$" };
var effectInput = { type: "object", additionalProperties: false, properties: { effectId: hash2 }, required: ["effectId"] };
function readRelease(db, effectId) {
  if (!db.query("SELECT name FROM sqlite_master WHERE name='effect_releases'").rows.length) return null;
  const row = db.query("SELECT record FROM effect_releases WHERE effect_id = ?", [effectId]).rows[0];
  return row ? JSON.parse(row[0]) : null;
}
var effects = defineReducer({
  initialState: {},
  commands: {
    release: {
      description: "Record one reviewed effect intention for release after common source settlement.",
      input: { type: "object", additionalProperties: false, properties: {
        effectId: hash2,
        payloadDigest: hash2,
        destination: { type: "string", minLength: 1, maxLength: 256 }
      }, required: ["effectId", "payloadDigest", "destination"] },
      run(state, input, tx, ctx) {
        const config = normalizeEffectProgram(ctx.config);
        if (!holds(ctx, tx, config.word, {}, config.guests === true)) {
          needWord(ctx, config.word);
          ctx.reject("effect_word_required", config.word);
        }
        if (tx.logId !== ctx.logId) ctx.reject("effect_original_required");
        if (!config.destinations.includes(input.destination)) ctx.reject("effect_destination_denied");
        return withDb2(state, (db) => {
          const previous = readRelease(db, input.effectId);
          if (previous) {
            if (previous.destination !== input.destination || previous.payloadDigest !== input.payloadDigest)
              ctx.reject("effect_release_conflict");
            return { state };
          }
          const raw = ctx.query(config.source.topic, { query: config.source.query, arguments: { effectId: input.effectId } });
          if (raw === null) ctx.reject("effect_intention_missing");
          const intention = normalizeEffectIntention(raw);
          if (intention.id !== input.effectId || effectPayloadDigest(intention.payload) !== input.payloadDigest)
            ctx.reject("effect_payload_mismatch");
          const record2 = {
            format: "chronolog-effect-release/v1",
            owner: { logId: ctx.logId, owner: "application" },
            effectId: intention.id,
            topic: intention.topic,
            destination: input.destination,
            payload: intention.payload,
            payloadDigest: input.payloadDigest,
            releaseOpId: tx.opId
          };
          db.exec("CREATE TABLE IF NOT EXISTS effect_releases (effect_id TEXT PRIMARY KEY, record TEXT NOT NULL)");
          db.exec("INSERT INTO effect_releases VALUES (?, ?)", [input.effectId, JSON.stringify(record2)]);
          return { state: { dbRoot: db.commit() } };
        });
      }
    }
  },
  queries: {
    release: {
      description: "Read an immutable effect decision; irreversible delivery additionally requires source settlement.",
      input: effectInput,
      run(state, input) {
        return withDb2(state, (db) => readRelease(db, input.effectId));
      }
    },
    releases: {
      description: "Effect decisions in the order they were recorded, after sequence number \`after\`: a delivery cursor that needs no history.",
      input: { type: "object", additionalProperties: false, properties: {
        after: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 256 }
      }, required: ["after", "limit"] },
      run(state, input) {
        return withDb2(state, (db) => {
          if (!db.query("SELECT name FROM sqlite_master WHERE name='effect_releases'").rows.length) return { records: [], next: input.after };
          const rows = db.query("SELECT rowid, record FROM effect_releases WHERE rowid > ? ORDER BY rowid LIMIT ?", [input.after, input.limit]).rows;
          return { records: rows.map((row) => JSON.parse(row[1])), next: rows.length ? rows[rows.length - 1][0] : input.after };
        });
      }
    }
  }
});
var effects_default = effects;
export {
  effects_default as default,
  effects
};
`;export{e as default};
