// An iframe owns one private MessagePort per loaded document. A request can
// only complete on the port where it originated, even across a navigation.
import { fingerprint } from './app-saves.mjs';

let bundled;
export async function builtin() {
  if (!bundled) bundled = (async () => {
    const response = await fetch(new URL('./fifteen.json', import.meta.url));
    if (!response.ok) throw Error('Fifteen is missing from this Desktop build.');
    const {digest, data} = await response.json();
    const gzip = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const stream = new Blob([gzip]).stream().pipeThrough(new DecompressionStream('gzip'));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (await fingerprint(bytes) !== digest) throw Error('The bundled app failed its integrity check.');
    return {id: 'fifteen', title: 'Fifteen', build: digest, document: new TextDecoder().decode(bytes)};
  })().catch(error => { bundled = null; throw error; });
  return bundled;
}

export function createAppFrame(stage, app, branch, path, callbacks) {
  const frame = document.createElement('iframe');
  const token = crypto.randomUUID();
  const protocol = 'chronolog-desktop/1';
  const origin = app.document ? 'null' : new URL(app.src).origin;
  if (!app.document && origin === location.origin) throw Error('This app needs a separate origin.');
  frame.name = JSON.stringify({ protocol, token, branch, origin: location.origin });
  frame.title = app.title;
  frame.referrerPolicy = 'no-referrer';
  frame.sandbox = app.document ? 'allow-scripts allow-downloads' :
    'allow-scripts allow-same-origin allow-downloads allow-modals';
  const pending = new Map();
  let port, sequence = 0, closed = false, currentPath = path;
  function detach() {
    port?.close();
    port = null;
    for (const task of pending.values()) task.reject(Error('Window changed during the operation.'));
    pending.clear();
  }
  function hello(event) {
    if (closed || event.source !== frame.contentWindow || event.origin !== origin ||
        event.data?.protocol !== protocol || event.data.token !== token || event.ports.length !== 1) return;
    const route = app.document ? '/' : event.data.path;
    if (typeof route !== 'string' || !/^\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]*$/.test(route)) return;
    currentPath = route;
    detach();
    callbacks.navigate();
    const active = port = event.ports[0];
    active.onmessage = ({ data }) => {
      if (closed || port !== active || !data) return;
      if (data.type === 'ready') callbacks.ready(data);
      else if (data.type === 'changed') callbacks.changed();
      else if (data.type === 'focus') callbacks.focus();
      else if (pending.has(data.id)) {
        const task = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) task.reject(Error(data.error));
        else task.resolve(data);
      }
    };
  }
  if (app.document) frame.srcdoc = app.document;
  else {
    const url = new URL(path || app.src, app.src);
    if (url.origin !== origin) throw Error('Checkpoint route changed origin.');
    frame.src = url.href;
  }
  window.addEventListener('message', hello);
  stage.append(frame);
  return {
    frame,
    get path() { return currentPath; },
    request(type, bytes) {
      if (!port) return Promise.reject(Error('Application is not ready.'));
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error('The app did not finish. Try again when it is idle.'));
        }, 30000);
        pending.set(id, {
          resolve(value) { clearTimeout(timer); resolve(value); },
          reject(error) { clearTimeout(timer); reject(error); },
        });
        port.postMessage({id, type, bytes}, bytes ? [bytes.buffer] : []);
      });
    },
    destroy() {
      closed = true;
      window.removeEventListener('message', hello);
      detach();
      frame.remove();
    },
  };
}
