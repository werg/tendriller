// SPDX-License-Identifier: MIT
// Internet access for programs inside Chronolog OS, released by the person whose
// process asked. This tab runs the portable gateway from `@chronolog/wasm-os/http`
// for this account's own processes only: it asks per origin, fetches with the
// browser's own fetch, and records the answer so every replica replays it. No host
// relays the request: an origin that refuses cross-origin requests answers with an
// error receipt. Nothing runs for other members and nothing runs while this tab is closed.
import { createEgressGateway } from '@chronolog/wasm-os/http';

const ORIGINS = 'chronolog.http.origins';

/** @typedef {NonNullable<Parameters<typeof createEgressGateway>[1]>} GatewayOptions */
/** What a person is asked to release. @typedef {Parameters<NonNullable<GatewayOptions['approve']>>[0]} HttpRelease */

/**
 * Origins this browser profile allowed for this page ("Always for this origin"), revocable in Settings.
 * @param {Pick<Storage, 'getItem' | 'setItem'> | null | undefined} storage
 */
export function rememberedOrigins(storage) {
  const read = /** @type {() => Record<string, { grantedAtMs?: number }>} */ (() => {
    try {
      const value = JSON.parse(storage?.getItem(ORIGINS) ?? '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  });
  const write = (/** @type {Record<string, { grantedAtMs?: number }>} */ value) => { try { storage?.setItem(ORIGINS, JSON.stringify(value)); } catch { /* storage unavailable: ask again */ } };
  return Object.freeze({
    has: (/** @type {string} */ origin) => Object.hasOwn(read(), origin),
    list: () => Object.entries(read()).map(([origin, row]) => ({ origin, grantedAtMs: row?.grantedAtMs ?? 0 }))
      .sort((a, b) => a.origin.localeCompare(b.origin)),
    allow(/** @type {string} */ origin) { write({ ...read(), [origin]: { grantedAtMs: Date.now() } }); },
    revoke(/** @type {string} */ origin) { const value = read(); delete value[origin]; write(value); },
  });
}

let opened = /** @type {Promise<IDBDatabase> | null | undefined} */ (undefined);
function journalDb() {
  opened ??= /** @type {Promise<IDBDatabase>} */ (new Promise((resolve, reject) => {
    const request = indexedDB.open('chronolog-desktop-http', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('requests');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('HTTP request journal is unavailable.'));
  })).catch(error => { opened = null; throw error; });
  return opened;
}

/** The dispatch journal in IndexedDB: a reload never sends an interrupted write twice. */
export const indexedDbHttpJournal = Object.freeze({
  async get(/** @type {string} */ key) {
    const db = await journalDb();
    return new Promise((resolve, reject) => {
      const read = db.transaction('requests', 'readonly').objectStore('requests').get(key);
      read.onsuccess = () => resolve(read.result ?? null);
      read.onerror = () => reject(new Error('HTTP request journal is unavailable.'));
    });
  },
  async set(/** @type {string} */ key, /** @type {unknown} */ value) {
    const db = await journalDb();
    return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      const tx = db.transaction('requests', 'readwrite', { durability: 'strict' });
      tx.objectStore('requests').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new Error('HTTP request journal is unavailable.'));
    }));
  },
  async delete(/** @type {string} */ key) {
    const db = await journalDb();
    return /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
      const tx = db.transaction('requests', 'readwrite', { durability: 'strict' });
      tx.objectStore('requests').delete(key);
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new Error('HTTP request journal is unavailable.'));
    }));
  },
  async keys() {
    const db = await journalDb();
    return /** @type {Promise<string[]>} */ (new Promise((resolve, reject) => {
      const read = db.transaction('requests', 'readonly').objectStore('requests').getAllKeys();
      read.onsuccess = () => resolve(read.result.map(String));
      read.onerror = () => reject(new Error('HTTP request journal is unavailable.'));
    }));
  },
});

/**
 * Start releasing `owner`'s requests from this tab. `prompt({ origin, program, method, url })`
 * asks the person and resolves to 'once', 'origin' or 'denied'; an origin remembered in
 * `origins` is allowed without asking.
 *
 * @param {object} options
 * @param {Parameters<typeof createEgressGateway>[0]} options.session
 * @param {string} options.owner
 * @param {(release: HttpRelease) => string | Promise<string>} options.prompt
 * @param {Pick<ReturnType<typeof rememberedOrigins>, 'has' | 'allow'>} options.origins
 * @param {GatewayOptions['journal']} [options.journal]
 * @param {string} [options.procTopic]
 * @param {string} [options.driveTopic]
 * @param {string} [options.domain]
 * @param {GatewayOptions['programOf']} [options.programOf]
 * @param {GatewayOptions['onError']} [options.onError]
 * @param {GatewayOptions['onReceipt']} [options.onReceipt]
 * @param {typeof fetch} [options.fetchFn]
 */
export function startHttpEgress({
  session, owner, prompt, origins, journal = indexedDbHttpJournal,
  procTopic = 'procs', driveTopic = 'vfs', domain = 'os', programOf, onError, onReceipt, fetchFn = globalThis.fetch.bind(globalThis),
}) {
  const gateway = createEgressGateway(session, {
    owner, procTopic, driveTopic, domain, journal, onError, onReceipt, fetchFn,
    // Like every desktop process input, the delivery folds with this browser's attestation.
    submitOptions: { attest: true },
    ...(programOf ? { programOf } : {}),
    // A long answer is kept apart from its receipt, under the same key as the processes: open on a public page only
    contentOptions: { domain },
    async approve(request) {
      if (origins.has(request.origin)) return 'origin';
      const answer = await prompt(request);
      if (answer === 'origin') origins.allow(request.origin);
      return answer === 'once' || answer === 'origin' ? answer : /** @type {const} */ ('denied');
    },
  });
  gateway.start();
  return gateway;
}

/**
 * One prompt at a time in `dialog` (a manual popover with `[data-http-program]`,
 * `[data-http-origin]` and buttons `[data-http-answer=once|origin|denied]`).
 * Requests for an origin already answered "always" while queued are not asked again.
 * @param {HTMLElement} dialog
 * @param {{ origins?: Pick<ReturnType<typeof rememberedOrigins>, 'has'> | null }} [options]
 */
export function httpPrompter(dialog, { origins } = {}) {
  /** @typedef {{ request: HttpRelease, resolve: (answer: string) => void }} Asked */
  const queue = /** @type {Asked[]} */ ([]);
  let showing = /** @type {Asked | null} */ (null);
  // The dialog's markup has every element named above
  const part = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (dialog.querySelector(selector));
  const next = () => {
    if (showing || !queue.length) return;
    showing = /** @type {Asked} the queue is not empty */ (queue.shift());
    if (origins?.has(showing.request.origin)) { const done = showing; showing = null; done.resolve('origin'); next(); return; }
    part('[data-http-program]').textContent = showing.request.program || 'A program';
    part('[data-http-origin]').textContent = showing.request.origin;
    part('[data-http-method]').textContent = showing.request.method === 'GET' ? '' : ` (${showing.request.method})`;
    dialog.showPopover?.();
    /** @type {HTMLElement | null} */ (dialog.querySelector('[data-http-answer="once"]'))?.focus();
  };
  dialog.addEventListener('click', event => {
    const answer = /** @type {HTMLElement} */ (event.target).closest?.('[data-http-answer]')?.dataset.httpAnswer;
    if (!answer || !showing) return;
    const done = showing;
    showing = null;
    dialog.hidePopover?.();
    done.resolve(answer);
    next();
  });
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !showing) return;
    event.preventDefault();
    /** @type {HTMLElement | null} */ (dialog.querySelector('[data-http-answer="denied"]'))?.click();
  });
  return (/** @type {HttpRelease} */ request) => /** @type {Promise<string>} */ (new Promise(resolve => { queue.push({ request, resolve }); next(); }));
}
