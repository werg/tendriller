// The fallback is always the independently retained checkpoint. Only actions
// with an explicit interpreter are run, in a separate instance of the same app.
import { fingerprint } from './app-saves.mjs';
import { createAppFrame } from './app-frame.mjs';
import { compareGuiSuccessors, guiCommand, guiDigest, guiReplayPlan, replayGuiCommand } from '@tendriller/kit/helpers/gui-runtime';

/** The fields of a saved project document that `describeProject` reads. @typedef {{ documents?: { text: string, cursor: number, anchor: number }[], active?: number }} ProjectDocument */
/** What an app says about the change it saved. @typedef {{ scope?: string, summary?: string, observed?: unknown, executable?: boolean, command?: unknown }} ActionInfo */

const encode = (/** @type {string} */ value) => new TextEncoder().encode(value);
const decode = (/** @type {Uint8Array} */ bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

function describeProject(/** @type {ProjectDocument} */ before, /** @type {ProjectDocument} */ after) {
  if (Array.isArray(before.documents) && Array.isArray(after.documents) && Number.isInteger(after.active)) {
    const n = /** @type {number} */ (after.active);
    if (before.documents.length !== after.documents.length) return 'Tabs · ' + after.documents.length;
    if (before.active !== n) return 'Switch to document ' + (n+1);
    const a = before.documents[n], b = after.documents[n];
    const count = Array.from(b.text).length - Array.from(a.text).length;
    if (a.text === b.text) return b.cursor === b.anchor ? 'Cursor to ' + b.cursor : 'Select ' + Math.abs(b.cursor-b.anchor) + ' characters';
    return count ? (count > 0 ? 'Insert ' : 'Delete ') + Math.abs(count) +
      (Math.abs(count) === 1 ? ' character' : ' characters') : 'Replace text';
  }
}

// A text splice works across toolkits and reconstitutes the exact serialized
// project, including changes a widget observer might not have seen.
export function spliceCommand(/** @type {string} */ before, /** @type {string} */ after) {
  let start = 0, end = 0;
  const n = Math.min(before.length, after.length);
  while (start < n && before[start] === after[start]) start++;
  while (end < n - start && before[before.length-1-end] === after[after.length-1-end]) end++;
  if (after.length - start - end > 2048) return null;
  const command = ['splice', start, before.length - start - end, after.slice(start, after.length - end)];
  return JSON.stringify(command).length < after.length ? command : null;
}

// Named property updates or text edits. Keep the vocabulary deliberately
// small. The interpreter can only update existing fields in a parsed document.
function fieldChanges(/** @type {unknown} */ a, /** @type {unknown} */ b) {
  /** @type {unknown[]} */
  const ops = [];
  function walk(/** @type {unknown} */ x,/** @type {unknown} */ y,/** @type {(string | number)[]} */ path) {
    if (Object.is(x,y)) return;
    if (path.length > 16 || ops.length >= 12) throw Error('Large project change');
    if (typeof x === 'string' && typeof y === 'string') {
      const edit = spliceCommand(x,y);
      if (edit) { ops.push(['edit',path,...edit.slice(1)]); return; }
    }
    if (x && y && typeof x === 'object' && typeof y === 'object' &&
        Array.isArray(x) === Array.isArray(y) && Object.keys(x).length === Object.keys(y).length) {
      for (const key of Object.keys(x)) {
        if (!Object.hasOwn(y,key)) throw Error('Field set changed');
        walk(/** @type {Record<string, unknown>} */ (x)[key],/** @type {Record<string, unknown>} */ (y)[key],path.concat(key));
      }
    } else {
      if (typeof y === 'object' && y !== null || typeof y === 'string' && y.length > 2048) throw Error('Large value');
      ops.push(['set',path,y]);
    }
  }
  walk(a,b,[]);
  return ['fields',ops];
}

function applyFields(/** @type {string} */ text,/** @type {unknown[]} */ ops) {
  if (!Array.isArray(ops) || ops.length > 12) throw Error('Invalid project changes.');
  const data = JSON.parse(text);
  for (const [type,path,value,count,insert] of /** @type {[string, string[], unknown, number, string][]} parsed JSON, checked below */ (ops)) {
    if (!Array.isArray(path) || !path.length || path.length > 16) throw Error('Invalid project path.');
    let node = data;
    for (const [i,key] of path.entries()) {
      if (!node || typeof node !== 'object' || typeof key !== 'string' ||
          ['__proto__','prototype','constructor','length'].includes(key) || !Object.hasOwn(node,key))
        throw Error('Unknown project field.');
      if (i !== path.length - 1) node = node[key];
      else if (type === 'set' && (value === null || ['string','boolean','number'].includes(typeof value))) node[key] = value;
      else if (type === 'edit' && typeof node[key] === 'string') node[key] = splice(node[key],/** @type {number} splice checks it */ (value),count,insert);
      else throw Error('Unknown project command.');
    }
  }
  return JSON.stringify(data);
}

function splice(/** @type {string} */ text,/** @type {number} */ start,/** @type {number} */ count,/** @type {string} */ insert) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) ||
      start < 0 || count < 0 || start + count > text.length || typeof insert !== 'string' ||
      insert.length > 2048) throw Error('Invalid project edit.');
  return text.slice(0,start) + insert + text.slice(start + count);
}

export async function reconstruct(/** @type {Uint8Array} */ bytes, /** @type {unknown[]} */ command, /** @type {string} */ digest) {
  const [op, ...args] = /** @type {[string, ...unknown[][]]} a stored command, checked below */ (command);
  const text = decode(bytes);
  if (op !== 'fields' && op !== 'splice') throw Error('Unknown project edit.');
  const result = encode(op === 'fields' ? applyFields(text,args[0]) : splice(text,.../** @type {[number, number, string]} */ (/** @type {unknown[]} */ (args))));
  if (await fingerprint(result) !== digest) throw Error('Project edit did not match.');
  return result;
}

export async function planAction(/** @type {import('./gui-catalog.mjs').CatalogApp} */ app, /** @type {ActionInfo | null | undefined} */ info, /** @type {string} */ label, /** @type {Uint8Array} */ bytes, /** @type {{ length: number } | null | undefined} the previous point, or its bytes: `load` reads them */ previous, /** @type {() => Promise<Uint8Array>} */ load) {
  const scope = info?.scope || (app.id === 'nethack' ? 'Native dungeon save' : 'Saved application state');
  const observed = info && guiDigest(info.observed) ? String(info.observed) : undefined;
  /** @type {import('./app-saves.mjs').SaveAction} */
  const action = {scope, summary:info?.summary || label, observed,
    kind:'snapshot', verdict:'saved', command:null};
  if (!previous) return {...action, summary:'Opened ' + app.title, start:app.id === 'fifteen' ? [] : null};
  const command = info?.executable && observed && guiCommand(info.command);
  if (command) {
    Object.assign(action, {kind:'input', command, verdict:'pending'});
  } else if (app.project === 'json' && bytes.length <= 2**21 && previous.length <= 2**21) {
    try {
      const old = await load();
      const a = decode(old), b = decode(bytes);
      const x = JSON.parse(a), y = JSON.parse(b);
      action.summary = (describeProject(x, y) || action.summary).slice(0,120);
      const digest = await fingerprint(/** @type {Uint8Array<ArrayBuffer>} a frame's bytes */ (bytes));
      /** @type {(unknown[] | null)[]} */
      const candidates = [spliceCommand(a,b)];
      try { candidates.unshift(fieldChanges(x,y)); } catch { /* Structural change. */ }
      for (const command of candidates) {
        if (!command || encode(JSON.stringify(command)).length >= Math.min(bytes.length,2048)) continue;
        try {
          await reconstruct(old, command, digest);
          Object.assign(action, {kind:'edit', command, verdict:'exact'});
          break;
        } catch { /* Try the raw splice before falling back to the full save. */ }
      }
    } catch { /* Missing ancestor or binary format. Retain the independent snapshot. */ }
  }
  action.size = action.command ? encode(JSON.stringify(action.command)).length : 0;
  return action;
}

export function probesAvailable(/** @type {import('./gui-catalog.mjs').CatalogApp} */ app) {
  return ['controls','puzzle'].includes(app.runtime ?? '') || ['fifteen','nethack'].includes(app.id);
}

export function successorSteps(/** @type {import('./gui-catalog.mjs').CatalogApp} */ app, /** @type {import('./app-saves.mjs').SaveBranch} */ record, /** @type {import('./app-saves.mjs').SaveEntry} */ point) {
  if (app.runtime === 'controls') {
    // Use up to three recorded control operations. Only the bounded control
    // interpreter in the opaque frame can apply them. Never synthesize clicks.
    const steps = [];
    /** @type {import('./app-saves.mjs').SaveEntry | undefined} */
    let item = point;
    const visited = new Set();
    while (item && steps.length < 3 && !visited.has(item.id)) {
      visited.add(item.id);
      const command = item.action?.kind === 'input' && guiCommand(item.action.command);
      if (command) steps.unshift({ label:'Replay control ' + (steps.length + 1), command });
      item = record.entries.find(p => p.id === item?.parent && p.path === point.path);
    }
    return steps;
  }
  if (app.id === 'fifteen') return [
    {label:'Undo a move',command:['menu','undo']},
    {label:'Redo a move',command:['menu','redo']},
    {label:'Refuse an invalid tile',command:['slide',255],rejection:'That tile cannot slide'},
  ];
  if (app.runtime === 'puzzle') return [
    {label:'Undo a move',command:['menu','undo']},
    {label:'Redo a move',command:['menu','redo']},
  ];
  if (app.id === 'nethack') return [{label:'Wait one turn',command:['turns','.']}];
  return [];
}

export function verifyAction(/** @type {HTMLElement} */ stage, /** @type {import('./gui-catalog.mjs').CatalogApp} */ app, /** @type {import('./app-saves.mjs').SaveBranch} */ record, /** @type {import('./app-saves.mjs').SaveEntry} */ point, /** @type {{ load(branch: import('./app-saves.mjs').SaveBranch, entry: import('./app-saves.mjs').SaveEntry, app: import('./gui-catalog.mjs').CatalogApp): Promise<Uint8Array> }} */ saves, /** @type {(verdict: string, evidence?: unknown) => void} */ complete) {
  let closed = false;
  /** @type {ReturnType<typeof createAppFrame>[]} */
  const views = [];
  const waiting = new Set();
  const proxy = document.createElement('div');
  proxy.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
  proxy.style.width = Math.max(320,stage.clientWidth) + 'px';
  proxy.style.height = Math.max(300,stage.clientHeight) + 'px';
  document.body.append(proxy);
  const timer = setTimeout(() => finish('fallback'), 45000);
  function close() {
    closed = true;
    clearTimeout(timer);
    for (const stop of waiting) stop(Error('Verification interrupted.'));
    waiting.clear();
    for (const view of views) view.destroy();
    proxy.remove();
  }
  /**
   * @param {string} verdict
   * @param {unknown} [evidence]
   */
  function finish(verdict, evidence) {
    if (closed) return;
    close();
    complete(verdict,evidence);
  }
  function open(/** @type {import('./app-saves.mjs').SaveEntry} */ entry, /** @type {Uint8Array} */ bytes) {
    return /** @type {Promise<{ view: ReturnType<typeof createAppFrame>, reply: { observed?: unknown } }>} */ (new Promise((resolve,reject) => {
      if (closed) { reject(Error('Verification interrupted.')); return; }
      waiting.add(reject);
      const view = createAppFrame(proxy, app, crypto.randomUUID(), entry.path, {
        focus() {}, navigate() {}, changed() {}, async ready() {
          try {
            if (view.path !== entry.path) throw Error('Wrong application route.');
            const reply = await view.request('restore',bytes,entry.action?.observed);
            resolve({view,reply});
          } catch (error) { reject(error); }
          finally { waiting.delete(reject); }
        },
      });
      views.push(view);
      view.frame.style.cssText = 'height:100%;width:100%;border:0;position:absolute;inset:0;opacity:0';
      view.frame.title = 'Checking ' + app.title;
      view.frame.inert = true;
    }));
  }
  async function verify() {
    const action = /** @type {import('./app-saves.mjs').SaveAction} */ (point.action); // a failure ends as 'fallback'
    const input = action.kind === 'input';
    const start = /** @type {import('./app-saves.mjs').SaveEntry} guiReplayPlan refuses a missing one */ (input ? record.entries.find((/** @type {import('./app-saves.mjs').SaveEntry} */ entry) => entry.id === point.parent) : point);
    const plan = input && guiReplayPlan(start, point);
    if (input && !plan) throw Error('Missing replayable starting point.');
    const origin = await open(start,await saves.load(record,start,app));
    const result = input ? await replayGuiCommand(origin.view,/** @type {{ command: unknown[], observed: string }} */ (plan)) : origin.reply;
    if (result.observed !== action.observed) { finish('fallback'); return; }
    if (input && probesAvailable(app)) {
      const bytes = await saves.load(record,point,app);
      const steps = successorSteps(app,record,point);
      const target = await open(point,bytes);
      const evidence = await compareGuiSuccessors(origin.view,target.view,steps,/** @type {string} a point to verify has one */ (action.observed));
      finish(evidence.mismatch ? 'fallback' : 'matched',evidence);
    } else finish('matched');
  }
  void verify().catch(() => finish('fallback'));
  return close;
}

// A link only describes legal-number tile targets in the bundled demo.
// No app URL, document data, branch credential or raw events appear in it.
export function tilePath(/** @type {import('./app-saves.mjs').SaveEntry[]} */ entries, /** @type {number} */ index) {
  const tiles = [];
  for (let /** @type {import('./app-saves.mjs').SaveEntry | undefined} */ point = entries[index]; point && tiles.length <= 47; point = entries.find(e => e.id === point?.parent)) {
    const a = point.action;
    if (a?.start) {
      const result = [...a.start, ...tiles.reverse()];
      return result.length && result.length <= 47 ? result : null;
    }
    if (a?.verdict !== 'matched' || a.command?.[0] !== 'slide') break;
    tiles.push(a.command[1]);
  }
  return null;
}
