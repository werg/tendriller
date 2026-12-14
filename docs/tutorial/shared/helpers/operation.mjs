// SPDX-License-Identifier: MIT
// Portable planning data (`chronolog/operation/v1`): operations with reads, writes, dependencies and
// effects, planned into one speculative order, invalidated by changed keys, merged field by field.
// A plan describes work. Only a signed submission and the log's own inspection establish what
// actually happened. (Chronolog's v2 application stack carried these; the page log does not, so
// the kit keeps them.)
function record(value) {
  return typeof value === 'object' && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
// Reject values that JSON would silently drop, coerce or invoke. Property order is stable even if
// the operation arrived through a different transport.
function snapshot(value, depth = 0) {
  if (depth > 64) throw TypeError('operation: depth exceeded');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value;
  const array = Array.isArray(value);
  if (!array && !record(value)) throw TypeError('operation: JSON data required');
  const keys = Object.keys(value);
  if (Reflect.ownKeys(value).length !== keys.length + Number(array) || array && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) {
    throw TypeError('operation: expected plain data');
  }
  const get = (key) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field || !('value' in field)) throw TypeError('operation: expected data property');
    return snapshot(field.value, depth + 1);
  };
  return Object.freeze(array ? keys.map(get) : Object.fromEntries(keys.sort().map((key) => [key, get(key)])));
}
function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096;
}
/** A plan's operation (`chronolog/operation/v1`): frozen plain data, ids checked, no self-dependency. */
export function operation(input) {
  if (!record(input)) throw TypeError('operation: expected an object');
  const { id, scope, basis, intent, reads = {}, writes = [], dependsOn = [], effects = [] } = input;
  if ('format' in input && input.format !== 'chronolog/operation/v1') throw TypeError('operation: invalid format');
  const copy = snapshot({ id, scope, basis, intent, reads, writes, dependsOn, effects, format: 'chronolog/operation/v1' });
  if (!identifier(id) || !identifier(scope) || !record(copy.reads) || Object.entries(copy.reads).some(([k, v]) => !identifier(k) || v !== null && !identifier(v)) || [copy.writes, copy.dependsOn, copy.effects].some((list) => !Array.isArray(list) || !list.every(identifier) || new Set(list).size !== list.length) || copy.dependsOn.includes(id)) throw TypeError('operation: invalid identity or dependencies');
  return copy;
}
/** What the log says of a planned operation, from its inspection: unknown, excluded, pending, provisional, conflicted, accepted or rejected. */
export function operationStatus(task, inspection) {
  if (!inspection || task.scope !== inspection.applicationId || task.id !== inspection.operationId) return 'unknown';
  if (task.author !== void 0 && task.author !== inspection.author || task.opId !== void 0 && task.opId !== inspection.opId) return 'unknown';
  if (inspection.excluded) return 'excluded';
  if (!inspection.materialized) return 'pending';
  if (!inspection.finalized) return 'provisional';
  if (inspection.materialized.conflictRecorded) return 'conflicted';
  return inspection.materialized.outcome;
}
/** A dependency graph describes a single speculative cut, never the log's ordering policy. */
export function planOperations(inputs) {
  const tasks = /* @__PURE__ */ new Map();
  for (const input of inputs) {
    const task = operation(input);
    if (task.scope !== inputs[0]?.scope) throw Error('operation: mixed scopes');
    const existing = tasks.get(task.id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(task)) throw Error('operation: id reused');
    tasks.set(task.id, task);
  }
  const waiting = /* @__PURE__ */ new Map();
  const children = /* @__PURE__ */ new Map();
  const ready = [];
  for (const id of [...tasks.keys()].sort()) {
    const deps = tasks.get(id).dependsOn;
    if (!deps.length) ready.push(id);
    waiting.set(id, deps.length);
    for (const dep of deps) {
      if (!tasks.has(dep)) throw Error('operation: missing dependency');
      const list = children.get(dep) ?? [];
      list.push(id);
      children.set(dep, list);
    }
  }
  const ordered = [];
  const writers = /* @__PURE__ */ new Map();
  const readers = /* @__PURE__ */ new Map();
  const effects = /* @__PURE__ */ new Set();
  for (const id of ready) {
    const task = tasks.get(id);
    const needed = /* @__PURE__ */ new Map();
    for (const key of task.effects) {
      if (effects.has(key)) throw Error('operation: duplicate effect ' + key);
      effects.add(key);
    }
    const writes = new Set(task.writes);
    for (const key of /* @__PURE__ */ new Set([...Object.keys(task.reads), ...task.writes])) {
      const writer = writers.get(key);
      if (writer !== void 0) needed.set(writer, key);
      const list = readers.get(key) ?? [];
      if (writes.has(key)) {
        for (const reader of list) needed.set(reader, key);
        readers.delete(key);
        writers.set(key, id);
      } else {
        list.push(id);
        readers.set(key, list);
      }
    }
    if (needed.size) {
      const prior = new Set(task.dependsOn);
      for (const key of prior) {
        needed.delete(key);
        if (!needed.size) break;
        for (const dep of tasks.get(key).dependsOn) prior.add(dep);
      }
      if (needed.size) throw Error('operation: unordered access to ' + needed.values().next().value);
    }
    ordered.push(task);
    for (const child of children.get(id) ?? []) {
      const count = waiting.get(child) - 1;
      waiting.set(child, count);
      if (!count) ready.push(child);
    }
  }
  if (ordered.length !== tasks.size) throw Error('operation: dependency cycle');
  return Object.freeze(ordered);
}
/** A missing dependency may already have settled outside this partial graph. */
export function invalidated(tasks, changedKeys, rejectedIds = []) {
  const changed = new Set(changedKeys);
  const stale = new Set(rejectedIds);
  const children = /* @__PURE__ */ new Map();
  for (const task of tasks) {
    if (task.scope !== tasks[0]?.scope) throw Error('operation: mixed scopes');
    if (Object.keys(task.reads).some((key) => changed.has(key))) stale.add(task.id);
    for (const dep of task.dependsOn) {
      const ids = children.get(dep) ?? [];
      ids.push(task.id);
      children.set(dep, ids);
    }
  }
  for (const id of stale) for (const child of children.get(id) ?? []) stale.add(child);
  return stale;
}
/**
 * Three-way merge for independent fields and fixed-coordinate arrays only. Variable length
 * sequences need an adapter with stable object identities. Conflict paths are JSON pointers;
 * callers must retain the original proposal.
 */
export function mergeFields(base, mine, theirs) {
  const conflicts = [];
  const absent = /* @__PURE__ */ Symbol('missing');
  const equal = (a, b) => a === b || typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b);
  function visit(b, m, t, path) {
    if (equal(m, t) || equal(b, m)) return t;
    if (equal(b, t)) return m;
    if (Array.isArray(b) && Array.isArray(m) && Array.isArray(t) && b.length === m.length && b.length === t.length) {
      return b.map((val, i) => visit(val, m[i], t[i], path + '/' + i));
    }
    if (record(b) && record(m) && record(t)) {
      const fields = [];
      for (const k of [.../* @__PURE__ */ new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])].sort()) {
        const read = (o) => Object.hasOwn(o, k) ? o[k] : absent;
        const merged = visit(read(b), read(m), read(t), path + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1'));
        if (merged !== absent) fields.push([k, merged]);
      }
      return Object.fromEntries(fields);
    }
    conflicts.push(path);
    return t;
  }
  return { value: visit(snapshot(base), snapshot(mine), snapshot(theirs), ''), conflicts };
}
/**
 * Compare independent, disposable interpreters. Observe only staged effects. A match is scoped to
 * the adapter's projection and the exact tested prefix.
 */
export async function compareSuccessors(steps, initial, observe) {
  const digest = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
  if (!steps.length || !digest(initial)) throw Error('operation: probe needs initial digest and steps');
  const checks = [];
  let observed = initial;
  for (const step of steps) {
    const [replay, checkpoint] = await Promise.all([observe('replay', step), observe('checkpoint', step)]);
    const expected = step.rejection ? 'rejected' : 'accepted';
    if (replay.result !== expected || checkpoint.result !== expected || !digest(replay.observed) || replay.observed !== checkpoint.observed || step.rejection && replay.observed !== observed || JSON.stringify(snapshot(replay)) !== JSON.stringify(snapshot(checkpoint))) {
      return { checks, mismatch: { label: step.label, replay, checkpoint } };
    }
    checks.push(step.label);
    observed = replay.observed;
  }
  return { checks };
}
