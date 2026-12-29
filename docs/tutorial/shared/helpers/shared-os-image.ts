// A page's OS image, shared by every page of its host (docs/design/SHARED_OS_IMAGE.md): a setup
// asks the host (`context.host`) which images its release admits and holds, sends the nodes of the
// image this device ships only when the host lacks them (once for every page of the host), and
// names the root; a device without the image package names the host's copy.
import { ContentAddressedStore, MemoryBytesStore, encodeCasBody, encodeCasNode } from '@chronolog/peer-session/kernel';
import { publicNames, type LogApplicationSession } from '@chronolog/peer-session';
import type * as WasmOs from '@chronolog/wasm-os';

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');

export type { ContentAddressedStore as Cas };

/** The page host's route, as a setup context gives it (`context.host`). */
export interface SharedImageHost {
  request: (path: string, init?: { method?: string; body?: unknown }) => Promise<unknown>;
}

/**
 * Send the host the nodes of image `root` it lacks (`put_shared_content`), once for every page of
 * the host: it answers what it still waits for, parent before child, and this device sends exactly
 * those from its own store. Ends when the host holds the root whole.
 */
/** Node bytes per setup upload call: base64 of this stays under the host route's 12 MB body. */
export const UPLOAD_BYTES = 7 * 1024 * 1024;
/** Canonical bytes per setup upload call, as its nodes inflate: the host takes 32 MiB (SHARED_CALL_PLAIN_BYTES). */
export const UPLOAD_PLAIN_BYTES = 32 * 1024 * 1024;
/** Nodes per setup upload call: the host takes at most 1024 (server/src/shared-content.ts SHARED_BATCH_NODES). */
export const UPLOAD_NODES = 1024;

export async function uploadSharedImage(cas: ContentAddressedStore, host: SharedImageHost, root: string): Promise<void> {
  const send = async (nodes: { hash: string; bytes: string }[]): Promise<{ state: string; missing: string[] }> =>
    (await host.request(`/shared-images/${root}`, { method: 'POST', body: { nodes } })) as { state: string; missing: string[] };
  let answer = await send([]);
  for (let rounds = 0; answer.state !== 'complete'; rounds++) {
    if (rounds > 100_000) throw new Error(`SHARED_IMAGE_STALLED:${root}`);
    // The host's route takes 12 MB of JSON a call: send at most UPLOAD_BYTES of nodes (base64
    // grows them by a third); what is not sent stays missing and the next answer asks again
    // Nodes go as Chronolog stores them (`encodeCasBody`), and the host keeps them so
    const nodes: { hash: string; bytes: string }[] = [];
    let bytes = 0, plainBytes = 0;
    for (const hash of answer.missing.slice(0, UPLOAD_NODES)) {
      const node = await cas.get(hash, 'public');
      if (node === null) throw new Error(`SHARED_IMAGE_NODE_MISSING:${hash}`);
      const plain = encodeCasNode(node.bytes, node.links);
      const encoded = encodeCasBody(plain);
      if (nodes.length > 0 && (bytes + encoded.byteLength > UPLOAD_BYTES || plainBytes + plain.byteLength > UPLOAD_PLAIN_BYTES)) break;
      if (encoded.byteLength > UPLOAD_BYTES) throw new Error(`SHARED_IMAGE_NODE_TOO_LARGE:${hash}:${encoded.byteLength}`);
      nodes.push({ hash, bytes: toBase64(encoded) });
      bytes += encoded.byteLength;
      plainBytes += plain.byteLength;
    }
    answer = await send(nodes);
  }
}

/** How long a setup on a device without the image waits for a host still receiving it. */
export const SHARED_IMAGE_WAIT_MS = 5 * 60_000;

export interface SharedOsImageOptions {
  preferHost?: boolean;
  upload?: boolean;
  waitMs?: number;
  pollMs?: number;
  log?: (message: string) => unknown;
  /** The host's first answer to `/shared-images`, for a caller that asked early. */
  first?: Promise<SharedImageList>;
}
type SharedImageList = { root: string; state: string }[] | undefined;

/** Ask the host which shared images it holds, ahead of `sharedOsImage`. */
export function askSharedImages(host: SharedImageHost | null): { first?: Promise<SharedImageList> } {
  if (host === null) return {};
  const first = host.request('/shared-images').then(answer => (answer as { images?: { root: string; state: string }[] }).images);
  first.catch(() => {}); // `sharedOsImage` hears of it
  return { first };
}

/**
 * The OS image root to create an OS from, through the page's host (`host.request`, a setup
 * context's): the image this device ships, sent once to a host that admits it and lacks it, or,
 * on a device without the image package, the root the host holds (checked with `readOsImageRoot`).
 * A host still receiving its image is waited for, with a progress line, at most `waitMs`. Null
 * when the OS should pin its image in the page as before: no host, an older wasm-os or host, or
 * an image the host's release does not admit.
 */
export async function sharedOsImage(
  app: LogApplicationSession,
  os: Partial<Pick<typeof WasmOs, 'osImageRoot' | 'readOsImageRoot'>>,
  host: SharedImageHost | null,
  {
    preferHost = globalThis.process?.env?.TENDRIL_DESKTOP_HOST_IMAGE === '1',
    upload = true,
    waitMs = SHARED_IMAGE_WAIT_MS,
    pollMs = 5_000,
    log = message => console.error(message),
    first,
  }: SharedOsImageOptions = {},
): Promise<string | null> {
  if (host === null || typeof os.osImageRoot !== 'function') return null;
  const list = async (): Promise<{ root: string; state: string }[] | undefined> =>
    ((await host.request('/shared-images')) as { images?: { root: string; state: string }[] }).images;
  let images: { root: string; state: string }[] | undefined;
  try { images = await (first ?? list()); } catch { return null; }
  if (!Array.isArray(images)) return null;
  let local: Awaited<ReturnType<typeof os.osImageRoot>> | null = null;
  // A managed local fixture already filled its own release's image. Ancestor
  // node_modules must not cause another image to be installed in the page.
  // When uploading is disabled (`upload: false`) and the host holds no complete image yet,
  // skip staging the ~871 MB Nixpkgs image only to discard it.
  // Put the local image into a scratch store first so a host that already holds it (or receives it via
  // uploadSharedImage) never causes app.cas to retain or re-upload 24,000+ shared image nodes.
  const scratch = new ContentAddressedStore({ store: new MemoryBytesStore() });
  if (!preferHost && (upload || images.some(image => image.state === 'complete'))) {
    try { local = await os.osImageRoot(scratch); }
    catch (error) { if (!String((error as Error)?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) throw error; }
  }
  if (local !== null) {
    const entry = images.find(image => `cas:sha256-${image.root}` === local.ref);
    if (entry === undefined) return null;
    // A real os.osImageRoot wrote into `scratch`; unit-test fakes that pre-populate `app.cas`
    // and ignore the `cas` argument have the root in `app.cas` instead.
    const inScratch = (await scratch.get(entry.root, 'public')) !== null;
    const sourceCas = inScratch ? scratch : app.cas;
    if (entry.state !== 'complete') {
      if (!upload) return null;
      await uploadSharedImage(sourceCas, host, entry.root);
    }
    if (!inScratch) return local.ref;
    // Check whether the page's log service actually holds this shared image root (e.g. via
    // shared contentInStore). When it does, copy only the root metadata node and its tiny job
    // descriptor nodes into app.cas so private-domain bindings see them as public without
    // retaining or re-uploading 24k+ image/kit nodes. When the service doesn't hold the root
    // (such as a standalone test LogService without shared content), materialize into app.cas.
    const service = app.session?.host;
    const logId = app.session?.logId;
    const serviceHolds = service && typeof service.holdsContent === 'function' && typeof logId === 'string'
      ? await service.holdsContent(logId, publicNames([entry.root])).then(r => (r?.held ?? []).includes(entry.root), () => false)
      : false;
    if (!serviceHolds) {
      await os.osImageRoot(app.cas);
    } else {
      const rootNode = await scratch.get(entry.root, 'public');
      if (rootNode) {
        await app.cas.put(rootNode.bytes, [...rootNode.links], 'public');
        try {
          const parsed = JSON.parse(new TextDecoder().decode(rootNode.bytes)) as { jobs?: Record<string, string | { descriptor?: string }> };
          const jobHashes = new Set<string>();
          for (const v of Object.values(parsed.jobs ?? {})) {
            const ref = typeof v === 'string' ? v : v?.descriptor;
            const m = typeof ref === 'string' ? /^cas:sha256-([0-9a-f]{64})$/u.exec(ref) : null;
            if (m?.[1]) jobHashes.add(m[1]);
          }
          for (const hash of jobHashes) {
            const jobNode = await scratch.get(hash, 'public');
            if (jobNode) await app.cas.put(jobNode.bytes, [...jobNode.links], 'public');
          }
        } catch { /* ignore malformed metadata */ }
      }
    }
    return local.ref;
  }
  // No image here: the host's root. Each candidate root is verified alone (`readOsImageRoot`).
  const fetchNode = (hash: string) => app.session.fetchContent([hash], undefined, { links: false });
  const checked = new Map<string, boolean>();
  const isOsImage = async (root: string): Promise<boolean> => {
    if (!checked.has(root)) {
      if (typeof os.readOsImageRoot !== 'function') { checked.set(root, true); }
      else {
        try { await os.readOsImageRoot(app.cas, `cas:sha256-${root}`, { fetchNode }); checked.set(root, true); }
        catch { return false; }
      }
    }
    return checked.get(root) === true;
  };
  const started = Date.now();
  let shown = started;
  for (;;) {
    for (const image of images) if (image.state === 'complete' && await isOsImage(image.root)) return `cas:sha256-${image.root}`;
    const filling = images.some(image => image.state === 'filling');
    if (!filling || Date.now() - started >= waitMs) {
      throw new Error(filling
        ? `OS_IMAGE_UNAVAILABLE: the host is still receiving its OS image after ${Math.round((Date.now() - started) / 1000)} s; run the setup again once it has it`
        : 'OS_IMAGE_UNAVAILABLE: this device has no OS image (@chronolog/wasm-os-nixpkgs) and the host holds none yet; '
          + 'its operator fills it with `node scripts/fill-shared-images.mjs <service>` from a Tendriller checkout (local hosts do this when they start), '
          + 'or install @chronolog/wasm-os-nixpkgs in this workspace');
    }
    if (Date.now() - shown >= 15_000 || shown === started) {
      log(`Waiting for the host to finish receiving its OS image (${Math.round((Date.now() - started) / 1000)} s, at most ${Math.round(waitMs / 1000)} s)…`);
      shown = Date.now();
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
    images = (await list()) as { root: string; state: string }[];
  }
}
