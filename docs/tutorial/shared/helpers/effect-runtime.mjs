// SPDX-License-Identifier: MIT
import { effectReleaseId, isVerifiedEffectRelease } from '@chronolog/peer-session/effects';

// Pure binding check. No sink, credentials, lookup or dispatch capability.
export function auditDelivery(release, delivery) {
  if (!isVerifiedEffectRelease(release)) throw Error('EFFECT_UNVERIFIED_RELEASE');
  if (delivery?.status !== 'completed') return { outcome: 'blocked' };
  const { id, record } = release;
  const receipt = delivery.receipt;
  if (delivery.format !== 'chronolog-effect-delivery/v1' || delivery.releaseId !== id ||
      delivery.effectId !== record.effectId || effectReleaseId(delivery.release) !== id ||
      receipt?.format !== 'chronolog-effect-receipt/v1' || receipt.releaseId !== id ||
      receipt.effectId !== record.effectId || receipt.payloadDigest !== record.payloadDigest)
    throw Error('EFFECT_RECEIPT_MISMATCH');
  return { outcome:'replayed', surface:'Delivery identity', releaseId:id, effectId:record.effectId };
}

const DEFAULT_TOPIC = 'effects';
const HTTP_TOPICS = ['vfs', 'procs'];
const codeOf = error => {
  const code = error?.code ?? error?.message;
  return typeof code === 'string' && /^(?:EFFECT|HTTP)_[A-Z_]+$/u.test(code) ? code : 'EFFECT_RUNTIME_FAILED';
};

/**
 * Own opt-in delivery of sealed final effects on a native application session.
 * Each destination has one sink contract and the session retains its own atomic
 * delivery journal and cursor. Only the sink's deduplication contract can make
 * an interrupted dispatch retryable. HTTP uses the OS protocol's signed
 * observation and process continuation, so both delivery paths share one owner
 * and shutdown without staging unverified HTTP requests in a second queue.
 */
export function createEffectRuntime(app, {
  sinks = [], processHttp = null, signal, onError, maxEffects = 64, dispatchTimeoutMs = 30_000,
} = {}) {
  if (!Number.isSafeInteger(maxEffects) || maxEffects < 1 || maxEffects > 4096
    || !Number.isSafeInteger(dispatchTimeoutMs) || dispatchTimeoutMs < 1 || dispatchTimeoutMs > 300_000) {
    throw new Error('EFFECT_RUNTIME_LIMIT_INVALID');
  }
  if (typeof app?.sync !== 'function' || typeof app.onChange !== 'function') throw new Error('EFFECT_SESSION_REQUIRED');
  const lifetime = new AbortController();
  const linked = [signal, app.signal].filter(Boolean);
  const active = AbortSignal.any([lifetime.signal, ...linked]);
  const topics = new Set();
  const routes = new Map();
  for (const { sink, topic = DEFAULT_TOPIC } of sinks) {
    const destination = sink?.contract?.destination;
    if (typeof topic !== 'string' || !topic || !destination || routes.has(destination)
      || typeof sink.dispatch !== 'function' || typeof sink.lookup !== 'function') throw new Error('EFFECT_SINK_INVALID');
    const contract = Object.freeze(structuredClone(sink.contract));
    const guarded = {
      contract,
      lookup: request => sink.lookup(request),
      dispatch(request) {
        request.signal.throwIfAborted();
        if (contract.deduplication === 'none' && request.fence !== 1) throw new Error('EFFECT_UNSAFE_RETRY');
        return sink.dispatch(request);
      },
    };
    const supervisor = app.createEffectSupervisor({ sink: guarded, dispatchTimeoutMs });
    routes.set(destination, { topic, sink: guarded, supervisor });
    topics.add(topic);
  }
  let http;
  if (processHttp) {
    const { createEgressGateway, osName = 'desktop', procTopic = 'procs', effectsTopic = DEFAULT_TOPIC, ...options } = processHttp;
    if (typeof createEgressGateway !== 'function' || typeof options.approve !== 'function') throw new Error('HTTP_APPROVAL_REQUIRED');
    if (topics.has(effectsTopic)) throw new Error('EFFECT_HTTP_ROUTE_CONFLICT');
    for (const topic of [`os/${osName}`, `http/${osName}`, effectsTopic, procTopic, ...HTTP_TOPICS]) topics.add(topic);
    http = passSignal => createEgressGateway(app, {
      ...options, osName, procTopic, effectsTopic, signal: AbortSignal.any([passSignal, AbortSignal.timeout(dispatchTimeoutMs)]),
    }).tick();
  }
  let unsubscribe = null;
  let running = null;
  let dirty = false;
  let scheduled = false;

  function report(error, route) {
    try { onError?.({ code: codeOf(error), route }); } catch { /* Observers do not affect delivery. */ }
  }
  async function scan() {
    active.throwIfAborted();
    await app.sync();
    active.throwIfAborted();
    const result = { sinks: [], http: null };
    for (const [destination, { topic, sink }] of routes) {
      try {
        const page = await app.deliverEffects({ topic, sink, signal: active, maxEffects, dispatchTimeoutMs });
        result.sinks.push({ destination, ...page });
        // A completed page advances either the recovery set or the final
        // cursor. Wait for another wakeup when a budget is all unresolved.
        if (page.more && page.records.some(record => record.status === 'completed')) dirty = true;
      } catch (error) {
        active.throwIfAborted();
        report(error, destination);
        result.sinks.push({ destination, error: codeOf(error) });
      }
    }
    if (http) {
      try {
        result.http = await http(active);
        for (const error of result.http.errors) report(error, 'http');
      } catch (error) {
        active.throwIfAborted();
        report(error, 'http');
        result.http = { error: codeOf(error) };
      }
    }
    active.throwIfAborted();
    return result;
  }
  function tick() {
    if (running) return running;
    dirty = false;
    running = scan().finally(() => {
      running = null;
      if (dirty) wake();
    });
    return running;
  }
  function wake(change) {
    if (change?.changedTopics?.length && !change.changedTopics.some(topic => topics.has(topic))) return;
    dirty = true;
    if (!unsubscribe || active.aborted || running || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (unsubscribe && dirty && !running && !active.aborted) {
        void tick().catch(error => { if (!active.aborted) report(error, 'runtime'); });
      }
    });
  }
  function routeFor(destination) {
    const route = routes.get(destination);
    if (!route) throw new Error('EFFECT_DESTINATION_UNCONFIGURED');
    return route;
  }
  function detach() {
    unsubscribe?.();
    unsubscribe = null;
    dirty = false;
  }
  active.addEventListener('abort', detach, { once: true });
  return Object.freeze({
    tick,
    start() {
      active.throwIfAborted();
      if (unsubscribe) return;
      unsubscribe = app.onChange(wake);
      wake();
    },
    async close() {
      lifetime.abort();
      await running?.catch(() => undefined);
    },
    inspect(destination, effectId) { return routeFor(destination).supervisor.inspect(effectId); },
    async audit(destination, effectId) {
      active.throwIfAborted();
      const { topic, supervisor } = routeFor(destination);
      // Read the current replica without waking the delivery loop.
      const outcome = await app.effects({ topic }).release(effectId);
      if (outcome.kind !== 'released') return { outcome:'blocked' };
      if (outcome.release.record.destination !== destination) throw Error('EFFECT_DESTINATION_MISMATCH');
      const delivery = await supervisor.inspect(effectId);
      active.throwIfAborted();
      return auditDelivery(outcome.release, delivery);
    },
    async reconcile(destination, effectId, { signal: requestSignal } = {}) {
      const stop = requestSignal ? AbortSignal.any([active, requestSignal]) : active;
      stop.throwIfAborted();
      const { topic, supervisor } = routeFor(destination);
      await app.sync();
      stop.throwIfAborted();
      const outcome = await app.effects({ topic }).release(effectId);
      if (outcome.kind !== 'released') return outcome;
      if (outcome.release.record.destination !== destination) throw new Error('EFFECT_DESTINATION_MISMATCH');
      return { kind: 'delivery', record: await supervisor.execute({ release: outcome.release, signal: stop }) };
    },
  });
}
