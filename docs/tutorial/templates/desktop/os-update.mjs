// Whether the log's OS runs an older image than this page ships. The page's administrator device
// (`tendril agent run`, agent.mjs) upgrades it when it opens the page; an administrator elsewhere
// sees an "OS update" button in the status bar whose popover says what updating does and how to
// get it, and nobody else sees anything. os-image.json holds the shipped digest (`npm run
// desktop:os-image` writes it); a page built without it never reports an update.
import { fetchRelease } from './release-url.mjs';

const OS_TOPIC = 'os/desktop';
/** What starts the device that installs the update. */
export const OS_UPDATE_COMMAND = 'tendril agent run';
const LATER = 'chronolog-desktop.os-update-later';
/** @type {Promise<{ image?: unknown } | null> | undefined} */
let shipped;

export async function osUpdateAvailable(/** @type {{ readView(): Promise<import('@chronolog/wasm-os/shapes').TopicReader> }} */ session) {
  shipped ??= fetchRelease('./os-image.json', import.meta.url)
    .then(response => response.ok ? response.json() : null).catch(() => null);
  const image = (await shipped)?.image;
  if (typeof image !== 'string') return false;
  const view = await session.readView();
  const bound = await view.query(OS_TOPIC, { query: 'image' }).catch(() => undefined);
  // An OS bound before images had a digest answers null: it is older too.
  return bound !== undefined && bound !== image;
}

/**
 * The status bar's "OS update" button (`button`, popovertarget `pop`): hidden until `set(true)`,
 * and after "Later" until this tab reloads. The popover explains the update and copies the command
 * that installs it. Returns `{ set(available) }`.
 */
/**
 * @param {{ button?: HTMLElement | null, pop?: HTMLElement | null, doc?: Document, clipboard?: Pick<Clipboard, 'writeText'>, storage?: Pick<Storage, 'getItem' | 'setItem'> }} options
 */
export function mountOsUpdate({ button, pop, doc = document, clipboard = globalThis.navigator?.clipboard, storage = globalThis.sessionStorage }) {
  if (!button || !pop) return { set(/** @type {unknown} */ _available) {} };
  const later = () => { try { return storage?.getItem(LATER) === '1'; } catch { return false; } };
  /**
   * @template {keyof HTMLElementTagNameMap} K
   * @param {K} tag
   * @param {Partial<HTMLElementTagNameMap[K]>} [props]
   * @param {(Node | string)[]} children
   */
  const make = (tag, props = {}, ...children) => {
    const node = Object.assign(doc.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const status = make('small', { className: 'os-update-status' });
  status.setAttribute('role', 'status');
  const copy = make('button', { type: 'button', className: 'primary', textContent: 'Copy command' });
  copy.dataset.action = 'copy-os-update';
  copy.onclick = async () => {
    try { await clipboard.writeText(OS_UPDATE_COMMAND); status.textContent = 'Copied. Run it on the administrator device.'; }
    catch { status.textContent = `Copy did not work: type ${OS_UPDATE_COMMAND} yourself.`; }
  };
  const dismiss = make('button', { type: 'button', textContent: 'Later' });
  dismiss.dataset.action = 'later';
  dismiss.title = 'Hide this until the page reloads';
  dismiss.onclick = () => {
    try { storage?.setItem(LATER, '1'); } catch { /* Storage blocked: hidden for now only */ }
    try { pop.hidePopover?.(); } catch { /* Not open */ }
    button.hidden = true;
  };
  pop.replaceChildren(
    make('h3', { id: 'os-update-title', textContent: 'Chronolog OS update' }),
    make('p', { textContent: 'This desktop runs an older OS image than this page ships. Updating brings its newer commands and programs. Files, windows and running programs keep going.' }),
    make('p', {}, 'The page\'s administrator device installs it when it opens this page: start ', make('code', { textContent: OS_UPDATE_COMMAND }),
      ' there, or restart it if it is running.'),
    make('div', { className: 'pop-actions' }, copy, dismiss),
    status,
  );
  return {
    set(/** @type {unknown} */ available) {
      button.hidden = !available || later();
      if (button.hidden) try { pop.hidePopover?.(); } catch { /* Not open */ }
    },
  };
}
