import assert from 'node:assert/strict';
import test from 'node:test';
import { compareFile, fileName, isCode, platformPath } from '../src/files.ts';
import { onHosts, parseSettings } from '../src/settings.ts';
import { BODIES, PAGE_SCRIPT, RUNTIME_ID, platform } from './fixture.ts';

const { manifest } = platform();
const bytes = (text: string) => new TextEncoder().encode(text);

test('a file is the signed one under each of its addresses, or it is not', () => {
  const alias = `/_tendril/runtime/${RUNTIME_ID}/sdk/kit-verified-page.mjs`;
  for (const path of [PAGE_SCRIPT, alias]) {
    assert.equal(compareFile(manifest, path, bytes(BODIES[PAGE_SCRIPT]!)), 'matches');
    assert.equal(compareFile(manifest, path, bytes(BODIES[PAGE_SCRIPT]! + ' ')), 'differs');
    assert.equal(fileName(manifest, path), PAGE_SCRIPT);
  }
  assert.equal(compareFile(manifest, `/s/${'a'.repeat(26)}/_tendril/sw.js`, bytes(BODIES['/_tendril/sw.js']!)), 'matches');
  assert.equal(compareFile(manifest, '/_tendril/sdk/other.mjs', bytes('')), 'unlisted');
});

test('escapes in an address hide nothing', () => {
  assert.ok(platformPath('/_tendril/%73dk/kit-verified-page.mjs'));
  assert.ok(platformPath('/%E0%A4%A'));
  assert.ok(!platformPath('/_tendril/log'));
  assert.equal(compareFile(manifest, '/_tendril/%73dk/kit-verified-page.mjs', bytes(BODIES[PAGE_SCRIPT]!)), 'unlisted');
  assert.ok(isCode('xmlhttprequest', 'application/wasm') && isCode('script', null) && !isCode('image', 'image/png'));
});

test('settings take whole hosts and a complete pin, or nothing', () => {
  const release = { logId: 'c'.repeat(64), logUrl: 'https://log.example/_tendril/log' };
  const { hosts } = parseSettings({ release, hosts: ['https://*.pages.example/*', 'http://localhost/*'] });
  assert.ok(onHosts(hosts, 'https://a.b.pages.example/x') && onHosts(hosts, 'https://pages.example/') && onHosts(hosts, 'http://localhost:8787/'));
  assert.ok(!onHosts(hosts, 'https://evilpages.example/') && !onHosts(hosts, 'http://a.pages.example/') && !onHosts(hosts, 'about:blank'));
  assert.equal(parseSettings({}).release, null);
  for (const wrong of [{ release: { ...release, logId: 'c' } }, { release: { ...release, logUrl: 'http://log.example' } }, { hosts: [] }, { hosts: ['<all_urls>'] }, { hosts: ['http://pages.example/*'] }]) {
    assert.throws(() => parseSettings(wrong));
  }
});
