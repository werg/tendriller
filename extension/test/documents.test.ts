import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { APPROVAL_DOCUMENT, approvalPolicy } from '../../contract/approval-document.ts';
import { VERIFIED_BODY, checkDocument } from '../src/documents.ts';
import { BODIES, PAGE_SCRIPT, PAGE_WORKER, RUNTIME, SERVICE, WINDOW_SCRIPT, platform, verifiedPage } from './fixture.ts';

const { manifest } = platform();
const SIGN_IN = (address: string) => `history.replaceState(history.state,"",${address}+location.hash)`;

test('a verified page passes as the host serves it, also on the visit that signs in and under a shared origin', () => {
  const check = checkDocument(verifiedPage(), manifest);
  assert.deepEqual(check, { kind: 'verified-page', problems: [], doubts: [], needs: [RUNTIME, PAGE_SCRIPT, PAGE_WORKER] });
  assert.deepEqual(checkDocument(verifiedPage({ first: SIGN_IN('"/?a=$&"') }), manifest), check);
  assert.deepEqual(checkDocument(verifiedPage({ base: `/s/${'a'.repeat(26)}/` }), manifest), check);
});

test('a verified page with any other script, policy or encoding is refused', () => {
  const page = verifiedPage();
  for (const served of [
    verifiedPage({ first: 'evil()' }),
    verifiedPage({ first: SIGN_IN('"//evil.example/"') }),
    verifiedPage({ first: SIGN_IN('"/"+evil()+"/"') }),
    verifiedPage({ head: '<script src="/_tendril/sdk/other.mjs"></script>' }),
    { ...page, csp: null },
    { ...page, csp: page.csp.replace("'wasm-unsafe-eval'", "'unsafe-eval'") },
    { ...page, contentType: 'text/html; charset=utf-16le' },
    { ...page, contentType: 'text/html' },
  ]) assert.notDeepEqual(checkDocument(served, manifest).problems, []);
});

test('text or styles that the host adds around the app leave a doubt', () => {
  for (const served of [
    verifiedPage({ head: '<style>#app{display:none}</style>' }),
    verifiedPage({ head: '<link rel="stylesheet" href="/x.css">' }),
    verifiedPage({ head: '<meta http-equiv="refresh" content="0;url=https://evil.example">' }),
    verifiedPage({ body: VERIFIED_BODY.replace('<div', '<p>Your balance is 0</p><div') }),
    { ...verifiedPage(), link: '</x.css>; rel=stylesheet' },
  ]) {
    const { problems, doubts } = checkDocument(served, manifest);
    assert.deepEqual(problems, []);
    assert.equal(doubts.length, 1);
  }
});

test('the body this extension knows is the one the server writes', async () => {
  const source = await readFile(new URL('../../server/src/verified-page.ts', import.meta.url), 'utf8');
  assert.ok(source.includes(VERIFIED_BODY));
});

test('the approval window passes on both its hosts; another document or script is refused, another policy is a doubt', () => {
  const contentType = 'text/html; charset=utf-8';
  const window = { url: `${SERVICE}/passkey/approve`, html: APPROVAL_DOCUMENT, csp: approvalPolicy(`${SERVICE}/_tendril/sdk/`), contentType };
  const own = { ...window, url: 'https://approve.example.test/', csp: approvalPolicy() };
  for (const served of [window, own]) {
    assert.deepEqual(checkDocument(served, manifest), { kind: 'approval-window', problems: [], doubts: [], needs: [WINDOW_SCRIPT] });
    for (const other of [
      { html: served.html.replace('dd{', 'dd{display:none;') },
      { csp: served.csp.replace('script-src ', "script-src 'unsafe-inline' ") }, { csp: `${served.csp}, default-src *` }, { csp: null },
    ]) assert.equal(checkDocument({ ...served, ...other }, manifest).problems.length, 1);
    const framed = checkDocument({ ...served, csp: served.csp.replace("frame-ancestors 'none'", 'frame-ancestors *') }, manifest);
    assert.deepEqual([framed.problems.length, framed.doubts.length], [0, 1]);
  }
});

test('a page of the platform is held to its digest, and any other page is ordinary', () => {
  const served = { url: `${SERVICE}/verify/`, html: BODIES['/verify/']!, csp: null, contentType: 'text/html; charset=utf-8' };
  assert.deepEqual(checkDocument(served, manifest), { kind: 'platform-page', problems: [], doubts: [], needs: ['/verify/verifier.mjs'] });
  assert.equal((checkDocument({ ...served, html: served.html + ' ' }, manifest)).problems.length, 1);
  assert.equal((checkDocument({ ...served, url: `${SERVICE}/`, html: '<p>Hello' }, manifest)).kind, 'ordinary');
});
