import assert from 'node:assert/strict';
import test from 'node:test';
import { computeBlobDagHash } from '@chronolog/peer-session/kernel';
import { createSourceRepo } from '../../contract/source.mjs';

test('upstream() reads the remote a committed tendril.json names', async () => {
  const store = new Map();
  let committed = null;
  
  const session = {
    identity: { publicKey: 'test-pk' },
    content: { get: async ref => store.get(typeof ref === 'string' ? ref : ref.hash) ?? null },
    query: async (_topic, input) => {
      if (input.kind === 'resolve') return { sha: input.ref?.startsWith('refs/remotes/') ? null : committed?.commitSha ?? null };
      if (input.kind === 'summary') return { head: committed?.commitSha ?? null, defaultBranch: 'main' };
      if (input.kind !== 'commits' || !committed) return null;
      const hash = committed.treeHash.replace(/^cas:sha256-/u, '');
      const raw = Buffer.from(`tree ${committed.treeSha}\nauthor A <a@b> 1 +0000\ncommitter A <a@b> 1 +0000\n\ninit\n`).toString('base64');
      return { commits: [{ sha: committed.commitSha, raw, parents: [], treeSha: committed.treeSha,
        treeRef: committed.treeHash, treeHash: hash, files: 1, bytes: 0 }] };
    },
    extensions: {
      call: async (name, args) => {
        // The owner's content lists: here a directory's reference keeps its text
        if (name === 'source.tree') return store.get(args[1]);
        if (name !== 'source.put') return { log: true, privateLog: false, bound: true };
        return args[1].map(({ bytes, mediaType, names }) => {
          const hash = computeBlobDagHash(bytes);
          store.set(hash, bytes);
          if (names) { store.set(`cas:sha256-${hash}`, bytes); return `cas:sha256-${hash}`; }
          return { profile: 'chronolog-blob-v2', visibility: 'public', hash, bytes: bytes.byteLength, mediaType };
        });
      },
    },
    submit: async () => ({ id: 'op', materialized: async () => ({ outcome: 'accepted' }) }),
  };
  const repo = createSourceRepo(session);
  committed = await repo.commit({ message: 'manifest', files: { 'tendril.json': JSON.stringify({ upstream: { url: 'https://example.test/page' } }) } });
  const upstream = await repo.upstream();
  assert.equal(upstream?.url, 'https://example.test/page');
  assert.equal(upstream?.branch, 'main');
});
