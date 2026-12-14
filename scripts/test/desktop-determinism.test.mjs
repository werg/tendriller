// Nothing engine- or locale-specific enters what peers record or must order alike. A browser's
// collation (localeCompare, Intl), its exception wording ("Maximum call stack size exceeded" in
// Chrome, "too much recursion" in Firefox), its clock and its random numbers differ between
// replicas; the Desktop's reducers and the orders peers share use code units and fixed codes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { orderProvisionalBatches } from '../../docs/tutorial/shared/helpers/provisional-proc.mjs';
import { derivedCommandSource } from '../../docs/tutorial/shared/helpers/derived-command.mjs';

const root = new URL('../../docs/tutorial/', import.meta.url);
const code = path => readFileSync(new URL(path, root), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//gu, '').replace(/(^|[^:\\'"`])\/\/.*$/gmu, '$1');

test('provisional batches from several authors fold in code-unit order, the same in every locale', () => {
  const batch = (authorId, batchId = 'x') => ({ baseStep: 1, createdAtMs: 5, authorId, batchId });
  const ordered = orderProvisionalBatches([batch('b'), batch('a_b'), batch('B'), batch('a-b'), batch('ä')]);
  assert.deepEqual(ordered.map(b => b.authorId), ['B', 'a-b', 'a_b', 'b', 'ä'], 'batches are ordered by code unit, not by locale');
  const ids = orderProvisionalBatches([batch('k', 'Z'), batch('k', 'a'), batch('k', '_')]).map(b => b.batchId);
  assert.deepEqual(ids, ['Z', '_', 'a']);
});

test('a derived step records a runner code, never the engine’s words for a failure', async () => {
  let answer = null;
  globalThis.__derivedStubs = {
    derive: () => answer,
    open: () => { throw new Error('unused'); },
    sha256: text => createHash('sha256').update(text).digest('hex'),
  };
  const source = derivedCommandSource('function prepare(){return {descriptor:"d",inputs:{stdinBase64:""},size:0};}')
    .replace("import { derive } from 'chronolog:derive';", 'const { derive } = globalThis.__derivedStubs;')
    .replace("import { open } from 'chronolog:pages';", 'const { open } = globalThis.__derivedStubs;')
    .replace("import { sha256 } from 'chronolog:crypto';", 'const { sha256 } = globalThis.__derivedStubs;');
  const { default: reducer } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
  const run = rejected => { answer = { rejected }; return reducer.reduce({}, { opId: 'o' }, {}); };
  for (const text of ['wasi:maximum call stack size exceeded', 'wasi:too much recursion', "wasi:import object field 'f' is not a function"]) {
    assert.deepEqual(run(text), { ok: false, code: 'wasi:quantum_failed' }, 'engine text reached the recorded code');
  }
  assert.deepEqual(run('wasi:fuel_exhausted'), { ok: false, code: 'wasi:fuel_exhausted' });
});

// Reducers and the data peers record or hash: no locale collation or formatting, and the
// reducers read no clock and no random numbers (their time is the fact's).
const SHARED = [
  'templates/desktop/domain.mjs', 'shared/helpers/derived-command.mjs', 'shared/helpers/provisional-proc.mjs',
  'shared/helpers/pkg-registry.mjs', 'shared/helpers/hub-tools.mjs', 'shared/helpers/gui-reconcile.mjs',
  'templates/desktop/step-program.mjs', 'templates/desktop/life-engine.mjs',
];
const REDUCERS = ['templates/desktop/domain.mjs', 'shared/helpers/derived-command.mjs'];

test('no locale collation or formatting where peers record or order data alike', () => {
  const found = [];
  for (const path of SHARED) {
    for (const [i, line] of code(path).split('\n').entries()) {
      if (/\blocaleCompare\(|\btoLocale(?:String|DateString|TimeString|UpperCase|LowerCase)\(|\bIntl\./u.test(line)) found.push(`${path}:${i + 1}`);
    }
  }
  assert.deepEqual(found, []);
});

test('reducers read no clock, no random numbers and no engine error text', () => {
  const found = [];
  for (const path of REDUCERS) {
    for (const [i, line] of code(path).split('\n').entries()) {
      if (/\bDate\.now\(|\bnew Date\(|\bMath\.random\(|\bperformance\.now\(|\.message\b|\.stack\b/u.test(line)) found.push(`${path}:${i + 1}: ${line.trim()}`);
    }
  }
  assert.deepEqual(found, []);
});
