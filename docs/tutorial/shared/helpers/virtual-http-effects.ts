// SPDX-License-Identifier: MIT
import { canonicalJson } from '@chronolog/peer-session';
import type { ProcView, ProcHttpRequest } from '@chronolog/wasm-os/shapes';

// The most canonical JSON a virtual request, a response or a receipt may take (`canonicalJson`'s limits).
const MAX_BYTES = 32 * 1024;
const LIMITS = { maxBytes: MAX_BYTES, maxNodes: 65_536, maxDepth: 32 } as const;
const idPattern = /^[A-Za-z0-9._-]{1,80}$/u;
const hex = (data: ArrayBuffer | Uint8Array<ArrayBuffer>): string => Array.from(new Uint8Array(data), n => n.toString(16).padStart(2, '0')).join('');
async function hash(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** One live request of one incarnation of a process: `text` is its canonical form. */
export interface VirtualHttpEffect {
  id: string;
  pid: string | undefined;
  incarnation: number;
  text: string;
  request: ProcHttpRequest;
}

export interface ModelResponse {
  status: number;
  body: string;
  error?: unknown;
}

/** What the process is answered. */
export interface ObservedResponse {
  type: 'http_response';
  id: string;
  status: number;
  body: string;
  error?: string;
}

export interface EffectRow {
  phase: 'ready' | 'dispatching' | 'receipt' | 'done';
  claimToken: string;
  createdAtMs: number;
  receipt?: ObservedResponse;
  receivedAtMs?: number;
}

export interface VirtualHttpJournal {
  edit<R>(key: string, update: (row: EffectRow | null) => { value?: EffectRow; result?: R }): Promise<R | undefined>;
}

/** Identify the exact live virtual request independently of repaint, resize and clock ticks. */
export async function virtualHttpEffect(proc: ProcView | null | undefined): Promise<VirtualHttpEffect | null> {
  if (!proc?.incarnation || proc.status === 'killed' || proc.status === 'exited'
    || proc.frame?.format !== 'chronolog-virtual-http/v1') return null;
  const request = proc.frame.request;
  if (typeof request?.id !== 'string' || !idPattern.test(request.id) || request.method !== 'POST'
    || request.url !== 'http://llm.local/v1/chat/completions') return null;
  try {
    const text = canonicalJson(request as Parameters<typeof canonicalJson>[0], LIMITS);
    const digest = await hash(text);
    const id = await hash(canonicalJson([proc.pid ?? null, proc.incarnation, digest]));
    return { id, pid: proc.pid, incarnation: proc.incarnation, text, request: JSON.parse(text) as ProcHttpRequest };
  } catch { return null; }
}

export function matchesVirtualHttpEffect(proc: ProcView | null | undefined, effect: VirtualHttpEffect): boolean {
  if (!proc || proc.incarnation !== effect.incarnation || proc.status === 'killed' || proc.status === 'exited'
    || proc.frame?.format !== 'chronolog-virtual-http/v1' || proc.frame.request?.id !== effect.request.id) return false;
  try { return canonicalJson(proc.frame.request as Parameters<typeof canonicalJson>[0], LIMITS) === effect.text; } catch { return false; }
}

let opened: Promise<IDBDatabase> | null | undefined;
function browserJournal(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('chronolog-desktop-virtual-http', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('effects');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Virtual HTTP receipt storage is unavailable.'));
  }).catch(error => { opened = null; throw error; });
  return opened;
}

/** Atomically persist an effect claim or receipt before releasing the corresponding work. */
export const virtualHttpJournal: Readonly<VirtualHttpJournal> = Object.freeze({
  async edit<R>(key: string, update: (row: EffectRow | null) => { value?: EffectRow; result?: R }): Promise<R | undefined> {
    const db = await browserJournal();
    return new Promise<R | undefined>((resolve, reject) => {
      const tx = db.transaction('effects', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('effects');
      const read = store.get(key);
      let answer: R | undefined;
      read.onsuccess = () => {
        try {
          const { value, result } = update((read.result as EffectRow | undefined) ?? null);
          answer = result;
          if (value !== undefined) store.put(value, key);
        } catch { tx.abort(); }
      };
      tx.oncomplete = () => resolve(answer);
      tx.onabort = tx.onerror = () => reject(new Error('Virtual HTTP receipt storage is unavailable.'));
    });
  },
});

function observedResponse(effect: VirtualHttpEffect, response: ModelResponse | null | undefined): ObservedResponse {
  const failure: ObservedResponse = { type: 'http_response', id: effect.request.id, status: 500, body: '', error: 'The model request did not complete.' };
  if (!response || !Number.isSafeInteger(response.status) || response.status < 100 || response.status > 599
    || typeof response.body !== 'string') return failure;
  const clean = {
    type: 'http_response',
    id: effect.request.id,
    status: response.status,
    body: response.body,
    ...(response.error ? { error: failure.error } : {}),
  };
  try { return JSON.parse(canonicalJson(clean, LIMITS)) as ObservedResponse; }
  catch { return { ...failure, error: 'The model response exceeded the process receipt limit.' }; }
}

// Build the comparison from digests only. Response text stays out of the
// trial queue, evidence store and WM operation.
export async function virtualReceipt(effect: VirtualHttpEffect, response: ObservedResponse | undefined, claimToken: string) {
  return {
    id: effect.id,
    incarnation: effect.incarnation,
    claimToken,
    requestId: effect.request.id,
    receiptDigest: await hash(canonicalJson((response ?? null) as Parameters<typeof canonicalJson>[0], LIMITS)),
  };
}

export interface CreateVirtualHttpEffectsOptions {
  /** The log and the tree the process is in. */
  scope: string;
  /** This device's signing key. */
  author: string | null | undefined;
  journal?: VirtualHttpJournal;
  submit: (
    command: 'claimVirtualHttp' | 'completeVirtualHttp',
    args: Record<string, unknown>,
    options: { operationId: string; authorTimeMs?: number },
  ) => Promise<unknown>;
  invoke: (request: ProcHttpRequest) => Promise<ModelResponse | null | undefined>;
  live: (effect: VirtualHttpEffect) => unknown;
  notice?: ((message: string) => unknown) | null;
  onReceipt?: ((receipt: Awaited<ReturnType<typeof virtualReceipt>>) => unknown) | null;
}

/** A final log claim authorizes one dispatch. Recovery only releases a retained receipt. */
export function createVirtualHttpEffects({
  scope,
  author,
  journal = virtualHttpJournal,
  submit,
  invoke,
  live,
  notice,
  onReceipt,
}: CreateVirtualHttpEffectsOptions) {
  const running = new Map<string, Promise<void>>();
  async function attempt(effect: VirtualHttpEffect, allowDispatch: boolean): Promise<void> {
    const key = canonicalJson([scope, author ?? null, effect.id]);
    const get = () => journal.edit(key, row => ({ result: row }));
    const now = Date.now();
    let row = await journal.edit(key, current => {
      if (current || !allowDispatch || !live(effect)) return { result: current };
      const value: EffectRow = { phase: 'ready', claimToken: hex(crypto.getRandomValues(new Uint8Array(16))), createdAtMs: now };
      return { value, result: value };
    });
    if (!row || row.phase === 'done' || !live(effect)) return;
    if (row.phase === 'dispatching') {
      notice?.('The previous model request may have run. Cancel it before asking again.');
      return;
    }
    const claimToken = row.claimToken;
    const identity = { pid: effect.pid, effectId: effect.id, claimToken };
    const id = 'virtual-http.' + claimToken + '.' + effect.id;
    if (row.phase === 'ready') {
      if (!allowDispatch) return;
      await submit('claimVirtualHttp', identity, { operationId: id + '.claim' });
      if (!live(effect)) return;
      const acquired = await journal.edit(key, current => current?.phase === 'ready' && current.claimToken === claimToken && live(effect)
        ? { value: { ...current, phase: 'dispatching' }, result: true } : { result: false });
      if (acquired) {
        let response: ModelResponse | null | undefined;
        try { response = live(effect) ? await invoke(effect.request) : null; }
        catch { /* The external outcome may be ambiguous. Retain the failure without redispatch. */ }
        const receipt = observedResponse(effect, response);
        await journal.edit(key, current => current?.phase === 'dispatching' && current.claimToken === claimToken
          ? { value: { ...current, phase: 'receipt', receipt, receivedAtMs: Date.now() } } : {});
      }
      row = await get();
    }
    if (row?.phase !== 'receipt' || !live(effect)) return;
    await submit('completeVirtualHttp', { ...identity, response: row.receipt },
      { operationId: id + '.receipt' });
    await journal.edit(key, current => current?.phase === 'receipt' && current.claimToken === claimToken
      ? { value: { phase: 'done', claimToken, createdAtMs: current.createdAtMs } } : {});
    if (onReceipt) void virtualReceipt(effect, row.receipt, claimToken).then(onReceipt).catch(() => {});
  }
  return Object.freeze({
    run(effect: VirtualHttpEffect | null | undefined, { allowDispatch = false }: { allowDispatch?: boolean } = {}): Promise<void> {
      if (!effect) return Promise.resolve();
      const existing = running.get(effect.id);
      if (existing) return existing;
      const task = attempt(effect, allowDispatch).finally(() => running.delete(effect.id));
      running.set(effect.id, task);
      return task;
    },
  });
}
