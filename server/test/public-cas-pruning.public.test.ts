import { describe, expect, it } from 'vitest';
import { DEFAULT_GENESIS_LIMITS } from '@chronolog/peer-session';
import {
  casRef, collectControlReferencedCasHashes, computeCasHash, ContentAddressedStore, encodeCasNode, MemoryBytesStore, putPackageDag,
} from '@chronolog/peer-session/kernel';

describe('collectControlReferencedCasHashes', () => {
  it('retains genesis/reducer modules, chronolog-pkg/v1 subgraphs, published roots, history and evidence refs while excluding unrelated CAS', async () => {
    const utf8 = (s: string) => new TextEncoder().encode(s);

    const leafBytes = utf8('export const helper = () => 42;');
    const leafHash = computeCasHash(leafBytes, []);
    const leafNode = encodeCasNode(leafBytes, []);

    const reducerBytes = utf8('export default { reduce(s) { return { ok: true, state: s }; } }');
    const reducerHash = computeCasHash(reducerBytes, [leafHash]);
    const reducerNode = encodeCasNode(reducerBytes, [leafHash]);

    // Multi-file chronolog-pkg/v1 package DAG
    const tmpCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    const pkg = await putPackageDag(tmpCas, {
      name: 'demo/pkg',
      files: {
        'index.js': 'import { v } from "./sub.js"; export default { query() { return v; } };',
        'sub.js': 'export const v = 7;',
      },
      exports: { '.': 'index.js' },
    }, 'public');
    const pkgSubgraph = await tmpCas.collectSubgraph([pkg.hash], { allowedPartition: 'public' });

    // A control topic names content by `cas:sha256-` reference; a bare hash under `casRoots` was
    // the form only v2 `$mounts` snapshots wrote, and nothing on a page log writes those now
    const node = (text: string) => { const bytes = utf8(text); return [computeCasHash(bytes, []), encodeCasNode(bytes, [])] as const; };
    const [publishedRootHash, publishedRootNode] = node('{"published":true}');
    const [opInputHash, opInputNode] = node('{"rebound":true}');
    const [historyHash, historyNode] = node('history statements');
    const [drvHash, drvNode] = node('derivation');
    const [outputHash, outputNode] = node('derivation output');
    const [coverageHash, coverageNode] = node('coverage');
    const [bareHash, bareNode] = node('a bare hash under casRoots');

    const unrelatedBytes = utf8('unrelated attachment');
    const unrelatedHash = computeCasHash(unrelatedBytes, []);
    const unrelatedNode = encodeCasNode(unrelatedBytes, []);

    const casMap = new Map<string, Uint8Array>([
      [leafHash, leafNode],
      [reducerHash, reducerNode],
      [publishedRootHash, publishedRootNode],
      [opInputHash, opInputNode],
      [historyHash, historyNode],
      [drvHash, drvNode],
      [outputHash, outputNode],
      [coverageHash, coverageNode],
      [bareHash, bareNode],
      [unrelatedHash, unrelatedNode],
      ...pkgSubgraph.map(n => [n.hash, n.bytes] as const),
    ]);

    const genesis = {
      version: 1 as const,
      privateLog: true,
      initialTopics: {
        $reducers: {
          imports: {
            'app/main': casRef(reducerHash),
            'demo/pkg': pkg.ref,
          },
          topics: { main: { module: 'app/main' } },
        },
      },
      limits: DEFAULT_GENESIS_LIMITS,
      salt: new Uint8Array(16),
    };

    const kept = await collectControlReferencedCasHashes({
      genesis,
      executionState: {},
      publicOps: [
        { updates: [{ topic: '$reducers', input: { module: casRef(opInputHash) } }, { topic: 'notes', input: casRef(unrelatedHash) }],
          historyInclusion: { historyRef: casRef(historyHash) } },
      ],
      verifiedEvidence: [{ payload: { derivation: { drvRef: casRef(drvHash), outputRef: casRef(outputHash) }, coverageRef: casRef(coverageHash) } }],
      topics: {
        $reducers: genesis.initialTopics.$reducers,
        $publications: { main: { root: casRef(publishedRootHash), casRoots: [bareHash] } },
        notes: { attachment: casRef(unrelatedHash) },
      },
      casNodes: casMap,
    });

    expect(kept.has(reducerHash)).toBe(true);
    expect(kept.has(leafHash)).toBe(true);
    for (const n of pkgSubgraph) expect(kept.has(n.hash)).toBe(true);
    for (const hash of [publishedRootHash, opInputHash, historyHash, drvHash, outputHash, coverageHash]) expect(kept.has(hash)).toBe(true);
    // Application topics and bare hashes keep nothing
    expect(kept.has(unrelatedHash)).toBe(false);
    expect(kept.has(bareHash)).toBe(false);
    expect(kept.size).toBe(8 + pkgSubgraph.length);
  });

  it('retains the complete public execution graph without retaining private execution roots', async () => {
    const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
    const leaf = await cas.put(new TextEncoder().encode('public operation receipts'), [], 'public');
    const root = await cas.put(new TextEncoder().encode('public execution indexes'), [leaf], 'public');
    const privateRoot = await cas.put(new TextEncoder().encode('private execution indexes'), [], 'private');
    const kept = await collectControlReferencedCasHashes({
      executionState: { public: casRef(root), default: casRef(privateRoot) }, cas,
    });
    expect([...kept].sort()).toEqual([root, leaf].sort());
  });
});
