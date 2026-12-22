// Explicit, supervised bridge from one already-owned page to an operator-approved HTTPS host.
import { createHash, createHmac } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { eligibleOwnerChat, digest } from './owner-chat-receipts.mjs';

const fail = code => Object.assign(Error(code), { code });
const keyPattern = /^[a-f0-9]{64}$/u;

export function webhookDestination(value) {
  let url;
  try { url = new URL(value); } catch { throw fail('WEBHOOK_HTTPS_REQUIRED'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw fail('WEBHOOK_HTTPS_REQUIRED');
  return url.href;
}

/**
 * @param {any} destination
 * @param {any} secret
 * @param {any} message
 * @param {{ fetch?: any, now?: any, signal?: AbortSignal }} [options]
 */
export async function postSignedWebhook(destination, secret, message, {
  fetch = globalThis.fetch, now = Date.now, signal,
} = {}) {
  const url = webhookDestination(destination);
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw fail('WEBHOOK_SECRET_REQUIRED');
  if (!keyPattern.test(message.deliveryId)) throw fail('WEBHOOK_DELIVERY_INVALID');
  const timestamp = String(Math.floor(now() / 1000)), body = JSON.stringify(message);
  const mac = createHmac('sha256', secret).update(timestamp + '.').update(body).digest('hex');
  let result;
  try {
    result = await fetch(url, { method: 'POST', redirect: 'error', body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)].filter(Boolean)),
      headers: { 'Content-Type': 'application/json', 'X-Tendriller-Timestamp': timestamp,
        'X-Tendriller-Signature': 'sha256=' + mac, 'X-Tendriller-Delivery': message.deliveryId } });
  } catch {
    signal?.throwIfAborted();
    throw fail('WEBHOOK_POST_FAILED');
  }
  await result.body?.cancel().catch(() => {});
  if (!result.ok) throw fail('WEBHOOK_NOT_ACCEPTED');
}

/**
 * The cursor accelerates reads within one revision; the durable identity ledger
 * is the checkpoint across revisions, including ones created by our receipts.
 * @param {any} session
 * @param {{ destination?: any, secret?: any, page?: any, consumerId?: any, checkpoint?: any, ownerAndRoster?: any, init?: boolean, signal?: AbortSignal, fetch?: any, now?: any, hooks?: any }} options
 */
export async function runSignedWebhook(session, {
  destination, secret, page, consumerId, checkpoint, ownerAndRoster, init = false, signal,
  fetch, now, hooks,
}) {
  const url = webhookDestination(destination);
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw fail('WEBHOOK_SECRET_REQUIRED');
  if (typeof page !== 'string' || !page || !/^[\w.-]{1,64}$/u.test(consumerId ?? '')) throw fail('WEBHOOK_CONFIG_INVALID');
  const { announceAgentPresence, shouldAgentRespond, normalizePublicKeyHex, consumeNativeEvents, conversationTopic, openConsumerCheckpoint } = hooks ?? {
    ...await import('@tendriller/kit/helpers/agent-requests'), ...await import('@tendriller/kit/helpers/agent-consumer'),
  };
  const stop = new AbortController(), lifetime = AbortSignal.any([signal, stop.signal, session.signal].filter(Boolean));
  const store = await openConsumerCheckpoint(checkpoint, { scope: {
    protocol: 'signed-webhook-v1', page, applicationId: session.applicationId,
    peer: session.identity.publicKey, consumerId, destination: createHash('sha256').update(url).digest('hex'),
  } });
  let presence, initialized = false;
  try {
    let state = store.read();
    if (init ? state !== null : !state) throw fail(init ? 'WEBHOOK_ALREADY_INITIALIZED' : 'WEBHOOK_INIT_REQUIRED');
    // A pre-release cursor-only checkpoint cannot tell baseline history from
    // undelivered chat. Refuse it instead of upgrading in a way that leaks history.
    if (state && state.version !== 2) throw fail('WEBHOOK_CHECKPOINT_REINITIALIZATION_REQUIRED');
    state ??= { version: 2, done: [], posted: [] };
    const validIds = ids => Array.isArray(ids) && ids.every(id => typeof id === 'string' && keyPattern.test(id));
    if (!validIds(state.done) || !validIds(state.posted)) throw fail('WEBHOOK_CHECKPOINT_INVALID');
    const done = new Set(state.done), posted = new Set(state.posted);
    if ([...posted].some(id => done.has(id))) throw fail('WEBHOOK_CHECKPOINT_INVALID');
    const eventDeliveryId = event => digest([session.applicationId, session.identity.publicKey,
      consumerId, event.author, event.operationId]);
    let cursor = state.cursor, savedDone = done.size, savedPosted = posted.size;
    const MAX_DONE_IDS = 10_000;
    const recordDone = id => {
      done.add(id);
      if (done.size > MAX_DONE_IDS) {
        for (const oldest of done) {
          done.delete(oldest);
          if (done.size <= MAX_DONE_IDS) break;
        }
      }
    };
    const save = async next => {
      await store.save({ version: 2, cursor: next, done: [...done], posted: [...posted] });
      cursor = next; savedDone = done.size; savedPosted = posted.size;
    };
    const self = normalizePublicKeyHex(session.identity.publicKey);
    await consumeNativeEvents(session, {
      topics: [await conversationTopic(session)], signal: lifetime, loadCursor: () => cursor,
      // Let the shared consumer rescan on EVENT_CURSOR_STALE. Preserve skipped
      // baseline, settled and accepted-but-not-receipted IDs across every scan.
      onReady({ signal: connection }) {
        if (!init) presence = announceAgentPresence(session, { consumerId, role: 'conversation',
          topics: ['chat'], route: 'signed-webhook', signal: connection });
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
        const entries = batch.events.map(event => ({ event, id: eventDeliveryId(event) }));
        const items = entries.filter(({ event, id }) => !done.has(id) && !posted.has(id)
          && event.topic === 'agent/message' && event.payload?.channel === 'chat'
          && event.payload.expectReply !== false && !event.payload.inReplyTo && typeof event.payload.text === 'string');
        let info, selfHandle, ownerEvents;
        if (items.length) {
          info = await ownerAndRoster({ signal: batchSignal });
          if (info.id !== page) throw fail('WEBHOOK_PAGE_MISMATCH');
          selfHandle = info.agents?.find(agent => self && normalizePublicKeyHex(agent.public_key ?? agent.publicKey) === self)?.handle;
          const members = await session.members();
          ownerEvents = eligibleOwnerChat(info, { applicationId: session.applicationId,
            value: { messages: items.map(({ event }) => ({ author: event.author, operationId: event.operationId, channel: 'chat' })) } }, members).receipts;
        }
        const candidates = new Set(items.map(({ id }) => id));
        for (const { event, id: deliveryId } of entries) {
          batchSignal.throwIfAborted();
          if (done.has(deliveryId)) continue;
          if (!posted.has(deliveryId)) {
            const input = { ...event.payload, author: event.author };
            if (!candidates.has(deliveryId) || !ownerEvents.has(digest([session.applicationId, event.author, event.operationId]))
              || !shouldAgentRespond(input, { selfPublicKey: session.identity.publicKey, selfHandle, roster: info })) {
              recordDone(deliveryId);
              continue;
            }
            presence?.setState('busy');
            await postSignedWebhook(url, secret, { deliveryId, page, author: event.author, operationId: event.operationId,
              room: typeof input.room === 'string' ? input.room : 'main', text: input.text }, { signal: batchSignal, fetch, now });
            // Endpoint acceptance just before a crash is ambiguous. Retrying
            // that POST uses the same ID; after this save only the receipt retries.
            posted.add(deliveryId);
            await save(cursor);
          }
          batchSignal.throwIfAborted();
          const operation = await session.command('agentReceipt', { messageAuthor: event.author,
            messageOperationId: event.operationId, runId: deliveryId, state: 'seen' },
          { operationId: 'webhook-receipt:' + deliveryId });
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
  } catch (error) {
    if (!initialized || error?.code !== 'WEBHOOK_INITIALIZED') throw error;
  } finally {
    try { await presence?.close(); } finally { stop.abort(); await store.close(); }
  }
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const { values } = parseArgs({ args, options: { workspace: { type: 'string' }, page: { type: 'string' },
    consumer: { type: 'string', default: 'signed-webhook' }, init: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Set TENDRILLER_WEBHOOK_URL (HTTPS) and TENDRILLER_WEBHOOK_SECRET (32+ bytes) in a private environment. Run node consumers/signed-webhook.mjs --workspace DIR --page SLUG [--consumer ID] --init once; remove --init to listen.');
    return;
  }
  if (!values.workspace || !values.page) throw fail('WEBHOOK_CONFIG_INVALID');
  const { openWorkspace, attachPage } = await import('@tendriller/tools/workspace');
  const { createCliLifetime } = await import('@tendriller/kit/cli-lifetime');
  const lifetime = createCliLifetime();
  let attached;
  try {
    const destination = webhookDestination(env.TENDRILLER_WEBHOOK_URL), secret = env.TENDRILLER_WEBHOOK_SECRET;
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw fail('WEBHOOK_SECRET_REQUIRED');
    const workspace = await openWorkspace({ root: resolve(values.workspace) });
    const page = await workspace.page(values.page), client = await workspace.client();
    const ownerAndRoster = ({ signal }) => client.page(page.id).request('', { signal });
    attached = await attachPage(workspace, page.id, { signal: lifetime.signal });
    lifetime.opened();
    await runSignedWebhook(attached.session, { page: page.id, consumerId: values.consumer,
      checkpoint: join(workspace.root, '.tendriller', 'signed-webhook', digest([page.id, values.consumer]) + '.json'),
      destination, secret, ownerAndRoster, signal: lifetime.signal, init: values.init === true });
  } catch (error) { lifetime.fail(error); }
  finally {
    if (attached) {
      try { await attached.detach(); lifetime.closed(); } catch (error) { lifetime.fail(error); }
    }
    process.exitCode = await lifetime.finish();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(/^WEBHOOK_[A-Z_]+$/u.test(error?.code ?? '') ? error.code : 'WEBHOOK_FAILED'); process.exitCode = 1; });
}
