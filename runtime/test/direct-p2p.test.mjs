// The page's one Direct P2P implementation (runtime/src/utility/direct-p2p.ts): its invite-link
// token helpers, and `api.openDirectP2p(token?)` reaching the Sync & connections card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../scripts/lib/esbuild.mjs';

const bundle = await build({
  stdin: {
    contents: `
      export { buildDirectP2pInviteUrl, extractDirectP2pToken, parseDirectP2pHash } from './runtime/src/utility/direct-p2p.ts';
      export { onDirectP2pOpenRequest, requestDirectP2pOpen } from './runtime/src/direct-p2p-bridge.ts';
    `,
    resolveDir: new URL('../..', import.meta.url).pathname,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  write: false,
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('Direct P2P invite links carry the clrtc1 token and give it back', () => {
  const tok = 'clrtc1.abcDEF_0123-xyz';
  const url = mod.buildDirectP2pInviteUrl(tok, 'https://chronolog-os.tendriller.site/room');
  assert.equal(url, `https://chronolog-os.tendriller.site/room#clrtc1=${tok}`);
  assert.equal(mod.extractDirectP2pToken(url), tok);
  assert.equal(mod.extractDirectP2pToken(`paste ${tok} here`), tok);
  assert.equal(mod.parseDirectP2pHash(`#clrtc1=${tok}`), tok);
  assert.equal(mod.parseDirectP2pHash('#other=1'), '');
});

test('openDirectP2p reaches the card with its token, and stops after unsubscribe', () => {
  const seen = [];
  const off = mod.onDirectP2pOpenRequest(token => seen.push(token));
  mod.requestDirectP2pOpen();
  mod.requestDirectP2pOpen('clrtc1.tok');
  off();
  mod.requestDirectP2pOpen('clrtc1.after');
  assert.deepEqual(seen, ['', 'clrtc1.tok']);
});
