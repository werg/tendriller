// Explicit, supervised bridge from one already-owned page to an operator-approved HTTPS host.
import { createHash, createHmac, randomUUID } from 'node:crypto';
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

/** Advance a retained cursor only after every matching event was acknowledged. */
export async function runSignedWebhook(session, {
  destination, secret, page, consumerId, checkpoint, ownerAndRoster, init = false, signal,
  fetch, now, hooks,
}) {
  const url = webhookDestination(destination);
  if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw fail('WEBHOOK_SECRET_REQUIRED');
  if (typeof page !== 'string' || !page || !/^[\w.-]{1,64}$/u.test(consumerId ?? '')) throw fail('WEBHOOK_CONFIG_INVALID');
  const { announceAgentPresence, shouldAgentRespond, consumeNativeEvents, openConsumerCheckpoint } = hooks ?? {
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
    state ??= { cursor: undefined, posted: [] };
    if (!Array.isArray(state.posted) || state.posted.length > 64 || !state.posted.every(id => keyPattern.test(id))) {
      throw fail('WEBHOOK_CHECKPOINT_INVALID');
    }
    await consumeNativeEvents(session, {
      topics: ['agent/message'], signal: lifetime, loadCursor: () => state.cursor,
      // Do not silently replay old chat if the underlying retained cursor cannot
      // be resumed. The operator must reconcile before establishing a new baseline.
      onCursorReset() { throw fail('WEBHOOK_CURSOR_REVIEW_REQUIRED'); },
      onReady({ signal: connection }) {
        if (!init) presence = announceAgentPresence(session, { consumerId, runId: randomUUID(), role: 'conversation',
          topics: ['chat'], route: 'signed-webhook', signal: connection });
      },
      async commitBatch(batch, { signal: batchSignal }) {
        if (init) {
          if (!batch.hasMore) {
            await store.save({ cursor: batch.cursor, posted: [] });
            initialized = true;
            stop.abort(fail('WEBHOOK_INITIALIZED'));
          }
          return; // Starting from now never forwards earlier chat.
        }
        const eventDeliveryId = event => digest([session.applicationId, session.identity.publicKey,
          consumerId, event.author, event.operationId]);
        const batchIds = new Set(batch.events.map(eventDeliveryId));
        if (state.posted.some(id => !batchIds.has(id))) throw fail('WEBHOOK_CURSOR_REVIEW_REQUIRED');
        const items = batch.events.filter(event => event.topic === 'agent/message' && event.payload?.channel === 'chat'
          && event.payload.expectReply !== false && !event.payload.inReplyTo && typeof event.payload.text === 'string');
        if (items.length) {
          const info = await ownerAndRoster({ signal: batchSignal });
          if (info.id !== page) throw fail('WEBHOOK_PAGE_MISMATCH');
          const admission = await session.query('$admission', null, { signal: batchSignal });
          const ownerEvents = eligibleOwnerChat(info, { applicationId: session.applicationId,
            value: { messages: items.map(event => ({ author: event.author, operationId: event.operationId, channel: 'chat' })) } }, admission).receipts;
          for (const event of items) {
            batchSignal.throwIfAborted();
            if (!ownerEvents.has(digest([session.applicationId, event.author, event.operationId]))) continue;
            const input = { ...event.payload, author: event.author };
            if (!shouldAgentRespond(input, { selfPublicKey: session.identity.publicKey, selfHandle: info.handle, roster: info })) continue;
            const deliveryId = eventDeliveryId(event);
            presence?.setState('busy');
            if (!state.posted.includes(deliveryId)) {
              await postSignedWebhook(url, secret, { deliveryId, page, author: event.author, operationId: event.operationId,
                room: typeof input.room === 'string' ? input.room : 'main', text: input.text }, { signal: batchSignal, fetch, now });
              // The endpoint may have accepted just before a crash. It must
              // deduplicate that exact id on retry; no cursor advances on a non-2xx.
              state = { ...state, posted: [...state.posted, deliveryId] };
              await store.save(state);
            }
            batchSignal.throwIfAborted();
            // The host accepted responsibility for this message, not necessarily
            // an answer. Persist an exact seen receipt without inventing one.
            const operation = await session.command('agentReceipt', { messageAuthor: event.author,
              messageOperationId: event.operationId, runId: deliveryId, state: 'seen' },
            { operationId: 'webhook-receipt:' + deliveryId });
            const settled = await operation.materialized({ signal: AbortSignal.any([batchSignal, AbortSignal.timeout(30_000)]) });
            if (settled.outcome !== 'accepted') throw fail('WEBHOOK_RECEIPT_REJECTED');
          }
        }
        batchSignal.throwIfAborted();
        state = { cursor: batch.cursor, posted: [] };
        await store.save(state);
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
    const ownerAndRoster = async ({ signal }) => {
      const info = await client.page(page.id).request('', { signal });
      return { ...info, handle: page.handle };
    };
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
