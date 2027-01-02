import"./tab-VAHTDZ3G.js";var e=`// chronolog/sqlite-helpers release 4 381ef2893f2ce410dfeff1268e9302f770665e129e2b1b6da71442bf20af733b
// packages/materializer/src/std/programs/sqlite-helpers.mjs
import { componentProgram } from "chronolog/reducer";
import { openDb as openDb2 } from "chronolog:sqlite";
import { applyRls } from "chronolog/rls";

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
var NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
var OPS = [["ins", "INSERT", [[1, "NEW"]]], ["upd", "UPDATE", [[-1, "OLD"], [1, "NEW"]]], ["del", "DELETE", [[-1, "OLD"]]]];
function contentColumns(columns) {
  if (columns === null || typeof columns !== "object" || Array.isArray(columns)) return null;
  const out = {};
  for (const table of Object.keys(columns).sort()) {
    const names = columns[table];
    if (!NAME.test(table) || /^(_rls_|_chronolog_|sqlite_|chronolog_)/i.test(table) || !Array.isArray(names) || names.length === 0 || !names.every((name) => typeof name === "string" && NAME.test(name))) return null;
    out[table] = [...new Set(names)].sort();
  }
  return out;
}
function withContent(db, state, columns, input) {
  const { content = null, contentColumns: before = {}, ...rest } = state, tables = [.../* @__PURE__ */ new Set([...Object.keys(before), ...Object.keys(columns)])];
  if (tables.length === 0) return rest;
  const on = new Map(db.query("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, 13) = '_rls_content_'", []).rows);
  const after = {}, changes = [], followed = /* @__PURE__ */ new Set(), gone = [];
  for (const table of tables) {
    const wanted = columns[table], stands = on.get("_rls_content_" + table + "_ins");
    if (wanted !== void 0 && stands !== void 0 && stands !== table) throw new Error("CONTENT_TABLE_RENAMED:" + table + " is " + stands + " now: say in \`content\` which table names content");
    const there = wanted !== void 0 && db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table]).rows.length > 0;
    if (wanted !== void 0 && !there && before[table] === void 0) throw new Error("CONTENT_TABLE_UNKNOWN:" + table);
    if (there) after[table] = wanted;
    if (there && stands === table && JSON.stringify(before[table]) === JSON.stringify(wanted)) {
      followed.add(table);
      continue;
    }
    if (before[table] !== void 0) gone.push("/" + table);
    for (const [op] of OPS) db.exec('DROP TRIGGER IF EXISTS "_rls_content_' + table + "_" + op + '"', [], { mode: "admin" });
    if (!there) continue;
    db.exec("CREATE TABLE IF NOT EXISTS _rls_content (tbl TEXT NOT NULL, times INTEGER NOT NULL, cell TEXT NOT NULL)", [], { mode: "admin" });
    for (const [op, sql, rows] of OPS) {
      const notes = rows.flatMap(([times, row]) => wanted.map((c) => "INSERT INTO _rls_content SELECT '" + table + "', " + times + ", " + row + '."' + c + '" WHERE ' + row + '."' + c + '" IS NOT NULL' + (rows.length === 2 ? ' AND OLD."' + c + '" IS NOT NEW."' + c + '"' : "") + "; "));
      db.exec('CREATE TRIGGER "_rls_content_' + table + "_" + op + '" AFTER ' + sql + ' ON "' + table + '" BEGIN ' + notes.join("") + "END", [], { mode: "admin" });
    }
    for (const row of db.query("SELECT " + wanted.map((c) => '"' + c + '"').join(", ") + ' FROM "' + table + '"', []).rows) for (const cell of row) changes.push([table, 1, cell]);
  }
  if (Object.keys(before).length > 0) {
    const noted = db.query("SELECT tbl, times, cell FROM _rls_content ORDER BY rowid", []).rows;
    if (noted.length > 0) db.exec("DELETE FROM _rls_content", [], { mode: "admin" });
    changes.push(...noted.filter(([table]) => followed.has(table)));
  }
  let left = content;
  if (left !== null && gone.length > 0) {
    const { map, recent } = left;
    left = named(map && changed(map, range("cas:sha256-" + map.hash).flatMap(({ key }) => gone.includes(key.slice(64)) ? [{ type: "delete", key }] : [])), recent.filter(([, who]) => !gone.includes("/" + who)));
  }
  const next = nameContent(left, changes, input);
  return { ...rest, ...Object.keys(after).length === 0 ? {} : { contentColumns: after }, ...next === null ? {} : { content: next } };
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
function rowsToObjects(res) {
  return (res.rows || []).map((row) => {
    const obj = {};
    for (let i = 0; i < res.columns.length; i++) obj[res.columns[i]] = row[i];
    return obj;
  });
}

// packages/canonical/src/own-key.ts
function getOwn(record, key) {
  return record !== void 0 && Object.hasOwn(record, key) ? record[key] : void 0;
}

// packages/materializer/src/std/programs/sqlite-helpers.mjs
function defineSqlComponent(spec) {
  const commands = spec && spec.commands || {};
  const queries = spec && spec.queries || {};
  const setup = typeof (spec && spec.setup) === "function" ? spec.setup : null;
  const policies = spec && spec.policies || null;
  const content = contentColumns(spec && spec.content || {});
  if (content === null) throw new Error("SQL_CONTENT_COLUMNS_INVALID");
  for (const [name, entry] of Object.entries(commands)) {
    const unknown = typeof entry === "object" && entry !== null ? Object.keys(entry).find((key) => !["description", "input", "needs", "run"].includes(key)) : void 0;
    if (unknown !== void 0) throw new Error("SQL_COMMAND_INVALID: " + name + "." + unknown);
  }
  return {
    reduce(state, tx, ctx) {
      const cur = state && typeof state === "object" ? state : { dbRoot: null, initialized: false };
      const input = tx.payload;
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return { ok: false, code: "invalid_input" };
      }
      const action = typeof input.action === "string" ? input.action : null;
      const handler = action && Object.prototype.hasOwnProperty.call(commands, action) ? commands[action] : null;
      if (!handler) return { ok: false, code: "unknown_action" };
      const db = openDb2(cur.dbRoot ?? null);
      try {
        if (!cur.initialized) {
          if (setup) setup(db);
          if (policies) applyRls(db, policies);
        }
        const run = typeof handler === "function" ? handler : handler.run;
        const out = run(db, input, tx, ctx);
        if (out && out.ok === false) return out;
        const next = withContent(db, cur, content, input);
        return {
          ok: true,
          state: { ...next, dbRoot: db.commit(), initialized: true },
          ...out && Array.isArray(out.events) ? { events: out.events } : {}
        };
      } catch (err) {
        if (err && err.__chronologReject === true) {
          return { ok: false, code: err.code || "rejected", ...err.detail !== void 0 ? { detail: err.detail } : {} };
        }
        const msg = String(err && err.message ? err.message : err);
        const rls = /rls_denied:[A-Za-z0-9_]+:(?:insert|update|delete)/.exec(msg);
        return { ok: false, code: rls ? rls[0] : "sql:error", detail: msg };
      } finally {
        db.close();
      }
    },
    query(state, input, ctx) {
      const cur = state && typeof state === "object" ? state : { dbRoot: null, initialized: false };
      const qObj = input && typeof input === "object" && !Array.isArray(input) ? input : {};
      const qName = typeof qObj.query === "string" ? qObj.query : typeof qObj.sql === "string" ? "sql" : null;
      if (qName && Object.prototype.hasOwnProperty.call(queries, qName)) {
        const qHandler = queries[qName];
        const run = typeof qHandler === "function" ? qHandler : qHandler.run;
        return withDb(cur.dbRoot, (db) => run(db, qObj, ctx));
      }
      if (qName === "sql" && typeof qObj.sql === "string") {
        return withDb(cur.dbRoot, (db) => {
          const res = db.query(qObj.sql, Array.isArray(qObj.params) ? qObj.params : []);
          return qObj.format === "objects" ? { columns: res.columns, rows: rowsToObjects(res) } : res;
        });
      }
      if (qName === "tables") {
        return withDb(cur.dbRoot, (db) => {
          const res = db.query("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_rls_%' ORDER BY name", []);
          return { dbRoot: cur.dbRoot, tables: res.rows.map((r) => ({ name: r[0], type: r[1] })) };
        });
      }
      if (qName === "schema") {
        return withDb(cur.dbRoot, (db) => {
          const res = db.query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name", []);
          const objects = res.rows.map((r) => ({ type: r[0], name: r[1], table: r[2], sql: r[3] }));
          const tables = [];
          for (const obj of objects) {
            if (obj.type !== "table" && obj.type !== "view" || String(obj.name).startsWith("_rls_")) continue;
            let columns = [];
            try {
              const info = db.query('SELECT * FROM "' + String(obj.name).replace(/"/g, '""') + '" LIMIT 0', []);
              columns = Array.isArray(info.columns) ? info.columns.slice() : [];
            } catch {
            }
            tables.push({ name: obj.name, type: obj.type, owner: null, columns, rls: getOwn(policies, obj.name) ?? null });
          }
          return { dbRoot: cur.dbRoot, schemaVersion: 1, policies: policies || {}, allowUserDdl: false, userOwnedObjects: {}, tables, objects };
        });
      }
      return { dbRoot: cur.dbRoot, initialized: Boolean(cur.initialized) };
    },
    describe() {
      return {
        commands: Object.entries(commands).map(([name, entry]) => ({
          name,
          description: entry && entry.description || "",
          input: entry && entry.input || { type: "object", properties: {} },
          ...entry && entry.needs !== void 0 ? { needs: entry.needs } : {}
        })),
        queries: [
          ...Object.entries(queries).map(([name, entry]) => ({
            name,
            description: entry && entry.description || "",
            input: entry && entry.input || { type: "object", properties: {} }
          })),
          // The built-in introspection queries, unless the application defines its own of that name.
          ...[
            { name: "sql", description: "Execute a read-only SQL query.", input: { type: "object", properties: { sql: { type: "string" }, params: { type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }] } }, format: { type: "string", enum: ["rows", "objects"] } }, required: ["sql"] } },
            { name: "schema", description: "Inspect SQLite-CAS schema tables and RLS policies.", input: { type: "object", properties: {} } },
            { name: "tables", description: "List user tables and views.", input: { type: "object", properties: {} } }
          ].filter((entry) => !Object.prototype.hasOwnProperty.call(queries, entry.name))
        ]
      };
    }
  };
}
function defineSqlReducer(spec) {
  return componentProgram(defineSqlComponent(spec));
}
export {
  defineSqlComponent,
  defineSqlReducer,
  rowsToObjects,
  withContent,
  withDb
};
`;export{e as default};
