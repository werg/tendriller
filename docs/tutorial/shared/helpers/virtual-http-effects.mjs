// SPDX-License-Identifier: MIT
import { canonicalJson } from '@chronolog/peer-session/browser';

const limits = { maxBytes: 32 * 1024, maxNodes: 32768, maxDepth: 32 };
const idPattern = /^[A-Za-z0-9._-]{1,80}$/u;
const hex = data => Array.from(new Uint8Array(data), n => n.toString(16).padStart(2, '0')).join('');
async function hash(text) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/** Identify the exact live virtual request independently of repaint, resize and clock ticks. */
export async function virtualHttpEffect(proc) {
  if (!proc?.incarnation || proc.status === 'killed' || proc.status === 'exited'
    || proc.frame?.format !== 'chronolog-virtual-http/v1') return null;
  const request = proc.frame.request;
  if (typeof request?.id !== 'string' || !idPattern.test(request.id) || request.method !== 'POST'
    || request.url !== 'http://llm.local/v1/chat/completions') return null;
  try {
    const text = canonicalJson(request, limits);
    const digest = await hash(text);
    const id = await hash(canonicalJson([proc.pid, proc.incarnation, digest]));
    return { id, pid: proc.pid, incarnation: proc.incarnation, text, request: JSON.parse(text) };
  } catch { return null; }
}

export function matchesVirtualHttpEffect(proc, effect) {
  if (!proc || proc.incarnation !== effect.incarnation || proc.status === 'killed' || proc.status === 'exited'
    || proc.frame?.format !== 'chronolog-virtual-http/v1' || proc.frame.request?.id !== effect.request.id) return false;
  try { return canonicalJson(proc.frame.request, limits) === effect.text; } catch { return false; }
}

let opened;
function browserJournal() {
  opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('chronolog-desktop-virtual-http', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('effects');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Virtual HTTP receipt storage is unavailable.'));
  }).catch(error => { opened = null; throw error; });
  return opened;
}

/** Atomically persist an effect claim or receipt before releasing the corresponding work. */
export const virtualHttpJournal = Object.freeze({
  async edit(key, update) {
    const db = await browserJournal();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('effects', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('effects');
      const read = store.get(key);
      let answer;
      read.onsuccess = () => {
        try {
          const { value, result } = update(read.result ?? null);
          answer = result;
          if (value !== undefined) store.put(value, key);
        } catch { tx.abort(); }
      };
      tx.oncomplete = () => resolve(answer);
      tx.onabort = tx.onerror = () => reject(new Error('Virtual HTTP receipt storage is unavailable.'));
    });
  },
});

function observedResponse(effect, response) {
  const failure = { type: 'http_response', id: effect.request.id, status: 500, body: '', error: 'The model request did not complete.' };
  if (!response || !Number.isSafeInteger(response.status) || response.status < 100 || response.status > 599
    || typeof response.body !== 'string') return failure;
  const clean = { type: 'http_response', id: effect.request.id, status: response.status, body: response.body,
    ...(response.error ? { error: failure.error } : {}) };
  try { return JSON.parse(canonicalJson(clean, limits)); }
  catch { return { ...failure, error: 'The model response exceeded the process receipt limit.' }; }
}

// Build the comparison from digests only. Response text stays out of the
// trial queue, evidence store and WM operation.
export async function virtualReceipt(effect, response, claimToken) {
  return { id:effect.id, incarnation:effect.incarnation, claimToken, requestId:effect.request.id,
    receiptDigest:await hash(canonicalJson(response,limits)) };
}

export function auditVirtualReceipt(expected, record) {
  if (record?.status!=='completed') return {surface:'Virtual HTTP receipt',outcome:'blocked'};
  if (!['id','incarnation','claimToken','requestId','receiptDigest'].every(key=>
    (key==='incarnation' ? expected[key]!=null : typeof expected[key]==='string' && expected[key]) && expected[key]===record[key]))
    throw Error('Virtual HTTP receipt changed.');
  return {surface:'Virtual HTTP receipt',outcome:'replayed'};
}

/** A final log claim authorizes one dispatch. Recovery only releases a retained receipt. */
export function createVirtualHttpEffects({ scope, author, journal = virtualHttpJournal, submit, invoke, live, notice, onReceipt }) {
  const running = new Map();
  async function attempt(effect, allowDispatch) {
    const key = canonicalJson([scope, author, effect.id]);
    const get = () => journal.edit(key, row => ({ result: row }));
    const now = Date.now();
    let row = await journal.edit(key, current => {
      if (current || !allowDispatch || !live(effect)) return { result: current };
      const value = { phase: 'ready', claimToken: hex(crypto.getRandomValues(new Uint8Array(16))), createdAtMs: now };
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
      await submit('claimVirtualHttp', identity, { operationId: id + '.claim', authorTimeMs: row.createdAtMs });
      if (!live(effect)) return;
      const acquired = await journal.edit(key, current => current?.phase === 'ready' && current.claimToken === claimToken && live(effect)
        ? { value: { ...current, phase: 'dispatching' }, result: true } : { result: false });
      if (acquired) {
        let response;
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
      { operationId: id + '.receipt', authorTimeMs: row.receivedAtMs });
    await journal.edit(key, current => current?.phase === 'receipt' && current.claimToken === claimToken
      ? { value: { phase: 'done', claimToken, createdAtMs: current.createdAtMs } } : {});
    if (onReceipt) void virtualReceipt(effect,row.receipt,claimToken).then(onReceipt).catch(()=>{});
  }
  return Object.freeze({
    run(effect, { allowDispatch = false } = {}) {
      if (!effect) return Promise.resolve();
      if (!running.has(effect.id)) running.set(effect.id, attempt(effect, allowDispatch).finally(() => running.delete(effect.id)));
      return running.get(effect.id);
    },
  });
}
