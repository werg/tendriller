// The fallback is always the independently retained checkpoint. Only actions
// with an explicit interpreter are run, in a separate instance of the same app.
import { fingerprint } from './app-saves.ts';
import { createAppFrame } from './app-frame.ts';
import type { AppFrame } from './app-frame.ts';
import type { SaveAction, SaveBranch, SaveEntry } from './app-saves.ts';
import type { CatalogApp } from './gui-catalog.ts';
import { compareGuiSuccessors, guiCommand, guiDigest, guiReplayPlan, replayGuiCommand } from '@tendriller/kit/helpers/gui-runtime';

/** The fields of a saved project document that `describeProject` reads. */
export interface ProjectDocument {
  documents?: { text: string; cursor: number; anchor: number }[];
  active?: number;
}

/** What an app says about the change it saved. */
export interface ActionInfo {
  scope?: string;
  summary?: string;
  observed?: unknown;
  executable?: boolean;
  command?: unknown;
}

const encode = (value: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(value);
const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

function describeProject(before: ProjectDocument, after: ProjectDocument): string | undefined {
  if (Array.isArray(before.documents) && Array.isArray(after.documents) && Number.isInteger(after.active)) {
    const n = after.active as number;
    if (before.documents.length !== after.documents.length) return 'Tabs · ' + after.documents.length;
    if (before.active !== n) return 'Switch to document ' + (n+1);
    const a = before.documents[n], b = after.documents[n];
    if (!a || !b) return undefined;
    const count = Array.from(b.text).length - Array.from(a.text).length;
    if (a.text === b.text) return b.cursor === b.anchor ? 'Cursor to ' + b.cursor : 'Select ' + Math.abs(b.cursor-b.anchor) + ' characters';
    return count ? (count > 0 ? 'Insert ' : 'Delete ') + Math.abs(count) +
      (Math.abs(count) === 1 ? ' character' : ' characters') : 'Replace text';
  }
  return undefined;
}

// A text splice works across toolkits and reconstitutes the exact serialized
// project, including changes a widget observer might not have seen.
export function spliceCommand(before: string, after: string): unknown[] | null {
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
function fieldChanges(a: unknown, b: unknown): [string, unknown[]] {
  const ops: unknown[] = [];
  function walk(x: unknown, y: unknown, path: (string | number)[]): void {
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
        walk((x as Record<string, unknown>)[key],(y as Record<string, unknown>)[key],path.concat(key));
      }
    } else {
      if (typeof y === 'object' && y !== null || typeof y === 'string' && y.length > 2048) throw Error('Large value');
      ops.push(['set',path,y]);
    }
  }
  walk(a,b,[]);
  return ['fields',ops];
}

function applyFields(text: string, ops: unknown[]): string {
  if (!Array.isArray(ops) || ops.length > 12) throw Error('Invalid project changes.');
  const data = JSON.parse(text) as Record<string, unknown>;
  // parsed JSON, checked below
  for (const [type,path,value,count,insert] of ops as [string, string[], unknown, number, string][]) {
    if (!Array.isArray(path) || !path.length || path.length > 16) throw Error('Invalid project path.');
    let node: Record<string, unknown> = data;
    for (const [i,key] of path.entries()) {
      if (!node || typeof node !== 'object' || typeof key !== 'string' ||
          ['__proto__','prototype','constructor','length'].includes(key) || !Object.hasOwn(node,key))
        throw Error('Unknown project field.');
      if (i !== path.length - 1) node = node[key] as Record<string, unknown>;
      else if (type === 'set' && (value === null || ['string','boolean','number'].includes(typeof value))) node[key] = value;
      else if (type === 'edit' && typeof node[key] === 'string') node[key] = splice(node[key], value as number, count, insert);
      else throw Error('Unknown project command.');
    }
  }
  return JSON.stringify(data);
}

function splice(text: string, start: number, count: number, insert: string): string {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) ||
      start < 0 || count < 0 || start + count > text.length || typeof insert !== 'string' ||
      insert.length > 2048) throw Error('Invalid project edit.');
  return text.slice(0,start) + insert + text.slice(start + count);
}

export async function reconstruct(bytes: Uint8Array, command: unknown[], digest: string): Promise<Uint8Array<ArrayBuffer>> {
  // a stored command, checked below
  const [op, ...args] = command as [string, ...unknown[]];
  const text = decode(bytes);
  if (op !== 'fields' && op !== 'splice') throw Error('Unknown project edit.');
  const result = encode(op === 'fields'
    ? applyFields(text, args[0] as unknown[])
    : splice(text, args[0] as number, args[1] as number, args[2] as string));
  if (await fingerprint(result) !== digest) throw Error('Project edit did not match.');
  return result;
}

export async function planAction(
  app: CatalogApp,
  info: ActionInfo | null | undefined,
  label: string,
  bytes: Uint8Array,
  /** the previous point, or its bytes: `load` reads them */
  previous: { length: number } | null | undefined,
  load: () => Promise<Uint8Array>,
): Promise<SaveAction> {
  const scope = info?.scope || (app.id === 'nethack' ? 'Native dungeon save' : 'Saved application state');
  const observed = info && guiDigest(info.observed) ? String(info.observed) : undefined;
  const action: SaveAction = {scope, summary:info?.summary || label, observed,
    kind:'snapshot', verdict:'saved', command:null};
  if (!previous) return {...action, summary:'Opened ' + app.title, start:app.id === 'fifteen' ? [] : null};
  const command = info?.executable && observed && guiCommand(info.command);
  if (command) {
    Object.assign(action, {kind:'input', command, verdict:'pending'});
  } else if (app.project === 'json' && bytes.length <= 2**21 && previous.length <= 2**21) {
    try {
      const old = await load();
      const a = decode(old), b = decode(bytes);
      const x = JSON.parse(a) as ProjectDocument, y = JSON.parse(b) as ProjectDocument;
      action.summary = (describeProject(x, y) || action.summary).slice(0,120);
      // a frame's bytes
      const digest = await fingerprint(bytes as Uint8Array<ArrayBuffer>);
      const candidates: (unknown[] | null)[] = [spliceCommand(a,b)];
      try { candidates.unshift(fieldChanges(x,y)); } catch { /* Structural change. */ }
      for (const candidate of candidates) {
        if (!candidate || encode(JSON.stringify(candidate)).length >= Math.min(bytes.length,2048)) continue;
        try {
          await reconstruct(old, candidate, digest);
          Object.assign(action, {kind:'edit', command: candidate, verdict:'exact'});
          break;
        } catch { /* Try the raw splice before falling back to the full save. */ }
      }
    } catch { /* Missing ancestor or binary format. Retain the independent snapshot. */ }
  }
  action.size = action.command ? encode(JSON.stringify(action.command)).length : 0;
  return action;
}

export function probesAvailable(app: CatalogApp): boolean {
  return ['controls','puzzle'].includes(app.runtime ?? '') || ['fifteen','nethack'].includes(app.id);
}

export function successorSteps(app: CatalogApp, record: SaveBranch, point: SaveEntry): { label: string; command: unknown[]; rejection?: string }[] {
  if (app.runtime === 'controls') {
    // Use up to three recorded control operations. Only the bounded control
    // interpreter in the opaque frame can apply them. Never synthesize clicks.
    const steps: { label: string; command: unknown[] }[] = [];
    let item: SaveEntry | undefined = point;
    const visited = new Set<string>();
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

export function verifyAction(
  stage: HTMLElement,
  app: CatalogApp,
  record: SaveBranch,
  point: SaveEntry,
  saves: { load(branch: SaveBranch, entry: SaveEntry, app: CatalogApp): Promise<Uint8Array> },
  complete: (verdict: string, evidence?: unknown) => void,
): () => void {
  let closed = false;
  const views: AppFrame[] = [];
  const waiting = new Set<(error: Error) => void>();
  const proxy = document.createElement('div');
  proxy.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
  proxy.style.width = Math.max(320,stage.clientWidth) + 'px';
  proxy.style.height = Math.max(300,stage.clientHeight) + 'px';
  document.body.append(proxy);
  const timer = setTimeout(() => finish('fallback'), 45000);
  function close(): void {
    closed = true;
    clearTimeout(timer);
    for (const stop of waiting) stop(Error('Verification interrupted.'));
    waiting.clear();
    for (const view of views) view.destroy();
    proxy.remove();
  }
  function finish(verdict: string, evidence?: unknown): void {
    if (closed) return;
    close();
    complete(verdict,evidence);
  }
  function open(entry: SaveEntry, bytes: Uint8Array): Promise<{ view: AppFrame; reply: { observed?: unknown } }> {
    return new Promise((resolve,reject) => {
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
    });
  }
  async function verify(): Promise<void> {
    const action = point.action as SaveAction; // a failure ends as 'fallback'
    const input = action.kind === 'input';
    // guiReplayPlan refuses a missing start
    const start = (input ? record.entries.find(entry => entry.id === point.parent) : point) as SaveEntry;
    const plan = input && guiReplayPlan(start, point);
    if (input && !plan) throw Error('Missing replayable starting point.');
    const origin = await open(start,await saves.load(record,start,app));
    const result = input ? await replayGuiCommand(origin.view, plan as { command: unknown[]; observed: string }) : origin.reply;
    if (result.observed !== action.observed) { finish('fallback'); return; }
    if (input && probesAvailable(app)) {
      const bytes = await saves.load(record,point,app);
      const steps = successorSteps(app,record,point);
      const target = await open(point,bytes);
      // a point to verify has an observed digest
      const evidence = await compareGuiSuccessors(origin.view,target.view,steps,action.observed as string);
      finish(evidence.mismatch ? 'fallback' : 'matched',evidence);
    } else finish('matched');
  }
  void verify().catch(() => finish('fallback'));
  return close;
}

// A link only describes legal-number tile targets in the bundled demo.
// No app URL, document data, branch credential or raw events appear in it.
export function tilePath(entries: SaveEntry[], index: number): unknown[] | null {
  const tiles: unknown[] = [];
  for (let point: SaveEntry | undefined = entries[index]; point && tiles.length <= 47; point = entries.find(e => e.id === point?.parent)) {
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
