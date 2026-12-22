// A page's OS image, shared by every page of its host (docs/design/SHARED_OS_IMAGE.md): a setup
// asks the host (`context.host`) which images its release admits and holds, sends the nodes of the
// image this device ships only when the host lacks them (once for every page of the host), and
// names the root; a device without the image package names the host's copy.
import { encodeCasBody, encodeCasNode } from '@chronolog/peer-session/kernel';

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
 * context's), for the exceptions profile the OS asks for: the image this device ships, sent once
 * to a host that admits it and lacks it, or, on a device without the image package, the root the
 * host holds for that profile (read from the root itself, `readOsImageRoot`). A host still
 * receiving its images is waited for, with a progress line, at most `waitMs`. Null when the OS
 * should pin its image in the page as before: no host, an older wasm-os or host, or an image the
 * host's release does not admit.
 * @param {import('@chronolog/peer-session').LogApplicationSession} app
 * @param {Partial<Pick<typeof import('@chronolog/wasm-os'), 'osImageRoot' | 'readOsImageRoot'>>} os
 * @param {SharedImageHost | null} host
 * @param {{ exceptions?: string, preferHost?: boolean, upload?: boolean, waitMs?: number, pollMs?: number, log?: (message: string) => unknown }} [options]
 */
export async function sharedOsImage(app, os, host, { exceptions, preferHost = globalThis.process?.env?.TENDRIL_DESKTOP_HOST_IMAGE === '1', upload = true, waitMs = SHARED_IMAGE_WAIT_MS, pollMs = 5_000, log = message => console.error(message) } = {}) {
  if (host === null || typeof os.osImageRoot !== 'function') return null;
  const list = async () => /** @type {{ images?: { root: string, state: string }[] }} */ (await host.request('/shared-images')).images;
  let images;
  try { images = await list(); } catch { return null; }
  if (!Array.isArray(images)) return null;
  let local = null;
  // A managed local fixture already filled its own release's image. Ancestor
  // node_modules must not cause another image to be installed in the page.
  if (!preferHost) {
    try { local = await os.osImageRoot(app.cas, { exceptions }); }
    catch (error) { if (!String(/** @type {Error} */ (error)?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) throw error; }
  }
  if (local !== null) {
    const entry = images.find(image => `cas:sha256-${image.root}` === local.ref);
    if (entry === undefined) return null;
    if (entry.state !== 'complete') {
      if (!upload) return null;
      await uploadSharedImage(app.cas, host, entry.root);
    }
    return local.ref;
  }
  // No image here: the host's root of this profile. A root says its own profile; it is read alone
  const profile = exceptions ?? null;
  const fetchNode = (/** @type {string} */ hash) => app.session.fetchContent([hash], undefined, { links: false });
  const profiles = new Map();
  const profileOf = async (/** @type {string} */ root) => {
    if (!profiles.has(root)) {
      try { profiles.set(root, (await /** @type {typeof import('@chronolog/wasm-os')} */ (os).readOsImageRoot(app.cas, `cas:sha256-${root}`, { fetchNode })).exceptions ?? null); }
      catch { return undefined; }
    }
    return profiles.get(root);
  };
  const started = Date.now();
  let shown = started;
  for (;;) {
    for (const image of images) if (image.state === 'complete' && await profileOf(image.root) === profile) return `cas:sha256-${image.root}`;
    const filling = images.some(image => image.state === 'filling');
    if (!filling || Date.now() - started >= waitMs) {
      const held = [];
      for (const image of images) if (image.state === 'complete') held.push(String(await profileOf(image.root) ?? 'base'));
      throw new Error(filling
        ? `OS_IMAGE_UNAVAILABLE: the host is still receiving its OS image after ${Math.round((Date.now() - started) / 1000)} s; run the setup again once it has it`
        : held.length > 0
          ? `OS_IMAGE_UNAVAILABLE: the host holds the OS image only for exceptions profile ${held.join(', ')}, and this OS asks for ${profile ?? 'base'}; `
            + 'install @chronolog/wasm-os-nixpkgs in this workspace, or use a host whose release admits that profile'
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
