import type { DesktopWindow } from './desktop-store.ts';

export const NOTEBOOK_KERNEL_TOPIC_RE = /^proc-tree\/(?:nb-|tpl-python-kernel-)/u;
export const PROC_TOPIC_RE = /^proc-tree\//u;

/**
 * Pure topic-relevance check for a mounted Desktop window.
 * Kept in its own tiny module so `page.ts` does not statically pull `desktop-store.ts`,
 * `@chronolog/peer-session/browser`, or `@chronolog/wasm-os/proc-interactions` before `desktop.interactive`.
 */
export function shouldUpdateMountedWindow(
  win: Pick<DesktopWindow, 'kind' | 'procTopic' | 'appName' | 'isLocal'>,
  changedTopics: ReadonlySet<string> | readonly string[] | null | undefined,
  { osTopic = 'os/desktop' }: { osTopic?: string } = {},
): boolean {
  if (!changedTopics) return true;
  const isSet = changedTopics instanceof Set;
  if (!isSet && !Array.isArray(changedTopics)) return true;
  const size = isSet ? changedTopics.size : changedTopics.length;
  if (size === 0) return true;
  const has = isSet
    ? (topic: string) => changedTopics.has(topic)
    : (topic: string) => changedTopics.includes(topic);

  if (has('wm')) return true;
  if (win.procTopic && has(win.procTopic)) return true;

  switch (win.kind) {
    case 'terminal':
      return has('os/journals') || has(osTopic) || has('vfs');
    case 'tui':
    case 'canvas':
    case 'view':
    case 'notebook':
      if (!win.procTopic) {
        for (const topic of changedTopics) {
          if (PROC_TOPIC_RE.test(topic)) return true;
        }
      }
      return false;
    case 'procs':
      if (has(osTopic) || has('sudo')) return true;
      for (const topic of changedTopics) {
        if (PROC_TOPIC_RE.test(topic)) return true;
      }
      return false;
    case 'file-explorer':
      return has('vfs') || has('source') || has('source/desktop') || has('$publications');
    case 'live-preview':
      return has('vfs') || has('source') || has('source/desktop');
    case 'shared-browser':
      return has('browser');
    case 'gui':
      if (win.appName === 'notebook') {
        for (const topic of changedTopics) {
          if (NOTEBOOK_KERNEL_TOPIC_RE.test(topic)) return true;
        }
      }
      return false;
    case 'local-app':
    case 'forks-gallery':
    case 'connect-agent':
    case 'puzzles':
      return false;
    default:
      return true;
  }
}
