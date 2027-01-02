import assert from 'node:assert/strict';
import test from 'node:test';
import { judge } from '../src/verdict.ts';
import type { PageCheck, ReleaseStatus } from '../src/verdict.ts';

const release: ReleaseStatus = { state: 'current', platformId: 'p', version: '1.0.0' };
const good: PageCheck = {
  url: 'https://a.example/', platformIds: ['p'], files: { '/a': 'matches', '/b': 'matches' },
  document: { kind: 'verified-page', problems: [], doubts: [], needs: ['/a', '/b'] },
};
const document = (change: Partial<PageCheck['document']>): PageCheck => ({ ...good, document: { ...good.document, ...change } });

test('only a page of which everything was checked is verified, and never by copies', () => {
  assert.equal(judge(good, release, 'bytes').state, 'verified');
  const copy = judge(good, release, 'copy');
  assert.equal(copy.state, 'copy');
  assert.match(copy.title, /^Weaker check/u);
  assert.doesNotMatch(JSON.stringify(copy), /verified:/iu);
});

test('whatever is missing, unknown, old or wrong takes "verified" away', () => {
  const cases: [string, PageCheck, ReleaseStatus][] = [
    ['unchecked', good, { state: 'unpinned' }],
    ['unchecked', good, { ...release, state: 'unreachable', reason: 'offline' }],
    ['checking', good, { ...release, state: 'reading' }],
    ['unchecked', good, { ...release, platformId: 'q' }],
    ['checking', { ...good, platformIds: [] }, release],
    ['checking', { ...good, files: { '/a': 'matches' } }, release],
    ['unchecked', { ...good, files: { ...good.files, '/c': 'unread' } }, release],
    ['refused', { ...good, files: { ...good.files, '/c': 'differs' } }, release],
    ['refused', { ...good, files: { ...good.files, '/c': 'unlisted' } }, release],
    ['refused', document({ problems: ['x'] }), { ...release, state: 'unreachable' }],
    ['unchecked', document({ doubts: ['x'] }), release],
    ['unchecked', document({ kind: 'unseen' }), release],
    ['unchecked', document({ kind: 'ordinary' }), release],
    ['checking', document({ kind: 'waiting' }), release],
  ];
  for (const [state, page, status] of cases) for (const via of ['bytes', 'copy'] as const) {
    const view = judge(page, status, via);
    assert.equal(view.state, state, JSON.stringify([page, status]));
    assert.doesNotMatch(view.title, /^Verified/u);
  }
});
