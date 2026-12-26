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

/** How an agent's harness hears messages. */
export type Route = keyof typeof recipes;

export interface ConversationPolicy {
  route: Route | null;
  passive: boolean;
  onDemand: boolean;
  invalid?: boolean;
}

export interface ConversationReport {
  conversationWake: 'opted-out' | 'not-applicable' | 'check-unavailable' | 'listener-observed' | 'on-demand' | 'unknown' | 'not-established';
  route: Route | null;
  observedAt?: number;
  note?: string;
  finding?: { code: string; severity: 'error'; message: string; nextAction: string };
}

export interface DeclaredDefinition {
  commands?: unknown;
  queries?: unknown;
}

export interface LivenessRecord {
  pageId?: string;
  declared?: unknown;
  observedAt?: number | null;
  checkFailure?: string;
}

export interface MonitoredSession {
  presence?: { available?: boolean };
  identity?: { publicKey?: string };
}

export type WatchPresence = (
  session: MonitoredSession,
  options: { signal: AbortSignal; onChange: (live: Record<string, { chatReceiverActive?: boolean }>) => void },
) => { done?: unknown };

const isCheckFailure = (code: string | undefined): code is keyof typeof checkFailures =>
  typeof code === 'string' && Object.hasOwn(checkFailures, code);
const known = (route: unknown): route is Route =>
  typeof route === 'string' && Object.hasOwn(recipes, route);
const names = (values: unknown): unknown[] =>
  Array.isArray(values)
    ? values.map(item => (typeof item === 'string' ? item : (item as { name?: unknown } | null | undefined)?.name))
    : Object.keys(values ?? {});

export function declaresConversation(definition: DeclaredDefinition | null | undefined): boolean | null {
  if (!definition || (!definition.commands && !definition.queries)) return null;
  return names(definition.commands).includes('agentMessage') || names(definition.queries).includes('agentFeed');
}

function parsePolicyValue(value: unknown, hint: Route | null): ConversationPolicy {
  if (value === 'passive') return { route: null, passive: true, onDemand: false };
  if (value === 'on-demand') return { route: hint, passive: false, onDemand: true };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    const { mode, route } = value as { mode?: unknown; route?: unknown };
    if (mode === 'passive' && keys.length === 1) return { route: null, passive: true, onDemand: false };
    if (mode === 'on-demand' && (keys.length === 1 || (keys.length === 2 && known(route)))) {
      return { route: known(route) ? route : hint, passive: false, onDemand: true };
    }
    if (mode === 'listen' && known(route) && keys.length === 2) return { route, passive: false, onDemand: false };
  }
  return { route: hint, passive: false, onDemand: false, invalid: true };
}

export async function pageConversationPolicy(
  root: string,
  slug: string | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<ConversationPolicy> {
  const hint = known(env.TENDRILLER_CONVERSATION_HARNESS) ? env.TENDRILLER_CONVERSATION_HARNESS : null;
  if (!slug || !safeSlug.test(slug)) return { route: hint, passive: false, onDemand: false };
  const pageDir = join(root, 'pages', slug);
  try {
    const file = join(pageDir, 'conversation-delivery.json');
    const info = await lstat(file);
    if (!info.isFile() || info.size > 4096) return { route: hint, passive: false, onDemand: false, invalid: true };
    return parsePolicyValue(JSON.parse(await readFile(file, 'utf8')), hint);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { route: hint, passive: false, onDemand: false, invalid: true };
  }
  // Declarative fallback in pages/<slug>/tendril.json ("conversationDelivery": "passive" | "on-demand" | {...})
  try {
    const manifest = join(pageDir, 'tendril.json');
    const info = await lstat(manifest);
    if (info.isFile() && info.size <= 64 * 1024) {
      const value = JSON.parse(await readFile(manifest, 'utf8')) as { conversationDelivery?: unknown } | null;
      if (value?.conversationDelivery !== undefined) return parsePolicyValue(value.conversationDelivery, hint);
    }
  } catch { /* ignore unreadable or absent tendril.json */ }
  // Project Command Center instances (`project-hub`) are intentionally on-demand multi-session hubs.
  try {
    const instance = join(pageDir, 'instance.json');
    const info = await lstat(instance);
    if (info.isFile() && info.size <= 64 * 1024) {
      const value = JSON.parse(await readFile(instance, 'utf8')) as { template?: unknown } | null;
      if (value?.template === 'project-hub') return { route: hint, passive: false, onDemand: true };
    }
  } catch { /* ignore absent instance.json */ }
  return { route: hint, passive: false, onDemand: false };
}

/** Configuration or a connected peer is not evidence that a worker takes messages. */
export function assessConversationDelivery({
  declared,
  policy = {},
  observedAt = null,
  checkFailure,
  now = Date.now(),
}: {
  declared?: boolean | null;
  policy?: Partial<ConversationPolicy>;
  observedAt?: number | null;
  checkFailure?: string;
  now?: number;
}): ConversationReport {
  const route = known(policy.route) ? policy.route : null;
  if (policy.passive === true) return { conversationWake: 'opted-out', route: null };
  if (declared === false) return { conversationWake: 'not-applicable', route: null };
  if (isCheckFailure(checkFailure)) {
    return {
      conversationWake: 'check-unavailable',
      route,
      finding: {
        code: 'CONVERSATION_RECEIVER_CHECK_UNAVAILABLE',
        severity: 'error',
        message: 'The receiver check could not run. Receiver availability is unknown.',
        nextAction: checkFailures[checkFailure],
      },
    };
  }
  if (typeof observedAt === 'number' && Number.isSafeInteger(observedAt) && observedAt <= now && now - observedAt < maxAgeMs) {
    return {
      conversationWake: 'listener-observed',
      route,
      observedAt,
      note: 'An authenticated listener is live. This does not prove a future idle wake or reply.',
    };
  }
  if (policy.onDemand === true && !policy.invalid) {
    return {
      conversationWake: 'on-demand',
      route,
      note: 'On-demand hub: addressed messages reach agents when a session attaches (for example tendril hub join + wait).',
    };
  }
  if (declared !== true && !route && !policy.invalid) return { conversationWake: 'unknown', route: null };
  return {
    conversationWake: 'not-established',
    route,
    finding: {
      code: 'CONVERSATION_RECEIVER_UNCONFIRMED',
      severity: 'error',
      message: 'No conversation receiver is confirmed. Owner chat can be stored without anyone answering.',
      nextAction: policy.invalid
        ? 'Fix pages/<slug>/conversation-delivery.json or tendril.json conversationDelivery: use {"mode":"passive"}, {"mode":"on-demand"}, or {"mode":"listen","route":"<harness>"}.'
        : (route ? recipes[route] : undefined) ?? 'Identify your harness using docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup, attach its receiver, and verify an actual addressed request and reply.',
    },
  };
}

const reportPath = (root: string, slug: string) => join(root, '.tendriller', 'agent', 'conversation', slug + '.json');
const declarationPath = (root: string, slug: string) => join(root, '.tendriller', 'agent', 'conversation', slug + '.declaration.json');

async function smallRecord(file: string, maxBytes = 4096): Promise<unknown> {
  try {
    const info = await lstat(file);
    if (info.isFile() && info.size <= maxBytes) return JSON.parse(await readFile(file, 'utf8'));
  } catch { /* Missing or malformed local state is never a live receiver. */ }
  return null;
}

/** The local preparation record contains the checked schema without evaluating user source. */
export async function readPreparedConversationDeclaration(
  pagesDir: string | undefined,
  page: { id?: string; initialized?: boolean } | null | undefined,
): Promise<boolean | null> {
  if (!pagesDir || page?.initialized !== true || !page.id || !safePageId.test(page.id)) return null;
  const prepared = (await smallRecord(join(pagesDir, page.id, 'host-configuration.json'), 300 * 1024)) as { tools?: DeclaredDefinition } | null;
  return declaresConversation(prepared?.tools);
}

export async function readConversationReport(
  root: string,
  slug: string,
  { declared = null, preparedDeclaration = null, pageId }: { declared?: boolean | null; preparedDeclaration?: boolean | null; pageId?: string } = {},
): Promise<ConversationReport> {
  const valid = safeSlug.test(slug ?? '');
  const [policy, snapshot, declaration] = (await Promise.all([
    pageConversationPolicy(root, slug),
    valid && pageId ? smallRecord(reportPath(root, slug)) : null,
    valid && pageId ? smallRecord(declarationPath(root, slug)) : null,
  ])) as [ConversationPolicy, LivenessRecord | null, LivenessRecord | null];
  const matching = snapshot?.pageId === pageId ? snapshot : null;
  const retained = declaration?.pageId === pageId && typeof declaration?.declared === 'boolean' ? declaration.declared : null;
  return assessConversationDelivery({
    declared: declared ?? retained ?? preparedDeclaration,
    policy,
    observedAt: matching?.observedAt,
    checkFailure: matching?.checkFailure,
  });
}

async function replaceReport(root: string, file: string, state: unknown): Promise<void> {
  const tmp = file + '.' + randomUUID() + '.tmp';
  await mkdir(join(root, '.tendriller', 'agent', 'conversation'), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export async function recordConversationDeclaration(
  root: string,
  slug: string,
  { pageId, declared }: { pageId?: string; declared?: boolean | null },
): Promise<void> {
  if (!safeSlug.test(slug ?? '') || !pageId || typeof declared !== 'boolean') return;
  await replaceReport(root, declarationPath(root, slug), { pageId, declared });
}

/** Only the agent monitor writes liveness; CLI publication writes declaration instead. */
export async function recordConversationReport(
  root: string,
  slug: string,
  { pageId, observedAt, checkFailure }: { pageId?: string; observedAt?: number | null; checkFailure?: string },
): Promise<void> {
  if (!safeSlug.test(slug ?? '') || !pageId) return;
  await replaceReport(root, reportPath(root, slug), { pageId, observedAt, checkFailure });
}

const loadWorkspacePresence = async (root: string): Promise<{ watchAgentsPresence?: WatchPresence }> => {
  const { importSharedKitModule } = await import('./template-registry.ts');
  return importSharedKitModule(root, 'helpers/agent-requests.mjs') as Promise<{ watchAgentsPresence?: WatchPresence }>;
};

export interface MonitorConversationOptions {
  root: string;
  pageId: string;
  slug: string;
  declared: boolean | null;
  signal: AbortSignal;
  report: (event: { conversationDelivery: ConversationReport }) => void;
  loadPresence?: (root: string) => Promise<{ watchAgentsPresence?: WatchPresence }>;
  keepaliveMs?: number;
}

export function monitorConversationDelivery(
  session: MonitoredSession,
  {
    root,
    pageId,
    slug,
    declared,
    signal,
    report,
    loadPresence = loadWorkspacePresence,
    keepaliveMs = 15_000,
  }: MonitorConversationOptions,
): Promise<void> {
  if (typeof declared !== 'boolean' || signal.aborted) return Promise.resolve();
  let writer = recordConversationDeclaration(root, slug, { pageId, declared }).catch(() => {});
  if (!declared) return writer;
  let previous: string | undefined;
  let last: string | boolean | undefined;
  let lastWrite = 0;
  let checkEnded = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  const stopKeepalive = () => { if (keepalive) { clearInterval(keepalive); keepalive = null; } };
  signal.addEventListener('abort', stopKeepalive, { once: true });
  const publish = (live: boolean, checkFailure?: string, force = false) => {
    const now = Date.now();
    const key = checkFailure ?? live;
    if (signal.aborted || (!force && key === last && now - lastWrite < 10_000)) return;
    last = key;
    lastWrite = now;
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
    let watchAgentsPresence: WatchPresence | undefined;
    try {
      ({ watchAgentsPresence } = await loadPresence(root));
      if (typeof watchAgentsPresence !== 'function') throw Error('PRESENCE_MODULE_INVALID');
    } catch { publish(false, 'presence-module'); return writer; }
    if (signal.aborted) return;
    try {
      const watcher = watchAgentsPresence(session, {
        signal,
        onChange(live) {
          if (checkEnded) return;
          // This device's own workers, from its own presence: a peer or an arbitrary enrolled
          // browser is not proof of our receiver.
          const id = session.identity as { id?: string; principalId?: string; publicKey?: string } | undefined;
          const selfId = id?.principalId ?? id?.id ?? null;
          const selfPk = id?.publicKey ?? '';
          const active = (selfId ? live?.[selfId]?.chatReceiverActive === true : false)
            || (selfPk ? live?.[selfPk]?.chatReceiverActive === true : false);
          publish(active);
        },
      });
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
