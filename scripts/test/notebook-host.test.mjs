import assert from 'node:assert/strict';
import test from 'node:test';
import { KERNEL_PROGRAM, kernelRequest, notebookKernels } from '../../docs/tutorial/templates/desktop/notebook-host.mjs';
import { EXPLORE_NOTEBOOK, EXPLORE_NOTEBOOK_PATH, EXPLORE_NOTEBOOK_TEXT } from '../../docs/tutorial/templates/desktop/notebook-seed.mjs';
import { fromIpynb } from '../../docs/tutorial/shared/helpers/ipynb-lens.mjs';

// A process tree that answers each delivered request with a kernel reply frame.
function fakeDesktop({ drive = false } = {}) {
  const procs = {};
  let lastOpId = 'op-0';
  const log = { simulated: [], submitted: [] };
  const frame = body => '\x1echronolog-kernel/1 ' + JSON.stringify(body) + '\n';
  function apply(state, updates) {
    const next = structuredClone(state);
    for (const { command, input: { arguments: args } } of updates) {
      if (command === 'spawn') next[args.pid] = { pid: args.pid, status: 'waiting', waitReason: 'stdin', step: 1, incarnation: 0,
        checkpointRoot: 'c1', stdout: frame({ type: 'ready', implementation: 'python', python: '3.13', execution_count: 0 }) };
      else if (command === 'deliver') {
        const proc = next[args.pid];
        const request = JSON.parse(args.data);
        proc.count = (proc.count ?? 0) + 1;
        proc.step += 1;
        proc.checkpointRoot = 'c' + proc.step;
        proc.stdoutDelta = frame({ type: 'execute_reply', id: request.id, cell: request.cell, status: 'ok', execution_count: proc.count,
          outputs: [{ output_type: 'stream', name: 'stdout', text: request.source + '\n' }] });
        proc.stdout += proc.stdoutDelta;
      }
    }
    return next;
  }
  return {
    log, procs,
    deps: {
      programs: () => ({ [KERNEL_PROGRAM]: { descriptorRef: 'cas:sha256-' + 'a'.repeat(64), kind: 'program' } }),
      async read(mode, pid) { return { proc: structuredClone(procs[pid] ?? null), reads: { procs: lastOpId, vfs: null } }; },
      async simulate(mode, submission) {
        log.simulated.push(submission);
        return { outcomes: submission.updates.map(() => ({ outcome: 'accepted' })),
          states: { procs: { procs: apply(procs, submission.updates), ...(drive && { driveOutput: { commands: [{}] } }) } } };
      },
      async submit(mode, updates, options) {
        log.submitted.push({ mode, updates, options });
        Object.assign(procs, apply(procs, updates));
        lastOpId = 'op-' + log.submitted.length;
      },
    },
  };
}

test('kernel requests from the sandbox are checked field by field', () => {
  assert.deepEqual(kernelRequest({ op: 'execute', cell: 'c1', source: '1', extra: 'dropped' }),
    { cell: 'c1', source: '1', intent: 'run', named: null });
  for (const bad of [null, { op: 'shell' }, { op: 'execute', cell: '../x', source: '' }, { op: 'execute', cell: 'c', source: 1 },
    { op: 'execute', cell: 'c', source: '', intent: 'always' }, { op: 'execute', cell: 'c', source: '', named: { pid: 1 } }])
    assert.throws(() => kernelRequest(bad), error => error.code?.startsWith('kernel:'));
});

test('a run previews and signs one operation with the same id, time and read assumptions', async () => {
  const desk = fakeDesktop();
  const kernelFor = notebookKernels(desk.deps);
  const run = kernelFor({ id: 'w1' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'x = 1' }).catch(error => error);
  // spawn, then the run
  assert.equal(first.decision, 'spawn', first.message);
  assert.equal(first.reply.status, 'ok');
  const second = await run({ op: 'execute', cell: 'b', source: 'x', named: first.kernel });
  assert.equal(second.decision, 'run');
  assert.equal(second.kernel.count, 2);
  const last = desk.log.submitted.at(-1);
  const preview = desk.log.simulated.at(-1);
  assert.equal(last.options.operationId, preview.operationId, 'the signed run is the previewed run');
  assert.equal(last.options.authorTimeMs, preview.authorTimeMs);
  assert.equal(last.options.attest, true);
  assert.deepEqual(last.options.assumes, [{ topic: 'procs', lastOpId: 'op-' + (desk.log.submitted.length - 1) }, { topic: 'vfs', lastOpId: null }]);
  assert.equal(last.updates[0].command, 'deliver');
});

test('a run on a state another run replaced is refused; Run anyway takes the current kernel', async () => {
  const desk = fakeDesktop();
  const run = notebookKernels(desk.deps)({ id: 'w1' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'x = 1' });
  await run({ op: 'execute', cell: 'b', source: 'x = 2', named: first.kernel });
  const signed = desk.log.submitted.length;
  const stale = await run({ op: 'execute', cell: 'c', source: 'x', named: first.kernel }).then(() => null, error => error);
  assert.equal(stale?.code, 'kernel:stale');
  assert.equal(desk.log.submitted.length, signed, 'nothing is signed for a stale run');
  const anyway = await run({ op: 'execute', cell: 'c', source: 'x', named: first.kernel, intent: 'run-anyway' });
  assert.equal(anyway.requeued, true);
});

test('an interrupted run is not signed, and files a cell writes publish with it', async () => {
  const desk = fakeDesktop({ drive: true });
  const run = notebookKernels(desk.deps)({ id: 'w1' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'open("/mnt/shared/x", "w")' });
  assert.deepEqual(desk.log.submitted.at(-1).updates.map(update => update.command), ['deliver', 'applyFrom']);
  const stop = new AbortController();
  stop.abort();
  const signed = desk.log.submitted.length;
  const interrupted = await run({ op: 'execute', cell: 'b', source: 'x', named: first.kernel }, { signal: stop.signal }).then(() => null, error => error);
  assert.equal(interrupted?.code, 'kernel:interrupted');
  assert.equal(desk.log.submitted.length, signed);
});

test('a Desktop without the kernel program says so', async () => {
  const desk = fakeDesktop();
  const run = notebookKernels({ ...desk.deps, programs: () => ({}) })({ id: 'w1' }, 'shared');
  const error = await run({ op: 'execute', cell: 'a', source: '1' }).then(() => null, error => error);
  assert.equal(error?.code, 'kernel:no_program');
  assert.equal(desk.log.simulated.length, 0);
});

test('the seeded notebook is a valid nbformat 4.5 file whose cells keep their ids', () => {
  assert.equal(EXPLORE_NOTEBOOK_PATH, '/shared/demo/explore.ipynb');
  const doc = fromIpynb(EXPLORE_NOTEBOOK_TEXT);
  assert.deepEqual(doc.cells.map(cell => cell.id), EXPLORE_NOTEBOOK.cells.map(cell => cell.id));
  const sources = doc.cells.map(cell => cell.source).join('\n');
  assert.match(sources, /\/mnt\/shared\/sales\.csv/);
  assert.match(sources, /random\.Random\(seed\)/);
  assert.match(sources, /except ImportError/);
  assert.match(sources, /Fork/);
});
