import { queueProcessPrefetch } from './process-prefetch.mjs';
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
      'os.prefetchShell': async ({ warmWorker = false } = {}) => {
        const workerWarmed = Boolean(warmWorker && warmRunLane);
        if (workerWarmed) await warmRunLane();
        const binding = app.session.authority?.latest()?.registers?.bindings?.get('os/desktop');
        if (!binding) return { queued: 0, workerWarmed };
        const descriptors = Array.isArray(binding.config?.derive?.descriptors) ? binding.config.derive.descriptors : [];
        const shellDesc = descriptors.find(d => typeof d === 'string' && /^(?:cas:sha256-)?[0-9a-f]{64}$/u.test(d))
          ?? (descriptors[0] && typeof descriptors[0] === 'object' ? (descriptors[0].ref ?? null) : null);
        // Fetch ONLY the shell program closure (chronolog-shell.wasm ~567 KiB), /pkg/* manifest roots
        // alone (never unused 32+ MiB package bodies), and the VFS Prolly index + /shared dentries
        // (never file bodies) so cold `ls` finishes in 1 pass with zero Wasm restarts.
        let driveRoot = null;
        let driveFailure = null;
        if (shellDesc && typeof app.prefetchWasiDescriptor === 'function') {
          try {
            const root = await app.query('vfs', { query: 'treeRoot', arguments: {} });
            if (typeof root === 'string' && /^(?:cas:sha256-)?[0-9a-f]{64}$/u.test(root)) driveRoot = root;
          } catch (error) {
            driveFailure = new Error('Could not prefetch the file tree. ' + (error?.message ?? error), { cause: error });
          }
        }
        let queued = 0;
        if (typeof binding.module === 'string' && /^(?:cas:sha256-)?[0-9a-f]{64}$/u.test(binding.module)) {
          app.prefetch([binding.module], { priority: 'idle' });
          queued += 1;
        }
        if (shellDesc && typeof app.prefetchWasiDescriptor === 'function') {
          app.prefetchWasiDescriptor({
            descriptorRef: shellDesc.startsWith('cas:sha256-') ? shellDesc : 'cas:sha256-' + shellDesc,
            driveRoot,
            driveDirs: ['/', '/shared', '/shared/app', '/shared/demo'],
            priority: 'explicit',
          });
          queued += 1;
        } else if (shellDesc) {
          queued += queueProcessPrefetch(app, { descriptorRef: shellDesc }).queued;
        }
        if (driveFailure) throw driveFailure;
        return { queued, workerWarmed, hasDriveRoot: Boolean(driveRoot) };
      },
      'os.prefetchProcess': request => queueProcessPrefetch(app, request),
      'os.installWasiTool': async ({ name, bytes, description = '', operationId = 'os.installPkg.' + globalThis.crypto.randomUUID() }) => {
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
          operationId,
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
