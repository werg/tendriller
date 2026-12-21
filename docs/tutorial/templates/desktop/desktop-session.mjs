export { openBrowserOwner } from '@tendriller/core/browser-owner';
export { createOsBridge, shellQuote } from '@tendriller/core/os-bridge';
export { foregroundArgv, processTreeTopic } from '@chronolog/wasm-os/jobs';
export { classifyEffectCommand, describeJobEffects } from '@chronolog/wasm-os/effect-jobs';
export { createApplicationBackend, createLiveView } from '@chronolog/peer-session/browser';
export { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
export { createChronologView } from '@tendriller/kit/helpers/view-renderer';
export { roomAgents, reviewedSharedFile } from '@tendriller/kit/helpers/room-agents';
export { desktopProcessViews } from './process-views.mjs';
export { packageShelf, enablePackage } from './portable-apps.mjs';
export { sharedGui } from './shared-gui.mjs';
export { notebookKernels } from './notebook-host.mjs';
import * as provisionalProc from '@tendriller/kit/helpers/provisional-proc';
export const { terminalJobUpdates, roomProcessPermissions, submitProcessWindow, writeRefusal } = provisionalProc;
export const roomTemplatePermissions = provisionalProc.roomTemplatePermissions ?? ((guests, rules) => ({
  ...roomProcessPermissions(guests, rules), deliver: 'admins', signal: 'admins',
}));
export const templateForkUpdates = provisionalProc.templateForkUpdates;
export { startHttpEgress, httpPrompter, rememberedOrigins } from '@tendriller/kit/helpers/http-egress';
export { createAdmissionCache, createDesktopSnapshotReader } from './desktop-store.mjs';
export { joinWindowGroup, joinProcessGroup } from '@tendriller/kit/helpers/window-group';
