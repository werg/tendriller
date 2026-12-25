// SPDX-License-Identifier: MIT
/**
 * Shared Browser window: everyone with this window open runs their own live copy of one website and
 * can act in it. It loads through one member's computer, with the @chronolog/browser companion, and
 * goes to the others over this Shared VM's direct links; what people do is kept in its log. The
 * window is private to each visitor (their size and place); what it shows is shared.
 *
 * The view and topic come from the public @chronolog/browser package.
 */
import { mountSharedBrowser } from '@chronolog/browser/viewer';
import { BROWSER_TOPIC } from '@chronolog/browser/domain';

/**
 * @param {HTMLElement} container
 * @param {{ session: object, links: object | null, canWrite: () => boolean, label?: string, nameOf?: (device: string) => string | null | undefined }} options
 * @returns {{ update(): void, fit(): void, focus(): void, destroy(): void }}
 */
export function createSharedBrowser(container, { session, links, canWrite, label = '', nameOf }) {
  // What stands there until now stays if this fails: it then says why
  const before = [...container.childNodes];
  const view = mountSharedBrowser(container, /** @type {Parameters<typeof mountSharedBrowser>[1]} the generated view's own options */ ({
    session, links, topic: BROWSER_TOPIC, canWrite, label, nameOf,
    command: 'tendril share https://example.com',
  }));
  for (const node of before) node.remove();
  return view;
}
