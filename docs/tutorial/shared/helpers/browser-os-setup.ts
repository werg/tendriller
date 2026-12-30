// Browser-safe lazy Chronolog OS provisioning for browser-first pages (zero `node:fs`).
// Binds `source`, `vfs`, `procs`, and `os/dev` on the page's unified `app` domain referencing the
// host's shared OS image root (`/_tendril/shared/roots`), uploading zero OS image bytes from the browser.
import type { BindTopicParams, LogApplicationSession } from '@chronolog/peer-session';
import { seedStandardModules } from '@chronolog/peer-session/kernel';
import type { AlsoBind, readOsImageRoot } from '@chronolog/wasm-os/browser';
import type { OsSubmission } from '@chronolog/wasm-os/shapes';
import { tendrilUpdate } from '@tendriller/core/os-tendril-package';
import { prepareTendrillerSdkPackage } from '@tendriller/core/sandbox-build';

export type BrowserOsProvision =
  | { provisioned: false; reason: string; topic?: string }
  | { provisioned: true; topic: string; image: string };

export interface ProvisionBrowserOsOptions {
  base?: string | URL;
  fetch?: (input: URL, init?: RequestInit) => Promise<Response>;
  name?: string;
  drive?: string;
  sdkBaseUrl?: string;
}

const COMMAND_SENDERS = Object.freeze(['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*']);
const RUN_CLOCK = Object.freeze({ clockBehindMs: 86_400_000 });

/**
 * Bind `source`, `vfs`, `procs`, and `os/dev` on a newly browser-created page log using the host's
 * shared OS image root (`/_tendril/shared/roots`). Best-effort and lazy: never blocks page boot
 * when offline or when a host serves no complete shared OS image.
 */
export async function provisionBrowserOsFromHost(
  app: LogApplicationSession | null | undefined,
  {
    base,
    fetch: doFetch = globalThis.fetch,
    name = 'dev',
    drive = 'vfs',
    sdkBaseUrl = '/_tendril/sdk',
  }: ProvisionBrowserOsOptions = {},
): Promise<BrowserOsProvision> {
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
  const payload = (await rootsRes.json().catch(() => null)) as { images?: unknown } | null;
  const candidateRoots = Array.isArray(payload?.images)
    ? payload.images
        .map((i: unknown) => (typeof i === 'string' ? i : (i as { root?: unknown } | null)?.root))
        .filter((r): r is string => typeof r === 'string' && /^[0-9a-f]{64}$/u.test(r))
    : [];
  if (candidateRoots.length === 0) return { provisioned: false, reason: 'no_shared_images' };

  const os = await import('@chronolog/wasm-os/browser');
  if (typeof os.createOsFromImage !== 'function') return { provisioned: false, reason: 'browser_os_create_unavailable' };

  // Probe which admitted roots are complete OS images on this host (skipping kit-content roots)
  const fetchNode = os.fetchNodeAlone
    ? os.fetchNodeAlone(app)
    : ((hash: string) => app.session.fetchContent([hash], undefined, { links: false }));
  let chosenRoot: string | null = null;
  for (const hex of candidateRoots) {
    const statusRes = await doFetch(new URL(`/_tendril/shared/roots/${hex}`, base), { cache: 'no-store' }).catch(() => null);
    const status = statusRes?.ok ? ((await statusRes.json().catch(() => null)) as { state?: unknown } | null) : null;
    if (status?.state !== 'complete') continue;
    const ref = `cas:sha256-${hex}`;
    const info = await os.readOsImageRoot(app.cas, ref, {
      fetchNode: fetchNode as NonNullable<Parameters<typeof readOsImageRoot>[2]>['fetchNode'],
    }).catch(() => null);
    if (!info) continue;
    chosenRoot = ref;
    break;
  }
  if (!chosenRoot) return { provisioned: false, reason: 'no_complete_image' };

  const std = await seedStandardModules(app.cas);
  const alsoBind: AlsoBind = config => {
    const extra: BindTopicParams[] = [];
    if (!bindings?.has('source') && std['chronolog/source']) {
      extra.push({
        topic: 'source',
        module: std['chronolog/source'],
        exportName: 'sourceRepo',
        imports: std,
        config: { allowPublicPush: true, takesFrom: COMMAND_SENDERS, ...RUN_CLOCK },
      });
    }
    if (!bindings?.has('procs') && std['chronolog/proc-tree']) {
      extra.push({
        topic: 'procs',
        module: std['chronolog/proc-tree'],
        imports: std,
        config: { drive, takesFrom: COMMAND_SENDERS, ...RUN_CLOCK, derive: { descriptors: config?.derive?.descriptors ?? [] } },
      });
    }
    return extra;
  };

  await os.createOsFromImage(app, {
    name,
    drive,
    image: chosenRoot,
    procs: 'procs',
    alsoBind,
  });

  const sdkPkg = await prepareTendrillerSdkPackage(app.cas, { baseUrl: sdkBaseUrl }).catch(() => null);
  const tendril = await tendrilUpdate(app, osTopic);
  const updates = [
    ...(tendril ? [tendril] : []),
    ...(sdkPkg ? [{ topic: osTopic, command: 'installPackage', input: { name: 'tendriller-sdk', ref: sdkPkg.ref } }] : []),
    { topic: osTopic, command: 'setPolicy', input: { writes: ['source', 'db', 'procs'] } },
  ];
  const op = await app.submit({
    content: [tendril?.input.ref, sdkPkg?.ref].flatMap(ref => ref ? [ref.slice('cas:sha256-'.length)] : []),
    operationId: `browser.os.init.${globalThis.crypto.randomUUID()}`,
    updates,
  } as OsSubmission);
  await op.materialized().catch(() => {});
  return { provisioned: true, topic: osTopic, image: chosenRoot };
}
