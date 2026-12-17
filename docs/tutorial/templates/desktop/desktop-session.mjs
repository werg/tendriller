export { openBrowserOwner } from '@tendriller/core/browser-owner';
export { createOsBridge, shellQuote } from '@tendriller/core/os-bridge';
export { foregroundArgv, processTreeTopic } from '@chronolog/wasm-os/jobs';
export { classifyEffectCommand, describeJobEffects } from '@chronolog/wasm-os/effect-jobs';
export { createLiveView } from '@chronolog/peer-session/browser';
export { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
export { createChronologView } from '@tendriller/kit/helpers/view-renderer';
export { roomAgents, reviewedSharedFile } from '@tendriller/kit/helpers/room-agents';
export { desktopProcessViews } from './process-views.mjs';
export { packageShelf, enablePackage } from './portable-apps.mjs';
export { sharedGui } from './shared-gui.mjs';
export { notebookKernels } from './notebook-host.mjs';
import * as provisionalProc from '@tendriller/kit/helpers/provisional-proc';
export const { terminalJobUpdates, roomProcessPermissions, submitProcessWindow } = provisionalProc;
export const roomTemplatePermissions = provisionalProc.roomTemplatePermissions ?? ((guests, rules) => ({
  ...roomProcessPermissions(guests, rules), deliver: 'admins', signal: 'admins',
}));
export const pythonTemplateForkUpdates = provisionalProc.pythonTemplateForkUpdates ?? (({ procTopic, templatePid, childPid, permissions, win, expectedPid }) => {
  const updates = [{ topic: procTopic, command: 'fork', input: { command: 'fork', arguments: { pid: templatePid, childPid } } }];
  if (permissions) {
    updates.push({ topic: procTopic, command: 'setPermissions', input: { command: 'setPermissions', arguments: { pid: childPid, permissions } } });
  }
  if (win) {
    updates.push({ topic: 'wm', command: 'openWindow', input: { command: 'openWindow', arguments: {
      id: win.id, title: win.title, kind: 'terminal', pid: childPid, appName: 'python',
      ...(expectedPid !== undefined && { expectedPid }),
    } } });
  }
  return updates;
});
export { startHttpEgress, httpPrompter, rememberedOrigins } from '@tendriller/kit/helpers/http-egress';
