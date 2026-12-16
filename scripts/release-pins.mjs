import { products } from '../contract/release-plan.mjs';

export function releasePins(encoded) {
  if (!encoded)
    throw Error('Missing RELEASE_CHANNELS. Complete owner review with scripts/install-release-channels.mjs as described in docs/RELEASE_ADMINISTRATION.md.');
  const invalid = 'Invalid RELEASE_CHANNELS. Check the three public log IDs against the approved team setup before making changes.';
  let config;
  try {
    config = JSON.parse(encoded);
  } catch {
    throw Error(invalid);
  }
  const { base, pins } = config ?? {};
  if (
    typeof base !== 'string' ||
    !/^https:\/\/tendriller\.dev\/team\/releases\/[a-z2-7]{12}$/.test(base) ||
    !products.every((p) => /^[0-9a-f]{64}$/.test(pins?.[p])) ||
    new Set(products.map((p) => pins[p])).size !== 3
  )
    throw Error(invalid);
  const pin = (p) => ({ logId: pins[p], logUrl: base + '/_tendril/log' });
  return { base, pins, sources: { host: pin('tendriller'), packages: pin('chronolog'), os: pin('chronolog-os') } };
}
