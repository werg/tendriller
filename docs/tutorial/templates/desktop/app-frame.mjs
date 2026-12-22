// An iframe owns one private MessagePort per loaded document. A request can
// only complete on the port where it originated, even across a navigation.
import { guiCheckpointBytes, guiCommand, guiDigest, guiRestoreReply } from '@tendriller/kit/helpers/gui-runtime';

export { builtin } from './app-assets.mjs';

/** The frame's accessible name: the app, then the document's own title when it adds something. */
/** A part of an app a link can name: a 0-based index or a short id (the bridge's own rule). */
export const validPart = (/** @type {unknown} */ cell) => (Number.isSafeInteger(cell) && /** @type {number} */ (cell) >= 0) || (typeof cell === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(cell));

export function frameTitle(/** @type {string} */ appTitle, /** @type {unknown} */ documentTitle) {
  const own = String(documentTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  return !own || own.toLowerCase() === appTitle.toLowerCase() ? appTitle
    : own.toLowerCase().includes(appTitle.toLowerCase()) ? own : `${appTitle}: ${own}`;
}

/** A bundled application: its HTML document and title. @typedef {{ id?: string, title: string, document?: string, prestart?: boolean }} FrameApp */
/** Where an app's frame reports to. `idle` asks for a save after a quiet burst of input. @typedef {object} FrameCallbacks
 * @property {() => unknown} focus
 * @property {() => unknown} navigate the frame loaded a new document
 * @property {(info: FrameMessage) => unknown} ready
 * @property {() => unknown} changed
 * @property {() => unknown} [idle]
 * @property {(cell: number | string) => unknown} [link]
 * @property {(slot: number, join: boolean) => unknown} [seat]
 * @property {(request: unknown, options?: { signal: AbortSignal, progress: (value: unknown) => void }) => unknown} [kernel]
 * @property {(pid: string) => unknown} [onKernelPid]
 */
/**
 * What an app posts on its port. Each field is what its `type` carries, checked where it is read.
 * @typedef {object} FrameMessage
 * @property {string} [type]
 * @property {number | string} [id] a request's number, or a kernel run's name
 * @property {number | string} [cell]
 * @property {boolean} [manual]
 * @property {unknown} [found]
 * @property {number} [slot]
 * @property {unknown} [join]
 * @property {unknown} [title]
 * @property {unknown} [at]
 * @property {string} [error]
 * @property {unknown} [request]
 * @property {unknown} [restored]
 * @property {string} [observed]
 * @property {string} [mode] how a ready app keeps its state
 * @property {Uint8Array<ArrayBuffer>} [bytes]
 * @property {import('./app-actions.mjs').ActionInfo} [action]
 */

/**
 * A mounted app. `request` answers with what the app replied; `save` replies carry its bytes.
 * @typedef {object} AppFrame
 * @property {HTMLIFrameElement} frame
 * @property {string | null | undefined} path
 * @property {(cell: number | string) => Promise<unknown>} reveal
 * @property {(list: unknown) => void} seats
 * @property {(entries: unknown[]) => void} history
 * @property {(status: unknown) => void} kernelStatus
 * @property {(type: 'save' | 'restore' | 'perform', bytes?: Uint8Array | null, expected?: unknown, command?: unknown) => Promise<FrameMessage>} request
 * @property {() => void} destroy
 */

/**
 * @param {HTMLElement} stage
 * @param {FrameApp} app
 * @param {string} branch
 * @param {string | null | undefined} path
 * @param {FrameCallbacks} callbacks
 * @returns {AppFrame}
 */
export function createAppFrame(stage, app, branch, path, callbacks) {
  if (typeof app.document !== 'string' || !app.document) throw Error('Expected a bundled application document.');
  if (app === prepared?.app && branch === prepared.branch && !path && !callbacks.idle) {
    const view = prepared.adopt(stage, callbacks);
    if (view) return view;
  }
  const frame = document.createElement('iframe');
  const token = crypto.randomUUID();
  const protocol = 'chronolog-desktop/1';
  const origin = 'null';
  const theme = () => document.documentElement.dataset.theme;
  frame.name = JSON.stringify({ protocol, token, branch, origin: location.origin, theme: theme(), title: app.title });
  frame.title = app.title;
  frame.referrerPolicy = 'no-referrer';
  // The other viewers' presence reaches the app as { type: 'presence', viewers } (presence-ui.mjs)
  frame.dataset.presenceTarget = '';
  frame.addEventListener('live-presence', event => {
    port?.postMessage({ type: 'presence', viewers: /** @type {CustomEvent} */ (event).detail });
  });
  frame.sandbox = 'allow-scripts allow-downloads';
  /** @typedef {{ resolve(reply: FrameMessage): void, reject(error: Error): void, renewRestore?: () => void }} PendingRequest */
  /** @type {Map<number, PendingRequest>} */
  const pending = new Map();
  /** @type {Map<string, AbortController>} */
  const kernelRuns = new Map();
  /** @type {MessagePort | null | undefined} */
  let port;
  let manual = false, sequence = 0, closed = false, currentPath = path;
  /** @type {unknown[] | null} */
  let history = null;
  let historyText = ''; // frame-history.mjs: the last history told to the app
  /** @type {unknown} */
  let seats = null;
  let seatsText = ''; // turn-seats.mjs frameSeats: the window's seats, told to the app
  /** @type {unknown} */
  let kernelStatusVal = null;
  let kernelStatusText = ''; // live push kernel-status for notebook iframes
  // A link to a part of the app (a notebook cell) asks the app to reveal it: sent once the app's
  // document has a port, answered by `revealed` with whether the app found it (bridge.mjs)
  /** @type {{ cell: number | string, settle(found: boolean): void } | null} */
  let reveal = null;
  function appearance() {
    frame.style.colorScheme = theme() || 'normal';
    port?.postMessage({type:'appearance', theme:theme()});
  }
  const observer = new MutationObserver(appearance);
  function detach() {
    for (const run of kernelRuns.values()) run.abort();
    port?.close();
    port = null;
    for (const task of pending.values()) task.reject(Error('Window changed during the operation.'));
    pending.clear();
  }
  function hello(/** @type {MessageEvent} */ event) {
    if (closed || event.source !== frame.contentWindow || event.origin !== origin ||
        event.data?.protocol !== protocol || event.data.token !== token) return;
    if (event.data.type === 'idle') {
      if (port && manual) callbacks.idle?.();
      return;
    }
    if (event.data.type === 'pointer') {
      const raw = event.data.at;
      if (raw === null) {
        frame.dispatchEvent?.(new CustomEvent('app-presence', { bubbles: true, detail: { at: null, surface: 'body' } }));
        return;
      }
      if (Array.isArray(raw) && raw.length === 2 && raw.every((/** @type {unknown} */ n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)) {
        let bx = raw[0], by = raw[1];
        const body = frame.closest?.('.wm-body');
        if (body && typeof frame.getBoundingClientRect === 'function' && typeof body.getBoundingClientRect === 'function') {
          const fRect = frame.getBoundingClientRect();
          const bRect = body.getBoundingClientRect();
          if (fRect.width > 0 && fRect.height > 0 && bRect.width > 0 && bRect.height > 0) {
            bx = Math.max(0, Math.min(1, (fRect.left - bRect.left + raw[0] * fRect.width) / bRect.width));
            by = Math.max(0, Math.min(1, (fRect.top - bRect.top + raw[1] * fRect.height) / bRect.height));
          }
        }
        const at = [Math.round(bx * 1000) / 1000, Math.round(by * 1000) / 1000];
        frame.dispatchEvent?.(new CustomEvent('app-presence', { bubbles: true, detail: { at, surface: 'body' } }));
      }
      return;
    }
    if (event.ports.length !== 1) return;
    currentPath = '/';
    detach();
    callbacks.navigate();
    const active = port = event.ports[0];
    appearance();
    if (history) active.postMessage({ type: 'history', entries: history });
    if (seats) active.postMessage({ type: 'seats', seats });
    if (kernelStatusVal) active.postMessage({ type: 'kernel-status', status: kernelStatusVal });
    if (reveal) active.postMessage({ type: 'reveal', cell: reveal.cell });
    active.onmessage = (/** @type {MessageEvent<FrameMessage | null>} */ { data }) => {
      if (closed || port !== active || !data) return;
      if (data.type === 'kernel') { void answerKernel(active, data); return; }
      if (data.type === 'kernel-abort') { kernelRuns.get(/** @type {string} */ (data.id))?.abort(); return; }
      if (data.type === 'ready') { manual = !!data.manual; callbacks.ready(data); }
      else if (data.type === 'changed') callbacks.changed();
      else if (data.type === 'revealed') {
        if (reveal && data.cell === reveal.cell) { const done = reveal; reveal = null; done.settle(data.found === true); }
      }
      // The app asks for a link to one of its parts; the Desktop builds and copies it
      else if (data.type === 'link') { if (validPart(data.cell)) callbacks.link?.(/** @type {number | string} checked */ (data.cell)); }
      else if (data.type === 'focus') callbacks.focus();
      // The app asks to take or leave a seat (Chess's White and Black); the Desktop writes setSeat
      else if (data.type === 'seat') {
        if (Number.isSafeInteger(data.slot) && typeof data.join === 'boolean' && callbacks.seat)
          void Promise.resolve(callbacks.seat(/** @type {number} a safe integer, by the test above */ (data.slot), data.join)).then(
            () => active.postMessage({ type: 'seat-done', slot: data.slot, join: data.join }),
            error => active.postMessage({ type: 'seat-done', slot: data.slot, join: data.join, error: String(error?.message ?? error).slice(0, 160) }));
      }
      // The app document's own title names the frame for screen readers (bridge.mjs label()); the
      // title attribute stays the app's name, which code and tests select frames by
      else if (data.type === 'label') frame.setAttribute('aria-label', frameTitle(app.title, data.title));
      // The app's own live presence (an exact board cell, a notebook cell): it bubbles to the
      // window's presence (presence-ui.mjs), which checks it like any peer's field
      else if (data.type === 'presence') {
        frame.dispatchEvent(new CustomEvent('app-presence', { bubbles: true, detail: { cell: data.cell, at: data.at } }));
      }
      else if (data.type === 'restore-progress') pending.get(/** @type {number} */ (data.id))?.renewRestore?.();
      else if (pending.has(/** @type {number} */ (data.id))) {
        const task = /** @type {PendingRequest} */ (pending.get(/** @type {number} */ (data.id)));
        pending.delete(/** @type {number} */ (data.id));
        if (data.error) task.reject(Error(data.error));
        else task.resolve(data);
      }
    };
  }
  // A notebook's run goes to its window's kernel process (notebook-host.mjs).
  // The reply only reaches the document that asked.
  async function answerKernel(/** @type {MessagePort} */ active, /** @type {FrameMessage} */ { id, request: asked }) {
    const request = /** @type {{ pid?: unknown, named?: { pid?: unknown } } | null | undefined} */ (asked);
    if (typeof id !== 'string' || id.length > 64 || kernelRuns.has(id)) return;
    const answer = (/** @type {Record<string, unknown>} */ message) => { if (!closed && port === active) active.postMessage({ type: 'kernel-reply', id, ...message }); };
    if (!callbacks.kernel) return answer({ error: 'This window has no kernel.', code: 'kernel:none' });
    const stop = new AbortController();
    kernelRuns.set(id, stop);
    // What the running cell reports (pip's downloads) reaches the document before the result.
    const progress = (/** @type {unknown} */ value) => { if (!closed && port === active) active.postMessage({ type: 'kernel-progress', id, progress: value }); };
    const reqPid = typeof request?.pid === 'string' ? request.pid : (typeof request?.named?.pid === 'string' ? request.named.pid : null);
    if (reqPid) callbacks.onKernelPid?.(reqPid);
    try {
      const result = /** @type {{ kernel?: { pid?: unknown } } | null | undefined} */ (await callbacks.kernel(request, { signal: stop.signal, progress }));
      if (typeof result?.kernel?.pid === 'string') callbacks.onKernelPid?.(result.kernel.pid);
      answer({ result });
    }
    catch (thrown) {
      const error = /** @type {{ message?: unknown, code?: unknown, head?: unknown } | null | undefined} */ (thrown);
      answer({ error: String(error?.message ?? error).slice(0, 400), code: typeof error?.code === 'string' ? error.code : 'kernel:error',
        ...(error?.head ? { head: error.head } : null) });
    } finally { kernelRuns.delete(id); }
  }
  // Relay normalized pointer presence across the iframe boundary (pointer events inside a
  // sandboxed iframe never bubble to the parent .wm-body). When manual adapters also request
  // idle saves, attach the quiet-burst detector in the same snippet.
  frame.srcdoc = app.document + `<script>
    (() => {
      let cfg;
      try { cfg = JSON.parse(window.name); } catch { return; }
      if (!cfg || !cfg.protocol || !cfg.token || !cfg.origin) return;
      const {protocol, token, origin} = cfg;
      let raf = 0, pt = null;
      function sendPt(at) {
        try { parent.postMessage({protocol, token, type: 'pointer', at}, origin); } catch {}
      }
      function onPtr(event) {
        if (event.pointerType === 'touch' && event.type === 'pointermove' && !event.isPrimary) return;
        const w = innerWidth, h = innerHeight;
        if (!w || !h) return;
        const x = event.clientX / w, y = event.clientY / h;
        if (x < 0 || x > 1 || y < 0 || y > 1) return;
        pt = [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000];
        if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (pt) sendPt(pt); });
      }
      function onPtrLeave() {
        if (raf) { cancelAnimationFrame(raf); raf = 0; }
        pt = null;
        sendPt(null);
      }
      addEventListener('pointerenter', onPtr, {capture: true, passive: true});
      addEventListener('pointermove', onPtr, {capture: true, passive: true});
      addEventListener('pointerdown', onPtr, {capture: true, passive: true});
      document.documentElement?.addEventListener('pointerleave', onPtrLeave);
      addEventListener('blur', onPtrLeave);${callbacks.idle ? `
      let timer;
      function settle(event) {
        if (!event.isTrusted) return;
        clearTimeout(timer);
        const delay = event.type === 'pointerup' ? 80 : 450;
        timer = setTimeout(() => parent.postMessage({protocol,token,type:'idle'},origin), delay);
      }
      for (const type of ['keyup','pointerup','compositionend']) addEventListener(type,settle,true);
      for (const type of ['keydown','pointerdown','compositionstart']) addEventListener(type,()=>clearTimeout(timer),true);` : ''}
    })();
  </script>`;
  window.addEventListener('message', hello);
  observer.observe(document.documentElement, {attributes:true, attributeFilter:['data-theme']});
  appearance();
  stage.append(frame);
  return {
    frame,
    get path() { return currentPath; },
    /**
     * Ask the app to scroll to and mark `cell` (a 0-based index or a short id): resolves whether it
     * found it, false when the app cannot reveal parts or does not answer. A later ask replaces it.
     */
    reveal(/** @type {number | string} */ cell) {
      if (!validPart(cell)) return Promise.resolve(false);
      reveal?.settle(false);
      return new Promise(resolve => {
        const timer = setTimeout(() => { if (reveal === mine) reveal = null; resolve(false); }, 15000);
        const mine = reveal = { cell, settle: (/** @type {boolean} */ found) => { clearTimeout(timer); resolve(found); } };
        port?.postMessage({ type: 'reveal', cell });
      });
    },
    // Tell the app its window's seats (turn-seats.mjs frameSeats), when they changed
    seats(/** @type {unknown} */ list) {
      const text = JSON.stringify(list);
      if (text === seatsText) return;
      seatsText = text;
      seats = list;
      port?.postMessage({ type: 'seats', seats: list });
    },
    // Tell the app who signed each of its saved steps (frame-history.mjs), when that changed
    history(/** @type {unknown[]} */ entries) {
      const text = JSON.stringify(entries);
      if (text === historyText) return;
      historyText = text;
      history = entries;
      port?.postMessage({ type: 'history', entries });
    },
    // Push live shared kernel status updates directly into the notebook iframe (zero polling)
    kernelStatus(/** @type {unknown} */ status) {
      const text = JSON.stringify(status ?? null);
      if (text === kernelStatusText) return;
      kernelStatusText = text;
      kernelStatusVal = status ?? null;
      port?.postMessage({ type: 'kernel-status', status: kernelStatusVal });
    },
    /**
     * @param {'save' | 'restore' | 'perform'} type
     * @param {Uint8Array | null} [bytes]
     * @param {unknown} [expected]
     * @param {unknown} [command]
     */
    async request(type, bytes, expected, command) {
      if (!port) throw Error('Application is not ready.');
      if (expected != null && !guiDigest(expected)) throw Error('Invalid application observation.');
      if (type === 'restore') {
        guiCheckpointBytes(bytes);
        bytes = /** @type {Uint8Array} checked just above */ (bytes);
        if (!(bytes.buffer instanceof ArrayBuffer) || bytes.byteOffset || bytes.byteLength !== bytes.buffer.byteLength)
          bytes = new Uint8Array(bytes);
      } else if (type === 'perform') {
        command = guiCommand(command);
        if (!command) throw Error('Invalid application command.');
      } else if (type !== 'save') throw Error('Unknown application operation.');
      const id = ++sequence;
      const reply = await /** @type {Promise<FrameMessage>} */ (new Promise((resolve, reject) => {
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer;
        const renew = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            pending.delete(id);
            reject(Error('The app did not finish. Try again when it is idle.'));
          }, 30000);
        };
        renew();
        pending.set(id, {
          renewRestore: type === 'restore' ? renew : undefined,
          resolve(/** @type {FrameMessage} */ value) { clearTimeout(timer); resolve(value); },
          reject(/** @type {Error} */ error) { clearTimeout(timer); reject(error); },
        });
        try {
          /** @type {MessagePort} */ (port).postMessage({id, type, bytes, expected, command}, type === 'restore' ? [/** @type {ArrayBuffer} copied above otherwise */ (/** @type {Uint8Array} */ (bytes).buffer)] : []);
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      }));
      if (type !== 'save') return guiRestoreReply(reply, /** @type {string | null | undefined} the point's observation */ (expected));
      guiCheckpointBytes(reply.bytes);
      if (reply.action?.observed != null && !guiDigest(reply.action.observed))
        throw Error('Invalid application observation.');
      return reply;
    },
    destroy() {
      closed = true;
      reveal?.settle(false);
      reveal = null;
      // A notebook's comparisons go with its frame: their kernel forks end (notebook-host.mjs).
      if (callbacks.kernel) void Promise.resolve().then(() => callbacks.kernel?.({ op: 'end-comparisons' })).catch(() => {});
      observer.disconnect();
      window.removeEventListener('message', hello);
      detach();
      frame.remove();
    },
  };
}

// A single, opt-in, local-only frame. Until adoption it has no storage,
// history or room callbacks. The original branch ID, sandbox and private
// MessagePort survive the atomic move. Other browsers use the document cache.
/** @typedef {HTMLElement & { moveBefore(node: Node, child: Node | null): void }} MovingElement `moveBefore` keeps an iframe's document; not yet in the DOM types */
/** @type {{ app: FrameApp, branch: string, view: ReturnType<typeof createAppFrame>, adopt(stage: HTMLElement, handlers: FrameCallbacks): ReturnType<typeof createAppFrame> | null } | null | undefined} */
let prepared;
export function prepareAppFrame(/** @type {FrameApp} */ app) {
  if (!app.prestart || prepared || !(/** @type {MovingElement} */ (document.body))?.moveBefore) return;
  const branch = crypto.randomUUID();
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:0 auto auto 0;visibility:hidden;pointer-events:none';
  host.inert = true;
  document.body.append(host);
  /** @type {FrameMessage | null | undefined} */
  let ready;
  /** @type {FrameCallbacks} */
  const callbacks = {
    navigate() { ready = null; }, changed() {}, focus() {},
    ready(/** @type {FrameMessage} */ info) {
      ready = info;
      performance.mark('desktop.app-prepared',{detail:{id:app.id}});
    },
  };
  const view = createAppFrame(host, app, branch, undefined, callbacks);
  const expire = () => {
    if (prepared?.view !== view) return;
    prepared = null;
    view.destroy();
    host.remove();
  };
  const timer = setTimeout(expire, 60000);
  prepared = {app,branch,view,adopt(/** @type {HTMLElement} */ stage,/** @type {FrameCallbacks} */ handlers) {
    clearTimeout(timer);
    try {
      /** @type {MovingElement} */ (stage).moveBefore(view.frame,null);
    } catch {
      expire();
      return null;
    }
    prepared = null;
    host.remove();
    Object.assign(callbacks,handlers);
    if (ready) queueMicrotask(() => { if (ready && view.frame.isConnected) handlers.ready(ready); });
    return view;
  }};
}
export function preparedBranch(/** @type {FrameApp} */ app) {
  return prepared?.app === app ? prepared.branch : undefined;
}
