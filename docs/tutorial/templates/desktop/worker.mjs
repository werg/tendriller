import { grantStep, auditStep, stepExperiments } from './step-grants.mjs';
import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { localSandboxExtensions } from '@tendriller/kit/helpers/local-sandbox';
import { SEQUENCE_VERIFIER_SHA256, casRef, putBlobDag, putPackageDag } from '@chronolog/peer-session/kernel';
import { zkVerifierLoader } from '@chronolog/wasm-os/zk-verifier';
import sequenceVerifierUrl from '@chronolog/peer-session/sequence-verifier.wasm';
import { definition, imports, topics } from './domain.mjs';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';

servePageWorker({
  definition,
  imports,
  topics,
  derive: 'submitters',
  // A page that runs Chronolog OS: its host anchors the log (2-minute window), unless the page keeps
  // its host out (owners); nothing in the desktop waits for finality either way
  settlement: osSettlement,
  localSandbox: localSandboxExtensions,
  // The desktop binds SQL and machine tools even in rooms that never run them.
  // All desktop state reads use query or pinned readView.query. Keep only
  // names and heads on the UI thread, never mirror an entire process image.
  residentTopics: [],
  prefetch: [],
  topicAffinity: {
    mode: 'focused',
    always: ['wm', 'vfs', 'os/desktop', 'os/journals', 'accounts', 'runs'],
  },
  idlePrefetch: { budget: { totalBytes: 16 * 1024 * 1024 } },
  // "Check the proof again" needs the process-proof verifier; it is fetched (and its digest
  // checked) only when a proof is first checked, never when the Desktop opens.
  processProofs: {
    loadVerifier: zkVerifierLoader({ url: new URL(sequenceVerifierUrl, self.location.href), sha256: SEQUENCE_VERIFIER_SHA256 }),
  },
  extensions: ({ app, warmRunLane }) => {
   return {
    methods: {
      'compute.grant': (bytes) => grantStep(app, bytes),
      'compute.compare': stepExperiments(app),
      'compute.audit': (input) => auditStep(app, input),
      'compute.enabled': (build) =>
        Object.hasOwn(
          app.session.authority.latest().registers.bindings.get('runs')?.config?.grants ?? {},
          build
        ),
      'os.prefetchShell': ({ warmWorker = false } = {}) => {
        if (warmWorker) warmRunLane?.();
        const binding = app.session.authority?.latest()?.registers?.bindings?.get('os/desktop');
        if (!binding) return { queued: 0, workerWarmed: Boolean(warmWorker) };
        const refs = new Set();
        const addRef = value => {
          if (typeof value === 'string' && /^(?:cas:sha256-)?[0-9a-f]{64}$/u.test(value)) refs.add(value);
        };
        // Prefetch ONLY the OS reducer module and shell descriptors (~3.5 MiB), never the full
        // 32+ MiB `osImage` tree or optional job binaries (python3/nano/sqlite3/bc), which are
        // fetched on demand via `os.prefetchProcess` when launched.
        addRef(binding.module);
        for (const desc of Array.isArray(binding.config?.derive?.descriptors) ? binding.config.derive.descriptors : []) {
          if (typeof desc === 'string') addRef(desc);
          else if (desc && typeof desc === 'object') {
            addRef(desc.ref);
            addRef(desc.program);
            addRef(desc.module);
          }
        }
        const list = [...refs];
        if (list.length) app.prefetch(list, { priority: 'idle' });
        return { queued: list.length, workerWarmed: Boolean(warmWorker) };
      },
      'os.prefetchProcess': ({ descriptorRef, checkpointRoot, ramRoot, priority = 'high' } = {}) => {
        const refs = [];
        for (const value of [descriptorRef, checkpointRoot, ramRoot]) {
          if (typeof value === 'string' && /^(?:cas:sha256-)?[0-9a-f]{64}$/u.test(value)) refs.push(value);
        }
        if (refs.length) app.prefetch(refs, { priority: priority === 'idle' ? 'idle' : 'high' });
        return { queued: refs.length };
      },
      'os.installWasiTool': async ({ name, bytes, description = '' }) => {
        const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const entryPath = `bin/${name}.wasm`;
        const { hash } = await putBlobDag(app.cas, raw, 'public');
        const wasmRef = casRef(hash);
        const pkg = await putPackageDag(app.cas, {
          name,
          version: '1.0.0',
          runtime: 'wasi-proc-v3',
          fileRefs: { [entryPath]: wasmRef },
          wasm: { entry: entryPath, abi: 'wasi-proc-v3' },
          tool: {
            bin: { [name]: entryPath },
            ...(description ? { description } : {}),
          },
        }, 'public');
        const op = await app.submit({
          domain: 'os',
          operationId: `os.installPkg.${name}.${globalThis.crypto.randomUUID()}`,
          updates: [{
            topic: 'os/desktop',
            command: 'installPackage',
            input: { name, ref: pkg.ref, ...(description ? { description } : {}) },
          }],
        });
        const settled = await op.materialized();
        if (settled.outcome !== 'accepted') throw new Error(settled.rejectionCode ?? 'os:install_rejected');
        return { name, ref: pkg.ref, wasmRef, bytes: raw.byteLength };
      },
    },
    access: {
      'compute.compare': 'read',
      'compute.audit': 'read',
      'compute.grant': 'admin',
      'compute.enabled': 'read',
      'os.prefetchShell': 'read',
      'os.prefetchProcess': 'read',
      'os.installWasiTool': 'admin',
    },
   };
  },
});
