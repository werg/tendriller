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

// A comparison is an experiment against two immutable inputs. It does not
// sign or edit a window. Only the normal run + commitStep path can do that.
import { isolatedWasiCommand } from '@tendriller/kit/helpers/derived-binding';
import { joinEvidence, evidenceProbes, reconcileHistory } from '@tendriller/kit/helpers/interaction';
import { validStep } from './step-program.mjs';
import { fingerprint } from './app-saves.mjs';

export function stepExperiments(app) {
  let tail = Promise.resolve(), queued = 0;
  return async input => {
    if (queued >= 8) throw Error('Comparison queue full.');
    queued++;
    const job = tail.then(() => compare(app, input));
    tail = job.catch(() => {});
    try { return await job; } finally { queued--; }
  };
}

async function compare(app, { id, build, base, epoch, args, head, local, sample }) {
  const view = await app.readView();
  try {
    const win = (await view.query('wm', { query:'wm', arguments:{} })).windows[id];
    if (sample && (!win?.pkg || win.build !== build || win.execution.epoch !== epoch)) return null;
    if (!win?.pkg || win.build !== build || win.execution.epoch !== epoch)
      throw Error('The active build or provider changed.');
    const inspect = args === undefined;
    if (!inspect && (win.execution.runner || win.execution.pending))
      throw Error('The provider owns this input.');
    const start = win.points.findIndex(p => p.id === base);
    const end = sample ? win.points.findIndex(p=>p.id === head) : win.points.length-1;
    if (sample && (start < 0 || end !== start+2 || !inspect)) return null;
    const points = win.points.slice(start,end+1);
    const first = points[0], last = points.at(-1);
    const descriptor = first?.execution?.descriptor;
    if (!descriptor || first.id !== base || points.length < (inspect ? 3 : 2) ||
        (inspect && last.id !== head) ||
        points.slice(1).some((p,i) => p.parent !== points[i].id ||
          p.execution?.descriptor !== descriptor || (!inspect && p.execution.epoch !== epoch) ||
          !validStep(points[i],p.action.command)))
      throw Error('Comparison requires a retained chain on the same build.');
    if (inspect) args = last.action.command;
    if (!validStep(first,args)) throw Error('Invalid experiment input.');
    const { buttons, stateBytes, width, height } = first.action.display;
    const scope = {build, descriptor, controls:buttons.length};
    const room = await view.query('wm',{query:'experience',arguments:{id}});
    if (sample) {
      const [x,y] = [points[1].action.command[0],args[0]].sort((a,b)=>a-b);
      if (room.rows.some(([a,b])=>x===a && y===b)) return null;
    }
    const book = joinEvidence(scope,room,...(local ? [local] : []));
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
    const {swaps,...result} = await reconcileHistory({
      history, observer, proposal:{ scope:id, build, basis:first.digest, id:'proposal', intent:args },
      load:entry => view.query('wm',{query:'image', arguments:{id,point:entry.parent}}),
      probes:(a,b) => evidenceProbes(book,a[0],b[0]).map(n => [n,0,0]),
      step:async (state, command) => {
        const header = btoa(String.fromCharCode(...command.map(n => n & 255)));
        const output = await run(header + state);
        return { state:output.stdout, effects:[], fuel:output.usage.wasmOps, rest:true };
      },
    });
    if (inspect && swaps.length === history.length && result.forward.exact !== last.digest)
      throw Error('Recorded execution did not reproduce.');
    const rows = swaps.map((swap,i) => [
      history[i].operation.intent[0], args[0], swap.exact ? 1 : 2, swap.witness.map(c=>c[0]),
    ]);
    const learned = joinEvidence(scope,{...book,rows});
    // Only the adjacent committed pair is eligible for a public report.
    const novel = inspect && history.length === 1 &&
      JSON.stringify(joinEvidence(scope,room,learned).rows) !== JSON.stringify(room.rows);
    return { ...result, head:last.id, learned, novel, patterns:room.rows.length,
      compared:swaps.length, total:history.length,
      counterexample:result.witness.map(([n])=>buttons[n-1]).join(' → '),
      labels:[history[swaps.length-1].label, args[0] === -1 ? 'Tap '+args[1]+', '+args[2] : buttons[args[0]-1]] };
  } finally { view.release(); }
}
