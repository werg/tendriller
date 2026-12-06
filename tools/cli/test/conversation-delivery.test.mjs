import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assessConversationDelivery, declaresConversation, pageConversationPolicy,
  readConversationReport, recordConversationReport } from '../lib/conversation-delivery.mjs';

test('interactive pages fail loudly until a receiver is observed, but explicit passive pages do not', () => {
  assert.equal(declaresConversation({ commands: { agentMessage: {} } }), true);
  assert.equal(declaresConversation({ queries: [{ name: 'agentFeed' }] }), true);
  assert.equal(declaresConversation({ commands: [{ name: 'putNote' }] }), false);
  assert.equal(declaresConversation(null), null);
  const title = assessConversationDelivery({ declared: true, policy: { route: 'signed-webhook' } });
  assert.equal(title.conversationWake, 'not-established');
  assert.equal(title.finding.severity, 'error');
  assert.match(title.finding.nextAction, /signed-webhook\.mjs/);
  assert.equal(assessConversationDelivery({ declared: true, policy: { passive: true } }).conversationWake, 'opted-out');
  assert.equal(assessConversationDelivery({ declared: false }).conversationWake, 'not-applicable');
  assert.equal(assessConversationDelivery({ declared: true, observedAt: 100, now: 100_000 }).conversationWake, 'not-established');
  assert.equal(assessConversationDelivery({ declared: true, observedAt: 100, now: 200 }).conversationWake, 'listener-observed');
});

test('workspace diagnostics retain declaration but do not use receiver evidence from another page', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tendril-delivery-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(join(root, 'pages', 'review'), { recursive: true });
  const policyFile = join(root, 'pages', 'review', 'conversation-delivery.json');
  await writeFile(policyFile, '{"mode":"listen","route":"codex"}');
  await recordConversationReport(root, 'review', { pageId: 'first', declared: true, observedAt: Date.now() });
  assert.equal((await readConversationReport(root, 'review', { pageId: 'first' })).conversationWake, 'listener-observed');
  const unrelated = await readConversationReport(root, 'review', { pageId: 'second' });
  assert.equal(unrelated.conversationWake, 'not-established');
  assert.match(unrelated.finding.nextAction, /codex-queue\.mjs/);
  await writeFile(policyFile, '{"mode":"passive","secret":"not-valid-config"}');
  assert.equal((await pageConversationPolicy(root, 'review')).invalid, true);
  assert.match((await readConversationReport(root, 'review', { pageId: 'second' })).finding.nextAction, /Fix pages/);
});
