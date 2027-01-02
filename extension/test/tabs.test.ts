import assert from 'node:assert/strict';
import test from 'node:test';
import { plain } from '../src/documents.ts';
import { Tabs } from '../src/tabs.ts';

const URL_A = 'https://a.example/', verified = { ...plain('verified-page'), needs: ['/x'] };

test('a document that takes the tab without having been read is unseen', () => {
  const tabs = new Tabs();
  tabs.committed(1, URL_A);
  assert.equal(tabs.get(1)?.document.kind, 'unseen');
  tabs.begin(1, 'r1', URL_A);
  tabs.judged(1, 'r1', verified, 'p');
  tabs.committed(1, `${URL_A}#here`);
  assert.equal(tabs.get(1)?.document.kind, 'verified-page');
  // The same address again, with no request: from memory, or from a service worker
  tabs.committed(1, URL_A);
  assert.equal(tabs.get(1)?.document.kind, 'unseen');
});

test('the browser may say that a document took the tab before it was judged', () => {
  const tabs = new Tabs();
  tabs.begin(1, 'r1', URL_A);
  tabs.committed(1, URL_A);
  tabs.judged(1, 'r1', verified, 'p');
  assert.equal(tabs.get(1)?.document.kind, 'verified-page');
  tabs.committed(1, URL_A);
  assert.equal(tabs.get(1)?.document.kind, 'unseen');
});

test('a navigation that comes to nothing leaves the page it found', async () => {
  const tabs = new Tabs();
  tabs.begin(1, 'r1', URL_A);
  tabs.judged(1, 'r1', verified, 'p');
  tabs.committed(1, URL_A);
  tabs.begin(1, 'r2', 'https://a.example/download');
  const waiting = tabs.documentOf(1);
  assert.equal(tabs.known(1), null);
  tabs.abort(1, 'r2');
  assert.equal((await waiting).kind, 'unseen');
  assert.equal(tabs.get(1)?.document.kind, 'verified-page');
  tabs.judged(1, 'r2', plain('ordinary'));
  assert.equal(tabs.get(1)?.document.kind, 'verified-page');
});

test('the worst that was seen of a file stays, and a saved tab comes back with it', () => {
  const tabs = new Tabs();
  tabs.begin(1, 'r1', URL_A);
  tabs.judged(1, 'r1', verified, 'p');
  tabs.file(1, '/x', 'differs', 'p');
  tabs.file(1, '/x', 'matches', 'q');
  const again = new Tabs();
  again.restore(JSON.parse(JSON.stringify(tabs.saved())));
  assert.equal(again.get(1)?.files['/x'], 'differs');
  assert.deepEqual(again.get(1)?.platformIds, ['p', 'q']);
  assert.deepEqual(again.at('https://a.example'), [1]);
  again.leave(1);
  assert.equal(again.get(1), null);
});
