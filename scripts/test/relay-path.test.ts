import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relayStageOf } from '../../contract/relay-deployments.ts';
import { relayedPage } from '../../session/relay-path.ts';
import { withSigner } from '../relay-key.ts';

const service = { operator: 'somebody', url: 'https://pages.example/_tendril/relay/gateway', signer: 'a'.repeat(64) };
const relays = [{ id: 'other', operator: 'another', url: 'https://relay.example/' }];

test('knows its deployments by the addresses of their pages, and nobody else by them', () => {
  assert.equal(relayStageOf('https://abcdefghijkl.tendriller.site/s/x/'), 'production');
  assert.equal(relayStageOf('https://abcdefghijkl--p-9a9a9a9a9a9a.tendriller.dev/'), 'staging');
  for (const page of ['https://tendriller.site.example/', 'https://my.domain.example/', 'http://abcdefghijkl.tendriller.site/']) assert.equal(relayStageOf(page), null);
});

test('a page over a relay has no socket and no direct links, and every request goes to the relay or fails', async () => {
  const asked: string[] = [];
  const { options, review } = relayedPage('https://page.example/', { service, relays, fetch: async url => { asked.push(url); throw new TypeError('offline'); } });
  assert.deepEqual([options.signals, options.peers], [false, false]);
  assert.deepEqual(review.parties.map(({ operator, sees }) => [operator, sees]), [['another', ['address', 'service']], ['somebody', ['content']]]);
  await assert.rejects(options.fetch('https://page.example/_tendril/log/boot'), { code: 'RELAY_KEYS_UNAVAILABLE' });
  assert.ok(asked.length > 0 && asked.every(url => new URL(url).hostname === 'relay.example'));
});

test('without a path it throws and asks nobody', () => {
  assert.throws(() => relayedPage('https://my.domain.example/'), { code: 'page_relay_unavailable' });
  assert.throws(() => relayedPage('https://page.example/', { service }), { code: 'RELAY_PATH_INVALID' });
  assert.throws(() => relayedPage('https://page.example/', { service, relays, path: { v: 1, relays: ['gone'], network: { kind: 'direct' } } }), { code: 'RELAY_PATH_INVALID' });
  assert.throws(() => relayedPage('https://page.example/', { service, relays, path: { v: 1, relays: ['other'], network: { kind: 'tor' } } }), { code: 'RELAY_NETWORK_UNAVAILABLE' });
});

test('the key script sets one signer and leaves the other', () => {
  const list = "x = {\n  staging: null,\n  production: null,\n};\n", once = withSigner(list, 'staging', 'b'.repeat(64));
  assert.equal(once, `x = {\n  staging: '${'b'.repeat(64)}',\n  production: null,\n};\n`);
  assert.match(withSigner(once, 'staging', 'c'.repeat(64)), /staging: 'c{64}',\n {2}production: null/u);
  assert.throws(() => withSigner(list, 'preview', 'b'.repeat(64)));
});
