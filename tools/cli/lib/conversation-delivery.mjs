import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const maxAgeMs = 35_000;
const safeSlug = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const recipes = Object.freeze({
  codex: 'Bind the existing Codex thread, then supervise consumers/codex-queue.mjs; see docs/CONVERSATION_DELIVERY.md#codex-mechanisms-and-the-supplied-conversation-bridge.',
  'claude-code': 'Run tendril session install --harness claude --portable and arm a waiter for the intended conversation; see docs/SESSION_PAGES.md#harness-integration--pushing-page-messages-into-the-session.',
  antigravity: 'Supervise consumers/antigravity-bridge.mjs in the matching same-conversation or host-ingress mode; see docs/CONVERSATION_DELIVERY.md#antigravity-mechanisms-and-the-supplied-bridge.',
  dot: 'Set up the scheduled receiver and qualify the two-request same-conversation rehearsal; see docs/CHATGPT_INTEGRATION.md.',
  mcp: 'Verify the MCP inbox read path and use a scheduled or native receiver if unattended wake is required; see docs/CONVERSATION_DELIVERY.md.',
  worker: 'Supervise consumers/request-worker.mjs and verify an addressed request, receipt, and reply; see docs/CONVERSATION_DELIVERY.md.',
  'signed-webhook': 'Initialize and supervise consumers/signed-webhook.mjs, then verify the intended host accepts and answers an addressed request; see docs/CONVERSATION_DELIVERY.md.',
});
const known = route => typeof route === 'string' && Object.hasOwn(recipes, route);
const names = values => Array.isArray(values) ? values.map(item => typeof item === 'string' ? item : item?.name) : Object.keys(values ?? {});

export function declaresConversation(definition) {
  if (!definition || (!definition.commands && !definition.queries)) return null;
  return names(definition.commands).includes('agentMessage') || names(definition.queries).includes('agentFeed');
}

export async function pageConversationPolicy(root, slug, env = process.env) {
  const hint = known(env.TENDRILLER_CONVERSATION_HARNESS) ? env.TENDRILLER_CONVERSATION_HARNESS : null;
  if (!safeSlug.test(slug ?? '')) return { route: hint, passive: false };
  try {
    const file = join(root, 'pages', slug, 'conversation-delivery.json');
    const info = await lstat(file);
    if (!info.isFile() || info.size > 4096) return { route: hint, passive: false, invalid: true };
    const value = JSON.parse(await readFile(file, 'utf8'));
    if (value?.mode === 'passive' && Object.keys(value).length === 1) return { route: null, passive: true };
    if (value?.mode === 'listen' && known(value.route) && Object.keys(value).length === 2) return { route: value.route, passive: false };
    return { route: hint, passive: false, invalid: true };
  } catch (error) {
    return { route: hint, passive: false, ...(error.code === 'ENOENT' ? {} : { invalid: true }) };
  }
}

/** Configuration or a connected peer is not evidence that a worker takes messages. */
export function assessConversationDelivery({ declared, policy = {}, observedAt = null, now = Date.now() }) {
  const route = known(policy.route) ? policy.route : null;
  if (policy.passive === true) return { conversationWake: 'opted-out', route: null };
  if (declared === false) return { conversationWake: 'not-applicable', route: null };
  if (Number.isSafeInteger(observedAt) && observedAt <= now && now - observedAt < maxAgeMs) {
    return { conversationWake: 'listener-observed', route, observedAt,
      note: 'An authenticated listener is live. This does not prove a future idle wake or reply.' };
  }
  if (declared !== true && !route && !policy.invalid) return { conversationWake: 'unknown', route: null };
  return { conversationWake: 'not-established', route, finding: {
    code: 'CONVERSATION_RECEIVER_UNCONFIRMED', severity: 'error',
    message: 'No conversation receiver is confirmed. Owner chat can be stored without anyone answering.',
    nextAction: policy.invalid ? 'Fix pages/<slug>/conversation-delivery.json: use {"mode":"passive"} or {"mode":"listen","route":"<harness>"}.'
      : recipes[route] ?? 'Identify your harness using docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup, attach its receiver, and verify an actual addressed request and reply.',
  } };
}

const reportPath = (root, slug) => join(root, '.tendriller', 'agent', 'conversation', slug + '.json');

export async function readConversationReport(root, slug, { declared = null, pageId } = {}) {
  const policy = await pageConversationPolicy(root, slug);
  let snapshot;
  if (safeSlug.test(slug ?? '')) {
    try {
      const file = reportPath(root, slug);
      const info = await lstat(file);
      if (info.isFile() && info.size <= 4096) snapshot = JSON.parse(await readFile(file, 'utf8'));
    } catch { /* Missing or malformed local proof is never a live receiver. */ }
  }
  if (pageId && snapshot?.pageId !== pageId) snapshot = null;
  return assessConversationDelivery({ declared: declared ?? snapshot?.declared ?? null, policy, observedAt: snapshot?.observedAt });
}

export async function recordConversationReport(root, slug, state) {
  if (!safeSlug.test(slug ?? '')) return;
  const file = reportPath(root, slug), tmp = file + '.' + randomUUID() + '.tmp';
  await mkdir(join(root, '.tendriller', 'agent', 'conversation'), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }).catch(() => {}); }
}

export function monitorConversationDelivery(session, { root, pageId, slug, declared, signal, report }) {
  if (declared !== true) return;
  let previous, last = null, lastWrite = 0, writer = Promise.resolve();
  const publish = live => {
    const now = Date.now();
    if (signal.aborted || (live === last && now - lastWrite < 10_000)) return;
    last = live; lastWrite = now;
    const observedAt = live ? now : null;
    writer = writer.then(async () => {
      if (signal.aborted) return;
      await recordConversationReport(root, slug, { pageId, declared, observedAt }).catch(() => {});
      const assessed = assessConversationDelivery({ declared, policy: await pageConversationPolicy(root, slug), observedAt });
      if (assessed.conversationWake !== previous) {
        previous = assessed.conversationWake;
        report({ conversationDelivery: assessed });
      }
    }).catch(() => {});
  };
  publish(false);
  void import('@tendriller/kit/helpers/agent-requests').then(({ watchAgentsPresence }) => {
    if (signal.aborted || !session.signals) return;
    // The local workspace key may be used by multiple live host consumers.
    // A peer or an arbitrary enrolled browser is not proof of our receiver.
    watchAgentsPresence(session, { signal, onChange(live) {
      publish(live?.[session.identity?.publicKey]?.chatReceiverActive === true);
    } });
  }).catch(() => {});
}
