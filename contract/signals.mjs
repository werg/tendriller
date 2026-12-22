/** @typedef {import('./signals-types.mjs').SignalPayload} SignalPayload */
/** @typedef {import('./signals-types.mjs').EphemeralSignal} EphemeralSignal */
/** @typedef {import('./signals-types.mjs').SignalStream} SignalStream */
/** @typedef {import('./signals-types.mjs').SignalStreamSelector} SignalStreamSelector */
/** @typedef {import('./signals-types.mjs').SignalSendOptions} SignalSendOptions */
/** @typedef {import('./signals-types.mjs').SignalSubscribeOptions} SignalSubscribeOptions */
/** @typedef {import('./signals-types.mjs').Signals} Signals */
/** @typedef {import('./signals-types.mjs').SignalBinding} SignalBinding */

export class SignalError extends Error {
  /** @readonly @type {string} */ code;
  /** @param {string} code @param {string} message */
  constructor(code, message) { super(message); this.name = 'SignalError'; this.code = code; }
}

/**
 * A live messaging port, independent of the page's durable application history. It opens no socket, timer,
 * storage or host fallback itself.
 * @param {Signals} [initial]
 * @returns {SignalBinding}
 */
export function createSignalBinding(initial) {
  /** @type {Signals | undefined} */
  let service;
  /** @type {(signals: Signals) => void} */
  let resolveReady;
  /** @type {Promise<Signals>} */
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const current = () => {
    if (!service) throw new SignalError('signal_unavailable', 'Install a live signal implementation before sending or subscribing');
    return service;
  };
  /** @type {SignalBinding} */
  const binding = Object.freeze(/** @satisfies {SignalBinding} */ ({
    get available() { return service !== undefined; },
    get delivery() { return service?.delivery; },
    ready: () => ready,
    install(value) {
      if (service) throw new SignalError('signals_already_installed', 'Reconnect within the installed signal implementation');
      if (!value || value === binding || typeof value.send !== 'function' || typeof value.subscribe !== 'function')
        throw new SignalError('invalid_signals', 'Signals must implement send and subscribe');
      service = value;
      resolveReady(value);
    },
    async send(topic, payload, options) { return current().send(topic, payload, options); },
    subscribe(options) { return current().subscribe(options); },
  }));
  if (initial !== undefined) binding.install(initial);
  return binding;
}
