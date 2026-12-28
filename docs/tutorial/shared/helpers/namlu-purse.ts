/**
 * The person's money, as a page asks for it: what Namlu's module answers, and Namlu's window where they decide.
 * namlu.mjs loads this for a page that uses money. The module comes from the Namlu service itself, at
 * the address its discovery document names, and runs in the page.
 */

import type { Allowance, Hold, MoneyLedger, NamluAllow, NamluAllowance, NamluMoney, NamluWindow } from './namlu-types.d.mts';
import type { NamluError } from './namlu-space.ts';
import type { Connection, Windows } from './namlu-window.ts';

/** `NamluMoney`, with the window that the click opened already where only the click can (`early`). */
export type Purse = Omit<NamluMoney, 'pay' | 'hold' | 'offer'> & {
  pay(request: Parameters<NamluMoney['pay']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['pay']>;
  hold(request: Parameters<NamluMoney['hold']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['hold']>;
  offer(terms: Parameters<NamluMoney['offer']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['offer']>;
};

export type Purses = ReturnType<typeof createPurses>;

/** Namlu's module for a page (its `packages/money`, `page.ts`). */
interface MoneyCode {
  pageMoney(options: {
    whose(): Promise<{ namlu: string; connection: string; space: string; money: MoneyLedger }>;
    token(rejected?: string): Promise<string>;
  }): NamluMoney;
  forgetMoney(connection: string): Promise<void>;
}

interface DecidedState {
  status: string;
  approveUrl?: string;
  id?: string;
  command?: string | null;
}

export function createPurses(
  { NamluError, p, service, moneyKey, read, granted, discovery, accessToken, openBlank, wantsRedirect, early }: Connection,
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

  function unitOf({ money: units = [] }: { money?: MoneyLedger[] }, unit: string | undefined): MoneyLedger {
    const found = unit === undefined ? units[0] : units.find(one => one.name === unit);
    if (!found) throw new NamluError('no_money', unit === undefined ? 'This Namlu service has no money.' : `This Namlu service has no ${unit}.`);
    return found;
  }

  /** `code` of a discovery entry, if it is the named service's own and can't have been changed on the way. */
  function codeAddress(code: string | undefined): string {
    if (!code) throw new NamluError('money_code_missing', 'This Namlu service does not say where its code for money is.');
    let url: URL | null = null;
    try { url = new URL(code); } catch {}
    const local = url !== null && /^(?:(?:.+\.)?localhost|127\.0\.0\.1|\[::1\])$/u.test(url.hostname);
    if (url?.origin !== service || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
      throw new NamluError('money_code_refused', `Code for money is taken from ${service} over https only, so ${code} was not loaded.`);
    }
    return url.href;
  }

  let coming: { address: string; code: Promise<MoneyCode> } | null = null;
  function load(address: string): Promise<MoneyCode> {
    if (coming?.address === address) return coming.code;
    const code = p.load(address).then(found => {
      const module = found as Partial<MoneyCode>;
      if (typeof module.pageMoney !== 'function' || typeof module.forgetMoney !== 'function') throw new TypeError('not the module for money');
      return module as MoneyCode;
    }).catch(() => {
      if (coming?.code === code) coming = null;
      throw p.online() ? new NamluError('money_code_unavailable', 'The code for money could not be loaded from Namlu.') : new NamluError('offline', 'This device is offline.');
    });
    coming = { address, code };
    return code;
  }

  /** Namlu's module, for the money `unit`. */
  async function moneyCode(unit?: string): Promise<MoneyCode> {
    let tried: string | undefined;
    try {
      tried = unitOf(await discovery(), unit).code;
      return await load(codeAddress(tried));
    } catch (error) {
      // Addresses kept from an earlier visit may name code that Namlu has replaced since
      const { code } = unitOf(await discovery(true), unit);
      if (code === tried) throw error;
      return load(codeAddress(code));
    }
  }

  async function purse(source: string, unit?: string): Promise<NamluMoney> {
    const whose = async () => {
      const connection = read()?.connection;
      if (!connection) throw new NamluError('disconnected', 'Connect to Namlu first.');
      const found = await discovery(), space = granted()[source];
      if (!space) throw new NamluError('not_connected', `This page was not allowed a Space for ${source}.`);
      const money = unitOf(found, unit);
      p.storage.setItem(moneyKey, connection);
      return { namlu: found.issuer, connection, space: space.id, money };
    };
    return (await moneyCode(unit)).pageMoney({ whose, token: accessToken });
  }

  /**
   * Returns what `connection.money` gives, for whom the window was opened already.
   * `source`: the page's name for a Space.
   */
  async function of(source: string, unit?: string): Promise<Purse> {
    const ku = await purse(source, unit);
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
      const ku = await purse(source ?? '', unit), offered = await ku.offer({ ...terms, again });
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
    /** The keys this device had for `connection`, and whatever they could still spend. */
    async forget(connection: string): Promise<void> {
      await (await moneyCode()).forgetMoney(connection);
      if (p.storage.getItem(moneyKey) === connection) p.storage.removeItem(moneyKey);
    },
  };
}
