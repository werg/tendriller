// Single source of truth for Tendriller's shared pre-bundled browser SDK (`/_tendril/sdk/*`).
// Drives BOTH `scripts/build.mjs` (`buildSharedSdkBundle` entryPoints + importmap.json)
// AND `session/sandbox-build.mjs` (`defaultRuntimeImportmap`), so they can never drift.

/**
 * Each tuple is `[bundleName, specifier, pkgKind, subpath, extraSpecifiers?]`.
 * `pkgKind` is `'core' | 'kit' | 'peer-session' | 'wasm-os' | 'browser'`.
 * @typedef {readonly [bundleName: string, specifier: string, pkgKind: 'core' | 'kit' | 'peer-session' | 'wasm-os' | 'browser', subpath: string, extraSpecifiers?: readonly string[]]} SdkEntry
 */
/** @type {readonly SdkEntry[]} */
export const SHARED_SDK_ENTRIES = Object.freeze([
  ['core', '@tendriller/core', 'core', ''],
  ['core-browser-owner', '@tendriller/core/browser-owner', 'core', 'browser-owner'],
  ['core-browser-forks', '@tendriller/core/browser-forks', 'core', 'browser-forks'],
  ['core-log-admission', '@tendriller/core/log-admission', 'core', 'log-admission'],
  ['core-worker-owner', '@tendriller/core/worker-owner', 'core', 'worker-owner'],
  ['core-tool-discovery', '@tendriller/core/tool-discovery', 'core', 'tool-discovery'],
  ['core-sandbox-build', '@tendriller/core/sandbox-build', 'core', 'sandbox-build'],
  ['core-pkg-store', '@tendriller/core/pkg-store', 'core', 'pkg-store'],
  ['core-proc-debugger', '@tendriller/core/proc-debugger', 'core', 'proc-debugger'],
  ['core-machine-fork-compare', '@tendriller/core/machine-fork-compare', 'core', 'machine-fork-compare'],
  ['core-sandbox-test-runner', '@tendriller/core/sandbox-test-runner', 'core', 'sandbox-test-runner'],
  ['core-os-bridge', '@tendriller/core/os-bridge', 'core', 'os-bridge'],
  ['core-view-protocol', '@tendriller/core/view-protocol', 'core', 'view-protocol'],
  ['core-publication', '@tendriller/core/publication', 'core', 'publication'],
  ['core-private-publication', '@tendriller/core/private-publication', 'core', 'private-publication'],
  ['core-release-url', '@tendriller/core/release-url', 'core', 'release-url'],
  ['core-home-link', '@tendriller/core/home-link', 'core', 'home-link'],
  ['core-home-signin', '@tendriller/core/home-signin', 'core', 'home-signin'],
  ['core-log-home-facets', '@tendriller/core/log-home-facets', 'core', 'log-home-facets'],
  ['core-page-notices', '@tendriller/core/page-notices', 'core', 'page-notices'],
  ['core-refused-writes', '@tendriller/core/refused-writes', 'core', 'refused-writes'],
  ['core-source', '@tendriller/core/source', 'core', 'source'],
  ['core-timeline', '@tendriller/core/timeline', 'core', 'timeline'],
  ['kit', '@tendriller/kit', 'kit', ''],
  ['kit-connection', '@tendriller/kit/connection', 'kit', 'connection'],
  ['kit-connect-view', '@tendriller/kit/connect-view', 'kit', 'connect-view'],
  ['kit-live-updates', '@tendriller/kit/helpers/live-updates', 'kit', 'helpers/live-updates'],
  ['kit-page-worker', '@tendriller/kit/helpers/page-worker', 'kit', 'helpers/page-worker'],
  ['kit-access-feedback', '@tendriller/kit/helpers/access-feedback', 'kit', 'helpers/access-feedback'],
  ['kit-brand', '@tendriller/kit/helpers/brand', 'kit', 'helpers/brand'],
  ['kit-agent-requests', '@tendriller/kit/helpers/agent-requests', 'kit', 'helpers/agent-requests'],
  ['kit-call-domain', '@tendriller/kit/helpers/call-domain', 'kit', 'helpers/call-domain'],
  ['kit-dev-telemetry', '@tendriller/kit/helpers/dev-telemetry', 'kit', 'helpers/dev-telemetry'],
  ['kit-governance', '@tendriller/kit/helpers/governance', 'kit', 'helpers/governance'],
  ['kit-home-access', '@tendriller/kit/helpers/home-access', 'kit', 'helpers/home-access'],
  ['kit-home-recovery', '@tendriller/kit/helpers/home-recovery', 'kit', 'helpers/home-recovery'],
  ['kit-home-setup', '@tendriller/kit/helpers/home-setup', 'kit', 'helpers/home-setup'],
  ['kit-hosted-mcp', '@tendriller/kit/helpers/hosted-mcp', 'kit', 'helpers/hosted-mcp'],
  ['kit-hub-tools', '@tendriller/kit/helpers/hub-tools', 'kit', 'helpers/hub-tools'],
  ['kit-hybrid-memory', '@tendriller/kit/helpers/hybrid-memory', 'kit', 'helpers/hybrid-memory'],
  ['kit-project-hub', '@tendriller/kit/helpers/project-hub', 'kit', 'helpers/project-hub'],
  ['kit-proposals', '@tendriller/kit/helpers/proposals', 'kit', 'helpers/proposals'],
  ['kit-retained-feed', '@tendriller/kit/helpers/retained-feed', 'kit', 'helpers/retained-feed'],
  ['kit-session-companion', '@tendriller/kit/helpers/session-companion', 'kit', 'helpers/session-companion'],
  ['kit-signal-request', '@tendriller/kit/helpers/signal-request', 'kit', 'helpers/signal-request'],
  ['kit-tunnel', '@tendriller/kit/helpers/tunnel', 'kit', 'helpers/tunnel'],
  ['kit-upstream-upgrade', '@tendriller/kit/helpers/upstream-upgrade', 'kit', 'helpers/upstream-upgrade'],
  ['kit-verified-observations', '@tendriller/kit/helpers/verified-observations', 'kit', 'helpers/verified-observations'],
  ['kit-visibility', '@tendriller/kit/helpers/visibility', 'kit', 'helpers/visibility'],
  ['kit-media-panel', '@tendriller/kit/media/panel', 'kit', 'media/panel'],
  ['kit-media-call-room', '@tendriller/kit/media/call-room', 'kit', 'media/call-room'],
  ['kit-media-camera', '@tendriller/kit/media/camera', 'kit', 'media/camera'],
  ['kit-media-inference-client', '@tendriller/kit/media/inference-client', 'kit', 'media/inference-client'],
  ['kit-media-inference-protocol', '@tendriller/kit/media/inference-protocol', 'kit', 'media/inference-protocol'],
  ['kit-media-inference-service', '@tendriller/kit/media/inference-service', 'kit', 'media/inference-service'],
  ['kit-media-native-audio', '@tendriller/kit/media/native-audio', 'kit', 'media/native-audio'],
  ['kit-media-sfu-transport', '@tendriller/kit/media/sfu-transport', 'kit', 'media/sfu-transport'],
  ['kit-media-voice', '@tendriller/kit/media/voice', 'kit', 'media/voice'],
  ['kit-observation-browser', '@tendriller/kit/observation/browser', 'kit', 'observation/browser'],
  ['kit-observation-domain', '@tendriller/kit/observation/domain', 'kit', 'observation/domain'],
  ['kit-observation-panel', '@tendriller/kit/observation/panel', 'kit', 'observation/panel'],
  ['kit-observation-protocol', '@tendriller/kit/observation/protocol', 'kit', 'observation/protocol'],
  ['kit-observation-receiver', '@tendriller/kit/observation/receiver', 'kit', 'observation/receiver'],
  ['kit-ui-call-room', '@tendriller/kit/ui/call-room', 'kit', 'ui/call-room'],
  ['kit-ui-finality', '@tendriller/kit/ui/finality', 'kit', 'ui/finality'],
  ['kit-ui-proposal-card', '@tendriller/kit/ui/proposal-card', 'kit', 'ui/proposal-card'],
  ['kit-ui-session-components', '@tendriller/kit/ui/session-components', 'kit', 'ui/session-components'],
  ['kit-ui-trusted-contacts', '@tendriller/kit/ui/trusted-contacts', 'kit', 'ui/trusted-contacts'],
  ['kit-view-renderer', '@tendriller/kit/helpers/view-renderer', 'kit', 'helpers/view-renderer'],
  ['kit-gui-reconcile', '@tendriller/kit/helpers/gui-reconcile', 'kit', 'helpers/gui-reconcile'],
  ['kit-gui-runtime', '@tendriller/kit/helpers/gui-runtime', 'kit', 'helpers/gui-runtime'],
  ['kit-xterm-terminal', '@tendriller/kit/helpers/xterm-terminal', 'kit', 'helpers/xterm-terminal'],
  ['kit-code-editor', '@tendriller/kit/helpers/code-editor', 'kit', 'helpers/code-editor'],
  ['kit-local-llm-server', '@tendriller/kit/helpers/local-llm-server', 'kit', 'helpers/local-llm-server'],
  ['kit-local-sandbox', '@tendriller/kit/helpers/local-sandbox', 'kit', 'helpers/local-sandbox'],
  ['kit-pkg-registry', '@tendriller/kit/helpers/pkg-registry', 'kit', 'helpers/pkg-registry'],
  ['kit-wasm-builder', '@tendriller/kit/helpers/wasm-builder', 'kit', 'helpers/wasm-builder'],
  ['kit-build-plan', '@tendriller/kit/helpers/build-plan', 'kit', 'helpers/build-plan'],
  ['kit-builds-session', '@tendriller/kit/helpers/builds-session', 'kit', 'helpers/builds-session'],
  ['kit-provisional-proc', '@tendriller/kit/helpers/provisional-proc', 'kit', 'helpers/provisional-proc'],
  ['kit-process-scheduler', '@tendriller/kit/helpers/process-scheduler', 'kit', 'helpers/process-scheduler'],
  ['kit-silent-steps', '@tendriller/kit/helpers/silent-steps', 'kit', 'helpers/silent-steps'],
  ['kit-canvas-view', '@tendriller/kit/helpers/canvas-view', 'kit', 'helpers/canvas-view'],
  ['kit-vfs-bridge', '@tendriller/kit/helpers/vfs-bridge', 'kit', 'helpers/vfs-bridge'],
  ['kit-room-agents', '@tendriller/kit/helpers/room-agents', 'kit', 'helpers/room-agents'],
  ['kit-agent-connect', '@tendriller/kit/helpers/agent-connect', 'kit', 'helpers/agent-connect'],
  ['kit-namlu', '@tendriller/kit/helpers/namlu', 'kit', 'helpers/namlu'],
  ['kit-namlu-space', '@tendriller/kit/helpers/namlu-space', 'kit', 'helpers/namlu-space'],
  ['kit-sources', '@tendriller/kit/helpers/sources', 'kit', 'helpers/sources'],
  ['kit-namlu-money', '@tendriller/kit/helpers/namlu-money', 'kit', 'helpers/namlu-money'],
  ['kit-namlu-money-worker', '@tendriller/kit/helpers/namlu-money-worker', 'kit', 'helpers/namlu-money-worker'],
  ['kit-verified-page', '@tendriller/kit/helpers/verified-page', 'kit', 'helpers/verified-page'],
  ['kit-verified-worker', '@tendriller/kit/helpers/verified-worker', 'kit', 'helpers/verified-worker'],
  ['kit-approval-window', '@tendriller/kit/helpers/approval-window', 'kit', 'helpers/approval-window'],
  ['kit-agent-pipe', '@tendriller/kit/helpers/agent-pipe', 'kit', 'helpers/agent-pipe'],
  ['kit-boot-fetch', '@tendriller/kit/helpers/boot-fetch', 'kit', 'helpers/boot-fetch'],
  ['kit-browser-profile', '@tendriller/kit/helpers/browser-profile', 'kit', 'helpers/browser-profile'],
  ['kit-deep-link', '@tendriller/kit/helpers/deep-link', 'kit', 'helpers/deep-link'],
  ['kit-demand', '@tendriller/kit/helpers/demand', 'kit', 'helpers/demand'],
  ['kit-derived-binding', '@tendriller/kit/helpers/derived-binding', 'kit', 'helpers/derived-binding'],
  ['kit-derived-command', '@tendriller/kit/helpers/derived-command', 'kit', 'helpers/derived-command'],
  ['kit-lazy-media', '@tendriller/kit/helpers/lazy-media', 'kit', 'helpers/lazy-media'],
  ['kit-live-presence', '@tendriller/kit/helpers/live-presence', 'kit', 'helpers/live-presence'],
  ['kit-network-status', '@tendriller/kit/helpers/network-status', 'kit', 'helpers/network-status'],
  ['kit-os-settlement', '@tendriller/kit/helpers/os-settlement', 'kit', 'helpers/os-settlement'],
  ['kit-page-element', '@tendriller/kit/helpers/page-element', 'kit', 'helpers/page-element'],
  ['kit-pinned-interface', '@tendriller/kit/helpers/pinned-interface', 'kit', 'helpers/pinned-interface'],
  ['kit-presence', '@tendriller/kit/helpers/presence', 'kit', 'helpers/presence'],
  ['kit-previews', '@tendriller/kit/helpers/previews', 'kit', 'helpers/previews'],
  ['kit-markdown', '@tendriller/kit/helpers/markdown', 'kit', 'helpers/markdown'],
  ['kit-member-names', '@tendriller/kit/helpers/member-names', 'kit', 'helpers/member-names'],
  ['kit-name-line', '@tendriller/kit/helpers/name-line', 'kit', 'helpers/name-line'],
  ['kit-page-storage', '@tendriller/kit/helpers/page-storage', 'kit', 'helpers/page-storage'],
  ['kit-page-api', '@tendriller/kit/helpers/page-api', 'kit', 'helpers/page-api'],
  ['kit-persisted-view', '@tendriller/kit/helpers/persisted-view', 'kit', 'helpers/persisted-view'],
  ['kit-simulation-runtime', '@tendriller/kit/helpers/simulation-runtime', 'kit', 'helpers/simulation-runtime'],
  ['kit-step-link', '@tendriller/kit/helpers/step-link', 'kit', 'helpers/step-link'],
  ['kit-submission-state', '@tendriller/kit/helpers/submission-state', 'kit', 'helpers/submission-state'],
  ['kit-lazy-counters', '@tendriller/kit/helpers/lazy-counters', 'kit', 'helpers/lazy-counters'],
  ['kit-passkey', '@tendriller/kit/helpers/passkey', 'kit', 'helpers/passkey'],
  ['kit-public-links', '@tendriller/kit/helpers/public-links', 'kit', 'helpers/public-links'],
  ['kit-reviewed-input', '@tendriller/kit/helpers/reviewed-input', 'kit', 'helpers/reviewed-input'],
  ['kit-trust', '@tendriller/kit/helpers/trust', 'kit', 'helpers/trust'],
  ['kit-virtual-http-effects', '@tendriller/kit/helpers/virtual-http-effects', 'kit', 'helpers/virtual-http-effects'],
  ['kit-window-group', '@tendriller/kit/helpers/window-group', 'kit', 'helpers/window-group'],
  ['kit-interaction', '@tendriller/kit/helpers/interaction', 'kit', 'helpers/interaction'],
  ['kit-operation', '@tendriller/kit/helpers/operation', 'kit', 'helpers/operation'],
  ['kit-operation-view', '@tendriller/kit/helpers/operation-view', 'kit', 'helpers/operation-view'],
  ['kit-devices-view', '@tendriller/kit/helpers/devices-view', 'kit', 'helpers/devices-view'],
  ['kit-forks-view', '@tendriller/kit/helpers/forks-view', 'kit', 'helpers/forks-view'],
  ['kit-diagnostics-panel', '@tendriller/kit/helpers/diagnostics-panel', 'kit', 'helpers/diagnostics-panel'],
  ['kit-router', '@tendriller/kit/helpers/router', 'kit', 'helpers/router'],
  ['kit-branch-view', '@tendriller/kit/helpers/branch-view', 'kit', 'helpers/branch-view'],
  ['kit-branch-diff', '@tendriller/kit/helpers/branch-diff', 'kit', 'helpers/branch-diff'],
  ['kit-customize-panel', '@tendriller/kit/helpers/customize-panel', 'kit', 'helpers/customize-panel'],
  ['kit-inline-copy', '@tendriller/kit/helpers/inline-copy', 'kit', 'helpers/inline-copy'],
  ['kit-activity-progress', '@tendriller/kit/helpers/activity-progress', 'kit', 'helpers/activity-progress'],
  ['kit-release-url', '@tendriller/kit/helpers/release-url', 'kit', 'helpers/release-url'],
  ['kit-source-preview', '@tendriller/kit/helpers/source-preview', 'kit', 'helpers/source-preview'],
  ['kit-private-app-loader', '@tendriller/kit/helpers/private-app-loader', 'kit', 'helpers/private-app-loader'],
  ['kit-private-shell', '@tendriller/kit/helpers/private-shell', 'kit', 'helpers/private-shell'],
  ['kit-browser-os-setup', '@tendriller/kit/helpers/browser-os-setup', 'kit', 'helpers/browser-os-setup'],
  ['kit-starter-bar', '@tendriller/kit/starter-bar', 'kit', 'starter-bar'],
  ['kit-ui-foundation', '@tendriller/kit/ui/foundation', 'kit', 'ui/foundation'],
  ['kit-ui-design', '@tendriller/kit/ui/design', 'kit', 'ui/design'],
  ['kit-ui-charts', '@tendriller/kit/ui/charts', 'kit', 'ui/charts'],
  ['kit-ui-ask', '@tendriller/kit/ui/ask', 'kit', 'ui/ask'],
  ['kit-ui-dashboard', '@tendriller/kit/ui/dashboard', 'kit', 'ui/dashboard'],
  ['kit-ui-patterns', '@tendriller/kit/ui/patterns', 'kit', 'ui/patterns'],
  ['kit-ui-schema-explorer', '@tendriller/kit/ui/schema-explorer', 'kit', 'ui/schema-explorer'],
  ['chronolog-browser', '@chronolog/peer-session/browser', 'peer-session', 'browser.mjs', ['@chronolog/peer-session']],
  // The shared-page view and its room topic. Bundle names stay distinct from the peer-session entry above.
  ['shared-browser-view', '@chronolog/browser/viewer', 'browser', 'viewer'],
  ['shared-browser-topic', '@chronolog/browser/domain', 'browser', 'domain'],
  // `createLiveView` and nothing else, for a page without a log of its own: `/browser` takes fifteen times as much
  ['chronolog-live-view', '@chronolog/peer-session/live-view', 'peer-session', 'live-view.mjs'],
  ['chronolog-kernel', '@chronolog/peer-session/kernel', 'peer-session', 'kernel.mjs'],
  ['chronolog-home-identity', '@chronolog/peer-session/home-identity', 'peer-session', 'home-identity.mjs'],
  ['chronolog-zk-seat', '@chronolog/peer-session/zk-seat', 'peer-session', 'zk-seat.mjs'],
  ['wasm-os-browser', '@chronolog/wasm-os/browser', 'wasm-os', 'browser'],
  ['wasm-os-build-claims', '@chronolog/wasm-os/build-claims', 'wasm-os', 'build-claims'],
  ['wasm-os-effect-jobs', '@chronolog/wasm-os/effect-jobs', 'wasm-os', 'effect-jobs'],
  ['wasm-os-fork', '@chronolog/wasm-os/fork', 'wasm-os', 'fork'],
  ['wasm-os-friendly-errors', '@chronolog/wasm-os/friendly-errors', 'wasm-os', 'friendly-errors'],
  ['wasm-os-http', '@chronolog/wasm-os/http', 'wasm-os', 'http'],
  ['wasm-os-jobs', '@chronolog/wasm-os/jobs', 'wasm-os', 'jobs'],
  ['wasm-os-notebook-kernel', '@chronolog/wasm-os/notebook-kernel', 'wasm-os', 'notebook-kernel'],
  ['wasm-os-notebook-outputs', '@chronolog/wasm-os/notebook-outputs', 'wasm-os', 'notebook-outputs'],
  ['wasm-os-proc-coprocessor', '@chronolog/wasm-os/proc-coprocessor', 'wasm-os', 'proc-coprocessor'],
  ['wasm-os-proc-interactions', '@chronolog/wasm-os/proc-interactions', 'wasm-os', 'proc-interactions'],
  ['wasm-os-proc-templates', '@chronolog/wasm-os/proc-templates', 'wasm-os', 'proc-templates'],
  ['wasm-os-provenance', '@chronolog/wasm-os/provenance', 'wasm-os', 'provenance'],
  ['wasm-os-root-run', '@chronolog/wasm-os/root-run', 'wasm-os', 'root-run'],
  ['wasm-os-run-output', '@chronolog/wasm-os/run-output', 'wasm-os', 'run-output'],
  ['wasm-os-step-refusals', '@chronolog/wasm-os/step-refusals', 'wasm-os', 'step-refusals'],
  ['wasm-os-timeline', '@chronolog/wasm-os/timeline', 'wasm-os', 'timeline'],
  ['wasm-os-typed-input', '@chronolog/wasm-os/typed-input', 'wasm-os', 'typed-input'],
]);

/** Static synthetic modules generated alongside the bundled SDK chunks. @type {Readonly<Record<string, string>>} */
export const SHARED_SDK_STATIC_IMPORTS = Object.freeze({
  '@chronolog/peer-session/receipt-verifier-metered.wasm': 'chronolog-receipt-verifier.mjs',
});

/** The names of `@tendriller/kit` itself (docs/tutorial/shared/index.mjs). All other helpers are imported from their own file. */
export const KIT_MAIN_NAMES = Object.freeze(['browserProfileId', 'liveViewKey', 'liveViewStorage', 'loadPublicConfiguration',
  'openPageStorage', 'pageElement', 'persistedSnapshot', 'savePersistedSnapshot', 'syncState', 'untilLocalOpen', 'zeroRecordState']);

const KIT_MAIN_IMPORT = /\b(?:import|export)\s*\{([^{}]*)\}\s*from\s*["']([^"']+)["']/gu;

/**
 * What is wrong when `code` imports a name from `@tendriller/kit` that is not in it, and which file has
 * it; else null. The compiler leaves SDK imports to the browser, where the page would stay empty.
 * `main`: where the build's import map has `@tendriller/kit`, when that is no `/…/kit.mjs`.
 * @param {string} path @param {string} code @param {string} [main] @returns {Promise<string | null>}
 */
export async function kitImportProblem(path, code, main) {
  const missing = new Set();
  for (const [, names, from] of code.matchAll(KIT_MAIN_IMPORT)) {
    if (from !== '@tendriller/kit' && from !== main && !/^\/.+\/kit\.mjs$/u.test(from)) continue;
    for (const name of names.split(',').map(name => name.trim().split(/\s+as\s+/u)[0])) if (name && !KIT_MAIN_NAMES.includes(name)) missing.add(name);
  }
  if (!missing.size) return null;
  const { KIT_FILES } = await import('./kit-names.mjs');
  const where = [...missing].map(name => {
    const files = Object.entries(KIT_FILES).filter(([, names]) => names.split(' ').includes(name)).map(([file]) => `'${file}'`);
    return files.length ? `${name} is in ${files.join(' or ')}.` : `The kit has no ${name}.`;
  });
  return `${path} imports ${[...missing].join(', ')} from '@tendriller/kit', which doesn't have ${missing.size > 1 ? 'them' : 'it'}. ${where.join(' ')}`;
}

/** Build the `{ [specifier]: url }` import map for a given SDK base URL. @returns {Record<string, string>} */
export function buildSdkImportmap(baseUrl = '/_tendril/sdk') {
  const b = String(baseUrl).replace(/\/+$/u, '');
  /** @type {Record<string, string>} */
  const imports = {};
  for (const [bundleName, specifier, , , aliases] of SHARED_SDK_ENTRIES) {
    if (aliases) {
      for (const alias of aliases) imports[alias] = `${b}/${bundleName}.mjs`;
    }
    imports[specifier] = `${b}/${bundleName}.mjs`;
  }
  for (const [specifier, file] of Object.entries(SHARED_SDK_STATIC_IMPORTS)) {
    imports[specifier] = `${b}/${file}`;
  }
  return imports;
}
