// Browser-equivalent automatable headless Desktop peer client for scale,
// long-history, and multi-app testing (50-200+ peers).
//
// Mirrors `docs/tutorial/templates/desktop/worker.ts` 1:1:
//   - same `definition`, `imports`, `topics` from `desktop/domain.ts`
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
import type { LogService } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.ts';
import { definition, imports, topics } from '../../docs/tutorial/templates/desktop/domain.ts';

type LogGenesis = Parameters<typeof LogApplicationSession.open>[0]['genesis'];
type LogIdentity = ReturnType<typeof createLogIdentity>;
type TopicAffinity = NonNullable<Parameters<typeof LogApplicationSession.open>[0]['topicAffinity']>;
type BuiltinRuntime = ReturnType<typeof createBuiltinRuntime>;

export const DESKTOP_ALWAYS_TOPICS = Object.freeze([
  'wm', 'vfs', 'os/desktop', 'os/journals', 'accounts', 'runs',
]);

export function createSharedBuiltins(): BuiltinRuntime {
  return createBuiltinRuntime({
    providers: [sqliteProvider(), machineProvider()],
    prefetch: false,
  });
}

function wrapRttHost<T extends object>(host: T, rttMs: number): T {
  if (!rttMs || rttMs <= 0) return host;
  const half = Math.max(1, Math.round(rttMs / 2));
  const delay = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, half));
  return new Proxy(host, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        await delay();
        const out = await value.apply(target, args);
        await delay();
        return out;
      };
    },
  });
}

export interface OpenDesktopPeerOptions {
  label?: string;
  url?: string | null;
  genesis?: LogGenesis | null;
  host?: LogService | null;
  identity?: LogIdentity;
  builtins?: BuiltinRuntime;
  rttMs?: number;
  syncIntervalMs?: number;
  topicAffinity?: TopicAffinity;
  residentTopics?: string[];
  now?: () => number;
  fetchImpl?: typeof globalThis.fetch;
  WebSocketImpl?: Parameters<typeof openLogPage>[0]['signals'];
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
  topicAffinity = { mode: 'focused', always: [...DESKTOP_ALWAYS_TOPICS] } as TopicAffinity,
  residentTopics = [],
  now = Date.now,
  fetchImpl = undefined,
  WebSocketImpl = undefined,
}: OpenDesktopPeerOptions = {}) {
  const store = new MemoryBytesStore();
  const net = { getContentCalls: 0, getContentHashes: 0, fetchedHashes: new Set<string>() };
  const bootStart = performance.now();

  let app: Awaited<ReturnType<typeof LogApplicationSession.open>>;
  let closePage: (() => Promise<void>) | null = null;

  if (url) {
    const wrappedFetch: typeof globalThis.fetch | undefined =
      rttMs > 0
        ? async (input, init) => {
            await new Promise((r) => setTimeout(r, Math.round(rttMs / 2)));
            const res = await (fetchImpl ?? globalThis.fetch)(input, init);
            await new Promise((r) => setTimeout(r, Math.round(rttMs / 2)));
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
      topicAffinity,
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
        const value = (target as unknown as Record<PropertyKey, unknown>)[prop];
        if (prop === 'getContent' && typeof value === 'function') {
          return async (logId: string, hashes: string[], options?: unknown) => {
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
      topicAffinity,
      syncIntervalMs,
      checkpoints: { publishEvery: 0 },
      now,
    });
    await app.caughtUp();
  }

  const bootMs = Math.round(performance.now() - bootStart);
  const focusedHandles = new Map<string, () => void>();

  function focusTopic(topic: string): void {
    if (focusedHandles.has(topic)) return;
    const leave = app.interests.join(topic);
    focusedHandles.set(topic, leave);
  }

  function blurTopic(topic: string): void {
    const leave = focusedHandles.get(topic);
    if (leave) {
      leave();
      focusedHandles.delete(topic);
    }
  }

  async function submitWm(payload: { action: string; [key: string]: unknown }, { operationId = `wm.${payload.action}.${randomUUID()}` } = {}) {
    const t0 = performance.now();
    const { action, ...args } = payload;
    const op = await app.submit({
      operationId,
      updates: [{ topic: 'wm', command: action, input: { command: action, arguments: args } }],
    });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') {
      throw new Error(`WM_${payload.action}_REJECTED:${settled.rejectionCode ?? settled.outcome}`);
    }
    return { opId: op.id, ms: Math.round(performance.now() - t0) };
  }

  async function openWindow({
    id = `w-${randomUUID().slice(0, 8)}`,
    kind = 'terminal',
    appName = 'terminal',
    build = 'a'.repeat(64),
    title = 'Terminal',
    x = 40,
    y = 40,
    w = 640,
    h = 420,
    procTopic = null,
    pid = null,
  }: {
    id?: string;
    kind?: string;
    appName?: string;
    build?: string;
    title?: string;
    x?: number;
    y?: number;
    w?: number;
    h?: number;
    procTopic?: string | null;
    pid?: string | null;
  } = {}) {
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

  async function closeWindow(id: string, { procTopic = null }: { procTopic?: string | null } = {}) {
    const res = await submitWm({ action: 'closeWindow', id });
    if (procTopic) blurTopic(procTopic);
    return res;
  }

  async function listWindows() {
    const wm = await app.query('wm', { query: 'windows' }).catch(() => null);
    if (Array.isArray(wm)) return wm;
    const snap = (await app.query('wm', null).catch(() => null)) as { windows?: Record<string, unknown> } | null;
    return Object.values(snap?.windows ?? {});
  }

  async function writeVfsFile(path: string, text: string) {
    const t0 = performance.now();
    const op = await app.submit({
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
    return { opId: op.id, ms: Math.round(performance.now() - t0) };
  }

  async function readVfsFile(path: string): Promise<string | null> {
    const res = (await app.query('vfs', { query: 'readRange', arguments: { path, offset: 0, length: 1_048_576, encoding: 'utf8' } })) as { text?: string } | null;
    return res?.text ?? null;
  }

  async function statVfs(path: string) {
    return app.query('vfs', { query: 'stat', arguments: { path } });
  }

  async function runShell(command: string, { cwd = '/mnt/shared', operationId = `shell.${randomUUID()}` } = {}) {
    const t0 = performance.now();
    const op = await app.submit({
      operationId,
      attest: true,
      updates: [
        { topic: 'os/desktop', command: 'exec', input: { command: 'exec', arguments: { command, cwd, operationId } } },
      ],
    });
    const settled = await op.materialized();
    if (settled.outcome !== 'accepted') {
      throw new Error(`SHELL_REJECTED:${settled.rejectionCode ?? settled.outcome}`);
    }
    const osState = (await app.query('os/desktop', { query: 'results', arguments: { limit: 8 } }).catch(() => null)) as
      | Array<{ operationId?: string; stdout?: string; stderr?: string; exitCode?: number | null }>
      | { results?: Array<{ operationId?: string; stdout?: string; stderr?: string; exitCode?: number | null }> }
      | null;
    const list = Array.isArray(osState) ? osState : (osState?.results ?? []);
    const row = list.find((r) => r?.operationId === operationId) ?? list.at(-1) ?? null;
    return {
      opId: op.id,
      ms: Math.round(performance.now() - t0),
      stdout: row?.stdout ?? '',
      stderr: row?.stderr ?? '',
      exitCode: row?.exitCode ?? null,
    };
  }

  async function sync(): Promise<number> {
    const t0 = performance.now();
    await app.caughtUp();
    return Math.round(performance.now() - t0);
  }

  function stateRoot(_domain = 'os'): string {
    return app.session.computeStateRoot();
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

  async function close(): Promise<void> {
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
