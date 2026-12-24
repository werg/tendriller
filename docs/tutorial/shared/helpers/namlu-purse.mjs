/**
 * The person's money, as a page asks for it: what the page's Worker answers, and Namlu's window where they decide.
 * namlu.mjs loads this for a page that uses money.
 */

import { forgetMoney, pageMoney } from './namlu-money.mjs';

/** @typedef {import('../vendor/namlu-money/page.js').Hold} Hold */
/** @typedef {import('../vendor/namlu-money/page.js').Allowance} Allowance */
/** @typedef {import('./namlu-types.d.mts').NamluAllow} NamluAllow */
/** @typedef {import('./namlu-types.d.mts').NamluAllowance} NamluAllowance */
/** @typedef {import('./namlu-types.d.mts').NamluMoney} NamluMoney */
/** @typedef {import('./namlu-types.d.mts').NamluWindow} NamluWindow */
/** @typedef {import('./namlu-space.mjs').NamluError} NamluError */
/**
 * `NamluMoney`, with the window that the click opened already where only the click can (`early`).
 * @typedef {Omit<NamluMoney, 'pay' | 'hold' | 'offer'> & {
 *   pay(request: Parameters<NamluMoney['pay']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['pay']>,
 *   hold(request: Parameters<NamluMoney['hold']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['hold']>,
 *   offer(terms: Parameters<NamluMoney['offer']>[0], popup: NamluWindow | null): ReturnType<NamluMoney['offer']>,
 * }} Purse
 */
/** @typedef {ReturnType<typeof createPurses>} Purses */

/** @param {import('./namlu-window.mjs').Connection} connection @param {import('./namlu-window.mjs').Windows} windows */
export function createPurses({ NamluError, p, options, read, granted, discovery, accessToken, openBlank, wantsRedirect, early }, { inWindow, redirectTo, approvalId, approvalAddress, isApproval }) {
  /**
   * Makes `state` of money: what `send` answers, once the person decided about it when they had to.
   * Closing Namlu's window without an answer leaves it at `approval`.
   * @template {{ status: string, approveUrl?: string, id?: string, command?: string | null }} T
   * @param {'payment' | 'hold' | 'capture' | 'allowance'} kind @param {string} source
   * @param {() => Promise<T>} send @param {NamluWindow | null} popup Opened early (`early`)
   * @param {(state: any) => Promise<T>} [again] How to look at it again
   * @returns {Promise<T>}
   */
  function decided(kind, source, send, popup, again = state => state.refresh()) {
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
        const answered = async () => { const found = await now(); return found.status === 'approval' ? null : found; };
        try {
          const outcome = await inWindow(popup, url, isApproval(id), answered);
          if (outcome.polled) return outcome.polled;
        } catch (error) {
          if (/** @type {NamluError} */ (error).code !== 'window_closed') throw error;
        }
        return await now(); // the callback is only a hint
      } finally { popup?.close?.(); }
    })();
  }

  /** @param {string} name @param {readonly unknown[]} args @returns {Promise<any>} from the page's Worker, which holds the keys */
  async function callWorker(name, args) {
    const session = await (typeof options.session === 'function' ? options.session() : options.session);
    if (!session?.extensions?.call) throw new NamluError('no_session', 'Pass the page\'s session to openSpaces to use money.');
    return session.extensions.call(name, args);
  }

  /** @param {string} source @param {string} [unit] */
  function purse(source, unit) {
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
   * @param {string} source The page's name for a Space @param {string} [unit]
   * @returns {Purse} what `connection.money` gives, for whom the window was opened already
   */
  function of(source, unit) {
    const ku = purse(source, unit);
    // Whoever a hold is for, and whoever gave an allowance, may have to say so in Namlu's window too
    /** @param {Hold} found @returns {Hold} */
    const hold = found => ({
      ...found,
      settled: async options => hold(await found.settled(options)),
      refresh: async () => hold(await found.refresh()),
      capture: amount => decided('capture', source, async () => hold(await found.capture(amount)), early()),
      release: () => decided('capture', source, async () => hold(await found.release()), early()),
    });
    /** @param {Allowance} found @returns {Allowance} */
    const allowance = found => ({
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
   * @param {NamluWindow} popup @param {string} state @param {NamluAllow} allow @returns {Promise<NamluAllowance>}
   */
  async function allowanceIn(popup, state, { source = Object.keys(granted())[0], unit, again, ...terms }) {
    const go = (/** @type {string | null} */ url) => {
      if (!p.BroadcastChannel) return; // then the window closed by itself
      const channel = new p.BroadcastChannel('namlu');
      channel.postMessage({ type: 'namlu-next', state, url });
      channel.close();
    };
    try {
      const ku = purse(source, unit), offered = await ku.offer({ ...terms, again });
      if (offered.status !== 'approval' || !offered.approveUrl) { go(null); return { status: offered.status }; }
      const answered = async () => { const now = await ku.offer(terms); return now.status === 'approval' ? null : now; };
      try { await inWindow(popup, approvalAddress(offered.approveUrl), isApproval(approvalId(offered.approveUrl)), answered, go); }
      catch (error) { if (/** @type {NamluError} */ (error).code !== 'window_closed') throw error; }
      return { status: (await ku.offer(terms)).status };
    } catch (error) {
      go(null);
      popup.close?.();
      return { status: 'failed', error: /** @type {NamluError} */ (error) };
    }
  }

  return {
    of, allowanceIn,
    /** The keys that the page's Worker had for `connection`, and whatever they could still spend. */
    forget: (/** @type {string} */ connection) => forgetMoney(callWorker, connection),
  };
}
