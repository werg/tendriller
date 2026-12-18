import { installWasiToolPackage, prefetchOsProcess, prefetchOsShell } from '@chronolog/wasm-os/browser';
import { grantStep, auditStep, stepExperiments } from './step-grants.mjs';
import { servePageWorker } from '@tendriller/kit/helpers/page-worker';
import { localSandboxExtensions } from '@tendriller/kit/helpers/local-sandbox';
import { SEQUENCE_VERIFIER_SHA256 } from '@chronolog/peer-session/kernel';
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
        const res = await prefetchOsShell(app, {
          osTopic: 'os/desktop',
          vfsTopic: 'vfs',
          driveDirs: ['/', '/shared', '/shared/app', '/shared/demo'],
          warmCompute: warmWorker,
        });
        if (warmWorker && !res.workerWarmed && warmRunLane) {
          await warmRunLane();
          return { ...res, workerWarmed: true };
        }
        return res;
      },
      'os.prefetchProcess': request => prefetchOsProcess(app, request),
      'os.installWasiTool': request => installWasiToolPackage(app, { osTopic: 'os/desktop', domain: 'os', ...request }),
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
