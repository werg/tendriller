import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const maxAgeMs = 35_000;
const safeSlug = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const safePageId = /^[a-z2-7]{12}$/u;
const checkFailures = Object.freeze({
  'presence-module': 'The receiver check could not load its presence helper. Install the matching @tendriller/kit in this workspace (or use the standalone Tendril binary) and restart the agent.',
  'presence-unavailable': 'This agent session has no page presence, so it cannot see its own receivers announce themselves. Open the page as a page log session and restart the agent.',
  'subscription-ended': 'The authenticated receiver signal stream ended. Inspect the agent session and restart it before claiming receiver readiness.',
});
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

function parsePolicyValue(value, hint) {
  if (value === 'passive') return { route: null, passive: true, onDemand: false };
  if (value === 'on-demand') return { route: hint, passive: false, onDemand: true };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (value.mode === 'passive' && keys.length === 1) return { route: null, passive: true, onDemand: false };
    if (value.mode === 'on-demand' && (keys.length === 1 || (keys.length === 2 && known(value.route)))) {
      return { route: known(value.route) ? value.route : hint, passive: false, onDemand: true };
    }
    if (value.mode === 'listen' && known(value.route) && keys.length === 2) return { route: value.route, passive: false, onDemand: false };
  }
  return { route: hint, passive: false, onDemand: false, invalid: true };
}

export async function pageConversationPolicy(root, slug, env = process.env) {
  const hint = known(env.TENDRILLER_CONVERSATION_HARNESS) ? env.TENDRILLER_CONVERSATION_HARNESS : null;
  if (!safeSlug.test(slug ?? '')) return { route: hint, passive: false, onDemand: false };
  const pageDir = join(root, 'pages', slug);
  try {
    const file = join(pageDir, 'conversation-delivery.json');
    const info = await lstat(file);
    if (!info.isFile() || info.size > 4096) return { route: hint, passive: false, onDemand: false, invalid: true };
    return parsePolicyValue(JSON.parse(await readFile(file, 'utf8')), hint);
  } catch (error) {
    if (error.code !== 'ENOENT') return { route: hint, passive: false, onDemand: false, invalid: true };
  }
  // Declarative fallback in pages/<slug>/tendril.json ("conversationDelivery": "passive" | "on-demand" | {...})
  try {
    const manifest = join(pageDir, 'tendril.json');
    const info = await lstat(manifest);
    if (info.isFile() && info.size <= 64 * 1024) {
      const value = JSON.parse(await readFile(manifest, 'utf8'));
      if (value?.conversationDelivery !== undefined) return parsePolicyValue(value.conversationDelivery, hint);
    }
  } catch { /* ignore unreadable or absent tendril.json */ }
  // Project Command Center instances (`project-hub`) are intentionally on-demand multi-session hubs.
  try {
    const instance = join(pageDir, 'instance.json');
    const info = await lstat(instance);
    if (info.isFile() && info.size <= 64 * 1024) {
      const value = JSON.parse(await readFile(instance, 'utf8'));
      if (value?.template === 'project-hub') return { route: hint, passive: false, onDemand: true };
    }
  } catch { /* ignore absent instance.json */ }
  return { route: hint, passive: false, onDemand: false };
}

/**
 * Configuration or a connected peer is not evidence that a worker takes messages.
 * @param {{ declared?: any, policy?: Record<string, any>, observedAt?: any, checkFailure?: any, now?: any }} options
 */
export function assessConversationDelivery({ declared, policy = {}, observedAt = null, checkFailure, now = Date.now() }) {
  const route = known(policy.route) ? policy.route : null;
  if (policy.passive === true) return { conversationWake: 'opted-out', route: null };
  if (declared === false) return { conversationWake: 'not-applicable', route: null };
  if (typeof checkFailure === 'string' && Object.hasOwn(checkFailures, checkFailure)) return { conversationWake: 'check-unavailable', route, finding: {
    code: 'CONVERSATION_RECEIVER_CHECK_UNAVAILABLE', severity: 'error',
    message: 'The receiver check could not run. Receiver availability is unknown.',
    nextAction: checkFailures[checkFailure],
  } };
  if (Number.isSafeInteger(observedAt) && observedAt <= now && now - observedAt < maxAgeMs) {
    return { conversationWake: 'listener-observed', route, observedAt,
      note: 'An authenticated listener is live. This does not prove a future idle wake or reply.' };
  }
  if (policy.onDemand === true && !policy.invalid) {
    return { conversationWake: 'on-demand', route,
      note: 'On-demand hub: addressed messages reach agents when a session attaches (for example tendril hub join + wait).' };
  }
  if (declared !== true && !route && !policy.invalid) return { conversationWake: 'unknown', route: null };
  return { conversationWake: 'not-established', route, finding: {
    code: 'CONVERSATION_RECEIVER_UNCONFIRMED', severity: 'error',
    message: 'No conversation receiver is confirmed. Owner chat can be stored without anyone answering.',
    nextAction: policy.invalid ? 'Fix pages/<slug>/conversation-delivery.json or tendril.json conversationDelivery: use {"mode":"passive"}, {"mode":"on-demand"}, or {"mode":"listen","route":"<harness>"}.'
      : recipes[route] ?? 'Identify your harness using docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup, attach its receiver, and verify an actual addressed request and reply.',
  } };
}

const reportPath = (root, slug) => join(root, '.tendriller', 'agent', 'conversation', slug + '.json');
const declarationPath = (root, slug) => join(root, '.tendriller', 'agent', 'conversation', slug + '.declaration.json');

async function smallRecord(file, maxBytes = 4096) {
  try {
    const info = await lstat(file);
    if (info.isFile() && info.size <= maxBytes) return JSON.parse(await readFile(file, 'utf8'));
  } catch { /* Missing or malformed local state is never a live receiver. */ }
  return null;
}

/** The local preparation record contains the checked schema without evaluating user source. */
export async function readPreparedConversationDeclaration(pagesDir, page) {
  if (!pagesDir || page?.initialized !== true || !safePageId.test(page.id ?? '')) return null;
  const prepared = await smallRecord(join(pagesDir, page.id, 'host-configuration.json'), 300 * 1024);
  return declaresConversation(prepared?.tools);
}

/**
 * @param {any} root
 * @param {any} slug
 * @param {{ declared?: any, preparedDeclaration?: any, pageId?: any }} [options]
 */
export async function readConversationReport(root, slug, { declared = null, preparedDeclaration = null, pageId } = {}) {
  const valid = safeSlug.test(slug ?? '');
  const [policy, snapshot, declaration] = await Promise.all([
    pageConversationPolicy(root, slug),
    valid && pageId ? smallRecord(reportPath(root, slug)) : null,
    valid && pageId ? smallRecord(declarationPath(root, slug)) : null,
  ]);
  const matching = snapshot?.pageId === pageId ? snapshot : null;
  const retained = declaration?.pageId === pageId && typeof declaration?.declared === 'boolean' ? declaration.declared : null;
  return assessConversationDelivery({ declared: declared ?? retained ?? preparedDeclaration, policy,
    observedAt: matching?.observedAt, checkFailure: matching?.checkFailure });
}

async function replaceReport(root, file, state) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  await mkdir(join(root, '.tendriller', 'agent', 'conversation'), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }).catch(() => {}); }
}

export async function recordConversationDeclaration(root, slug, { pageId, declared }) {
  if (!safeSlug.test(slug ?? '') || !pageId || typeof declared !== 'boolean') return;
  await replaceReport(root, declarationPath(root, slug), { pageId, declared });
}

/** Only the agent monitor writes liveness; CLI publication writes declaration instead. */
export async function recordConversationReport(root, slug, { pageId, observedAt, checkFailure }) {
  if (!safeSlug.test(slug ?? '') || !pageId) return;
  await replaceReport(root, reportPath(root, slug), { pageId, observedAt, checkFailure });
}

const loadWorkspacePresence = async root => {
  const { importSharedKitModule } = await import('./template-registry.mjs');
  return importSharedKitModule(root, 'helpers/agent-requests.mjs');
};

export function monitorConversationDelivery(session, { root, pageId, slug, declared, signal, report,
  loadPresence = loadWorkspacePresence, keepaliveMs = 15_000 }) {
  if (typeof declared !== 'boolean' || signal.aborted) return Promise.resolve();
  let writer = recordConversationDeclaration(root, slug, { pageId, declared }).catch(() => {});
  if (!declared) return writer;
  let previous, last, lastWrite = 0;
  let checkEnded = false;
  let keepalive = null;
  const stopKeepalive = () => { if (keepalive) { clearInterval(keepalive); keepalive = null; } };
  signal.addEventListener('abort', stopKeepalive, { once: true });
  const publish = (live, checkFailure, force = false) => {
    const now = Date.now(), key = checkFailure ?? live;
    if (signal.aborted || (!force && key === last && now - lastWrite < 10_000)) return;
    last = key; lastWrite = now;
    if (live === true && !checkFailure && !checkEnded) {
      if (!keepalive && Number.isSafeInteger(keepaliveMs) && keepaliveMs > 0) {
        keepalive = setInterval(() => {
          if (signal.aborted || checkEnded || last !== true) { stopKeepalive(); return; }
          publish(true, undefined, true);
        }, keepaliveMs);
        keepalive.unref?.();
      }
    } else {
      stopKeepalive();
    }
    const observedAt = live ? now : null;
    writer = writer.then(async () => {
      if (signal.aborted) return;
      await recordConversationReport(root, slug, { pageId, observedAt, checkFailure }).catch(() => {});
      const assessed = assessConversationDelivery({ declared, policy: await pageConversationPolicy(root, slug), observedAt, checkFailure });
      const outcome = assessed.finding?.code ?? assessed.conversationWake;
      if (outcome !== previous) {
        previous = outcome;
        report({ conversationDelivery: assessed });
      }
    }).catch(() => {});
  };
  return (async () => {
    if (session.presence?.available !== true) { publish(false, 'presence-unavailable'); return writer; }
    let watchAgentsPresence;
    try {
      ({ watchAgentsPresence } = await loadPresence(root));
      if (typeof watchAgentsPresence !== 'function') throw Error('PRESENCE_MODULE_INVALID');
    } catch { publish(false, 'presence-module'); return writer; }
    if (signal.aborted) return;
    try {
      const watcher = watchAgentsPresence(session, { signal, onChange(live) {
        if (checkEnded) return;
        // This device's own workers, from its own presence: a peer or an arbitrary enrolled
        // browser is not proof of our receiver.
        const active = live?.[session.identity?.publicKey]?.chatReceiverActive === true;
        publish(active);
      } });
      // The helper emits an empty final snapshot when its stream ends. Keep the
      // unknown cause visible rather than retaining that as an absence.
      void Promise.resolve(watcher.done).catch(() => {}).then(() => {
        checkEnded = true;
        publish(false, 'subscription-ended');
      });
    } catch { publish(false, 'subscription-ended'); }
    return writer;
  })();
}
