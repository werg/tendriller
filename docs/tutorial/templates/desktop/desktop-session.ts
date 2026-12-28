export { openBrowserOwner } from '@tendriller/core/browser-owner';
export { createOsBridge, shellQuote } from '@tendriller/core/os-bridge';
export { foregroundArgv, processTreeTopic } from '@chronolog/wasm-os/jobs';
export { classifyEffectCommand, describeJobEffects } from '@chronolog/wasm-os/effect-jobs';
export { createApplicationBackend, createLiveView } from '@chronolog/peer-session/browser';
export { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
export { createChronologView } from '@tendriller/kit/helpers/view-renderer';
export { roomAgents, reviewedSharedFile } from '@tendriller/kit/helpers/room-agents';
export { desktopProcessViews } from './process-views.ts';
export { packageShelf, enablePackage } from './portable-apps.ts';
export { sharedGui } from './shared-gui.ts';
export { notebookKernels } from './notebook-host.ts';
import * as provisionalProc from '@tendriller/kit/helpers/provisional-proc';
export const { terminalJobUpdates, roomProcessPermissions, submitProcessWindow, writeRefusal } = provisionalProc;
export const roomTemplatePermissions = provisionalProc.roomTemplatePermissions ?? ((
  guests: Parameters<typeof roomProcessPermissions>[0],
  rules?: Parameters<typeof roomProcessPermissions>[1],
) => ({
  ...roomProcessPermissions(guests, rules), deliver: 'admins', signal: 'admins',
}));
export const templateForkUpdates = provisionalProc.templateForkUpdates;
export { createAdmissionCache, createDesktopSnapshotReader } from './desktop-store.ts';
export { joinWindowGroup, joinProcessGroup } from '@tendriller/kit/helpers/window-group';
export { slimProcessRecord } from '@chronolog/wasm-os/proc-interactions';
/** Shared room process templates were removed in `@chronolog/wasm-os@0.20.0` in favor of `startAhead`. */
export async function findWarmProcessTemplate(_options?: Record<string, unknown>): Promise<null> {
  return null;
}
export { localProcessBranch, localVfsAdapter } from '@tendriller/kit/helpers/local-sandbox';
export { createProcessPrefetcher, createShellWarmer } from './terminal-launcher.ts';
export { createVmHubController } from './vm-hub-controller.ts';
export { mountStoppedNotice } from './stopped-notice.ts';
export { mountNameHome } from './name-prompt.ts';
export { mountProcessScrubber } from './scrubber.ts';
