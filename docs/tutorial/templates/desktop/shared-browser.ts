// SPDX-License-Identifier: MIT
/**
 * Desktop Browser window: backed by `@chronolog/browser`, supporting both:
 * - Best-effort direct browsing with zero companion required (localhost servers and
 *   iframe-compatible web pages right inside the Desktop window, with seamless 1-click escape
 *   to a real browser tab for iframe-incompatible pages), and
 * - Full collaborative Shared Browser sessions via the `@chronolog/browser` companion /
 *   extension over the Shared VM's direct links and room log.
 *
 * Also defines the default OS launcher contract (`OS_BROWSER_ENV` and `parseBrowserLaunchCommand`)
 * so shell commands (`open`, `xdg-open`, `browser`, `sensible-browser`), Python `webbrowser.open`,
 * terminal hyperlinks, and `OSC 777;open-url;<url>` all launch this Desktop Browser app.
 */
import { mountSharedBrowser } from '@chronolog/browser/viewer';
import { BROWSER_TOPIC } from '@chronolog/browser/domain';
export { OS_BROWSER_ENV, parseBrowserLaunchCommand, type BrowserLaunchIntent } from './browser-launch.ts';

export interface CreateSharedBrowserOptions {
  session?: object | null;
  links?: object | null;
  canWrite: () => boolean;
  label?: string;
  nameOf?: (device: string) => string | null | undefined;
  initialUrl?: string;
}

export function createSharedBrowser(
  container: HTMLElement,
  { session = null, links = null, canWrite, label = '', nameOf, initialUrl }: CreateSharedBrowserOptions,
): { update(win?: { url?: string | null }): void; fit(): void; focus(): void; openUrl(url: string, options?: { newTab?: boolean }): void; destroy(): void } {
  // What stands there until now stays if this fails: it then says why
  const before = [...container.childNodes];
  let lastWinUrl = initialUrl?.trim() ?? '';
  const view = mountSharedBrowser(container, {
    session,
    links,
    topic: BROWSER_TOPIC,
    canWrite,
    label,
    nameOf,
    command: 'tendril share https://example.com',
    allowDirect: true,
    ...(initialUrl ? { initialUrl } : {}),
  } as Parameters<typeof mountSharedBrowser>[1]);
  for (const node of before) node.remove();
  return {
    update(win?: { url?: string | null }) {
      const nextUrl = typeof win?.url === 'string' ? win.url.trim() : '';
      if (nextUrl && nextUrl !== lastWinUrl) {
        lastWinUrl = nextUrl;
        view.open(nextUrl);
      }
      view.update();
    },
    fit: () => view.fit(),
    focus: () => view.focus(),
    openUrl: (url: string, options?: { newTab?: boolean }) => view.open(url, options),
    destroy: () => view.destroy(),
  };
}
