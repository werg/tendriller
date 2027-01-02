import assert from 'node:assert/strict';
import { test } from 'node:test';
import { givesPublishing, PUBLISH } from '../assistant-publishing.ts';
import type { RuleRow } from '../page-rules.ts';

const page = (caps?: readonly string[], may?: readonly string[]) => {
  const rule = { id: 'r1', at: '/', may: may ?? [], ways: [{ agree: { of: ['has:govern'], need: 2 } }] } as unknown as RuleRow;
  return { rules: new Map([[rule.id, rule]]), ruleAt: new Map(may ? [['/', [rule.id]]] : []), roleDefs: new Map(caps ? [['publisher', { caps }]] : []) };
};

test('a page gives assistants the right to publish where that role can do nothing else', () => {
  assert.equal(givesPublishing(page()), true);
  assert.equal(givesPublishing(page([PUBLISH])), true);
});

test('a page with a role of its own by that name gives them nothing', () => {
  for (const caps of [[], ['read'], [PUBLISH, 'admit'], ['admit', 'bind', 'govern']]) assert.equal(givesPublishing(page(caps)), false, caps.join());
});

test('a page whose rules hold back who owns or administers it gives them nothing', () => {
  for (const may of [['govern'], ['anchor'], ['*']]) assert.equal(givesPublishing(page([PUBLISH], may)), false);
  assert.equal(givesPublishing(page([PUBLISH], ['admit'])), true);
});
