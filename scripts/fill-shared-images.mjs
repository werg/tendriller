#!/usr/bin/env node
// Fill a host's shared OS image store (docs/design/SHARED_OS_IMAGE.md): for each image root the
// host's release admits and it does not hold whole, send the nodes it still lacks, parent before
// child, from this checkout's installed image. Idempotent and cheap when nothing is lacking: it asks
// the host first and hashes the image only when a root is missing. Runs after each deploy, and on
// local hosts (dev, dev:host, the bench and the Desktop e2e), so no Desktop finds its host empty.
//
//   node scripts/fill-shared-images.mjs <service-url> [--best-effort]
//
// A root the host admits that this checkout cannot provide fails the run, unless --best-effort
// (local hosts: a release other than the checkout's).
import { encodeCasNode } from '@chronolog/peer-session/kernel';
import { OS_IMAGE_PROFILES, osImage } from './lib/os-images.mjs';

/** `put_shared_content` frames: hash (32 bytes), length (u32 BE), node (server/src/shared-content-http.ts). */
export function encodeSharedFrames(nodes) {
  const out = new Uint8Array(nodes.reduce((n, node) => n + 36 + node.bytes.byteLength, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const node of nodes) {
    out.set(Buffer.from(node.hash, 'hex'), at);
    view.setUint32(at + 32, node.bytes.byteLength);
    out.set(node.bytes, at + 36);
    at += 36 + node.bytes.byteLength;
  }
  return out;
}

/** Node bytes per fill call, framing included: well under the host's 64 MiB a call. */
export const FILL_BYTES = 32 * 1024 * 1024;
/** Nodes per fill call: the host takes at most SHARED_BATCH_NODES (64) a call (server/src/shared-content.ts). */
export const FILL_NODES = 64;
/** A fill says how far it got at least this often: a local host can take minutes to store an image. */
export const FILL_PROGRESS_MS = 10_000;

/** Send `cas`'s nodes of `root` to `service` until it holds the root whole; returns the nodes sent. */
export async function fillSharedImage(service, cas, root, { fetch: fetcher = globalThis.fetch, log = () => {}, progressMs = FILL_PROGRESS_MS } = {}) {
  const url = `${service.replace(/\/+$/u, '')}/_tendril/shared/roots/${root}`;
  const send = async nodes => {
    const response = await fetcher(url, { method: 'POST', body: encodeSharedFrames(nodes), headers: { 'Content-Type': 'application/octet-stream' } });
    const answer = await response.json();
    if (!response.ok) throw new Error(`SHARED_IMAGE_REFUSED:${root}:${answer?.error?.code ?? response.status}`);
    return answer;
  };
  let answer = await send([]);
  let sent = 0;
  const started = Date.now();
  let shown = started;
  for (let rounds = 0; answer.state !== 'complete'; rounds++) {
    if (rounds > 100_000) throw new Error(`SHARED_IMAGE_STALLED:${root}`);
    // The host takes at most 64 MiB and 64 nodes a call: send at most FILL_NODES nodes and FILL_BYTES; what is not sent
    // stays missing and the next answer asks for it again
    const nodes = [];
    let bytes = 0;
    for (const hash of answer.missing.slice(0, FILL_NODES)) {
      const node = await cas.get(hash, 'public');
      if (node === null) throw new Error(`SHARED_IMAGE_NODE_MISSING:${hash}`);
      const encoded = encodeCasNode(node.bytes, node.links);
      if (nodes.length > 0 && bytes + encoded.byteLength > FILL_BYTES) break;
      if (encoded.byteLength > FILL_BYTES) throw new Error(`SHARED_IMAGE_NODE_TOO_LARGE:${hash}:${encoded.byteLength}`);
      nodes.push({ hash, bytes: encoded });
      bytes += encoded.byteLength + 36;
    }
    answer = await send(nodes);
    sent += nodes.length;
    if (Date.now() - shown >= progressMs) {
      log(`${root}: ${sent} nodes sent (${Math.round((Date.now() - started) / 1000)} s)`);
      shown = Date.now();
    }
  }
  return sent;
}

/**
 * Fill every image root `service` admits and lacks from this checkout's image. Returns the roots
 * filled (with the nodes sent), those already whole, and those this checkout cannot provide.
 */
export async function fillHostImages(service, { fetch: fetcher = globalThis.fetch, log = () => {} } = {}) {
  const base = service.replace(/\/+$/u, '');
  const listed = await fetcher(`${base}/_tendril/shared/roots`);
  if (!listed.ok) {
    await listed.body?.cancel();
    log(`The host lists no shared images (HTTP ${listed.status}): nothing to fill`);
    return { filled: [], complete: [], missing: [] };
  }
  const { images = [] } = await listed.json();
  const complete = [], lacking = [];
  for (const root of images) {
    const status = await (await fetcher(`${base}/_tendril/shared/roots/${root}`)).json();
    (status.state === 'complete' ? complete : lacking).push(root);
  }
  const filled = [];
  for (const exceptions of lacking.length > 0 ? OS_IMAGE_PROFILES : []) {
    if (filled.length === lacking.length) break;
    const hashing = Date.now();
    log(`Hashing this checkout's ${exceptions ?? 'base'} OS image…`);
    const image = await osImage({ exceptions });
    if (image !== null) log(`Hashed the ${exceptions ?? 'base'} OS image in ${Math.round((Date.now() - hashing) / 1000)} s`);
    if (image === null) { log('No OS image (@chronolog/wasm-os-nixpkgs) is installed here'); break; }
    const root = image.ref.slice('cas:sha256-'.length);
    if (!lacking.includes(root)) continue;
    log(`${root} (${exceptions ?? 'base'}): filling`);
    filled.push({ root, sent: await fillSharedImage(base, image.cas, root, { fetch: fetcher, log }) });
  }
  return { filled, complete, missing: lacking.filter(root => !filled.some(f => f.root === root)) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [service, ...flags] = process.argv.slice(2);
  if (!/^https?:\/\//u.test(service ?? '') || flags.some(f => f !== '--best-effort')) throw new Error('usage: node scripts/fill-shared-images.mjs <service-url> [--best-effort]');
  const result = await fillHostImages(service, { log: console.log });
  for (const { root, sent } of result.filled) console.log(`${root}: complete, ${sent} nodes sent`);
  for (const root of result.complete) console.log(`${root}: already complete`);
  if (result.missing.length > 0) {
    console.error(`This checkout cannot provide the host's image roots ${result.missing.join(', ')} (another release's image?)`);
    if (!flags.includes('--best-effort')) process.exitCode = 1;
  }
}
