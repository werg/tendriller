import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupFixturePage, readFixtureHandle, restoreFixtureCreationMode } from '../review/fixture.mjs';
import { tempDir } from './helpers/temp-dir.mjs';
import { fake } from './helpers/fake.mjs';

const origin = 'https://selected.example';
const id = 'aaaaaaaaaaaa', token = 'ta_' + 'a'.repeat(32);
const handle = { id, service: origin, api: origin + '/api/agent/pages/' + id, token };
/** A workspace as the fixture leaves it: one account-level credential and, once created, its one registered page. */
function project(t, { credential = true, page = true } = {}) {
  const path = tempDir(t, 'review-cleanup-');
  if (credential) {
    mkdirSync(join(path, '.tendriller/agent'), { recursive: true });
    writeFileSync(join(path, '.tendriller/agent/credential.json'), JSON.stringify({ service: origin, token, publicKey: 'ab'.repeat(1952), agent: { id: 'ag_' + 'a'.repeat(26), name: 'review-fixture' } }));
    writeFileSync(join(path, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: origin, pages: page ? { review: { id } } : {} }));
  }
  if (credential && page) {
    mkdirSync(join(path, '.tendriller/pages', id), { recursive: true });
    writeFileSync(join(path, '.tendriller/pages', id, 'page.json'), JSON.stringify({ id, name: 'Checklist', page_url: 'https://page.example/s/key/', application: { id: '12'.repeat(32) } }));
  }
  return path;
}

test('the retained workspace is the only cleanup handle: its agent credential, shared signer key and one registered page', t => {
  assert.deepEqual(readFixtureHandle(project(t)), { id, service: origin, token, signerPublicKey: 'ab'.repeat(1952), intendedApplicationId: null, api: handle.api,
    page_url: 'https://page.example/s/key/', name: 'Checklist', application: { id: '12'.repeat(32) } });
  assert.equal(readFixtureHandle(project(t, { page: false })).id, null);
  assert.throws(() => readFixtureHandle(project(t, { credential: false })), /ENOENT/);
});

test('failed setup child cleanup recovers its already-retained workspace without creating again', async t => {
  const calls = [];
  const errors = await cleanupFixturePage(fake({ project: project(t), origin, creationAttempted: true,
    fetch: async (url, options) => { calls.push({ url, options }); return Response.json({ deleted: true }); } }));
  assert.deepEqual(errors, []); assert.equal(calls.length, 2);
  assert.equal(calls[0].url, handle.api); assert.equal(calls[0].options.method, 'DELETE');
  assert.equal(calls[0].options.redirect, 'error');
  // The fixture's own agent is revoked after its only page.
  assert.equal(calls[1].url, origin + '/api/agent'); assert.equal(calls[1].options.method, 'DELETE');
});

test('an agent registered without a page is revoked, and a missing workspace or cross-origin handle sends nothing', async t => {
  const calls = [];
  assert.deepEqual(await cleanupFixturePage(fake({ project: project(t, { page: false }), origin, creationAttempted: true,
    fetch: async (url, options) => { calls.push({ url, method: options.method }); return new Response(null, { status: 204 }); } })), []);
  assert.deepEqual(calls, [{ url: origin + '/api/agent', method: 'DELETE' }]);
  let requests = 0;
  const fetch = async () => { requests++; throw Error('must not send'); };
  const unknown = await cleanupFixturePage(fake({ project: project(t, { credential: false }), origin, creationAttempted: true, fetch }));
  assert.match(unknown[0], /outcome is unknown/);
  const wrong = await cleanupFixturePage(fake({ project: project(t), origin: 'https://another.example', creationAttempted: true, fetch }));
  assert.match(wrong[0], /no cleanup request/); assert.equal(requests, 0);
  assert(!JSON.stringify([...unknown, ...wrong]).includes(token));
});

test('no attempted creation needs no cleanup, while failed deletion remains explicitly incomplete', async t => {
  let requests = 0;
  const fetch = async () => { requests++; return new Response(null, { status: 503 }); };
  assert.deepEqual(await cleanupFixturePage(fake({ project: project(t), origin, creationAttempted: false, fetch })), []);
  assert.equal(requests, 0);
  const errors = await cleanupFixturePage(fake({ project: project(t), origin, creationAttempted: true, fetch }));
  assert.match(errors[0], /Could not delete/); assert.equal(requests, 1);
});

test('restoration verifies the actual paused state and preserves a concurrent read-only decision', () => {
  for (const initial of ['open', 'creation_paused', 'read_only']) {
    let mode = initial;
    /** @type {Parameters<typeof restoreFixtureCreationMode>[0]} */
    const db = sql => {
      if (sql.startsWith('UPDATE')) {
        assert.match(sql, /WHERE id=1 AND mode='open'/);
        if (mode === 'open') mode = 'creation_paused';
        return fake({});
      }
      return { results: [{ mode }] };
    };
    if (initial === 'read_only') {
      assert.throws(() => restoreFixtureCreationMode(db), /operator review/);
      assert.equal(mode, 'read_only');
    } else { restoreFixtureCreationMode(db); assert.equal(mode, 'creation_paused'); }
  }
});

test('after a timed-out page deletion the same page is checked again before agent revocation', async t => {
  for (const status of [204, 404, 403]) {
    const calls = [];
    const errors = await cleanupFixturePage(fake({ project: project(t), origin, creationAttempted: true,
      fetch: async (url, options) => {
        assert.equal(options.method, 'DELETE');
        calls.push(url);
        if (calls.length === 1) throw new DOMException('lost reply', 'TimeoutError');
        return new Response(null, { status: calls.length === 2 ? status : 204 });
      } }));
    assert.deepEqual(calls, [handle.api, handle.api, ...(status === 403 ? [] : [origin + '/api/agent'])]);
    assert.equal(errors.length, status === 403 ? 1 : 0);
  }
});
