// The Notebook window's kernel. Each run is one operation of an ordinary
// process in the `procs` topic (CPython running chronolog_kernel), executed by
// the browser that runs the cell and submitted with the kernel state it read.
// Peers see the recorded outputs in the shared notebook and may re-execute the
// operation. Nothing here hosts a kernel: between runs the process is a
// checkpoint in the log, and any member's browser can take the next run.
import { KERNEL_LIMITS, createKernelSession, interrupted, kernelBasis, sameKernelState } from '@chronolog/wasm-os/notebook-kernel';

export const NOTEBOOK_APP = 'notebook';
// The machine registers the CPython kernel program under this name (wm.apps).
export const KERNEL_PROGRAM = 'python-kernel';
// Pure-Python wheels installed with pip in the workspace.
const KERNEL_PATH = '/mnt/shared/.venv/site-packages';
const intents = new Set(['run', 'run-anyway', 'restore']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const refusal = (code, message, extra = {}) => Object.assign(Error(message), { code, ...extra });

// The app's request crosses an opaque sandbox: accept only its plain fields.
export function kernelRequest(request) {
  if (!record(request) || request.op !== 'execute') throw refusal('kernel:invalid_request', 'Unknown kernel request.');
  const { cell, source, named = null, intent = 'run' } = request;
  if (typeof cell !== 'string' || !/^[a-zA-Z0-9-_]{1,64}$/u.test(cell)) throw refusal('kernel:invalid_request', 'The request names no cell.');
  if (typeof source !== 'string' || source.length > KERNEL_LIMITS.source) throw refusal('kernel:source_limit', 'The cell is too long to run.');
  if (!intents.has(intent)) throw refusal('kernel:invalid_request', 'Unknown run intent.');
  if (named !== null && (!record(named) || typeof named.pid !== 'string' || typeof named.window !== 'string'))
    throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
  return { cell, source, intent, named };
}

/**
 * kernelFor(win, mode) returns the window's kernel callback.
 *   programs()                     the machine's registered programs (wm.apps)
 *   read(mode, pid)                { proc, reads: { topic: lastOpId } } from one view
 *   simulate(mode, submission)     the sandbox preview of an operation
 *   submit(mode, updates, options) sign and submit the operation
 *   permissions()                  process permissions for a new shared kernel
 */
export function notebookKernels({ programs, read, simulate, submit, permissions = async () => undefined, topic = 'procs' }) {
  function transport(mode) {
    return {
      async get(pid) { return (await read(mode, pid)).proc ?? null; },
      async apply(updates, { check, expected = null, signal = null }) {
        const args = updates[0].input.arguments;
        const { proc, reads = {} } = await read(mode, expected?.pid ?? args.pid);
        if (expected && !sameKernelState(kernelBasis(proc, expected.pid), expected))
          throw refusal('kernel:stale', 'Another run was accepted first.', { head: kernelBasis(proc, expected.pid) });
        // The preview and the signed operation share their id and time, so
        // the kernel draws the same random numbers and reads the same clock.
        const options = {
          operationId: 'kernel.' + crypto.randomUUID(), authorTimeMs: Date.now(),
          assumes: Object.entries(reads).map(([name, lastOpId]) => ({ topic: name, lastOpId })),
        };
        let all = updates;
        let preview = await simulate(mode, { updates: all, ...options });
        const refused = result => result?.outcomes?.length !== all.length || result.outcomes.find(item => item?.outcome !== 'accepted');
        if (refused(preview)) throw refusal('kernel:refused', String(refused(preview)?.reason ?? 'The kernel operation was refused.'));
        // A cell that wrote files under /mnt publishes them in the same operation.
        if (preview.states?.[topic]?.driveOutput?.commands?.length) {
          all = [...updates, { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }];
          preview = await simulate(mode, { updates: all, ...options });
          if (refused(preview)) throw refusal('kernel:refused', String(refused(preview)?.reason ?? 'The kernel operation was refused.'));
        }
        const procs = preview.states?.[topic]?.procs ?? {};
        check(procs);
        // Interrupt: nothing was signed, so the kernel keeps its last checkpoint.
        if (signal?.aborted) throw interrupted();
        try {
          await submit(mode, all, { ...options, attest: true });
        } catch (error) {
          // The log refused the read assumptions: a run was accepted in between.
          const now = expected ? kernelBasis((await read(mode, expected.pid)).proc, expected.pid) : null;
          if (expected && !sameKernelState(now, expected)) throw refusal('kernel:stale', 'Another run was accepted first.', { head: now });
          throw error;
        }
        // A private window's sandbox runs the batch again under its own
        // operation id; its committed state answers, not the preview.
        return mode === 'private' ? null : procs;
      },
    };
  }

  return function kernelFor(win, mode = win.isLocal ? 'private' : 'shared') {
    return async (request, { signal = null } = {}) => {
      const { cell, source, intent, named } = kernelRequest(request);
      const program = programs()?.[KERNEL_PROGRAM];
      if (typeof program?.descriptorRef !== 'string')
        throw refusal('kernel:no_program', 'This Desktop has no CPython kernel program yet.');
      const kernel = createKernelSession({
        transport: transport(mode), window: win.id, descriptorRef: program.descriptorRef, topic,
        env: { CHRONOLOG_KERNEL_PATH: KERNEL_PATH },
        ...(mode === 'shared' && { permissions: await permissions() }),
      });
      const result = await kernel.execute({ named, cell, source, intent, signal });
      return { kernel: result.kernel, reply: result.reply, decision: result.decision, requeued: result.requeued };
    };
  };
}
