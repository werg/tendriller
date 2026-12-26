import { pathToFileURL } from 'node:url';
import { serveObservations, type ServeObservationsOptions } from './receiver.ts';
import type { ObservationSession } from './protocol.ts';
import { whenConnected } from '../helpers/signal-request.ts';
import { createCliLifetime } from '../cli-lifetime.ts';

export interface RunObservationReceiverOptions {
  attach: (options: { signal?: AbortSignal }) => Promise<{ session: ObservationSession; detach(): unknown }>;
  allowedDevices: readonly string[];
  requestSource?: string;
  signal?: AbortSignal;
  onState?: NonNullable<ServeObservationsOptions['onState']>;
  onOpened?: () => unknown;
  onClosed?: () => unknown;
}

// Attach to the page owner inside the running `tendril agent run`. This module never
// creates another signer. `attach({ signal })` returns { session, detach }.
export async function runObservationReceiver({
  attach, allowedDevices, requestSource, signal,
  onState = value => console.log(JSON.stringify(value)),
  onOpened = () => {},
  onClosed = () => {},
}: RunObservationReceiverOptions): Promise<void> {
  if (typeof attach !== 'function') throw Error('Supply the page attachment; start tendril agent run first.');
  const attached = await attach({ signal });
  onOpened();
  let receiver: ReturnType<typeof serveObservations> | undefined;
  try {
    receiver = serveObservations({ session: attached.session, allowedDevices, signal, onState });
    if (requestSource) {
      for (const peer of allowedDevices) {
        const waitSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]);
        await whenConnected(attached.session, peer, { signal: waitSignal });
        await receiver.requestObservation(peer, requestSource);
      }
    }
    await receiver.done;
  } finally {
    try { await receiver?.close(); }
    finally {
      await attached.detach();
      onClosed();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cli = createCliLifetime();
  try {
    const args = process.argv.slice(2), values = new Map<string, string>();
    for (let index = 0; index < args.length; index += 2) {
      const flag = args[index] ?? '';
      const value = args[index + 1];
      if (!['--page', '--allow', '--request'].includes(flag) || !value || values.has(flag)) {
        throw Error('Usage: node shared/observation/native.ts --page SLUG --allow DEVICE_ID[,DEVICE_ID] [--request simulated|location]');
      }
      values.set(flag, value);
    }
    if (!values.has('--page') || !values.has('--allow')
      || (values.has('--request') && !['simulated', 'location'].includes(values.get('--request')!))) {
      throw Error('Supply --page, --allow, and an optional --request simulated|location.');
    }
    const [{ attachPage }, { workspace }] = await Promise.all([import('@tendriller/tools/workspace'), import('../local.ts')]);
    const selected = await workspace();
    const allow = values.get('--allow')!; // checked above
    await runObservationReceiver({
      // An attached page session serves what observing reads; the tools type it loosely.
      attach: ((options: { signal?: AbortSignal }) => attachPage(selected, values.get('--page'), options)) as unknown as RunObservationReceiverOptions['attach'],
      allowedDevices: allow.split(','),
      requestSource: values.get('--request'),
      signal: cli.signal,
      onOpened: cli.opened,
      onClosed: cli.closed,
    });
  } catch (error) {
    cli.fail(error);
  }
  process.exit(await cli.finish());
}
