// Explicit, supervised bridge from one already-owned page to an operator-approved HTTPS host.
import { createHash, createHmac } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { WireContracts } from '@tendriller/core/contract';
import type * as agentRequestsMod from '@tendriller/kit/helpers/agent-requests';
import type { AgentMessage, AgentPresenceSession, AgentRoster } from '@tendriller/kit/helpers/agent-requests';
import type * as agentConsumerMod from '@tendriller/kit/helpers/agent-consumer';
import type { ConsumerCheckpoint, ConsumerExtensions, ConsumerSession, RetainedEvent } from '@tendriller/kit/helpers/agent-consumer';
import { eligibleOwnerChat, digest } from './owner-chat-receipts.ts';

const fail = (code: string): Error & { code: string } => Object.assign(Error(code), { code });
const keyPattern = /^[a-f0-9]{64}$/u;

export function webhookDestination(value: unknown): string {
  let url: URL;
  try { url = new URL(value as string); } catch { throw fail('WEBHOOK_HTTPS_REQUIRED'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw fail('WEBHOOK_HTTPS_REQUIRED');
  return url.href;
}

export interface WebhookMessage {
  deliveryId: string;
  page: string;
  author: string;
  operationId: string;
  room: string;
  text: unknown;
}

export interface PostSignedWebhookOptions {
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  signal?: AbortSignal;
}

export async function postSignedWebhook(
  destination: unknown,
  secret: unknown,
  message: WebhookMessage,
  { fetch = globalThis.fetch, now = Date.now, signal }: PostSignedWebhookOptions = {},
): Promise<void> {
  const url = webhookDestination(destination);
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw fail('WEBHOOK_SECRET_REQUIRED');
  if (!keyPattern.test(message.deliveryId)) throw fail('WEBHOOK_DELIVERY_INVALID');
  const timestamp = String(Math.floor(now() / 1000));
  const body = JSON.stringify(message);
  const mac = createHmac('sha256', secret).update(timestamp + '.').update(body).digest('hex');
  let result: Response;
  try {
    result = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)].filter((value): value is AbortSignal => value !== undefined)),
      headers: {
        'Content-Type': 'application/json',
        'X-Tendriller-Timestamp': timestamp,
        'X-Tendriller-Signature': 'sha256=' + mac,
        'X-Tendriller-Delivery': message.deliveryId,
      },
    });
  } catch {
    signal?.throwIfAborted();
    throw fail('WEBHOOK_POST_FAILED');
  }
  await result.body?.cancel().catch(() => {});
  if (!result.ok) throw fail('WEBHOOK_NOT_ACCEPTED');
}

/** What the webhook worker needs of the page session. */
export type WebhookSession = ConsumerSession & AgentPresenceSession & {
  readonly applicationId: string;
  readonly identity: { readonly publicKey: string };
  extensions?: ConsumerExtensions | null;
  members(): unknown;
  command(
    name: string,
    input: unknown,
    options: { operationId: string },
  ): PromiseLike<{ materialized(options: { signal: AbortSignal }): PromiseLike<{ outcome: unknown }> }>;
};

/** The page as its host describes it. */
export type HostPage = AgentRoster & Partial<Pick<WireContracts['agentPage'], 'id' | 'owner_account_id'>>;

interface WebhookState {
  version: number;
  cursor?: string;
  done: string[];
  posted: string[];
}

/** The parts of the agent helpers the worker uses; a test passes its own. */
export type WebhookHooks =
  Pick<typeof agentRequestsMod, 'announceAgentPresence' | 'shouldAgentRespond' | 'normalizePublicKeyHex'> &
  Pick<typeof agentConsumerMod, 'consumeNativeEvents' | 'conversationTopic' | 'openConsumerCheckpoint'>;

export interface RunSignedWebhookOptions {
  destination?: unknown;
  secret?: unknown;
  page?: string;
  consumerId?: string;
  checkpoint: string;
  ownerAndRoster: (context: { signal: AbortSignal }) => unknown;
  init?: boolean;
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  hooks?: WebhookHooks;
}

/**
 * The cursor accelerates reads within one revision; the durable identity ledger
 * is the checkpoint across revisions, including ones created by our receipts.
 */
export async function runSignedWebhook(
  session: WebhookSession,
  { destination, secret, page, consumerId, checkpoint, ownerAndRoster, init = false, signal, fetch, now, hooks }: RunSignedWebhookOptions,
): Promise<void> {
  const url = webhookDestination(destination);
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw fail('WEBHOOK_SECRET_REQUIRED');
  if (typeof page !== 'string' || !page || consumerId === undefined || !/^[\w.-]{1,64}$/u.test(consumerId)) {
    throw fail('WEBHOOK_CONFIG_INVALID');
  }
  const {
    announceAgentPresence,
    shouldAgentRespond,
    normalizePublicKeyHex,
    consumeNativeEvents,
    conversationTopic,
    openConsumerCheckpoint,
  }: WebhookHooks = hooks ?? {
    ...(await import('@tendriller/kit/helpers/agent-requests')),
    ...(await import('@tendriller/kit/helpers/agent-consumer')),
  };
  const stop = new AbortController();
  const lifetime = AbortSignal.any([signal, stop.signal, session.signal].filter((value): value is AbortSignal => value !== undefined));
  const store: ConsumerCheckpoint<WebhookState> = await openConsumerCheckpoint(checkpoint, {
    scope: {
      protocol: 'signed-webhook-v1',
      page,
      applicationId: session.applicationId,
      peer: session.identity.publicKey,
      consumerId,
      destination: createHash('sha256').update(url).digest('hex'),
    },
  });
  let presence: ReturnType<WebhookHooks['announceAgentPresence']> | undefined;
  let initialized = false;
  try {
    let state = store.read();
    if (init ? state !== null : !state) throw fail(init ? 'WEBHOOK_ALREADY_INITIALIZED' : 'WEBHOOK_INIT_REQUIRED');
    // A pre-release cursor-only checkpoint cannot tell baseline history from
    // undelivered chat. Refuse it instead of upgrading in a way that leaks history.
    if (state && state.version !== 2) throw fail('WEBHOOK_CHECKPOINT_REINITIALIZATION_REQUIRED');
    state ??= { version: 2, done: [], posted: [] };
    const validIds = (ids: unknown): ids is string[] =>
      Array.isArray(ids) && ids.every(id => typeof id === 'string' && keyPattern.test(id));
    if (!validIds(state.done) || !validIds(state.posted)) throw fail('WEBHOOK_CHECKPOINT_INVALID');
    const done = new Set(state.done);
    const posted = new Set(state.posted);
    if ([...posted].some(id => done.has(id))) throw fail('WEBHOOK_CHECKPOINT_INVALID');
    const eventDeliveryId = (event: RetainedEvent): string => digest([
      session.applicationId,
      session.identity.publicKey,
      consumerId,
      event.author,
      event.operationId,
    ]);
    let cursor = state.cursor;
    let savedDone = done.size;
    let savedPosted = posted.size;
    const MAX_DONE_IDS = 10_000;
    const recordDone = (id: string): void => {
      done.add(id);
      if (done.size > MAX_DONE_IDS) {
        for (const oldest of done) {
          done.delete(oldest);
          if (done.size <= MAX_DONE_IDS) break;
        }
      }
    };
    const save = async (next: string | undefined): Promise<void> => {
      await store.save({ version: 2, cursor: next, done: [...done], posted: [...posted] });
      cursor = next;
      savedDone = done.size;
      savedPosted = posted.size;
    };
    const self = normalizePublicKeyHex(session.identity.publicKey);
    await consumeNativeEvents(session, {
      topics: [await conversationTopic(session)],
      signal: lifetime,
      loadCursor: () => cursor,
      // Let the shared consumer rescan on EVENT_CURSOR_STALE. Preserve skipped
      // baseline, settled and accepted-but-not-receipted IDs across every scan.
      onReady({ signal: connection }) {
        if (!init) {
          presence = announceAgentPresence(session, {
            consumerId,
            role: 'conversation',
            topics: ['chat'],
            route: 'signed-webhook',
            signal: connection,
          });
        }
      },
      async commitBatch(batch, { signal: batchSignal }) {
        if (init) {
          for (const event of batch.events) done.add(eventDeliveryId(event));
          if (!batch.hasMore) {
            await save(batch.cursor);
            initialized = true;
            stop.abort(fail('WEBHOOK_INITIALIZED'));
          }
          return; // Do not forward the chat observed while taking the baseline.
        }
        // Payloads are whatever their authors wrote; each field used is checked.
        const entries = batch.events.map(event => ({
          event,
          id: eventDeliveryId(event),
          payload: event.payload as Partial<Record<'channel' | 'expectReply' | 'inReplyTo' | 'text' | 'room', unknown>> | null | undefined,
        }));
        const items = entries.filter(({ event, id, payload }) => !done.has(id) && !posted.has(id)
          && event.topic === 'agent/message' && payload?.channel === 'chat'
          && payload.expectReply !== false && !payload.inReplyTo && typeof payload.text === 'string');
        let info: HostPage | undefined;
        let selfHandle: string | undefined;
        let ownerEvents: Set<string> | undefined;
        if (items.length) {
          info = await ownerAndRoster({ signal: batchSignal }) as HostPage;
          if (info.id !== page) throw fail('WEBHOOK_PAGE_MISMATCH');
          selfHandle = info.agents?.find(agent => self && normalizePublicKeyHex(agent.public_key ?? agent.publicKey) === self)?.handle;
          const members = await session.members();
          ownerEvents = eligibleOwnerChat(
            info,
            {
              applicationId: session.applicationId,
              value: { messages: items.map(({ event }) => ({ author: event.author, operationId: event.operationId, channel: 'chat' })) },
            },
            members,
          ).receipts;
        }
        const candidates = new Set(items.map(({ id }) => id));
        for (const { event, id: deliveryId, payload } of entries) {
          batchSignal.throwIfAborted();
          if (done.has(deliveryId)) continue;
          if (!posted.has(deliveryId)) {
            const input = { ...(payload as Partial<AgentMessage>), author: event.author };
            // A candidate means `items` was not empty, so the owner's receipts were read.
            if (!candidates.has(deliveryId)
              || !ownerEvents!.has(digest([session.applicationId, event.author, event.operationId]))
              || !shouldAgentRespond(input, { selfPublicKey: session.identity.publicKey, selfHandle, roster: info as AgentRoster })) {
              recordDone(deliveryId);
              continue;
            }
            presence?.setState('busy');
            await postSignedWebhook(
              url,
              secret,
              {
                deliveryId,
                page,
                author: event.author,
                operationId: event.operationId,
                room: typeof input.room === 'string' ? input.room : 'main',
                text: input.text,
              },
              { signal: batchSignal, fetch, now },
            );
            // Endpoint acceptance just before a crash is ambiguous. Retrying
            // that POST uses the same ID; after this save only the receipt retries.
            posted.add(deliveryId);
            await save(cursor);
          }
          batchSignal.throwIfAborted();
          const operation = await session.command(
            'agentReceipt',
            { messageAuthor: event.author, messageOperationId: event.operationId, runId: deliveryId, state: 'seen' },
            { operationId: 'webhook-receipt:' + deliveryId },
          );
          const settled = await operation.materialized({ signal: AbortSignal.any([batchSignal, AbortSignal.timeout(30_000)]) });
          if (settled.outcome !== 'accepted') throw fail('WEBHOOK_RECEIPT_REJECTED');
          posted.delete(deliveryId);
          done.add(deliveryId);
        }
        batchSignal.throwIfAborted();
        if (savedDone !== done.size || savedPosted !== posted.size || cursor !== batch.cursor) await save(batch.cursor);
        presence?.setState('listening');
      },
    });
  } catch (error: unknown) {
    if (!initialized || (error as { code?: unknown } | null | undefined)?.code !== 'WEBHOOK_INITIALIZED') throw error;
  } finally {
    try { await presence?.close(); } finally { stop.abort(); await store.close(); }
  }
}

export async function main(args: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      workspace: { type: 'string' },
      page: { type: 'string' },
      consumer: { type: 'string', default: 'signed-webhook' },
      init: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('Set TENDRILLER_WEBHOOK_URL (HTTPS) and TENDRILLER_WEBHOOK_SECRET (32+ bytes) in a private environment. Run node consumers/signed-webhook.ts --workspace DIR --page SLUG [--consumer ID] --init once; remove --init to listen.');
    return;
  }
  if (!values.workspace || !values.page) throw fail('WEBHOOK_CONFIG_INVALID');
  const { openWorkspace, attachPage } = await import('@tendriller/tools/workspace');
  const { createCliLifetime } = await import('@tendriller/kit/cli-lifetime');
  const lifetime = createCliLifetime();
  let attached: Awaited<ReturnType<typeof attachPage>> | undefined;
  try {
    const destination = webhookDestination(env.TENDRILLER_WEBHOOK_URL);
    const secret = env.TENDRILLER_WEBHOOK_SECRET;
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw fail('WEBHOOK_SECRET_REQUIRED');
    const workspace = await openWorkspace({ root: resolve(values.workspace) });
    const page = await workspace.page(values.page);
    const client = await workspace.client();
    const ownerAndRoster = ({ signal }: { signal: AbortSignal }) => client.page(page.id).request('', { signal });
    attached = await attachPage(workspace, page.id, { signal: lifetime.signal });
    lifetime.opened();
    // The attach types only what every grant gives; the owner's page session has the rest.
    await runSignedWebhook(attached.session as unknown as WebhookSession, {
      page: page.id,
      consumerId: values.consumer,
      checkpoint: join(workspace.root, '.tendriller', 'signed-webhook', digest([page.id, values.consumer]) + '.json'),
      destination,
      secret,
      ownerAndRoster,
      signal: lifetime.signal,
      init: values.init === true,
    });
  } catch (error: unknown) {
    lifetime.fail(error);
  } finally {
    if (attached) {
      try { await attached.detach(); lifetime.closed(); } catch (error: unknown) { lifetime.fail(error); }
    }
    process.exitCode = await lifetime.finish();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    console.error(typeof code === 'string' && /^WEBHOOK_[A-Z_]+$/u.test(code) ? code : 'WEBHOOK_FAILED');
    process.exitCode = 1;
  });
}
