// An iframe owns one private MessagePort per loaded document. A request can
// only complete on the port where it originated, even across a navigation.
import { guiCheckpointBytes, guiCommand, guiDigest, guiRestoreReply } from '@tendriller/kit/helpers/gui-runtime';
import type { ActionInfo } from './app-actions.ts';

export { builtin } from './app-assets.ts';

/** A part of an app a link can name: a 0-based index or a short id (the bridge's own rule). */
export const validPart = (cell: unknown): cell is number | string =>
  (Number.isSafeInteger(cell) && (cell as number) >= 0) || (typeof cell === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(cell));

/** The frame's accessible name: the app, then the document's own title when it adds something. */
export function frameTitle(appTitle: string, documentTitle: unknown): string {
  const own = String(documentTitle ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  return !own || own.toLowerCase() === appTitle.toLowerCase() ? appTitle
    : own.toLowerCase().includes(appTitle.toLowerCase()) ? own : `${appTitle}: ${own}`;
}

/** A bundled application: its HTML document and title. */
export interface FrameApp {
  id?: string;
  title: string;
  document?: string;
  prestart?: boolean;
}

/** Where an app's frame reports to. `idle` asks for a save after a quiet burst of input. */
export interface FrameCallbacks {
  focus(): unknown;
  /** the frame loaded a new document */
  navigate(): unknown;
  ready(info: FrameMessage): unknown;
  changed(): unknown;
  idle?(): unknown;
  link?(cell: number | string): unknown;
  seat?(slot: number, join: boolean): unknown;
  kernel?(request: unknown, options?: { signal: AbortSignal; progress: (value: unknown) => void }): unknown;
  onKernelPid?(pid: string): unknown;
}

/** What an app posts on its port. Each field is what its `type` carries, checked where it is read. */
export interface FrameMessage {
  type?: string;
  /** a request's number, or a kernel run's name */
  id?: number | string;
  cell?: number | string;
  manual?: boolean;
  found?: unknown;
  slot?: number;
  join?: unknown;
  title?: unknown;
  at?: unknown;
  error?: string;
  request?: unknown;
  restored?: unknown;
  observed?: string;
  /** how a ready app keeps its state */
  mode?: string;
  bytes?: Uint8Array<ArrayBuffer>;
  action?: ActionInfo;
}

/** A mounted app. `request` answers with what the app replied; `save` replies carry its bytes. */
export interface AppFrame {
  frame: HTMLIFrameElement;
  readonly path: string | null | undefined;
  reveal(cell: number | string): Promise<unknown>;
  seats(list: unknown): void;
  history(entries: unknown[]): void;
  kernelStatus(status: unknown): void;
  request(type: 'save' | 'restore' | 'perform', bytes?: Uint8Array | null, expected?: unknown, command?: unknown): Promise<FrameMessage>;
  destroy(): void;
}

interface PendingRequest {
  resolve(reply: FrameMessage): void;
  reject(error: Error): void;
  renewRestore?: () => void;
}

export function createAppFrame(
  stage: HTMLElement,
  app: FrameApp,
  branch: string,
  path: string | null | undefined,
  callbacks: FrameCallbacks,
): AppFrame {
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
    port?.postMessage({ type: 'presence', viewers: (event as CustomEvent).detail });
  });
  frame.sandbox = 'allow-scripts allow-downloads';
  const pending = new Map<number, PendingRequest>();
  const kernelRuns = new Map<string, AbortController>();
  let port: MessagePort | null | undefined;
  let manual = false, sequence = 0, closed = false, currentPath = path;
  let history: unknown[] | null = null;
  let historyText = ''; // frame-history.mjs: the last history told to the app
  let seats: unknown = null;
  let seatsText = ''; // turn-seats.mjs frameSeats: the window's seats, told to the app
  let kernelStatusVal: unknown = null;
  let kernelStatusText = ''; // live push kernel-status for notebook iframes
  // A link to a part of the app (a notebook cell) asks the app to reveal it: sent once the app's
  // document has a port, answered by `revealed` with whether the app found it (bridge.mjs)
  let reveal: { cell: number | string; settle(found: boolean): void } | null = null;
  function appearance(): void {
    frame.style.colorScheme = theme() || 'normal';
    port?.postMessage({type:'appearance', theme:theme()});
  }
  const observer = new MutationObserver(appearance);
  function detach(): void {
    for (const run of kernelRuns.values()) run.abort();
    port?.close();
    port = null;
    for (const task of pending.values()) task.reject(Error('Window changed during the operation.'));
    pending.clear();
  }
  function hello(event: MessageEvent): void {
    if (closed || event.source !== frame.contentWindow || event.origin !== origin ||
        event.data?.protocol !== protocol || event.data.token !== token) return;
    if (event.data.type === 'idle') {
      if (port && manual) callbacks.idle?.();
      return;
    }
    if (event.data.type === 'pointer') {
      const raw = event.data.at as unknown;
      if (raw === null) {
        frame.dispatchEvent?.(new CustomEvent('app-presence', { bubbles: true, detail: { at: null, surface: 'body' } }));
        return;
      }
      if (Array.isArray(raw) && raw.length === 2 && raw.every((n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)) {
        let bx = raw[0] as number, by = raw[1] as number;
        const body = frame.closest?.('.wm-body');
        if (body && typeof frame.getBoundingClientRect === 'function' && typeof body.getBoundingClientRect === 'function') {
          const fRect = frame.getBoundingClientRect();
          const bRect = body.getBoundingClientRect();
          if (fRect.width > 0 && fRect.height > 0 && bRect.width > 0 && bRect.height > 0) {
            bx = Math.max(0, Math.min(1, (fRect.left - bRect.left + bx * fRect.width) / bRect.width));
            by = Math.max(0, Math.min(1, (fRect.top - bRect.top + by * fRect.height) / bRect.height));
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
    const active = event.ports[0];
    if (!active) return;
    port = active;
    appearance();
    if (history) active.postMessage({ type: 'history', entries: history });
    if (seats) active.postMessage({ type: 'seats', seats });
    if (kernelStatusVal) active.postMessage({ type: 'kernel-status', status: kernelStatusVal });
    if (reveal) active.postMessage({ type: 'reveal', cell: reveal.cell });
    active.onmessage = ({ data }: MessageEvent<FrameMessage | null>) => {
      if (closed || port !== active || !data) return;
      if (data.type === 'kernel') { void answerKernel(active, data); return; }
      if (data.type === 'kernel-abort') { kernelRuns.get(data.id as string)?.abort(); return; }
      if (data.type === 'ready') { manual = !!data.manual; callbacks.ready(data); }
      else if (data.type === 'changed') callbacks.changed();
      else if (data.type === 'revealed') {
        if (reveal && data.cell === reveal.cell) { const done = reveal; reveal = null; done.settle(data.found === true); }
      }
      // The app asks for a link to one of its parts; the Desktop builds and copies it
      else if (data.type === 'link') { if (validPart(data.cell)) callbacks.link?.(data.cell); }
      else if (data.type === 'focus') callbacks.focus();
      // The app asks to take or leave a seat (Chess's White and Black); the Desktop writes setSeat
      else if (data.type === 'seat') {
        if (Number.isSafeInteger(data.slot) && typeof data.join === 'boolean' && callbacks.seat)
          void Promise.resolve(callbacks.seat(data.slot as number, data.join)).then(
            () => active.postMessage({ type: 'seat-done', slot: data.slot, join: data.join }),
            (error: unknown) => active.postMessage({ type: 'seat-done', slot: data.slot, join: data.join, error: String((error as Error | undefined)?.message ?? error).slice(0, 160) }));
      }
      // The app document's own title names the frame for screen readers (bridge.mjs label()); the
      // title attribute stays the app's name, which code and tests select frames by
      else if (data.type === 'label') frame.setAttribute('aria-label', frameTitle(app.title, data.title));
      // The app's own live presence (an exact board cell, a notebook cell): it bubbles to the
      // window's presence (presence-ui.mjs), which checks it like any peer's field
      else if (data.type === 'presence') {
        frame.dispatchEvent(new CustomEvent('app-presence', { bubbles: true, detail: { cell: data.cell, at: data.at } }));
      }
      else if (data.type === 'restore-progress') pending.get(data.id as number)?.renewRestore?.();
      else if (pending.has(data.id as number)) {
        const task = pending.get(data.id as number) as PendingRequest;
        pending.delete(data.id as number);
        if (data.error) task.reject(Error(data.error));
        else task.resolve(data);
      }
    };
  }
  // A notebook's run goes to its window's kernel process (notebook-host.mjs).
  // The reply only reaches the document that asked.
  async function answerKernel(active: MessagePort, { id, request: asked }: FrameMessage): Promise<void> {
    const request = asked as { pid?: unknown; named?: { pid?: unknown } } | null | undefined;
    if (typeof id !== 'string' || id.length > 64 || kernelRuns.has(id)) return;
    const answer = (message: Record<string, unknown>) => { if (!closed && port === active) active.postMessage({ type: 'kernel-reply', id, ...message }); };
    if (!callbacks.kernel) { answer({ error: 'This window has no kernel.', code: 'kernel:none' }); return; }
    const stop = new AbortController();
    kernelRuns.set(id, stop);
    // What the running cell reports (pip's downloads) reaches the document before the result.
    const progress = (value: unknown) => { if (!closed && port === active) active.postMessage({ type: 'kernel-progress', id, progress: value }); };
    const reqPid = typeof request?.pid === 'string' ? request.pid : (typeof request?.named?.pid === 'string' ? request.named.pid : null);
    if (reqPid) callbacks.onKernelPid?.(reqPid);
    try {
      const result = await callbacks.kernel(request, { signal: stop.signal, progress }) as { kernel?: { pid?: unknown } } | null | undefined;
      if (typeof result?.kernel?.pid === 'string') callbacks.onKernelPid?.(result.kernel.pid);
      answer({ result });
    }
    catch (thrown) {
      const error = thrown as { message?: unknown; code?: unknown; head?: unknown } | null | undefined;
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
    reveal(cell: number | string): Promise<boolean> {
      if (!validPart(cell)) return Promise.resolve(false);
      reveal?.settle(false);
      return new Promise(resolve => {
        const timer = setTimeout(() => { if (reveal === mine) reveal = null; resolve(false); }, 15000);
        const mine = reveal = { cell, settle: (found: boolean) => { clearTimeout(timer); resolve(found); } };
        port?.postMessage({ type: 'reveal', cell });
      });
    },
    // Tell the app its window's seats (turn-seats.mjs frameSeats), when they changed
    seats(list: unknown): void {
      const text = JSON.stringify(list);
      if (text === seatsText) return;
      seatsText = text;
      seats = list;
      port?.postMessage({ type: 'seats', seats: list });
    },
    // Tell the app who signed each of its saved steps (frame-history.mjs), when that changed
    history(entries: unknown[]): void {
      const text = JSON.stringify(entries);
      if (text === historyText) return;
      historyText = text;
      history = entries;
      port?.postMessage({ type: 'history', entries });
    },
    // Push live shared kernel status updates directly into the notebook iframe (zero polling)
    kernelStatus(status: unknown): void {
      const text = JSON.stringify(status ?? null);
      if (text === kernelStatusText) return;
      kernelStatusText = text;
      kernelStatusVal = status ?? null;
      port?.postMessage({ type: 'kernel-status', status: kernelStatusVal });
    },
    async request(type: 'save' | 'restore' | 'perform', bytes?: Uint8Array | null, expected?: unknown, command?: unknown): Promise<FrameMessage> {
      if (!port) throw Error('Application is not ready.');
      if (expected != null && !guiDigest(expected)) throw Error('Invalid application observation.');
      let payload: Uint8Array<ArrayBuffer> | null | undefined = bytes as Uint8Array<ArrayBuffer> | null | undefined;
      if (type === 'restore') {
        guiCheckpointBytes(bytes);
        const checked = bytes as Uint8Array;
        if (!(checked.buffer instanceof ArrayBuffer) || checked.byteOffset || checked.byteLength !== checked.buffer.byteLength)
          payload = new Uint8Array(checked);
        else payload = checked as Uint8Array<ArrayBuffer>;
      } else if (type === 'perform') {
        command = guiCommand(command);
        if (!command) throw Error('Invalid application command.');
      } else if (type !== 'save') throw Error('Unknown application operation.');
      const id = ++sequence;
      const activePort = port;
      const reply = await new Promise<FrameMessage>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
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
          resolve(value: FrameMessage) { clearTimeout(timer); resolve(value); },
          reject(error: Error) { clearTimeout(timer); reject(error); },
        });
        try {
          activePort.postMessage(
            {id, type, bytes: payload, expected, command},
            type === 'restore' ? [(payload as Uint8Array<ArrayBuffer>).buffer] : [],
          );
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error);
        }
      });
      if (type !== 'save') return guiRestoreReply(reply, expected as string | null | undefined) as FrameMessage;
      guiCheckpointBytes(reply.bytes);
      if (reply.action?.observed != null && !guiDigest(reply.action.observed))
        throw Error('Invalid application observation.');
      return reply;
    },
    destroy(): void {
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
/** `moveBefore` keeps an iframe's document; not yet in the DOM types */
type MovingElement = HTMLElement & { moveBefore(node: Node, child: Node | null): void };

let prepared: {
  app: FrameApp;
  branch: string;
  view: AppFrame;
  adopt(stage: HTMLElement, handlers: FrameCallbacks): AppFrame | null;
} | null | undefined;

export function prepareAppFrame(app: FrameApp): void {
  if (!app.prestart || prepared || !(document.body as MovingElement)?.moveBefore) return;
  const branch = crypto.randomUUID();
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:0 auto auto 0;visibility:hidden;pointer-events:none';
  host.inert = true;
  document.body.append(host);
  let ready: FrameMessage | null | undefined;
  const callbacks: FrameCallbacks = {
    navigate() { ready = null; }, changed() {}, focus() {},
    ready(info: FrameMessage) {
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
  prepared = {app,branch,view,adopt(stage: HTMLElement, handlers: FrameCallbacks) {
    clearTimeout(timer);
    try {
      (stage as MovingElement).moveBefore(view.frame,null);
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

export function preparedBranch(app: FrameApp): string | undefined {
  return prepared?.app === app ? prepared.branch : undefined;
}
