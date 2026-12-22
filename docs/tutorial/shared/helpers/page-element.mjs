// Element lookups that stay safe after this page's local data closes.
//
// A removal wipe (a confirmed removal, or "Sign out and remove this page's data from this
// device") ends with the runtime's removal page replacing the document, and that page carries
// none of the app's elements. A handler that runs late (an owner reply, a timer, `hashchange`)
// then finds no element to write to. `pageElement(selector)` answers like
// `document.querySelector(selector)`; once `tendril.local.closed` is true, a lookup that finds
// nothing returns a detached stand-in element instead of null, so the late write goes nowhere
// instead of throwing. Before the close a missing element is still null, so real bugs still show.
//
// `untilLocalOpen()` never settles once local data closed: `await` it after a top-level await
// so a page removed meanwhile starts nothing more. See docs/LOCAL_FIRST.md.
import { localDataClosed } from './page-storage.mjs';

/**
 * An element of the page's own markup, found by id or selector: an HTMLElement that may also be a
 * form control or a link. The markup is ours, so such a lookup is not checked against the
 * element's tag; a cast to the exact element type still fits.
 * @typedef {HTMLElement & {
 *   value?: string, checked?: boolean, disabled?: boolean, open?: boolean, href?: string, src?: string,
 *   type?: string, files?: FileList, name?: string, placeholder?: string, selectionStart?: number, selectionEnd?: number,
 * }} PageElement
 */

const globalRuntime = () => /** @type {{ tendril?: Window['tendril'] }} */ (/** @type {unknown} */ (globalThis)).tendril;

/**
 * @param {string} selector
 * @param {{ root?: ParentNode, runtime?: Window['tendril'] | null }} [options]
 * @returns {PageElement}
 */
export function pageElement(selector, { root = document, runtime = globalRuntime() } = {}) {
  const found = /** @type {PageElement} */ (root.querySelector(selector));
  // A detached <input>: it takes value, checked, disabled, src, textContent, dataset and children.
  return found || !localDataClosed(runtime) ? found : /** @type {PageElement} */ (/** @type {unknown} */ (document.createElement('input')));
}

/** @param {{ runtime?: Window['tendril'] | null }} [options] @returns {Promise<unknown>} Never settles once local data closed. */
export function untilLocalOpen({ runtime = globalRuntime() } = {}) {
  return localDataClosed(runtime) ? new Promise(() => {}) : Promise.resolve();
}
