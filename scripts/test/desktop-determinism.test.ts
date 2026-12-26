// What peers record or must order alike is the same in every engine and locale.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { orderProvisionalBatches } from '../../docs/tutorial/shared/helpers/provisional-proc.ts';
import { derivedCommandSource } from '../../docs/tutorial/shared/helpers/derived-command.ts';

interface DerivedStubs {
  derive: () => { rejected: string } | null;
  open: () => never;
  sha256: (text: string) => string;
}

const globals = globalThis as typeof globalThis & { __derivedStubs?: DerivedStubs };

test('provisional batches from several authors fold in code-unit order, the same in every locale', () => {
  const batch = (authorId: string, batchId = 'x') => ({ baseStep: 1, createdAtMs: 5, authorId, batchId });
  const ordered = orderProvisionalBatches([batch('b'), batch('a_b'), batch('B'), batch('a-b'), batch('ä')]);
  assert.deepEqual(ordered.map(b => b.authorId), ['B', 'a-b', 'a_b', 'b', 'ä'], 'batches are ordered by code unit, not by locale');
  const ids = orderProvisionalBatches([batch('k', 'Z'), batch('k', 'a'), batch('k', '_')]).map(b => b.batchId);
  assert.deepEqual(ids, ['Z', '_', 'a']);
});

test('a derived step records a runner code, never the engine’s words for a failure', async () => {
  let answer: { rejected: string } | null = null;
  globals.__derivedStubs = {
    derive: () => answer,
    open: () => { throw new Error('unused'); },
    sha256: text => createHash('sha256').update(text).digest('hex'),
  };
  const source = derivedCommandSource('function prepare(){return {descriptor:"d",inputs:{stdinBase64:""},size:0};}')
    .replace("import { derive } from 'chronolog:derive';", 'const { derive } = globalThis.__derivedStubs;')
    .replace("import { open } from 'chronolog:pages';", 'const { open } = globalThis.__derivedStubs;')
    .replace("import { sha256 } from 'chronolog:crypto';", 'const { sha256 } = globalThis.__derivedStubs;');
  const { default: reducer } = await import(`data:text/javascript,${encodeURIComponent(source)}`) as {
    default: { reduce: (state: unknown, tx: unknown, ctx: unknown) => unknown };
  };
  const run = (rejected: string) => { answer = { rejected }; return reducer.reduce({}, { opId: 'o' }, {}); };
  for (const text of ['wasi:maximum call stack size exceeded', 'wasi:too much recursion', "wasi:import object field 'f' is not a function"]) {
    assert.deepEqual(run(text), { ok: false, code: 'wasi:quantum_failed' }, 'engine text reached the recorded code');
  }
  assert.deepEqual(run('wasi:fuel_exhausted'), { ok: false, code: 'wasi:fuel_exhausted' });
});
