import"./tab-VAHTDZ3G.js";var e=`// chronolog/schema release 1 4409ff4f4fa2547aa9f171f342a397f0baa20bd9712620c3ed5ec63e4aade3f8
// packages/canonical/src/json-limits.ts
var JSON_VALUE_LIMITS = Object.freeze({ maxBytes: 16 * 1024 * 1024, maxNodes: 1e6, maxDepth: 32 });
var JSON_MAX_VALUES = JSON_VALUE_LIMITS.maxNodes;

// packages/authority/src/input-schema.ts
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
      const object = item;
      for (const required of spec.required ?? []) if (!own(object, required)) return invalid("required", required + " is required");
      for (const [name, child] of Object.entries(object)) {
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

// packages/materializer/src/std/programs/schema.mjs
var validate = validateInput;
function migrateState(state, migrations, targetVersion) {
  let cur = state && typeof state === "object" ? state : { schemaVersion: 0 };
  let v = Number(cur.schemaVersion || 0);
  while (v < targetVersion) {
    const fn = migrations[v + 1];
    if (typeof fn !== "function") throw new Error("SCHEMA_MIGRATION_MISSING:" + (v + 1));
    cur = { ...fn(cur), schemaVersion: v + 1 };
    v += 1;
  }
  return cur;
}
var schema_default = { validate, migrateState };
export {
  checkedInputSchema,
  schema_default as default,
  migrateState,
  validate,
  validateInput
};
`;export{e as default};
