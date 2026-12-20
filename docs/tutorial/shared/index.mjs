// @tendriller/kit — Curated browser, worker, and UI helpers for self-hosted Tendriller pages.
// Import from '@tendriller/kit' or any subpath ('@tendriller/kit/helpers/*', '@tendriller/kit/ui/*', '@tendriller/kit/media/*').
export { servePageWorker } from './helpers/page-worker.mjs';
export { openPageStorage } from './helpers/page-storage.mjs';
export { loadPublicConfiguration } from './helpers/boot-fetch.mjs';
export { pageElement, untilLocalOpen } from './helpers/page-element.mjs';
export { browserProfileId } from './helpers/browser-profile.mjs';
export { liveViewKey, liveViewStorage, persistedSnapshot, syncState, zeroRecordState } from './helpers/persisted-view.mjs';
export { createSubmissionState } from './helpers/submission-state.mjs';
export * from './helpers/operation.mjs';
export { createOperationView } from './helpers/operation-view.mjs';
export { mountDevices } from './helpers/devices-view.mjs';
export { mountPageForks } from './helpers/forks-view.mjs';
export { mountDiagnosticsPanel, registerLifecycleFlush } from './helpers/diagnostics-panel.mjs';
export { mountDevTelemetry } from './helpers/dev-telemetry.mjs';
export { mountGovernanceBanner } from './helpers/governance.mjs';
export { mountVisibilityLabel, visibilityLabel, visibilityTarget } from './helpers/visibility.mjs';
export { createSignalRequests } from './helpers/signal-request.mjs';
export { createDraftGuard, holdWhilePendingOperations } from './helpers/live-updates.mjs';
export { mountPublicStarterBar } from './ui/public-starter-bar.mjs';
export { branchUrl, ensurePersonalBranch, mountBranchSwitcher, personalBranchName, sessionBranch } from './helpers/branch-view.mjs';
export { CUSTOMIZE_REQUEST_KIND, discardProposalBranch, listProposalBranches, mountCustomizePanel, promoteProposalBranch, proposalBranchId } from './helpers/customize-panel.mjs';
export { diffPageBranches, diffSqlSchemas, mountBranchDiff } from './helpers/branch-diff.mjs';
export { bootPrivateApp, readDecryptedPublications } from './helpers/private-app-loader.mjs';
export { createToolSessionBridge, loadToolModule, mountAssetTree, publishAssetTree } from './helpers/hub-tools.mjs';
export { createTunnelClient, mountTunnelPreview, previewOriginForTunnel, watchTunnels } from './helpers/tunnel.mjs';
export { createChronologView } from './helpers/view-renderer.mjs';
export { createXtermTerminal, createXtermTerminal as createTerminalWidget } from './helpers/xterm-terminal.mjs';
export { createPredictiveEcho, PREDICT_STYLE_ON, PREDICT_STYLE_OFF } from './helpers/predictive-echo.mjs';
export { createCodeEditor, languageFromPath } from './helpers/code-editor.mjs';
export { createLocalLlmServer } from './helpers/local-llm-server.mjs';
export {
  installNpmPackage,
  installNpmFromManifest,
  installCargoCrate,
  installCargoFromManifest,
  cratesIndexPath,
  parseTar,
  parseZip,
} from './helpers/pkg-registry.mjs';
export {
  PROVISIONAL_SIGNAL_FORMAT,
  provisionalTopicFor,
  compactProvisionalOps,
  buildProcUpdates,
  orderProvisionalBatches,
  isRetryableConflictReason,
  createProvisionalProcController,
} from './helpers/provisional-proc.mjs';
export { createCanvasAppView, drawDisplayList } from './helpers/canvas-view.mjs';
export { createVfsBridge } from './helpers/vfs-bridge.mjs';
export {
  DERIVATION_FORMAT,
  BUILD_RECEIPT_FORMAT,
  STARTER_BUILD_APPS,
  canonicalJson,
  sha256Hex,
  stripWasmCustomSections,
  executableBytes,
  validateCompiledWasmAbi,
  createDerivationDescriptor,
  compileAppInSandbox,
  publishCompiledRoomApp,
} from './helpers/wasm-builder.mjs';
export { observeAdmission } from './connection.mjs';
export {
  INLINE_COPY_FORMAT,
  escapeCopyHtml,
  substituteCopyVars,
  renderCopyHtml,
  extractRawCopy,
  normalizeCopyMap,
  diffCopyMaps,
  copyTopicProgramSource,
  vfsCopyStorage,
  topicCopyStorage,
  mountInlineCopy,
} from './helpers/inline-copy.mjs';
export { releaseUrl } from './helpers/release-url.mjs';
export {
  PREVIEW_BRIDGE_CHANNEL,
  PREVIEW_MIME_BY_EXT,
  normalizeVfsPath,
  buildPreviewDocument,
  dispatchPreviewRequest,
  resolveSdkImportmapPath,
  readBuiltVfsFiles,
  currentSourceHeadSha,
  buildSelfHostedSource,
} from './helpers/source-preview.mjs';
export {
  extractDirectP2pToken,
  parseDirectP2pHash,
  buildDirectP2pInviteUrl,
  createDirectP2pPanel,
} from './helpers/direct-p2p.mjs';
