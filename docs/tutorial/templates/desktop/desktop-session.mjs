export { openBrowserOwner } from '@tendriller/core/browser-owner';
export { createOsBridge, shellQuote } from '@tendriller/core/os-bridge';
export { foregroundArgv } from '@chronolog/wasm-os/jobs';
export { classifyEffectCommand, describeJobEffects } from '@chronolog/wasm-os/effect-jobs';
export { createLiveView } from '@chronolog/peer-session/browser';
export { createTerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
export { createChronologView } from '@tendriller/kit/helpers/view-renderer';
export { roomAgents, reviewedSharedFile } from '@tendriller/kit/helpers/room-agents';
export { desktopProcessViews } from './process-views.mjs';
export { packageShelf, enablePackage } from './portable-apps.mjs';
export { sharedGui } from './shared-gui.mjs';
export { notebookKernels } from './notebook-host.mjs';
export { roomProcessPermissions, submitProcessWindow } from '@tendriller/kit/helpers/provisional-proc';
export { startHttpEgress, httpPrompter, rememberedOrigins } from '@tendriller/kit/helpers/http-egress';

export function terminalJobUpdates({ topic, pid, argv, cwd, tty, permissions, win }) {
  const input = { command: { argv, cwd }, pid, tty };
  if (permissions) input.permissions = permissions;
  const command = (targetTopic, name, args) => ({ topic: targetTopic, command: name, input: { command: name, arguments: args } });
  const updates = [
    { topic, command: 'exec', input },
    command('procs', 'applyFrom', { topic }),
  ];
  if (win) {
    updates.push(command('wm', 'openWindow', {
      id: win.id,
      title: win.title,
      kind: 'terminal',
      pid,
      appName: String(argv?.[0] ?? 'job').slice(0, 64),
    }));
  }
  return updates;
}
