// A page's OS image, shared by every page of its host (docs/design/SHARED_OS_IMAGE.md): a setup
// asks the host (`context.host`) which images its release admits and holds, sends the nodes of the
// image this device ships only when the host lacks them (once for every page of the host), and
// names the root; a device without the image package names the host's copy.
import { encodeCasNode } from '@chronolog/peer-session/kernel';

const toBase64 = bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');

/**
 * Send the host the nodes of image `root` it lacks (`put_shared_content`), once for every page of
 * the host: it answers what it still waits for, parent before child, and this device sends exactly
 * those from its own store. Ends when the host holds the root whole.
 */
/** Node bytes per setup upload call: base64 of this stays under the host route's 12 MB body. */
export const UPLOAD_BYTES = 7 * 1024 * 1024;

export async function uploadSharedImage(cas, host, root) {
  const send = nodes => host.request(`/shared-images/${root}`, { method: 'POST', body: { nodes } });
  let answer = await send([]);
  for (let rounds = 0; answer.state !== 'complete'; rounds++) {
    if (rounds > 100_000) throw new Error(`SHARED_IMAGE_STALLED:${root}`);
    // The host's route takes 12 MB of JSON a call: send at most UPLOAD_BYTES of nodes (base64
    // grows them by a third); what is not sent stays missing and the next answer asks again
    const nodes = [];
    let bytes = 0;
    for (const hash of answer.missing.slice(0, 64)) {
      const node = await cas.get(hash, 'public');
      if (node === null) throw new Error(`SHARED_IMAGE_NODE_MISSING:${hash}`);
      const encoded = encodeCasNode(node.bytes, node.links);
      if (nodes.length > 0 && bytes + encoded.byteLength > UPLOAD_BYTES) break;
      if (encoded.byteLength > UPLOAD_BYTES) throw new Error(`SHARED_IMAGE_NODE_TOO_LARGE:${hash}:${encoded.byteLength}`);
      nodes.push({ hash, bytes: toBase64(encoded) });
      bytes += encoded.byteLength;
    }
    answer = await send(nodes);
  }
}

/**
 * The OS image root to create an OS from, through the page's host (`host.request`, a setup
 * context's): the image this device ships, sent once to a host that admits it and lacks it, or,
 * on a device without the image package, the host's own. Null when the OS should pin its image in
 * the page as before: no host, an older wasm-os or host, or an image the host's release does not
 * admit.
 */
export async function sharedOsImage(app, os, host, { exceptions } = {}) {
  if (host === null || typeof os.osImageRoot !== 'function') return null;
  let images;
  try { images = (await host.request('/shared-images')).images; } catch { return null; }
  if (!Array.isArray(images)) return null;
  let local = null;
  try { local = await os.osImageRoot(app.cas, { exceptions }); }
  catch (error) { if (!String(error?.message).startsWith('PREINSTALLED_IMAGE_MISSING')) throw error; }
  if (local !== null) {
    const entry = images.find(image => `cas:sha256-${image.root}` === local.ref);
    if (entry === undefined) return null;
    if (entry.state !== 'complete') await uploadSharedImage(app.cas, host, entry.root);
    return local.ref;
  }
  const held = images.find(image => image.state === 'complete');
  if (held === undefined) {
    const filling = images.some(image => image.state === 'filling');
    throw new Error(filling
      ? 'OS_IMAGE_UNAVAILABLE: the host is still receiving its OS image; try again in a few minutes'
      : 'OS_IMAGE_UNAVAILABLE: this device has no OS image (@chronolog/wasm-os-nixpkgs) and the host holds none yet; '
        + 'its operator fills it with `node scripts/fill-shared-images.mjs <service>` from a Tendriller checkout (local hosts do this when they start), '
        + 'or install @chronolog/wasm-os-nixpkgs in this workspace');
  }
  return `cas:sha256-${held.root}`;
}
