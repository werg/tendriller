// A page's refused writes, told to the person who made them. Chronolog keeps what this device wrote
// and the page refused, over reloads and for every tab (`refusals()`); this follows that list and
// hands each entry to one teller: the page's own (`session.refusedWrites.tell`), else the notice
// every page has (`noticeRefusedWrites`, session/page-notices.mjs). A listener only: nothing waits
// for a verdict, asks the host or polls.
//
// A page that already looks at a write's outcome tells its refusal itself, so the notice leaves that
// write alone: the verdict objects `submit`, `write` and `command` hand out note it (`noted`).

import { backgroundWrite, describeWrite, quotedText, refusalWords, writtenText } from '../contract/refused-writes.mjs';
import { notedWrites } from './log-refusals.mjs';
import { removePageNotice, showPageNotice } from './page-notices.mjs';

/** @typedef {import('@chronolog/peer-session/log-service').RemoteLogApplication} RemoteLogApplication */
/** @typedef {Awaited<ReturnType<RemoteLogApplication['refusals']>>[number]} LogRefusal */
/**
 * Who tells refusals: `show` a new one, `hide` one that is over (dismissed in another tab, sent
 * again, or accepted after all).
 * `earlier` says it was there when the page opened. A refusal whose verdict page code read is that
 * code's to tell and never comes here, unless the teller `claims` the write.
 * @typedef {{ claims?(operationId: string): boolean, show(refusal: LogRefusal, how: { readonly earlier: boolean }): unknown, hide?(operationId: string): unknown }} Teller
 */
/**
 * `session.refusedWrites`.
 * @typedef {object} RefusedWrites
 * @property {() => Promise<LogRefusal[]>} list Every refusal on this device nobody dismissed, oldest first: background work too, which no teller gets.
 * @property {(teller: Teller, options?: { standard?: boolean }) => () => void} tell The page tells refusals itself from now on, and the notice stays quiet; returns the stop. (`standard`: the notice's own place.)
 * @property {(operationId: string) => Promise<void>} dismiss It was told: gone in every tab, after a reload too.
 * @property {(operationId: string) => Promise<unknown>} sendAgain The same change as a new write, made now; the old one is dismissed.
 */

/** How long the notice leaves a new refusal to the page's own code, which may be about to read the verdict. */
const PAGE_FIRST_MS = 1500;

/**
 * @param {Pick<RemoteLogApplication, 'refusals' | 'acknowledgeRefusal' | 'submit'>} session
 * @param {import('./page-session.mjs').PageExtensions | null} extensions The owner's `refusals.*` (session/log-refusals.mjs).
 * @returns {{ refusedWrites: RefusedWrites, noted: <O>(operation: O) => O }}
 */
export function followRefusedWrites(session, extensions) {
  /** What the current teller was given. @type {Set<string>} */
  const shown = new Set();
  /** @type {Teller | null} */
  let own = null, /** @type {Teller | null} */ standard = null, following = false, first = true, /** @type {Promise<void>} */ last = Promise.resolve();
  const teller = () => own ?? standard;
  const claimed = (/** @type {string} */ operationId) => teller()?.claims?.(operationId) === true;

  const list = async () => [...await session.refusals()];
  const people = async () => (await list()).filter(refusal => !backgroundWrite(refusal));
  const hide = (/** @type {string} */ operationId) => { if (shown.delete(operationId)) void teller()?.hide?.(operationId); };
  // Through the owner, so the profile's other tabs hear it, and a device that may not write can too
  const dismiss = async (/** @type {string} */ operationId) => {
    await (extensions ? extensions.call('refusals.dismiss', [operationId]) : session.acknowledgeRefusal(operationId));
    hide(operationId);
  };
  const refresh = () => last = last.then(async () => {
    if (teller() === null) return;
    const earlier = first;
    first = false;
    let now = await people();
    const show = (/** @type {readonly LogRefusal[]} */ refusals) => {
      for (const refusal of refusals) {
        if (shown.has(refusal.operationId)) continue;
        shown.add(refusal.operationId);
        void teller()?.show(refusal, { earlier });
      }
    };
    show(now.filter(r => claimed(r.operationId)));
    if (now.some(r => !shown.has(r.operationId))) {
      await new Promise(resolve => setTimeout(resolve, PAGE_FIRST_MS));
      now = await people();
    }
    const ids = new Set(now.map(r => r.operationId));
    for (const id of [...shown]) if (!ids.has(id)) hide(id);
    show(now);
  }).catch(() => {}); // The session closed: the next one lists them
  /** Another teller: what the one before showed is its to show. */
  const handOver = (/** @type {() => void} */ change) => {
    for (const id of [...shown]) hide(id);
    change();
    if (teller() === null) return;
    if (!following) {
      following = true;
      extensions?.subscribe?.(message => { if (/** @type {{ topic?: unknown } | null} */ (message)?.topic === 'refusals') void refresh(); });
    }
    void refresh();
  };

  /** @type {RefusedWrites} */
  const refusedWrites = Object.freeze({
    list, dismiss,
    tell(/** @type {Teller} */ next, { standard: everyPage = false } = {}) {
      if (everyPage) handOver(() => { standard = next; });
      else handOver(() => { own = next; });
      return () => {
        if (standard === next) handOver(() => { standard = null; });
        else if (own === next) handOver(() => { own = null; });
      };
    },
    async sendAgain(/** @type {string} */ operationId) {
      const refusal = (await list()).find(r => r.operationId === operationId);
      if (!refusal) throw Object.assign(Error('This change is no longer listed.'), { code: 'REFUSAL_NOT_FOUND' });
      const operation = await session.submit({ updates: /** @type {Parameters<typeof session.submit>[0]['updates']} */ (refusal.updates), operationId: `again.${crypto.randomUUID()}` });
      await dismiss(operationId);
      return operation;
    },
  });

  // Whoever reads that a write was refused tells it
  const noted = notedWrites(id => (claimed(id) ? undefined : dismiss(id)));
  return { refusedWrites, noted };
}

/**
 * Mount the notice for a tab's session (`openBrowserOwner` does, for every page).
 * @param {{ readonly refusedWrites: RefusedWrites, readonly status: { readonly canAuthor: boolean } }} session
 */
export function noticeRefusedWrites(session) {
  const { refusedWrites } = session;
  refusedWrites.tell({
    show(refusal) {
      const { title, next, again, heading = 'Not saved', group = 'changes were not saved' } = refusalWords(refusal.code), text = writtenText(refusal), id = refusal.operationId;
      showPageNotice({
        id: `refused:${id}`, group,
        // A person knows it by what they wrote, not by the command's name
        title: `${heading}: ${quotedText(refusal) ?? describeWrite(refusal)}`,
        advice: `${title} ${next}`,
        actions: [
          // Without access the same change is refused again: the entry stays, and says so
          ...(again ? [{ label: 'Send again', primary: true, run: () => {
            if (!session.status.canAuthor) throw Error('You still have no access to change this page.');
            return refusedWrites.sendAgain(id);
          } }] : []),
          ...(text ? [{ label: 'Copy', done: 'Copied', run: () => navigator.clipboard.writeText(text) }] : []),
        ],
        details: [refusal.reason && refusal.reason !== refusal.code ? `${refusal.code}: ${refusal.reason}` : refusal.code,
          `Made ${new Date(refusal.authorTimeMs).toLocaleString()}`, `${describeWrite(refusal)} (${id})`].join('\n'),
        onDismiss: () => refusedWrites.dismiss(id),
      });
    },
    hide: operationId => removePageNotice(`refused:${operationId}`),
  }, { standard: true });
}

/** @typedef {import('@chronolog/peer-session').FollowedRelease} FollowedRelease */

/**
 * Show each followed-release notice once on this device (`app.releaseNotices()`): a withdrawn
 * upstream release, one that could not take over the state, or one waiting for an administrator.
 * @param {{ readonly extensions?: import('./page-session.mjs').PageExtensions | null }} session
 */
export function noticeReleaseEvents(session) {
  const ext = session?.extensions;
  if (!ext?.call) return () => {};
  let busy = false;
  const pull = () => {
    if (busy) return;
    busy = true;
    void Promise.resolve(ext.call('releases.notices', [])).then(items => {
      if (!Array.isArray(items)) return;
      for (const r of /** @type {readonly FollowedRelease[]} */ (items)) {
        const topic = r.topics[0] ?? r.domain;
        const seq = r.waits?.seq ?? r.line.seq;
        const kind = r.withdrawn !== null ? 'withdrawn' : r.refused !== null ? 'refused' : 'waits';
        const title = kind === 'withdrawn' ? `The release running on ${topic} was withdrawn.`
          : kind === 'refused' ? `A newer release for ${topic} could not start.`
          : `A newer release for ${topic} is waiting for an administrator.`;
        const advice = kind === 'withdrawn'
          ? 'This page keeps running what it had until a replacement is published or an administrator updates it.'
          : kind === 'refused'
            ? 'The earlier program continues running with your data unchanged.'
            : `It needs an administrator to allow: ${(r.waits?.needs ?? []).join(', ') || 'new permissions'}.`;
        const details = [r.withdrawn, r.refused, r.waits ? `release #${r.waits.seq}: ${r.waits.needs.join(', ')}` : null].filter(Boolean).join('\n');
        showPageNotice({
          id: `release:${topic}:${seq}:${kind}`,
          group: 'page release notices',
          title, advice,
          ...(details ? { details } : {}),
        });
      }
    }).catch(() => {}).finally(() => { busy = false; });
  };
  pull();
  const stop = ext.subscribe?.(message => {
    if (/** @type {{ topic?: unknown } | null} */ (message)?.topic === 'releaseNotices') pull();
  });
  return () => { stop?.(); };
}

/**
 * Show a takeover notice when a device took this page over by sign-in alone (`app.takenOver()`),
 * with a one-click action for any earlier device to take the page back (`app.takeBack()`).
 * @param {{ readonly extensions?: import('./page-session.mjs').PageExtensions | null }} session
 */
export function noticeTakeover(session) {
  const ext = session?.extensions;
  if (!ext?.call) return () => {};
  const sync = (/** @type {{ readonly takenOver?: readonly { readonly device: string, readonly atMs: number, readonly canTakeBack: boolean }[] } | null | undefined} */ st) => {
    const list = st?.takenOver ?? [];
    if (!list.length) { removePageNotice('taken-over'); return; }
    const canTakeBack = list.some(t => t.canTakeBack);
    showPageNotice({
      id: 'taken-over',
      title: list.length === 1 ? 'A device took this page over by signing in alone.' : `${list.length} devices took this page over by signing in alone.`,
      advice: canTakeBack
        ? 'If that was not you, take the page back now to remove it and restore your earlier devices. If it was you, confirm the device in Devices.'
        : 'Confirm the device in Devices from an earlier device, or check with another owner.',
      actions: canTakeBack ? [{ label: 'Take page back', primary: true, run: () => ext.call('admission.takeOverBack', []) }] : [],
      details: list.map(t => `${t.device.slice(0, 16)} (${new Date(t.atMs).toLocaleString()})`).join('\n'),
    });
  };
  void Promise.resolve(ext.call('admission.state', [])).then(st => sync(/** @type {Parameters<typeof sync>[0]} */ (st))).catch(() => {});
  const stop = ext.subscribe?.(message => {
    const m = /** @type {{ topic?: unknown, state?: Parameters<typeof sync>[0] } | null} */ (message);
    if (m?.topic === 'admission') sync(m.state);
  });
  return () => { stop?.(); removePageNotice('taken-over'); };
}
