// Browser-equivalent automatable headless Desktop peer client for scale,
// long-history, and multi-app testing (50-200+ peers).
//
// Mirrors `docs/tutorial/templates/desktop/worker.mjs` 1:1:
//   - same `definition`, `imports`, `topics` from `desktop/domain.mjs`
//   - `derive: 'submitters'`, `residentTopics: []`, `prefetch: []`
//   - `topicAffinity: { mode: 'focused', always: ['wm', 'vfs', 'os/desktop', 'os/journals', 'accounts', 'runs'] }`
//   - isolated `MemoryBytesStore` + post-quantum identity per peer
//   - optional simulated WAN RTT shaping
import { randomUUID } from 'node:crypto';
import {
  LogApplicationSession,
  MemoryBytesStore,
  createBuiltinRuntime,
  createLogIdentity,
  machineProvider,
  sqliteProvider,
} from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.mjs';
import { definition, imports, topics } from '../../docs/tutorial/templates/desktop/domain.mjs';

export const DESKTOP_ALWAYS_TOPICS = Object.freeze([
  'wm', 'vfs', 'os/desktop', 'os/journals', 'accounts', 'runs',
]);

export function createSharedBuiltins() {
  return createBuiltinRuntime({
    providers: [sqliteProvider(), machineProvider()],
    prefetch: false,
  });
}

function wrapRttHost(host, rttMs) {
  if (!rttMs || rttMs <= 0) return host;
  const half = Math.max(1, Math.round(rttMs / 2));
  const delay = () => new Promise(resolve => setTimeout(resolve, half));
  return new Proxy(host, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return async (...args) => {
        await delay();
        const out = await value.apply(target, args);
        await delay();
        return out;
      };
    },
  });
}

/**
 * Open a browser-equivalent headless Desktop peer against either:
 *   - an in-process `LogService` (`{ genesis, host, ... }`), or
 *   - a remote/local Tendriller page URL (`{ url, fetchImpl, WebSocketImpl, ... }`).
 */
export async function openDesktopPeer({
  label = 'peer',
  url = null,
  genesis = null,
  host = null,
  identity = createLogIdentity(),
  builtins = createSharedBuiltins(),
  rttMs = 0,
  syncIntervalMs = 0,
  topicAffinity = { mode: 'focused', always: DESKTOP_ALWAYS_TOPICS },
  residentTopics = [],
  now = Date.now,
  fetchImpl = undefined,
  WebSocketImpl = undefined,
} = {}) {
  const store = new MemoryBytesStore();
  const net = { getContentCalls: 0, getContentHashes: 0, fetchedHashes: new Set() };
  const bootStart = performance.now();

  let app;
  let closePage = null;

  if (url) {
    const wrappedFetch = rttMs > 0
      ? async (input, init) => {
        await new Promise(r => setTimeout(r, Math.round(rttMs / 2)));
        const res = await (fetchImpl ?? globalThis.fetch)(input, init);
        await new Promise(r => setTimeout(r, Math.round(rttMs / 2)));
        return res;
      }
      : fetchImpl;
    const opened = await openLogPage({
      base: String(url).replace(/\/?$/, '/'),
      definition,
      imports,
      topics,
      identity,
      store,
      builtins,
      derive: 'submitters',
      residentTopics,
      prefetch: [],
      topicAffinity: /** @type {any} */ (topicAffinity),
      syncIntervalMs,
      ...(wrappedFetch ? { fetch: wrappedFetch } : {}),
      ...(WebSocketImpl ? { signals: WebSocketImpl } : {}),
    });
    app = opened.app;
    closePage = () => opened.app.close();
  } else {
    if (!genesis || !host) throw new Error('openDesktopPeer requires either { url } or { genesis, host }');
    const meteredHost = new Proxy(wrapRttHost(host, rttMs), {
      get(target, prop) {
        const value = target[prop];
        if (prop === 'getContent' && typeof value === 'function') {
          return async (logId, hashes, options) => {
            net.getContentCalls += 1;
            net.getContentHashes += hashes.length;
            for (const h of hashes) net.fetchedHashes.add(h);
            return value.call(target, logId, hashes, options);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    app = await LogApplicationSession.open({
      genesis,
      identity,
      host: meteredHost,
      store,
      builtins,
      derive: { policy: { mode: 'trust', trustedSigners: '*', threshold: 1 }, attest: 'own' },
      residentTopics,
      prefetch: [],
      idlePrefetch: false,
      topicAffinity: /** @type {any} */ (topicAffinity),
      syncIntervalMs,
      checkpoints: { publishEvery: 0 },
      now,
    });
    await app.caughtUp();
  }

  const bootMs = Math.round(performance.now() - bootStart);
  const focusedHandles = new Map();

  function focusTopic(topic) {
    if (focusedHandles.has(topic)) return;
    const leave = app.interests.join(topic);
    focusedHandles.set(topic, leave);
  }

  function blurTopic(topic) {
    const leave = focusedHandles.get(topic);
    if (leave) {
      leave();
      focusedHandles.delete(topic);
    }
  }

  async function submitWm(payload, { operationId = `wm.${payload.action}.${randomUUID()}` } = {}) {
    const t0 = performance.now();
    const { action, ...args } = payload;
    const op = await app.submit({
      domain: 'os',
      operationId,
      updates: [{ topic: 'wm', command: action, input: { command: action, arguments: args } }],
    });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') {
      throw new Error(`WM_${payload.action}_REJECTED:${settled.rejectionCode ?? settled.outcome}`);
    }
    return { opId: op.factId, ms: Math.round(performance.now() - t0) };
  }

  async function openWindow({ id = `w-${randomUUID().slice(0, 8)}`, kind = 'terminal', appName = 'terminal', build = 'a'.repeat(64), title = 'Terminal', x = 40, y = 40, w = 640, h = 420, procTopic = null, pid = null } = {}) {
    const payload = {
      action: 'openWindow',
      id,
      kind,
      appName,
      ...(kind === 'gui' ? { build } : {}),
      title,
      x,
      y,
      w,
      h,
      ...(procTopic ? { procTopic } : {}),
      ...(pid ? { pid } : {}),
    };
    const res = await submitWm(payload);
    if (procTopic) focusTopic(procTopic);
    return { id, ...res };
  }

  async function closeWindow(id, { procTopic = null } = {}) {
    const res = await submitWm({ action: 'closeWindow', id });
    if (procTopic) blurTopic(procTopic);
    return res;
  }

  async function listWindows() {
    const wm = await app.query('wm', { query: 'windows' }).catch(() => null);
    if (Array.isArray(wm)) return wm;
    const snap = await app.query('wm', null).catch(() => null);
    return Object.values(snap?.windows ?? {});
  }

  async function writeVfsFile(path, text) {
    const t0 = performance.now();
    const op = await app.submit({
      domain: 'os',
      operationId: `vfs.write.${randomUUID()}`,
      updates: [{
        topic: 'vfs',
        command: 'writeFile',
        input: { command: 'writeFile', arguments: { path, text, mode: 0o644 } },
      }],
    });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') {
      throw new Error(`VFS_WRITE_REJECTED:${settled.rejectionCode ?? settled.outcome}`);
    }
    return { opId: op.factId, ms: Math.round(performance.now() - t0) };
  }

  async function readVfsFile(path) {
    const res = await app.query('vfs', { query: 'readRange', arguments: { path, offset: 0, length: 1_048_576, encoding: 'utf8' } });
    return res?.text ?? null;
  }

  async function statVfs(path) {
    return app.query('vfs', { query: 'stat', arguments: { path } });
  }

  async function runShell(command, { cwd = '/mnt/shared', operationId = `shell.${randomUUID()}` } = {}) {
    const t0 = performance.now();
    const op = await app.submit({
      domain: 'os',
      operationId,
      attest: true,
      updates: [
        { topic: 'os/desktop', command: 'exec', input: { command: 'exec', arguments: { command, cwd, operationId } } },
        { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic: 'os/desktop' } } },
      ],
    });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') {
      throw new Error(`SHELL_REJECTED:${settled.rejectionCode ?? settled.outcome}`);
    }
    const osState = await app.query('os/desktop', { query: 'results', arguments: { limit: 8 } }).catch(() => null);
    const list = Array.isArray(osState) ? osState : (osState?.results ?? []);
    const row = list.find(r => r?.operationId === operationId) ?? list.at(-1) ?? null;
    return {
      opId: op.factId,
      ms: Math.round(performance.now() - t0),
      stdout: row?.stdout ?? '',
      stderr: row?.stderr ?? '',
      exitCode: row?.exitCode ?? null,
    };
  }

  async function sync() {
    const t0 = performance.now();
    await app.caughtUp();
    return Math.round(performance.now() - t0);
  }

  function stateRoot(domain = 'os') {
    return app.session.getEngine(domain).computeStateRoot();
  }

  function metrics() {
    const c = app.session.costs();
    return {
      label,
      bootMs,
      getContentCalls: net.getContentCalls,
      getContentHashes: net.getContentHashes,
      uniqueFetchedHashes: net.fetchedHashes.size,
      foldedFacts: c.foldedFacts ?? 0,
      executedSteps: c.executedSteps ?? 0,
      trustedSteps: c.trustedSteps ?? 0,
      checkpointBytes: c.checkpointBytes ?? 0,
      focusedTopics: focusedHandles.size,
    };
  }

  async function close() {
    for (const leave of focusedHandles.values()) leave();
    focusedHandles.clear();
    if (closePage) await closePage();
    else await app.close();
  }

  return {
    label,
    identity,
    app,
    bootMs,
    net,
    focusTopic,
    blurTopic,
    submitWm,
    openWindow,
    closeWindow,
    listWindows,
    writeVfsFile,
    readVfsFile,
    statVfs,
    runShell,
    sync,
    stateRoot,
    metrics,
    close,
  };
}
