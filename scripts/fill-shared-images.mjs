#!/usr/bin/env node
// Fill a deployed host's shared OS image store (docs/design/SHARED_OS_IMAGE.md): for each image
// root this release admits, send the nodes the host still lacks, parent before child, until it
// holds the root whole. Idempotent: a host that holds an image answers `complete` at once, and a
// node it holds is never sent again.
//
//   node scripts/fill-shared-images.mjs https://staging.tendriller.dev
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

/** Send `cas`'s nodes of `root` to `service` until it holds the root whole; returns the nodes sent. */
export async function fillSharedImage(service, cas, root, { fetch: fetcher = globalThis.fetch, log = () => {} } = {}) {
  const url = `${service.replace(/\/+$/u, '')}/_tendril/shared/roots/${root}`;
  const send = async nodes => {
    const response = await fetcher(url, { method: 'POST', body: encodeSharedFrames(nodes), headers: { 'Content-Type': 'application/octet-stream' } });
    const answer = await response.json();
    if (!response.ok) throw new Error(`SHARED_IMAGE_REFUSED:${root}:${answer?.error?.code ?? response.status}`);
    return answer;
  };
  let answer = await send([]);
  let sent = 0;
  for (let rounds = 0; answer.state !== 'complete'; rounds++) {
    if (rounds > 100_000) throw new Error(`SHARED_IMAGE_STALLED:${root}`);
    const nodes = [];
    for (const hash of answer.missing) {
      const node = await cas.get(hash, 'public');
      if (node === null) throw new Error(`SHARED_IMAGE_NODE_MISSING:${hash}`);
      nodes.push({ hash, bytes: encodeCasNode(node.bytes, node.links) });
    }
    answer = await send(nodes);
    sent += nodes.length;
    if (rounds % 20 === 0) log(`${root}: ${sent} nodes sent`);
  }
  return sent;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const service = process.argv[2];
  if (!/^https?:\/\//u.test(service ?? '')) throw new Error('usage: node scripts/fill-shared-images.mjs <service-url>');
  for (const exceptions of OS_IMAGE_PROFILES) {
    const image = await osImage({ exceptions });
    if (image === null) { console.log('No OS image installed: nothing to fill'); break; }
    const root = image.ref.slice('cas:sha256-'.length);
    const sent = await fillSharedImage(service, image.cas, root, { log: console.log });
    console.log(`${root} (${exceptions ?? 'base'}): complete, ${sent} nodes sent`);
  }
}
