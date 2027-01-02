import"./tab-VAHTDZ3G.js";var e=`// chronolog/sql release 7 0d09ef226066e725a8af36da0e61388ef4088ebec5118e7761082ae4b90434f8
// packages/materializer/src/std/programs/sql.mjs
import { componentProgram } from "chronolog/reducer";
import { sha256 } from "chronolog:crypto";
import { openDb as openDb2 } from "chronolog:sqlite";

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

// packages/materializer/src/std/programs/shared/sqlite-db.mjs
import { openDb } from "chronolog:sqlite";
function rowsToObjects(res) {
  return (res.rows || []).map((row) => {
    const obj = {};
    for (let i = 0; i < res.columns.length; i++) obj[res.columns[i]] = row[i];
    return obj;
  });
}

// packages/materializer/src/std/programs/sql.mjs
import { applyRls, enableAuditLog, ensureConflictsTable, getOwnedTables, queryAuditHistory, recordConflict, recordTableOwners, stampRowOp } from "chronolog/rls";

// packages/canonical/src/own-key.ts
function getOwn(record, key) {
  return record !== void 0 && Object.hasOwn(record, key) ? record[key] : void 0;
}

// packages/materializer/src/std/programs/sql.mjs
function extractTouchedTables(sql) {
  const out = [];
  const re = /(?:INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO|UPDATE\\s+(?:OR\\s+\\w+\\s+)?|DELETE\\s+FROM|CREATE\\s+(?:VIRTUAL\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?|ALTER\\s+TABLE|DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?)\\s+["']?([A-Za-z_][A-Za-z0-9_]*)["']?/gi;
  let m;
  while ((m = re.exec(String(sql))) !== null) {
    if (m[1] && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}
function normalizeSqlState(state, config) {
  const cfg = config && typeof config === "object" ? config : {};
  const s = state && typeof state === "object" ? state : {};
  return {
    dbRoot: typeof s.dbRoot === "string" ? s.dbRoot : null,
    schemaVersion: Number.isSafeInteger(s.schemaVersion) ? s.schemaVersion : 0,
    policies: s.policies && typeof s.policies === "object" && !Array.isArray(s.policies) ? { ...s.policies } : {},
    allowUserDdl: s.allowUserDdl !== void 0 ? Boolean(s.allowUserDdl) : cfg.allowUserDdl !== false,
    ...s.contentColumns ? { contentColumns: s.contentColumns } : {},
    ...s.content ? { content: s.content } : {}
  };
}
function wantedColumns(cur, input) {
  const wanted = { ...cur.contentColumns, ...input };
  for (const table of Object.keys(wanted)) if (wanted[table] === null) delete wanted[table];
  return contentColumns(wanted);
}
function written(db, cur, columns, input) {
  const next = withContent(db, cur, columns, input);
  return { ...next, dbRoot: db.commit() };
}
function normalizeStatement(stmt) {
  if (typeof stmt === "string") return { sql: stmt, params: [] };
  if (stmt && typeof stmt === "object" && typeof stmt.sql === "string") {
    return { sql: stmt.sql, params: Array.isArray(stmt.params) ? stmt.params : [] };
  }
  return null;
}
function quoteSqlIdent(name) {
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error("SQL_INVALID_IDENTIFIER:" + String(name));
  }
  return '"' + name + '"';
}
function buildWhereClause(whereObj) {
  if (!whereObj || typeof whereObj !== "object" || Array.isArray(whereObj)) {
    throw new Error("PRECONDITION_WHERE_INVALID");
  }
  const keys = Object.keys(whereObj).sort();
  if (keys.length === 0) throw new Error("PRECONDITION_WHERE_EMPTY");
  const clauses = [];
  const params = [];
  for (const k of keys) {
    const val = whereObj[k];
    if (val === null) {
      clauses.push(quoteSqlIdent(k) + " IS NULL");
    } else {
      clauses.push(quoteSqlIdent(k) + " = ?");
      params.push(val);
    }
  }
  return { clause: clauses.join(" AND "), params };
}
function checkPreconditions(db, preconditions) {
  if (!Array.isArray(preconditions)) return { ok: true };
  for (let i = 0; i < preconditions.length; i++) {
    const pre = preconditions[i];
    if (!pre || typeof pre !== "object") {
      return { ok: false, code: "sql:invalid_precondition", detail: "Precondition " + i + " invalid" };
    }
    const failCode = typeof pre.code === "string" && pre.code.length > 0 ? pre.code : "sql:precondition_failed";
    if (pre.kind === "based_on_row") {
      try {
        const qTable = quoteSqlIdent(pre.table);
        const { clause, params } = buildWhereClause(pre.where);
        const res2 = db.query("SELECT _last_op_id FROM " + qTable + " WHERE " + clause, params);
        if (pre.lastOpId === null) {
          if (res2.rows.length > 0) {
            return { ok: false, code: failCode === "sql:precondition_failed" ? "sql:row_already_exists" : failCode, detail: "Expected row to not exist in " + pre.table };
          }
          continue;
        }
        if (res2.rows.length !== 1) {
          return { ok: false, code: failCode === "sql:precondition_failed" ? "sql:row_missing" : failCode, detail: "Expected 1 row in " + pre.table + ", got " + res2.rows.length };
        }
        if (res2.rows[0][0] !== pre.lastOpId) {
          return { ok: false, code: failCode === "sql:precondition_failed" ? "sql:row_modified" : failCode, detail: "Row in " + pre.table + " modified (expected op " + pre.lastOpId + ", got " + String(res2.rows[0][0]) + ")" };
        }
        continue;
      } catch (err) {
        return { ok: false, code: failCode, detail: String(err && err.message ? err.message : err) };
      }
    }
    if (pre.kind === "row_matches") {
      try {
        const qTable = quoteSqlIdent(pre.table);
        const { clause, params } = buildWhereClause(pre.where);
        const expectObj = pre.expect && typeof pre.expect === "object" && !Array.isArray(pre.expect) ? pre.expect : null;
        if (!expectObj) return { ok: false, code: "sql:invalid_precondition", detail: "row_matches requires expect object" };
        const cols = Object.keys(expectObj).sort();
        if (cols.length === 0) return { ok: false, code: "sql:invalid_precondition", detail: "row_matches expect empty" };
        const sel = cols.map(quoteSqlIdent).join(", ");
        const res2 = db.query("SELECT " + sel + " FROM " + qTable + " WHERE " + clause, params);
        if (res2.rows.length !== 1) {
          return { ok: false, code: failCode, detail: "Expected 1 matching row in " + pre.table + ", got " + res2.rows.length };
        }
        for (let c = 0; c < cols.length; c++) {
          const actual = res2.rows[0][c];
          const expected = expectObj[cols[c]];
          if (JSON.stringify(actual) !== JSON.stringify(expected)) {
            return { ok: false, code: failCode, detail: "Column " + cols[c] + " expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual) };
          }
        }
        continue;
      } catch (err) {
        return { ok: false, code: failCode, detail: String(err && err.message ? err.message : err) };
      }
    }
    if (typeof pre.sql !== "string") {
      return { ok: false, code: "sql:invalid_precondition", detail: "Precondition " + i + " missing sql" };
    }
    let res;
    try {
      res = db.query(pre.sql, Array.isArray(pre.params) ? pre.params : []);
    } catch (err) {
      return { ok: false, code: failCode, detail: String(err && err.message ? err.message : err) };
    }
    const exp = pre.expect;
    if (exp === void 0 || exp === null) {
      const ok = res.rows.length > 0 && Boolean(res.rows[0][0]);
      if (!ok) return { ok: false, code: failCode, detail: "Precondition " + i + " evaluated falsy" };
      continue;
    }
    if (typeof exp !== "object") {
      return { ok: false, code: "sql:invalid_precondition", detail: "Precondition " + i + " expect must be an object" };
    }
    if (exp.exists !== void 0) {
      const hasRows = res.rows.length > 0;
      if (hasRows !== Boolean(exp.exists)) {
        return { ok: false, code: failCode, detail: "Expected exists=" + Boolean(exp.exists) + ", got " + hasRows };
      }
    }
    if (exp.rowCount !== void 0 && res.rows.length !== exp.rowCount) {
      return { ok: false, code: failCode, detail: "Expected rowCount " + exp.rowCount + ", got " + res.rows.length };
    }
    if (exp.minRows !== void 0 && res.rows.length < exp.minRows) {
      return { ok: false, code: failCode, detail: "Expected minRows " + exp.minRows + ", got " + res.rows.length };
    }
    if (exp.maxRows !== void 0 && res.rows.length > exp.maxRows) {
      return { ok: false, code: failCode, detail: "Expected maxRows " + exp.maxRows + ", got " + res.rows.length };
    }
    if (exp.firstValue !== void 0) {
      const actual = res.rows.length > 0 ? res.rows[0][0] : void 0;
      if (JSON.stringify(actual) !== JSON.stringify(exp.firstValue)) {
        return { ok: false, code: failCode, detail: "Expected firstValue " + JSON.stringify(exp.firstValue) + ", got " + JSON.stringify(actual) };
      }
    }
    if (exp.equals !== void 0) {
      if (JSON.stringify(res.rows) !== JSON.stringify(exp.equals)) {
        return { ok: false, code: failCode, detail: "Precondition " + i + " rows mismatch" };
      }
    }
  }
  return { ok: true };
}
function extractSqlErrorCode(err) {
  const msg = String(err && err.message ? err.message : err);
  const rls = /rls_denied:[A-Za-z0-9_]+:(?:insert|update|delete)/.exec(msg);
  if (rls) return rls[0];
  if (/not authorized|AUTHORIZER/i.test(msg)) return "sql:not_authorized";
  if (/UNIQUE constraint|PRIMARY KEY/i.test(msg)) return "sql:constraint_unique";
  if (/FOREIGN KEY constraint/i.test(msg)) return "sql:constraint_fk";
  if (/CHECK constraint/i.test(msg)) return "sql:constraint_check";
  if (/NOT NULL constraint/i.test(msg)) return "sql:constraint_not_null";
  return "sql:error";
}
function normalizeEvents(events) {
  if (!Array.isArray(events)) return [];
  const out = [];
  for (const ev of events) {
    if (ev && typeof ev === "object" && typeof ev.topic === "string" && ev.topic.length > 0) {
      out.push({ topic: ev.topic, payload: ev.payload === void 0 ? null : ev.payload });
    }
  }
  return out;
}
function mergeRlsPolicies(existing, incoming) {
  const next = { ...existing };
  const toApply = {};
  for (const [table, rule] of Object.entries(incoming)) {
    if (rule === null) {
      delete next[table];
      toApply[table] = { insert: null, update: null, delete: null };
      continue;
    }
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
      throw new Error("RLS_POLICIES_INVALID");
    }
    const merged2 = { ...getOwn(existing, table), ...rule };
    const clean = {};
    for (const op of ["insert", "update", "delete"]) {
      if (merged2[op] !== void 0 && merged2[op] !== null) clean[op] = merged2[op];
    }
    if (Object.keys(clean).length === 0) delete next[table];
    else next[table] = clean;
    toApply[table] = {
      insert: merged2.insert ?? null,
      update: merged2.update ?? null,
      delete: merged2.delete ?? null
    };
  }
  return { nextPolicies: next, toApply };
}
var sqlDatabaseComponent = {
  reduce(state, tx, ctx) {
    const cur = normalizeSqlState(state, ctx.config);
    const input = tx.payload;
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, code: "invalid_input" };
    }
    const word = adminWord(ctx.config);
    if (word === null) return { ok: false, code: "sql:invalid_policy" };
    const action = typeof input.action === "string" ? input.action : "exec";
    if (action === "setConfig") {
      const next = {
        ...cur,
        ...input.allowUserDdl === void 0 ? {} : { allowUserDdl: Boolean(input.allowUserDdl) }
      };
      return { ok: true, state: next, events: normalizeEvents(input.events) };
    }
    if (action === "setRls" || action === "setPolicies") {
      if (!input.policies || typeof input.policies !== "object" || Array.isArray(input.policies)) {
        return { ok: false, code: "rls:invalid_policies" };
      }
      const db = openDb2(cur.dbRoot);
      try {
        const { nextPolicies, toApply } = mergeRlsPolicies(cur.policies, input.policies);
        applyRls(db, toApply);
        const dbRoot = db.commit();
        return {
          ok: true,
          state: { ...cur, dbRoot, policies: nextPolicies },
          events: normalizeEvents(input.events).concat([{ topic: "sql.rls_updated", payload: { tables: Object.keys(input.policies) } }])
        };
      } catch (err) {
        return { ok: false, code: extractSqlErrorCode(err), detail: String(err && err.message ? err.message : err) };
      } finally {
        db.close();
      }
    }
    if (action === "migrate") {
      const statements = Array.isArray(input.statements) ? input.statements : [];
      const db = openDb2(cur.dbRoot);
      try {
        const preCheck = checkPreconditions(db, input.preconditions);
        if (!preCheck.ok) {
          if (input.onPreconditionFailed === "record_conflict") {
            recordConflict(db, tx, preCheck);
            const dbRoot = db.commit();
            return {
              ok: true,
              state: { ...cur, dbRoot },
              events: [{ topic: "sql.conflict_recorded", payload: { opId: tx.opId, code: preCheck.code, detail: preCheck.detail || null } }]
            };
          }
          return preCheck;
        }
        for (const rawStmt of statements) {
          const stmt = normalizeStatement(rawStmt);
          if (!stmt) return { ok: false, code: "sql:invalid_statement" };
          db.exec(stmt.sql, stmt.params, { mode: "admin" });
        }
        let nextPolicies = cur.policies;
        if (input.policies && typeof input.policies === "object" && !Array.isArray(input.policies)) {
          const merged2 = mergeRlsPolicies(cur.policies, input.policies);
          applyRls(db, merged2.toApply);
          nextPolicies = merged2.nextPolicies;
        }
        if (Array.isArray(input.stampTables) && input.stampTables.length > 0) {
          stampRowOp(db, input.stampTables, { updatedAt: input.stampUpdatedAt === true });
        }
        if (Array.isArray(input.auditTables) && input.auditTables.length > 0) {
          enableAuditLog(db, input.auditTables);
        }
        const postCheck = checkPreconditions(db, input.postconditions);
        if (!postCheck.ok) return postCheck;
        const columns = wantedColumns(cur, input.content);
        if (columns === null) return { ok: false, code: "sql:invalid_content" };
        const schemaVersion = Number.isSafeInteger(input.schemaVersion) ? input.schemaVersion : cur.schemaVersion + 1;
        const allowUserDdl = input.allowUserDdl === void 0 ? cur.allowUserDdl : Boolean(input.allowUserDdl);
        return {
          ok: true,
          state: { ...written(db, cur, columns, input), schemaVersion, policies: nextPolicies, allowUserDdl },
          events: normalizeEvents(input.events).concat([{ topic: "sql.migrated", payload: { schemaVersion } }])
        };
      } catch (err) {
        return { ok: false, code: extractSqlErrorCode(err), detail: String(err && err.message ? err.message : err) };
      } finally {
        db.close();
      }
    }
    if (action === "applyFrom") {
      if (!Array.isArray(input.commands)) return { ok: false, code: "invalid_input" };
      let next = state;
      const events = [];
      for (const [i, c] of input.commands.entries()) {
        if (!c || typeof c.command !== "string" || c.command === "applyFrom") return { ok: false, code: "invalid_input" };
        const out = sqlDatabaseComponent.reduce(next, { ...tx, opId: sha256(tx.opId + ":" + i), payload: { ...c.arguments || {}, action: c.command } }, ctx);
        if (!out || out.ok !== true) return out || { ok: false, code: "sql:rejected" };
        next = out.state;
        if (Array.isArray(out.events)) for (const e of out.events) events.push(e);
      }
      return { ok: true, state: next === null || next === void 0 ? cur : next, events };
    }
    if (action === "exec") {
      const mode = input.mode === "admin" ? "admin" : "user";
      if (mode === "admin") ctx.need(word);
      const statements = Array.isArray(input.statements) ? input.statements : typeof input.sql === "string" ? [{ sql: input.sql, params: Array.isArray(input.params) ? input.params : [] }] : null;
      if (!statements || statements.length === 0 && !Array.isArray(input.preconditions)) {
        return { ok: false, code: "sql:statements_required" };
      }
      const db = openDb2(cur.dbRoot);
      try {
        const preCheck = checkPreconditions(db, input.preconditions);
        if (!preCheck.ok) {
          if (input.onPreconditionFailed === "record_conflict") {
            recordConflict(db, tx, preCheck);
            const dbRoot2 = db.commit();
            return {
              ok: true,
              state: { ...cur, dbRoot: dbRoot2 },
              events: [{ topic: "sql.conflict_recorded", payload: { opId: tx.opId, code: preCheck.code, detail: preCheck.detail || null } }]
            };
          }
          return preCheck;
        }
        let owned = mode === "user" && cur.allowUserDdl ? getOwnedTables(db, tx.author) : null;
        const touchedSet = /* @__PURE__ */ new Set();
        for (const rawStmt of statements) {
          const stmt = normalizeStatement(rawStmt);
          if (!stmt) return { ok: false, code: "sql:invalid_statement" };
          for (const tbl of extractTouchedTables(stmt.sql)) touchedSet.add(tbl);
          const execOpts = mode === "admin" ? { mode: "admin" } : cur.allowUserDdl ? {
            mode: "user",
            ddl: {
              createTable: true,
              alterTable: owned,
              dropTable: owned,
              indexOn: owned,
              createView: true,
              dropView: owned
            }
          } : { mode: "user" };
          const res = db.exec(stmt.sql, stmt.params, execOpts);
          const created = (res.createdTables || []).concat(res.createdViews || []);
          const dropped = (res.droppedTables || []).concat(res.droppedViews || []);
          for (const tbl of created) touchedSet.add(tbl);
          for (const tbl of dropped) touchedSet.add(tbl);
          if (mode === "user" && cur.allowUserDdl && (created.length > 0 || dropped.length > 0)) {
            recordTableOwners(db, created, dropped, tx.author);
            owned = getOwnedTables(db, tx.author);
          }
        }
        const postCheck = checkPreconditions(db, input.postconditions);
        if (!postCheck.ok) return postCheck;
        const columns = wantedColumns(cur, input.content);
        if (columns === null || mode === "user" && Object.keys(input.content ?? {}).some((table) => !owned?.includes(table))) return { ok: false, code: "sql:invalid_content" };
        const next = written(db, cur, columns, input), { dbRoot } = next;
        const touchedTables = Array.from(touchedSet).sort();
        const baseEvents = normalizeEvents(input.events);
        const events = touchedTables.length > 0 ? baseEvents.concat([{ topic: "sql.tables_changed", payload: { tables: touchedTables, dbRoot } }]) : baseEvents;
        return { ok: true, state: next, events };
      } catch (err) {
        return { ok: false, code: extractSqlErrorCode(err), detail: String(err && err.message ? err.message : err) };
      } finally {
        db.close();
      }
    }
    if (action === "resolveConflict") {
      if (typeof input.opId !== "string" || input.opId.length === 0) return { ok: false, code: "sql:invalid_conflict_id" };
      const db = openDb2(cur.dbRoot);
      try {
        ensureConflictsTable(db);
        const existing = db.query("SELECT author FROM _chronolog_conflicts WHERE op_id = ?", [input.opId]);
        if (existing.rows.length === 0) return { ok: false, code: "sql:conflict_not_found" };
        if (existing.rows[0][0] !== tx.author && !ctx.can(word)) return { ok: false, code: "conflict_owner_or_admin_required" };
        db.exec(
          "UPDATE _chronolog_conflicts SET resolved = 1, resolution = ? WHERE op_id = ?",
          [typeof input.resolution === "string" ? input.resolution : "resolved", input.opId],
          { mode: "admin" }
        );
        const dbRoot = db.commit();
        return {
          ok: true,
          state: { ...cur, dbRoot },
          events: normalizeEvents(input.events).concat([{ topic: "sql.conflict_resolved", payload: { opId: input.opId } }])
        };
      } catch (err) {
        return { ok: false, code: extractSqlErrorCode(err), detail: String(err && err.message ? err.message : err) };
      } finally {
        db.close();
      }
    }
    return { ok: false, code: "unknown_action" };
  },
  query(state, input, ctx) {
    const cur = normalizeSqlState(state, ctx.config);
    if (input === null || input === void 0) {
      return {
        dbRoot: cur.dbRoot,
        schemaVersion: cur.schemaVersion,
        policies: cur.policies,
        allowUserDdl: cur.allowUserDdl
      };
    }
    const kind = typeof input === "object" ? typeof input.query === "string" ? input.query : typeof input.sql === "string" ? "sql" : null : null;
    if (kind === "sql" && typeof input.sql === "string") {
      const db = openDb2(cur.dbRoot);
      try {
        const res = db.query(input.sql, Array.isArray(input.params) ? input.params : []);
        return input.format === "objects" ? { columns: res.columns, rows: rowsToObjects(res) } : res;
      } finally {
        db.close();
      }
    }
    if (kind === "audit") {
      const db = openDb2(cur.dbRoot);
      try {
        return { dbRoot: cur.dbRoot, audit: queryAuditHistory(db, input || {}) };
      } finally {
        db.close();
      }
    }
    if (kind === "conflicts") {
      const db = openDb2(cur.dbRoot);
      try {
        const hasTable = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_chronolog_conflicts'", []);
        if (hasTable.rows.length === 0) return { dbRoot: cur.dbRoot, conflicts: [] };
        const unresolvedOnly = input && input.unresolvedOnly !== false;
        if (input.opId !== void 0 && (typeof input.opId !== "string" || !/^[0-9a-f]{64}$/.test(input.opId))) ctx.reject("sql:invalid_conflict_id");
        const clauses = [];
        const params = [];
        if (unresolvedOnly) clauses.push("resolved = 0");
        if (input.opId !== void 0) {
          clauses.push("op_id = ?");
          params.push(input.opId);
        }
        const sql = "SELECT op_id, author, author_time, code, detail, payload_json, resolved, resolution FROM _chronolog_conflicts" + (clauses.length ? " WHERE " + clauses.join(" AND ") : "") + " ORDER BY author_time DESC";
        const res = db.query(sql, params);
        return {
          dbRoot: cur.dbRoot,
          conflicts: res.rows.map((r) => ({
            opId: r[0],
            author: r[1],
            authorTimeMs: r[2],
            code: r[3],
            detail: r[4],
            payload: JSON.parse(String(r[5] || "null")),
            resolved: Boolean(r[6]),
            resolution: r[7]
          }))
        };
      } finally {
        db.close();
      }
    }
    if (kind === "tables") {
      const db = openDb2(cur.dbRoot);
      try {
        const res = db.query("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_rls_%' ORDER BY name", []);
        return { dbRoot: cur.dbRoot, tables: res.rows.map((r) => ({ name: r[0], type: r[1] })) };
      } finally {
        db.close();
      }
    }
    if (kind === "schema") {
      const db = openDb2(cur.dbRoot);
      try {
        const res = db.query("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name", []);
        const objects = res.rows.map((r) => ({ type: r[0], name: r[1], table: r[2], sql: r[3] }));
        const owners = {};
        const hasOwners = objects.some((o) => o.type === "table" && o.name === "_rls_table_owners");
        if (hasOwners) {
          const ownRes = db.query("SELECT name, owner FROM _rls_table_owners ORDER BY name", []);
          for (const row of ownRes.rows) owners[String(row[0])] = String(row[1]);
        }
        const tables = [];
        for (const obj of objects) {
          if (obj.type !== "table" && obj.type !== "view" || String(obj.name).startsWith("_rls_")) continue;
          const quoted = '"' + String(obj.name).replace(/"/g, '""') + '"';
          let columns = [];
          try {
            const info = db.query("SELECT * FROM " + quoted + " LIMIT 0", []);
            columns = Array.isArray(info.columns) ? info.columns.slice() : [];
          } catch {
          }
          tables.push({
            name: obj.name,
            type: obj.type,
            owner: Object.prototype.hasOwnProperty.call(owners, obj.name) ? owners[obj.name] : null,
            columns,
            rls: Object.prototype.hasOwnProperty.call(cur.policies, obj.name) ? cur.policies[obj.name] : null
          });
        }
        return {
          dbRoot: cur.dbRoot,
          schemaVersion: cur.schemaVersion,
          policies: cur.policies,
          content: cur.contentColumns ?? {},
          allowUserDdl: cur.allowUserDdl,
          userOwnedObjects: owners,
          tables,
          objects
        };
      } finally {
        db.close();
      }
    }
    return {
      dbRoot: cur.dbRoot,
      schemaVersion: cur.schemaVersion,
      policies: cur.policies,
      allowUserDdl: cur.allowUserDdl
    };
  },
  describe(_state, ctx) {
    const text = { type: "string" };
    const boolean = { type: "boolean" };
    const integer = { type: "integer", minimum: 0 };
    const scalar = { anyOf: [text, { type: "number" }, boolean, { type: "null" }] };
    const nullableText = { anyOf: [text, { type: "null" }] };
    const hash = { type: "string", pattern: "^[0-9a-f]{64}$" };
    const object = (properties, required = []) => ({ type: "object", properties, required });
    const array = (items) => ({ type: "array", items });
    const row = { ...object({}), additionalProperties: scalar };
    const params = array(scalar);
    const statements = array({ anyOf: [text, object({ sql: text, params }, ["sql"])] });
    const events = array(object({ topic: text, payload: true }, ["topic"]));
    const content = { ...object({}), description: "By table, the columns whose values name content, which is kept as long as a row names it; null: none any more.", additionalProperties: { anyOf: [array(text), { type: "null" }] } };
    const policies = { ...object({}), additionalProperties: { anyOf: [
      object({ insert: nullableText, update: nullableText, delete: nullableText }),
      { type: "null" }
    ] } };
    const expectation = object({ exists: boolean, rowCount: integer, minRows: integer, maxRows: integer, firstValue: scalar, equals: array(array(scalar)) });
    const condition = { anyOf: [
      object({ sql: text, params, code: text, expect: expectation }, ["sql"]),
      object({ kind: { type: "string", enum: ["based_on_row"] }, table: text, where: row, lastOpId: nullableText, code: text }, ["kind", "table", "where", "lastOpId"]),
      object({ kind: { type: "string", enum: ["row_matches"] }, table: text, where: row, expect: row, code: text }, ["kind", "table", "where", "expect"])
    ] };
    const transaction = {
      statements,
      preconditions: array(condition),
      postconditions: array(condition),
      events,
      onPreconditionFailed: { type: "string", enum: ["record_conflict"] }
    };
    return withAdminWord({
      commands: [
        {
          name: "exec",
          description: "Execute a deterministic SQL transaction with atomic guards and write RLS. \`mode: admin\` needs \`bind\`.",
          input: object({ ...transaction, mode: { type: "string", enum: ["user", "admin"] }, sql: text, params, content })
        },
        {
          name: "migrate",
          needs: "bind",
          description: "Run DDL, RLS policy, audit and row-stamp migrations atomically.",
          input: object({ ...transaction, policies, schemaVersion: integer, allowUserDdl: boolean, stampTables: array(text), stampUpdatedAt: boolean, auditTables: array(text), content })
        },
        { name: "setRls", needs: "bind", description: "Update table write policies.", input: object({ policies, events }, ["policies"]) },
        { name: "setPolicies", needs: "bind", description: "The same as \`setRls\`.", input: object({ policies, events }, ["policies"]) },
        { name: "setConfig", needs: "bind", description: "Update SQL topic configuration.", input: object({ allowUserDdl: boolean, events }) },
        { name: "resolveConflict", description: "Resolve a recorded conflict as its author, or as who may \`bind\`.", input: object({ opId: hash, resolution: text, events }, ["opId"]) },
        { name: "applyFrom", description: "What another topic of this domain sends (\`applies\`): only the fold hands it over", input: object({ commands: array(true) }, ["commands"]) }
      ],
      queries: [
        { name: "sql", description: "Execute a read-only SQL query.", input: object({ sql: text, params, format: { type: "string", enum: ["rows", "objects"] } }, ["sql"]) },
        { name: "tables", description: "List user tables and views.", input: object({}) },
        { name: "schema", description: "Inspect schema objects, roots and active write policies.", input: object({}) },
        { name: "audit", description: "Read the persisted SQL audit trail.", input: object({ table: text, opId: hash, limit: { type: "integer", minimum: 1, maximum: 500 } }) },
        { name: "conflicts", description: "Read recorded conflicts, optionally by exact operation identity.", input: object({ opId: hash, unresolvedOnly: boolean }) }
      ]
    }, ctx);
  }
};
var sqlDatabase = componentProgram(sqlDatabaseComponent);
var sql_default = sqlDatabase;
export {
  sql_default as default,
  sqlDatabase,
  sqlDatabaseComponent
};
`;export{e as default};
