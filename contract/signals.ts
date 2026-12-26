export type {
  SignalPayload,
  EphemeralSignal,
  LiveSignalFrame,
  SignalStream,
  SignalStreamSelector,
  SignalSendOptions,
  SignalSubscribeOptions,
  Signals,
  SignalBinding,
} from './signals-types.d.mts';
import type { SignalBinding, Signals } from './signals-types.d.mts';

export class SignalError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SignalError';
    this.code = code;
  }
}

/**
 * A live messaging port, independent of the page's durable application history. It opens no socket, timer,
 * storage or host fallback itself.
 */
export function createSignalBinding(initial?: Signals): SignalBinding {
  let service: Signals | undefined;
  let resolveReady!: (signals: Signals) => void;
  const ready = new Promise<Signals>(resolve => { resolveReady = resolve; });
  const current = (): Signals => {
    if (!service) throw new SignalError('signal_unavailable', 'Install a live signal implementation before sending or subscribing');
    return service;
  };
  const binding: SignalBinding = Object.freeze({
    get available() { return service !== undefined; },
    get delivery() { return service?.delivery; },
    ready: () => ready,
    install(value: Signals) {
      if (service) throw new SignalError('signals_already_installed', 'Reconnect within the installed signal implementation');
      if (!value || value === binding || typeof value.send !== 'function' || typeof value.subscribe !== 'function') {
        throw new SignalError('invalid_signals', 'Signals must implement send and subscribe');
      }
      service = value;
      resolveReady(value);
    },
    async send(topic, payload, options) { return current().send(topic, payload, options); },
    subscribe(options) { return current().subscribe(options); },
  } satisfies SignalBinding);
  if (initial !== undefined) binding.install(initial);
  return binding;
}
