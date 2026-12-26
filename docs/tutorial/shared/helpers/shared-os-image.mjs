// A page's OS image, shared by every page of its host (docs/design/SHARED_OS_IMAGE.md): a setup
// asks the host (`context.host`) which images its release admits and holds, sends the nodes of the
// image this device ships only when the host lacks them (once for every page of the host), and
// names the root; a device without the image package names the host's copy.
import { ContentAddressedStore, encodeCasBody, encodeCasNode, MemoryBytesStore } from '@chronolog/peer-session/kernel';

const toBase64 = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');

/** @typedef {import('@chronolog/peer-session/kernel').ContentAddressedStore} Cas */
/** The page host's route, as a setup context gives it (`context.host`). @typedef {{ request: (path: string, init?: { method?: string, body?: unknown }) => Promise<unknown> }} SharedImageHost */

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

/**
 * @param {Cas} cas
 * @param {SharedImageHost} host
 * @param {string} root
 */
export async function uploadSharedImage(cas, host, root) {
  const send = async (/** @type {{ hash: string, bytes: string }[]} */ nodes) =>
    /** @type {{ state: string, missing: string[] }} */ (await host.request(`/shared-images/${root}`, { method: 'POST', body: { nodes } }));
  let answer = await send([]);
  for (let rounds = 0; answer.state !== 'complete'; rounds++) {
    if (rounds > 100_000) throw new Error(`SHARED_IMAGE_STALLED:${root}`);
    // The host's route takes 12 MB of JSON a call: send at most UPLOAD_BYTES of nodes (base64
    // grows them by a third); what is not sent stays missing and the next answer asks again
    // Nodes go as Chronolog stores them (`encodeCasBody`), and the host keeps them so
    const nodes = [];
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

/**
 * The OS image root to create an OS from, through the page's host (`host.request`, a setup
 * context's): the image this device ships, sent once to a host that admits it and lacks it, or,
 * on a device without the image package, the root the host holds (checked with `readOsImageRoot`).
 * A host still receiving its image is waited for, with a progress line, at most `waitMs`. Null
 * when the OS should pin its image in the page as before: no host, an older wasm-os or host, or
 * an image the host's release does not admit.
 * @param {import('@chronolog/peer-session').LogApplicationSession} app
 * @param {Partial<Pick<typeof import('@chronolog/wasm-os'), 'osImageRoot' | 'readOsImageRoot'>>} os
 * @param {SharedImageHost | null} host
 * @param {{ preferHost?: boolean, upload?: boolean, waitMs?: number, pollMs?: number, log?: (message: string) => unknown }} [options]
 */
export async function sharedOsImage(app, os, host, { preferHost = globalThis.process?.env?.TENDRIL_DESKTOP_HOST_IMAGE === '1', upload = true, waitMs = SHARED_IMAGE_WAIT_MS, pollMs = 5_000, log = message => console.error(message) } = {}) {
  if (host === null || typeof os.osImageRoot !== 'function') return null;
  const list = async () => /** @type {{ images?: { root: string, state: string }[] }} */ (await host.request('/shared-images')).images;
  let images;
  try { images = await list(); } catch { return null; }
  if (!Array.isArray(images)) return null;
  let local = null;
  let stagingCas = null;
  // A managed local fixture already filled its own release's image. Ancestor
  // node_modules must not cause another image to be installed in the page.
  // When uploading is disabled (`upload: false`) and the host holds no complete image yet,
  // skip staging the ~871 MB Nixpkgs image only to discard it.
  if (!preferHost && (upload || images.some(image => image.state === 'complete'))) {
    stagingCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    try { local = await os.osImageRoot(stagingCas); }
    catch (error) { if (!String(/** @type {Error} */ (error)?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) throw error; }
  }
  if (local !== null) {
    const entry = images.find(image => `cas:sha256-${image.root}` === local.ref);
    if (entry === undefined) return null;
    if (entry.state !== 'complete') {
      if (!upload) return null;
      const sourceCas = /** @type {Cas} */ ({
        get: async (/** @type {string} */ hash, /** @type {'public'} */ partition) =>
          (await stagingCas?.get(hash, partition)) ?? (await app.cas.get(hash, partition)),
      });
      await uploadSharedImage(sourceCas, host, entry.root);
    }
    // Persist the OS image root manifest and its direct linked nodes (~34 KiB total) into `app.cas`
    // so `readOsImageRoot` and private-domain `OwnContent.bound` see them as public without bloating
    // quota-limited `log.sqlite` stores with the full ~594 MiB Nixpkgs image tree. When the page's
    // log service does not itself serve shared content (e.g. an in-memory test `LogService`), fall
    // back to copying the full staged graph into `app.cas` unless it hits a store quota limit.
    const rootNode = await stagingCas?.get(entry.root, 'public');
    if (rootNode && typeof app.cas?.put === 'function') {
      await app.cas.put(rootNode.bytes, rootNode.links, 'public');
      for (const link of rootNode.links) {
        const child = await stagingCas?.get(link, 'public');
        if (child) await app.cas.put(child.bytes, child.links, 'public');
      }
      const serviceHost = /** @type {{ holdsContent?: (logId: string, hashes: readonly string[]) => Promise<readonly boolean[]> } | undefined} */ (
        /** @type {{ session?: { host?: unknown } }} */ (app).session?.host
      );
      const logId = /** @type {{ logId?: string, session?: { logId?: string } }} */ (app).logId
        ?? /** @type {{ session?: { logId?: string } }} */ (app).session?.logId;
      let serviceHoldsImage = true;
      if (serviceHost && typeof serviceHost.holdsContent === 'function' && typeof logId === 'string') {
        try {
          const held = await serviceHost.holdsContent(logId, [entry.root]);
          serviceHoldsImage = held?.[0] === true;
        } catch { serviceHoldsImage = true; }
      }
      if (!serviceHoldsImage && stagingCas) {
        const seen = new Set([entry.root, ...rootNode.links]);
        const stack = [...rootNode.links];
        try {
          while (stack.length) {
            const hash = /** @type {string} */ (stack.pop());
            const node = await stagingCas.get(hash, 'public');
            if (!node) continue;
            for (const next of node.links) {
              if (seen.has(next)) continue;
              seen.add(next);
              const nextNode = await stagingCas.get(next, 'public');
              if (!nextNode) continue;
              await app.cas.put(nextNode.bytes, nextNode.links, 'public');
              stack.push(next);
            }
          }
        } catch (error) {
          if (!String(/** @type {Error} */ (error)?.message).includes('BYTES_STORE_QUOTA_EXCEEDED')) throw error;
        }
      }
    }
    return local.ref;
  }
  // No image here: the host's root. Each candidate root is verified alone (`readOsImageRoot`).
  const fetchNode = (/** @type {string} */ hash) => app.session.fetchContent([hash], undefined, { links: false });
  const checked = new Map();
  const isOsImage = async (/** @type {string} */ root) => {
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
    images = /** @type {NonNullable<typeof images>} */ (await list());
  }
}
