import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs } from '../lib/args.mjs';
import { parseShareOptions, shareCommand } from '../lib/browser-share.mjs';

test('tendril share parses bare --profile / --cdp and explicit values cleanly', async () => {
  const bare = parseArgs(['share', 'https://airbnb.com', '--allow-creds', 'https://airbnb.com=read-only', '--profile']);
  assert.deepEqual(bare, {
    cmd: 'share',
    args: ['https://airbnb.com'],
    flags: { 'allow-creds': 'https://airbnb.com=read-only', profile: 'own' },
  });
  const opts = await parseShareOptions(bare.args, bare.flags);
  assert.equal(opts.mode, 'share');
  assert.equal(opts.url, 'https://airbnb.com');
  assert.equal(opts.browser.profile, 'own');
  assert.equal(opts.loginOrigins.get('https://airbnb.com'), 'read-only');

  const cdpBare = parseArgs(['share', 'photos.google.com', '--allow-creds', 'https://photos.google.com', '--cdp']);
  const cdpOpts = await parseShareOptions(cdpBare.args, cdpBare.flags);
  assert.equal(cdpOpts.mode, 'share');
  assert.equal(cdpOpts.browser.cdp, 'auto');
  assert.equal(cdpOpts.loginOrigins.get('https://photos.google.com'), 'interactive');
});

test('tendril share open validates tendril://share URIs and install-handler --dry-run works without a browser', async () => {
  const opened = parseArgs(['share', 'open', 'tendril://share?url=https%3A%2F%2Fmaps.google.com%2F&port=4201']);
  const opts = await parseShareOptions(opened.args, opened.flags);
  assert.equal(opts.mode, 'share');
  assert.equal(opts.url, 'https://maps.google.com/');
  assert.equal(opts.port, 4201);

  const spec = await shareCommand(['install-handler'], { 'dry-run': true, json: true });
  assert.equal(spec?.ok, true);
  assert.equal(spec?.dryRun, true);
  assert.match(String(spec?.content ?? ''), /tendril/);
});
