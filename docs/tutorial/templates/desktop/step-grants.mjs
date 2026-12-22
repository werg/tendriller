import { grantWasiProgram, auditWasiCommand } from '@tendriller/kit/helpers/derived-binding';
import { inspectPackage } from './portable-apps.mjs';
import { linkStep } from '@tendriller/kit/helpers/step-link';
import { stepSource } from './step-program.mjs';

export async function grantStep(app, bytes) {
  const { module, length, build, width, height, stateBytes, buttons } = await inspectPackage(bytes);
  const program = linkStep(module, length);
  return grantWasiProgram(app, {
    domain: app.session.domainOfTopic('wm'),
    topic: 'runs',
    source: stepSource,
    key: build,
    program,
    metadata: { width, height, stateBytes, buttons },
    maxFuel: 100_000_000,
    maxMemoryBytes: 3 * 65536,
  });
}

export async function auditStep(app, { id, point }) {
  const view = await app.readView();
  try {
    const win = (await view.query('wm', { query: 'wm', arguments: {} })).windows[id];
    const current = win?.points.at(-1),
      previous = win?.points.at(-2);
    if (
      !current?.action?.command ||
      current.id !== point ||
      (current.parent && previous?.id !== current.parent)
    )
      throw Error('Action no longer available.');
    const prior = current.parent
      ? await view.query('wm', { query: 'image', arguments: { id, point: previous.id } })
      : '';
    const input = btoa(String.fromCharCode(...current.action.command.map((n) => n & 255))) + prior;
    return await auditWasiCommand(app, 'runs', win.build, current.execution, input);
  } finally {
    view.release();
  }
}

// A comparison runs both orders from two immutable inputs. It does not
// sign or edit a window. Only the normal run + commitStep path can do that.
import { isolatedWasiCommand } from '@tendriller/kit/helpers/derived-binding';
import { reconcileHistory } from '@tendriller/kit/helpers/interaction';
import { validStep } from './step-program.mjs';
import { fingerprint } from './app-saves.mjs';

export function stepExperiments(app) {
  let tail = /** @type {Promise<unknown>} */ (Promise.resolve()), queued = 0;
  return async input => {
    if (queued >= 8) throw Error('Comparison queue full.');
    queued++;
    const job = tail.then(() => compare(app, input));
    tail = job.catch(() => {});
    try { return await job; } finally { queued--; }
  };
}

// predict runs only the proposal once at the head, for a stale input whose
// package profile says it commutes with every intervening input. The reducer
// still re-executes it and requires the same digest.
async function compare(app, { id, build, base, args, head, predict = false }) {
  const view = await app.readView();
  try {
    const win = (await view.query('wm', { query:'wm', arguments:{} })).windows[id];
    if (!win?.pkg || win.build !== build) throw Error('The active build changed.');
    const inspect = args === undefined;
    const start = win.points.findIndex(p => p.id === base);
    const points = win.points.slice(start,win.points.length);
    const first = points[0], last = points.at(-1);
    const descriptor = first?.execution?.descriptor;
    if (start < 0 || !descriptor || first.id !== base || points.length < (inspect ? 3 : 2) ||
        (inspect && last.id !== head) ||
        points.slice(1).some((p,i) => p.parent !== points[i].id ||
          p.execution?.descriptor !== descriptor ||
          !validStep(points[i],p.action.command)))
      throw Error('Comparison requires a retained chain on the same build.');
    if (inspect) args = last.action.command;
    if (!validStep(first,args)) throw Error('Invalid comparison input.');
    const { buttons, stateBytes, width, height } = first.action.display;
    const observer = async value => {
      const raw = Uint8Array.from(atob(value), c => c.charCodeAt(0));
      if (raw.length !== stateBytes + width * height * 4) throw Error('Unexpected image size.');
      return { exact:await fingerprint(raw), visual:await fingerprint(raw.subarray(stateBytes)),
        persistent:await fingerprint(raw.subarray(0, stateBytes)) };
    };
    const run = await isolatedWasiCommand(app, 'runs', build, descriptor);
    const history = points.slice(1,inspect ? -1 : undefined).map((p,i) => ({
      parent:p.parent, digest:p.digest, label:p.label,
      operation:{ scope:id, build, basis:points[i].digest, id:'edit.'+i, intent:p.action.command },
    }));
    const label = args[0] === -1 ? 'Tap '+args[1]+', '+args[2] : buttons[args[0]-1];
    if (predict && !inspect) {
      const image = await view.query('wm',{query:'image', arguments:{id,point:last.id}});
      const output = await run(btoa(String.fromCharCode(...args.map(n => n & 255))) + image);
      return { exact:true, predicted:true, forward:await observer(output.stdout), head:last.id,
        compared:0, total:history.length, cost:output.usage.wasmOps, labels:[last.label, label] };
    }
    const {swaps,...result} = await reconcileHistory({
      history, observer, proposal:{ scope:id, build, basis:first.digest, id:'proposal', intent:args },
      load:(/** @type {(typeof history)[number]} */ entry) => view.query('wm',{query:'image', arguments:{id,point:entry.parent}}),
      step:async (state, command) => {
        const header = btoa(String.fromCharCode(...command.map(n => n & 255)));
        const output = await run(header + state);
        return { state:output.stdout, effects:[], fuel:output.usage.wasmOps, rest:true };
      },
    });
    if (inspect && swaps.length === history.length && result.forward.exact !== last.digest)
      throw Error('Recorded execution did not reproduce.');
    return { ...result, head:last.id, compared:swaps.length, total:history.length,
      counterexample:result.witness.map(([n])=>buttons[n-1]).join(' → '),
      labels:[history[swaps.length-1].label, label] };
  } finally { view.release(); }
}
