// Whether the log's OS runs an older image than this page ships. The page's administrator device
// (`tendril agent run`, agent.mjs) upgrades it when it opens the page; an administrator elsewhere
// sees an "OS update" button in the status bar whose popover says what updating does and how to
// get it, and nobody else sees anything. os-image.json holds the shipped digest (`npm run
// desktop:os-image` writes it); a page built without it never reports an update.
import type { TopicReader } from '@chronolog/wasm-os/shapes';
import { fetchRelease } from './release-url.ts';

const OS_TOPIC = 'os/desktop';
/** What starts the device that installs the update. */
export const OS_UPDATE_COMMAND = 'tendril agent run';
const LATER = 'chronolog-desktop.os-update-later';
let shipped: Promise<{ image?: unknown } | null> | undefined;

export async function osUpdateAvailable(session: { readView(): Promise<TopicReader> }) {
  shipped ??= fetchRelease('./os-image.json', import.meta.url)
    .then(response => response.ok ? response.json() : null).catch(() => null);
  const image = (await shipped)?.image;
  if (typeof image !== 'string') return false;
  const view = await session.readView();
  const bound = await view.query(OS_TOPIC, { query: 'image' }).catch(() => undefined);
  // An OS bound before images had a digest answers null: it is older too.
  return bound !== undefined && bound !== image;
}

export interface MountOsUpdateOptions {
  button?: HTMLElement | null;
  pop?: HTMLElement | null;
  doc?: Document;
  clipboard?: Pick<Clipboard, 'writeText'>;
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}

/**
 * The status bar's "OS update" button (`button`, popovertarget `pop`): hidden until `set(true)`,
 * and after "Later" until this tab reloads. The popover explains the update and copies the command
 * that installs it. Returns `{ set(available) }`.
 */
export function mountOsUpdate({ button, pop, doc = document, clipboard = globalThis.navigator?.clipboard, storage = globalThis.sessionStorage }: MountOsUpdateOptions) {
  if (!button || !pop) return { set(_available: unknown) {} };
  const later = () => { try { return storage?.getItem(LATER) === '1'; } catch { return false; } };
  const make = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Partial<HTMLElementTagNameMap[K]> = {},
    ...children: (Node | string)[]
  ) => {
    const node = Object.assign(doc.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const status = make('small', { className: 'os-update-status' });
  status.setAttribute('role', 'status');
  const copy = make('button', { type: 'button', className: 'primary', textContent: 'Copy command' });
  copy.dataset.action = 'copy-os-update';
  copy.onclick = async () => {
    try {
      if (!clipboard) throw new Error('Clipboard unavailable');
      await clipboard.writeText(OS_UPDATE_COMMAND);
      status.textContent = 'Copied. Run it on the administrator device.';
    } catch { status.textContent = `Copy did not work: type ${OS_UPDATE_COMMAND} yourself.`; }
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
    set(available: unknown) {
      button.hidden = !available || later();
      if (button.hidden) try { pop.hidePopover?.(); } catch { /* Not open */ }
    },
  };
}
