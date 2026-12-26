/**
 * The person's money, as a page asks for it: what the page's Worker answers, and Namlu's window where they decide.
 * namlu.mjs loads this for a page that uses money.
 */

import { forgetMoney, pageMoney } from './namlu-money.ts';
import type { Allowance, Hold, PageMoney } from '../vendor/namlu-money/page.js';
import type { NamluAllow, NamluAllowance, NamluMoney, NamluWindow } from './namlu-types.d.mts';
import type { NamluError } from './namlu-space.ts';
import type { Connection, Windows } from './namlu-window.ts';

/** `NamluMoney`, with the window that the click opened already where only the click can (`early`). */
export type Purse = Omit<NamluMoney, 'pay' | 'hold' | 'offer'> & {
  pay(request: Parameters<NamluMoney['pay']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['pay']>;
  hold(request: Parameters<NamluMoney['hold']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['hold']>;
  offer(terms: Parameters<NamluMoney['offer']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['offer']>;
};

export type Purses = ReturnType<typeof createPurses>;

interface DecidedState {
  status: string;
  approveUrl?: string;
  id?: string;
  command?: string | null;
}

export function createPurses(
  { NamluError, p, options, read, granted, discovery, accessToken, openBlank, wantsRedirect, early }: Connection,
  { inWindow, redirectTo, approvalId, approvalAddress, isApproval }: Windows,
) {
  /**
   * Makes `state` of money: what `send` answers, once the person decided about it when they had to.
   * Closing Namlu's window without an answer leaves it at `approval`.
   */
  function decided<T extends DecidedState & { refresh(): Promise<T> }>(
    kind: 'payment' | 'hold' | 'capture' | 'allowance',
    source: string,
    send: () => Promise<T>,
    popup: NamluWindow | null,
  ): Promise<T>;
  function decided<T extends DecidedState>(
    kind: 'payment' | 'hold' | 'capture' | 'allowance',
    source: string,
    send: () => Promise<T>,
    popup: NamluWindow | null,
    again: (state: T) => Promise<T>,
  ): Promise<T>;
  function decided<T extends DecidedState>(
    kind: 'payment' | 'hold' | 'capture' | 'allowance',
    source: string,
    send: () => Promise<T>,
    popup: NamluWindow | null,
    again: (state: T) => Promise<T> = state => (state as T & { refresh(): Promise<T> }).refresh(),
  ): Promise<T> {
    if (!p.online()) return Promise.reject(new NamluError('offline', 'This device is offline.'));
    const redirect = wantsRedirect();
    return (async () => {
      try {
        const state = await send();
        if (state.status !== 'approval' || !state.approveUrl) return state;
        const url = approvalAddress(state.approveUrl), id = approvalId(state.approveUrl);
        if (!redirect) popup ??= openBlank();
        if (!popup) return await redirectTo(url, { type: kind, id, source, command: state.command ?? state.id });
        const now = () => again(state);
        const answered = async (): Promise<T | null> => { const found = await now(); return found.status === 'approval' ? null : found; };
        try {
          const outcome = await inWindow(popup, url, isApproval(id), answered);
          if (outcome.polled) return outcome.polled;
        } catch (error) {
          if ((error as NamluError).code !== 'window_closed') throw error;
        }
        return await now(); // the callback is only a hint
      } finally { popup?.close?.(); }
    })();
  }

  /** From the page's Worker, which holds the keys. */
  async function callWorker(name: string, args: readonly unknown[]): Promise<unknown> {
    const session = await (typeof options.session === 'function' ? options.session() : options.session);
    if (!session?.extensions?.call) throw new NamluError('no_session', "Pass the page's session to openSpaces to use money.");
    return session.extensions.call(name, args);
  }

  function purse(source: string, unit?: string): PageMoney {
    const whose = async () => {
      const connection = read()?.connection;
      if (!connection) throw new NamluError('disconnected', 'Connect to Namlu first.');
      const { issuer, money: units = [] } = await discovery(), space = granted()[source];
      if (!space) throw new NamluError('not_connected', `This page was not allowed a Space for ${source}.`);
      const found = unit === undefined ? units[0] : units.find(one => one.name === unit);
      if (!found) throw new NamluError('no_money', unit === undefined ? 'This Namlu service has no money.' : `This Namlu service has no ${unit}.`);
      return { namlu: issuer, connection, space: space.id, money: found };
    };
    return pageMoney({ call: callWorker, whose, token: accessToken });
  }

  /**
   * Returns what `connection.money` gives, for whom the window was opened already.
   * `source`: the page's name for a Space.
   */
  function of(source: string, unit?: string): Purse {
    const ku = purse(source, unit);
    // Whoever a hold is for, and whoever gave an allowance, may have to say so in Namlu's window too
    const hold = (found: Hold): Hold => ({
      ...found,
      settled: async options => hold(await found.settled(options)),
      refresh: async () => hold(await found.refresh()),
      capture: amount => decided('capture', source, async () => hold(await found.capture(amount)), early()),
      release: () => decided('capture', source, async () => hold(await found.release()), early()),
    });
    const allowance = (found: Allowance): Allowance => ({
      ...found,
      settled: async options => allowance(await found.settled(options)),
      refresh: async () => allowance(await found.refresh()),
      revoke: () => decided('allowance', source, async () => allowance(await found.revoke()), early()),
    });
    return {
      ...ku,
      pay: (request, popup) => decided('payment', source, () => ku.pay(request), popup),
      hold: (request, popup) => decided('hold', source, async () => hold(await ku.hold(request)), popup),
      findHold: async id => { const found = await ku.findHold(id); return found && hold(found); },
      holds: async filter => (await ku.holds(filter)).map(hold),
      allowances: async () => (await ku.allowances()).map(allowance),
      offer: ({ again, ...terms }, popup) => decided('allowance', source, () => ku.offer({ ...terms, again }), popup, () => ku.offer(terms)),
    };
  }

  /**
   * Goes on in the window that connected the page: to Namlu's screen for this allowance, or it closes.
   */
  async function allowanceIn(
    popup: NamluWindow,
    state: string,
    { source = Object.keys(granted())[0], unit, again, ...terms }: NamluAllow,
  ): Promise<NamluAllowance> {
    const go = (url: string | null): void => {
      if (!p.BroadcastChannel) return; // then the window closed by itself
      const channel = new p.BroadcastChannel('namlu');
      channel.postMessage({ type: 'namlu-next', state, url });
      channel.close();
    };
    try {
      const ku = purse(source ?? '', unit), offered = await ku.offer({ ...terms, again });
      if (offered.status !== 'approval' || !offered.approveUrl) { go(null); return { status: offered.status }; }
      const answered = async () => { const now = await ku.offer(terms); return now.status === 'approval' ? null : now; };
      try { await inWindow(popup, approvalAddress(offered.approveUrl), isApproval(approvalId(offered.approveUrl)), answered, go); }
      catch (error) { if ((error as NamluError).code !== 'window_closed') throw error; }
      return { status: (await ku.offer(terms)).status };
    } catch (error) {
      go(null);
      popup.close?.();
      return { status: 'failed', error: error as NamluError };
    }
  }

  return {
    of,
    allowanceIn,
    /** The keys that the page's Worker had for `connection`, and whatever they could still spend. */
    forget: (connection: string) => forgetMoney(callWorker, connection),
  };
}
