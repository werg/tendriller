import { products } from '../contract/release-plan.mjs';

export function releasePins(encoded) {
  const { base, pins } = JSON.parse(encoded || '{}');
  if (
    typeof base !== 'string' ||
    !/^https:\/\/tendriller\.dev\/team\/releases\/[a-z2-7]{12}$/.test(base) ||
    !products.every((p) => /^[0-9a-f]{64}$/.test(pins?.[p])) ||
    new Set(products.map((p) => pins[p])).size !== 3
  )
    throw Error('Copy the public RELEASE_CHANNELS value from Team Home into the protected environments');
  const pin = (p) => ({ logId: pins[p], logUrl: base + '/_tendril/log' });
  return { base, pins, sources: { host: pin('tendriller'), packages: pin('chronolog'), os: pin('chronolog-os') } };
}
