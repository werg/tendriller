// Browser-safe lazy Chronolog OS provisioning for browser-first pages (zero `node:fs`).
// Binds `source`, `vfs`, `procs`, and `os/dev` on the page's unified `app` domain referencing the
// host's shared OS image root (`/_tendril/shared/roots`), uploading zero OS image bytes from the browser.
import { seedStandardModules } from '@chronolog/peer-session/kernel';
import { prepareTendrillerSdkPackage } from '@tendriller/core/sandbox-build';

/** @typedef {{ provisioned: false, reason: string, topic?: string } | { provisioned: true, topic: string, domain: string, image: string }} BrowserOsProvision */

/**
 * Bind `source`, `vfs`, `procs`, and `os/dev` on a newly browser-created page log using the host's
 * shared OS image root (`/_tendril/shared/roots`). Best-effort and lazy: never blocks page boot
 * when offline or when a host serves no complete shared OS image.
 * @param {import('@chronolog/peer-session').LogApplicationSession | null | undefined} app
 * @param {{ base?: string | URL, fetch?: (input: URL, init?: RequestInit) => Promise<Response>, name?: string, drive?: string, domain?: string, exceptions?: string, sdkBaseUrl?: string }} [options]
 * @returns {Promise<BrowserOsProvision>}
 */
export async function provisionBrowserOsFromHost(app, {
  base,
  fetch: doFetch = globalThis.fetch,
  name = 'dev',
  drive = 'vfs',
  domain = 'app',
  exceptions = 'wasm-eh-v1',
  sdkBaseUrl = '/_tendril/sdk',
} = {}) {
  if (!app?.can?.('bind')) return { provisioned: false, reason: 'bind_unavailable' };
  const bindings = app.session?.authority?.latest?.()?.registers?.bindings;
  if (bindings) {
    for (const topic of bindings.keys()) {
      if (topic.startsWith('os/')) return { provisioned: false, reason: 'already_present', topic };
    }
  }
  const osTopic = `os/${name}`;
  const rootsRes = await doFetch(new URL('/_tendril/shared/roots', base), { cache: 'no-store' }).catch(() => null);
  if (!rootsRes?.ok) return { provisioned: false, reason: 'no_shared_images' };
  const payload = /** @type {{ images?: unknown } | null} */ (await rootsRes.json().catch(() => null));
  const candidateRoots = Array.isArray(payload?.images)
    ? /** @type {unknown[]} */ (payload.images).map(i => (typeof i === 'string' ? i : /** @type {{ root?: unknown } | null} */ (i)?.root)).filter(r => typeof r === 'string' && /^[0-9a-f]{64}$/u.test(r))
    : [];
  if (candidateRoots.length === 0) return { provisioned: false, reason: 'no_shared_images' };

  const os = await import('@chronolog/wasm-os/browser');
  if (typeof os.createOsFromImage !== 'function') return { provisioned: false, reason: 'browser_os_create_unavailable' };

  // Probe which admitted roots are complete OS images on this host (skipping kit-content roots)
  const fetchNode = os.fetchNodeAlone ? os.fetchNodeAlone(app) : ((/** @type {string} */ hash) => app.session.fetchContent([hash], undefined, { links: false }));
  /** @type {string | null} */
  let chosenRoot = null;
  /** @type {string | null} */
  let fallbackRoot = null;
  for (const hex of candidateRoots) {
    const statusRes = await doFetch(new URL(`/_tendril/shared/roots/${hex}`, base), { cache: 'no-store' }).catch(() => null);
    const status = statusRes?.ok ? /** @type {{ state?: unknown } | null} */ (await statusRes.json().catch(() => null)) : null;
    if (status?.state !== 'complete') continue;
    const ref = `cas:sha256-${hex}`;
    const info = await os.readOsImageRoot(app.cas, ref, { fetchNode: /** @type {NonNullable<Parameters<typeof os.readOsImageRoot>[2]>['fetchNode']} */ (fetchNode) }).catch(() => null);
    if (!info) continue;
    if ((info.exceptions ?? null) === (exceptions ?? null)) {
      chosenRoot = ref;
      break;
    }
    fallbackRoot ??= ref;
  }
  chosenRoot ??= fallbackRoot;
  if (!chosenRoot) return { provisioned: false, reason: 'no_complete_image' };

  const std = await seedStandardModules(app.cas);
  /** @type {import('@chronolog/wasm-os/browser').AlsoBind} */
  const alsoBind = config => {
    /** @type {import('@chronolog/peer-session').BindTopicParams[]} */
    const extra = [];
    if (!bindings?.has('source')) {
      extra.push({
        domain,
        topic: 'source',
        module: std['chronolog/source'],
        exportName: 'sourceRepo',
        imports: std,
        config: { allowPublicPush: true },
      });
    }
    if (!bindings?.has('procs') && std['chronolog/proc-tree']) {
      extra.push({
        domain,
        topic: 'procs',
        module: std['chronolog/proc-tree'],
        imports: std,
        config: { drive, derive: { descriptors: config?.derive?.descriptors ?? [] } },
      });
    }
    return extra;
  };

  await os.createOsFromImage(app, {
    name,
    domain,
    drive,
    image: chosenRoot,
    procs: 'procs',
    alsoBind,
    ...(exceptions ? { exceptions } : {}),
  });

  const sdkPkg = await prepareTendrillerSdkPackage(app.cas, { baseUrl: sdkBaseUrl }).catch(() => null);
  const updates = [
    ...(sdkPkg ? [{ topic: osTopic, command: 'installPackage', input: { name: 'tendriller-sdk', ref: sdkPkg.ref } }] : []),
    { topic: osTopic, command: 'setPolicy', input: { writes: ['source', 'db', 'procs'] } },
  ];
  const op = await app.submit(/** @type {import('@chronolog/wasm-os/shapes').OsSubmission} */ ({
    domain,
    ...(sdkPkg ? { content: [sdkPkg.ref.slice('cas:sha256-'.length)] } : {}),
    operationId: `browser.os.init.${globalThis.crypto.randomUUID()}`,
    updates,
  }));
  await op.materialized().catch(() => {});
  return { provisioned: true, topic: osTopic, domain, image: chosenRoot };
}
