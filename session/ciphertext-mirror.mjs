const fail = (code, message) => Object.assign(new Error(message), {code});

/**
 * The ciphertext CAS nodes of `roots` (content manifests and their chunks) from `session`, each
 * `{ hash, bytes }` (encoded node), every node before its links: what a CAS mirror that retains
 * them takes (`createCasMirrorClient(...).pushSubgraph`).
 */
export async function* ciphertextNodes(session, roots) {
  const { encodeCasNode } = await import('@chronolog/peer-session/kernel');
  const get = typeof session?.cas?.get === 'function'
    ? hash => session.cas.get(hash, 'public')
    : hash => session.extensions.call('cas.get', [hash, 'public']);
  const seen = new Set(), stack = [...roots].reverse();
  while (stack.length > 0) {
    const hash = stack.pop();
    if (seen.has(hash)) continue;
    seen.add(hash);
    const node = await get(hash);
    if (!node) throw fail('private_content_missing', `CAS node ${hash} is missing locally.`);
    const bytes = node.bytes instanceof Uint8Array ? node.bytes : new Uint8Array(node.bytes);
    const links = Array.isArray(node.links) ? node.links : [];
    yield { hash, bytes: encodeCasNode(bytes, links) };
    for (const link of [...links].reverse()) if (!seen.has(link)) stack.push(link);
  }
}

/** Upload `nodes` (in order) to a CAS mirror client in bounded batches. */
export async function uploadCiphertextNodes(mirror, nodes, { maxBatchBytes = 6 * 1024 * 1024, maxBatchNodes = 200 } = {}) {
  let batch = [], size = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    if (!await mirror.pushSubgraph(batch[0].hash, batch)) throw fail('private_release_upload_failed', 'The host refused the ciphertext upload.');
    batch = []; size = 0;
  };
  for await (const node of nodes) {
    if (batch.length > 0 && (batch.length >= maxBatchNodes || size + node.bytes.byteLength > maxBatchBytes)) await flush();
    batch.push(node); size += node.bytes.byteLength;
  }
  await flush();
}
