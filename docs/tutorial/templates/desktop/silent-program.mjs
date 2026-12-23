// What a window shows when this device stopped stepping its program (silent-steps.mjs).
import { withDescendants } from '@tendriller/kit/helpers/process-scheduler';
import { silenceKey, silentWords } from '@tendriller/kit/helpers/silent-steps';
import { friendlyError } from './friendly-failures.mjs';

/**
 * A row at a window whose program this device stopped stepping, as it computes and computes and shows
 * nothing (silent-steps.mjs): the person says whether it goes on.
 * @param {object} options
 * @param {import('./process-views.mjs').ProcWindow} options.win
 * @param {import('@tendriller/kit/helpers/silent-steps').SilenceWatch} options.silence
 * @param {() => Readonly<Record<string, Partial<import('@chronolog/wasm-os/shapes').ProcRecord>>> | null | undefined} options.tree
 * @param {(pid: string) => Promise<unknown>} options.stop
 * @param {() => unknown} [options.onChange] a program of the window paused, or goes on
 */
export function silenceNotice({ win, silence, tree, stop, onChange = () => {} }) {
  const row = document.createElement('div');
  row.className = 'pane-row process-draft silent-program';
  row.setAttribute('role', 'status');
  const text = document.createElement('span');
  const button = (/** @type {string} */ label, /** @type {(pid: string) => unknown} */ act) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.onclick = () => { for (const pid of paused()) act(pid); };
    return el;
  };
  // The window's program, or one it started
  const paused = () => [...withDescendants(tree() ?? {}, [win.pid])].filter(pid => silence.paused(silenceKey(win, pid)));
  const update = () => {
    const [pid] = paused();
    row.hidden = pid === undefined;
    if (pid !== undefined) text.textContent = silentWords(silence.cost(silenceKey(win, pid)));
  };
  row.append(text, button('Keep running', pid => silence.goOn(silenceKey(win, pid))),
    button('Stop', pid => void stop(pid).catch(error => { text.textContent = friendlyError(error)?.title ?? 'The program could not be stopped.'; })));
  const end = silence.onChange(key => {
    const before = row.hidden;
    update();
    if (row.hidden !== before) onChange();
    return paused().some(pid => silenceKey(win, pid) === key);
  });
  update();
  return { row, get shown() { return !row.hidden; }, destroy() { end(); row.remove(); } };
}
