import test from 'node:test';
import assert from 'node:assert/strict';
import { pageApiBase } from '../../docs/tutorial/shared/helpers/page-api.mjs';

const configuration = { page_url: 'https://abc.pages.example/s/ownerkey/' };

test('a keyed link keeps its own key on the current origin (named subdomain, fallback, custom domain)', () => {
  assert.equal(pageApiBase(configuration, /** @type {any} */ ({ href: 'https://abc.pages.example/s/guestkey/worker.mjs' })), 'https://abc.pages.example/s/guestkey/');
  assert.equal(pageApiBase(configuration, /** @type {any} */ ({ href: 'https://my-slug-abc.pages.example/s/ownerkey/worker.mjs' })), 'https://my-slug-abc.pages.example/s/ownerkey/');
  assert.equal(pageApiBase(configuration, /** @type {any} */ ({ href: 'https://app.custom.example/s/ownerkey/_publications/1/worker.mjs' })), 'https://app.custom.example/s/ownerkey/');
});

test('a bare public visit talks to the bare address, never the owner\'s keyed link', () => {
  assert.equal(pageApiBase(configuration, /** @type {any} */ ({ href: 'https://abc.pages.example/' })), 'https://abc.pages.example/');
  assert.equal(pageApiBase(configuration, /** @type {any} */ ({ href: 'https://abc.pages.example/assets/worker.mjs' })), 'https://abc.pages.example/');
  assert.equal(pageApiBase(configuration, /** @type {any} */ ({ href: 'https://my-slug-abc.pages.example/' })), 'https://my-slug-abc.pages.example/');
});

test('without a browser location the configured page_url', () => {
  assert.equal(pageApiBase(configuration, undefined), 'https://abc.pages.example/s/ownerkey/');
  assert.equal(pageApiBase(configuration, /** @type {any} */ ({ href: 'blob:null/1234' })), 'https://abc.pages.example/s/ownerkey/');
});
