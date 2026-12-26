// A page's refused writes, told to the person who made them. Chronolog keeps what this device wrote
// and the page refused, over reloads and for every tab (`refusals()`); this follows that list and
// hands each entry to one teller: the page's own (`session.refusedWrites.tell`), else the notice
// every page has (`noticeRefusedWrites`, session/page-notices.ts). A listener only: nothing waits
// for a verdict, asks the host or polls.
//
// A page that already looks at a write's outcome tells its refusal itself, so the notice leaves that
// write alone: the verdict objects `submit`, `write` and `command` hand out note it (`noted`).

import type { FollowedRelease } from '@chronolog/peer-session';
import type { RemoteLogApplication } from '@chronolog/peer-session/log-service';
import { backgroundWrite, describeWrite, quotedText, refusalWords, writtenText } from '../contract/refused-writes.ts';
import { notedWrites } from './log-refusals.ts';
import { removePageNotice, showPageNotice } from './page-notices.ts';
import type { PageExtensions } from './page-session.ts';

export type { RemoteLogApplication, FollowedRelease };
export type LogRefusal = Awaited<ReturnType<RemoteLogApplication['refusals']>>[number];

/**
 * Who tells refusals: `show` a new one, `hide` one that is over (dismissed in another tab, sent
 * again, or accepted after all).
 * `earlier` says it was there when the page opened. A refusal whose verdict page code read is that
 * code's to tell and never comes here, unless the teller `claims` the write.
 */
export interface Teller {
  claims?(operationId: string): boolean;
  show(refusal: LogRefusal, how: { readonly earlier: boolean }): unknown;
  hide?(operationId: string): unknown;
}

/** `session.refusedWrites`. */
export interface RefusedWrites {
  /** Every refusal on this device nobody dismissed, oldest first: background work too, which no teller gets. */
  list(): Promise<LogRefusal[]>;
  /** The page tells refusals itself from now on, and the notice stays quiet; returns the stop. (`standard`: the notice's own place.) */
  tell(teller: Teller, options?: { standard?: boolean }): () => void;
  /** It was told: gone in every tab, after a reload too. */
  dismiss(operationId: string): Promise<void>;
  /** The same change as a new write, made now; the old one is dismissed. */
  sendAgain(operationId: string): Promise<unknown>;
}

/** How long the notice leaves a new refusal to the page's own code, which may be about to read the verdict. */
const PAGE_FIRST_MS = 1500;

export function followRefusedWrites(
  session: Pick<RemoteLogApplication, 'refusals' | 'acknowledgeRefusal' | 'submit'>,
  /** The owner's `refusals.*` (session/log-refusals.ts). */
  extensions: PageExtensions | null,
): { refusedWrites: RefusedWrites; noted: <O>(operation: O) => O } {
  /** What the current teller was given. */
  const shown = new Set<string>();
  let own: Teller | null = null;
  let standard: Teller | null = null;
  let following = false;
  let first = true;
  let last: Promise<void> = Promise.resolve();
  const teller = (): Teller | null => own ?? standard;
  const claimed = (operationId: string): boolean => teller()?.claims?.(operationId) === true;

  const list = async (): Promise<LogRefusal[]> => [...await session.refusals()];
  const people = async (): Promise<LogRefusal[]> => (await list()).filter(refusal => !backgroundWrite(refusal));
  const hide = (operationId: string): void => { if (shown.delete(operationId)) void teller()?.hide?.(operationId); };
  // Through the owner, so the profile's other tabs hear it, and a device that may not write can too
  const dismiss = async (operationId: string): Promise<void> => {
    await (extensions ? extensions.call('refusals.dismiss', [operationId]) : session.acknowledgeRefusal(operationId));
    hide(operationId);
  };
  const refresh = (): Promise<void> => last = last.then(async () => {
    if (teller() === null) return;
    const earlier = first;
    first = false;
    let now = await people();
    const show = (refusals: readonly LogRefusal[]): void => {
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
  const handOver = (change: () => void): void => {
    for (const id of [...shown]) hide(id);
    change();
    if (teller() === null) return;
    if (!following) {
      following = true;
      extensions?.subscribe?.(message => { if ((message as { topic?: unknown } | null)?.topic === 'refusals') void refresh(); });
    }
    void refresh();
  };

  const refusedWrites: RefusedWrites = Object.freeze({
    list,
    dismiss,
    tell(next: Teller, { standard: everyPage = false }: { readonly standard?: boolean } = {}) {
      if (everyPage) handOver(() => { standard = next; });
      else handOver(() => { own = next; });
      return () => {
        if (standard === next) handOver(() => { standard = null; });
        else if (own === next) handOver(() => { own = null; });
      };
    },
    async sendAgain(operationId: string) {
      const refusal = (await list()).find(r => r.operationId === operationId);
      if (!refusal) throw Object.assign(Error('This change is no longer listed.'), { code: 'REFUSAL_NOT_FOUND' });
      const operation = await session.submit({
        updates: refusal.updates as Parameters<typeof session.submit>[0]['updates'],
        operationId: `again.${crypto.randomUUID()}`,
      });
      await dismiss(operationId);
      return operation;
    },
  });

  // Whoever reads that a write was refused tells it
  const noted = notedWrites(id => (claimed(id) ? undefined : dismiss(id)));
  return { refusedWrites, noted };
}

/** Mount the notice for a tab's session (`openBrowserOwner` does, for every page). */
export function noticeRefusedWrites(session: { readonly refusedWrites: RefusedWrites; readonly status: { readonly canAuthor: boolean } }): void {
  const { refusedWrites } = session;
  refusedWrites.tell({
    show(refusal) {
      const { title, next, again, heading = 'Not saved', group = 'changes were not saved' } = refusalWords(refusal.code);
      const text = writtenText(refusal);
      const id = refusal.operationId;
      showPageNotice({
        id: `refused:${id}`,
        group,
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

/**
 * Show each followed-release notice once on this device (`app.releaseNotices()`): a withdrawn
 * upstream release, one that could not take over the state, or one waiting for an administrator.
 */
export function noticeReleaseEvents(session: { readonly extensions?: PageExtensions | null }): () => void {
  const ext = session?.extensions;
  if (!ext?.call) return () => {};
  let busy = false;
  const pull = (): void => {
    if (busy) return;
    busy = true;
    void Promise.resolve(ext.call('releases.notices', [])).then(items => {
      if (!Array.isArray(items)) return;
      for (const r of items as readonly FollowedRelease[]) {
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
          title,
          advice,
          ...(details ? { details } : {}),
        });
      }
    }).catch(() => {}).finally(() => { busy = false; });
  };
  pull();
  const stop = ext.subscribe?.(message => {
    if ((message as { topic?: unknown } | null)?.topic === 'releaseNotices') pull();
  });
  return () => { stop?.(); };
}

interface TakeoverState {
  readonly takenOver?: readonly { readonly device: string; readonly atMs: number; readonly canTakeBack: boolean }[];
}

/**
 * Show a takeover notice when a device took this page over by sign-in alone (`app.takenOver()`),
 * with a one-click action for any earlier device to take the page back (`app.takeBack()`).
 */
export function noticeTakeover(session: { readonly extensions?: PageExtensions | null }): () => void {
  const ext = session?.extensions;
  if (!ext?.call) return () => {};
  const sync = (st: TakeoverState | null | undefined): void => {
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
  void Promise.resolve(ext.call('admission.state', [])).then(st => sync(st as TakeoverState | null | undefined)).catch(() => {});
  const stop = ext.subscribe?.(message => {
    const m = message as { topic?: unknown; state?: TakeoverState | null } | null;
    if (m?.topic === 'admission') sync(m.state);
  });
  return () => { stop?.(); removePageNotice('taken-over'); };
}
