/** Publication authority is an independently verified source statement, never HTTP metadata. */
import type { UpstreamDescriptor, UpstreamSpec } from './upstream.ts';

/** What the descriptor was verified against. */
export interface UpstreamBinding {
  readonly source: string | null;
  readonly url: string;
}

type UpstreamReceipt = UpstreamBinding & {
  fingerprint: string;
  upstream: string;
};

const receipts = new WeakMap<UpstreamDescriptor, UpstreamReceipt>();

const fail = (code: string, message: string = code): Error & { code: string } =>
  Object.assign(new Error(message), { code });

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const record = v as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map((k) => [k, record[k]]));
    }
    return v;
  });

const freeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
};

/**
 * A local verifier receipt binds every returned field; it is not a transferable trust flag.
 */
export function bindUpstreamDescriptor(
  remote: UpstreamDescriptor,
  binding: UpstreamBinding,
  upstream: UpstreamSpec,
): UpstreamDescriptor {
  const descriptor = freeze(remote);
  receipts.set(descriptor, { ...binding, fingerprint: stable(descriptor), upstream: stable(upstream) });
  return descriptor;
}

/**
 * Check that `descriptor` is the one this device verified for `upstream` before publication: a
 * pinned home-bundle manifest, or a Tendril page's release read from its verified page log.
 */
export async function assertUpstreamApplicable(
  _session: unknown,
  upstream: UpstreamSpec,
  descriptor: UpstreamDescriptor,
): Promise<void> {
  const receipt = receipts.get(descriptor);
  if (
    !receipt ||
    receipt.fingerprint !== stable(descriptor) ||
    receipt.source !== upstream.logId ||
    receipt.url !== upstream.url ||
    receipt.upstream !== stable(upstream)
  ) {
    throw fail('UPSTREAM_VERIFICATION_REQUIRED');
  }
  if (descriptor.kind !== 'home-bundle' && descriptor.kind !== 'tendril') {
    throw fail('UPSTREAM_KIND_UNKNOWN', `Unknown upstream kind ${String((descriptor as { kind?: unknown }).kind)}.`);
  }
}
