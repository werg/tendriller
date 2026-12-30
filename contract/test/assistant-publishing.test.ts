import assert from 'node:assert/strict';
import { test } from 'node:test';
import { givesPublishing, PUBLISH } from '../assistant-publishing.ts';

const page = (caps?: readonly string[], gated?: readonly string[]) =>
  ({ quorum: gated ? { gated } : null, roleDefs: new Map(caps ? [['publisher', { caps }]] : []) });

test('a page gives assistants the right to publish where that role can do nothing else', () => {
  assert.equal(givesPublishing(page()), true);
  assert.equal(givesPublishing(page([PUBLISH])), true);
});

test('a page with a role of its own by that name gives them nothing', () => {
  for (const caps of [[], ['read'], [PUBLISH, 'admit'], ['admit', 'bind', 'govern']]) assert.equal(givesPublishing(page(caps)), false, caps.join());
});

test('a page where several people confirm who owns or administers it gives them nothing', () => {
  for (const gated of [['govern'], ['anchor']]) assert.equal(givesPublishing(page([PUBLISH], gated)), false);
  assert.equal(givesPublishing(page([PUBLISH], ['admit'])), true);
});
