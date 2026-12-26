import { grantWasiProgram, auditWasiCommand, isolatedWasiCommand } from '@tendriller/kit/helpers/derived-binding';
import { reconcileHistory } from '@tendriller/kit/helpers/interaction';
import { linkStep } from '@tendriller/kit/helpers/step-link';
import type { LogApplicationSession } from '@chronolog/peer-session';
import { inspectPackage } from './portable-apps.ts';
import { stepSource, validStep } from './step-program.ts';
import type { StepDisplay } from './step-program.ts';
import { fingerprint } from './app-saves.ts';

export type App = LogApplicationSession;

export async function grantStep(app: App, bytes: Uint8Array) {
  const { module, length, build, width, height, stateBytes, buttons } = await inspectPackage(bytes);
  const program = linkStep(module, length);
  return grantWasiProgram(app, {
    domain: app.session.domainOfTopic('wm') as string, // the Desktop binds `wm`
    topic: 'runs',
    source: stepSource,
    key: build,
    program,
    metadata: { width, height, stateBytes, buttons },
    maxFuel: 100_000_000,
    maxMemoryBytes: 3 * 65536,
  });
}

export async function auditStep(app: App, { id, point }: { id: string; point: string }) {
  const view = await app.readView();
  try {
    const win = ((await view.query('wm', { query: 'wm', arguments: {} })) as StepWm).windows[id];
    const current = win?.points.at(-1);
    const previous = win?.points.at(-2);
    if (
      !current?.action?.command ||
      current.id !== point ||
      (current.parent && previous?.id !== current.parent)
    )
      throw Error('Action no longer available.');
    const prior = current.parent
      ? await view.query('wm', { query: 'image', arguments: { id, point: (previous as StepPoint).id } }) // matched `current.parent`
      : '';
    const input = btoa(String.fromCharCode(...current.action.command.map((n: number) => n & 255))) + prior;
    return await auditWasiCommand(app, 'runs', win?.build as string, current.execution as Parameters<typeof auditWasiCommand>[3], input);
  } finally {
    view.release();
  }
}

// A comparison runs both orders from two immutable inputs. It does not
// sign or edit a window. Only the normal run + commitStep path can do that.

/** A recorded step: the engine's command and the display it drew. */
export type StepPoint = {
  id: string;
  parent?: string | null;
  digest: string;
  label?: string;
  execution?: { descriptor?: string };
  action: { command: number[]; display: StepDisplay };
};
export type StepWm = { windows: Record<string, { build: string; pkg?: unknown; points: StepPoint[] } | undefined> };
/** `args` is checked against the engine before it runs. */
export type Comparison = { id: string; build: string; base: string; args?: unknown; head?: string; predict?: boolean };

export function stepExperiments(app: App) {
  let tail: Promise<unknown> = Promise.resolve();
  let queued = 0;
  return async (input: Comparison) => {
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
async function compare(app: App, { id, build, base, args, head, predict = false }: Comparison) {
  const view = await app.readView();
  try {
    const win = ((await view.query('wm', { query: 'wm', arguments: {} })) as StepWm).windows[id];
    if (!win?.pkg || win.build !== build) throw Error('The active build changed.');
    const inspect = args === undefined;
    const start = win.points.findIndex(p => p.id === base);
    const points = win.points.slice(start, win.points.length);
    const first = points[0];
    const last = points.at(-1) as StepPoint; // `base` was found, so `points` holds it
    const descriptor = first?.execution?.descriptor;
    if (start < 0 || !descriptor || first.id !== base || points.length < (inspect ? 3 : 2) ||
        (inspect && last.id !== head) ||
        points.slice(1).some((p, i) => {
          const prev = points[i];
          return !prev || p.parent !== prev.id ||
            p.execution?.descriptor !== descriptor ||
            !validStep(prev, p.action.command);
        }))
      throw Error('Comparison requires a retained chain on the same build.');
    if (inspect) args = last.action.command;
    if (!validStep(first, args)) throw Error('Invalid comparison input.');
    const intent = args as number[]; // a valid step
    const { buttons, stateBytes, width, height } = first.action.display;
    const observer = async (value: string) => {
      const raw = Uint8Array.from(atob(value), c => c.charCodeAt(0));
      if (raw.length !== stateBytes + width * height * 4) throw Error('Unexpected image size.');
      return {
        exact: await fingerprint(raw),
        visual: await fingerprint(raw.subarray(stateBytes)),
        persistent: await fingerprint(raw.subarray(0, stateBytes)),
      };
    };
    const run = await isolatedWasiCommand(app, 'runs', build, descriptor);
    const history = points.slice(1, inspect ? -1 : undefined).map((p, i) => ({
      parent: p.parent,
      digest: p.digest,
      label: p.label,
      operation: { scope: id, build, basis: points[i]?.digest ?? '', id: 'edit.' + i, intent: p.action.command },
    }));
    const firstIntent = intent[0] ?? 0;
    const label = firstIntent === -1 ? 'Tap ' + intent[1] + ', ' + intent[2] : buttons[firstIntent - 1];
    if (predict && !inspect) {
      const image = await view.query('wm', { query: 'image', arguments: { id, point: last.id } });
      const output = await run(btoa(String.fromCharCode(...intent.map(n => n & 255))) + image);
      return {
        exact: true,
        predicted: true,
        forward: await observer(output.stdout),
        head: last.id,
        compared: 0,
        total: history.length,
        cost: output.usage.wasmOps,
        labels: [last.label, label],
      };
    }
    const { swaps, ...result } = await reconcileHistory({
      history,
      observer,
      proposal: { scope: id, build, basis: first.digest, id: 'proposal', intent },
      load: entry => view.query('wm', { query: 'image', arguments: { id, point: entry.parent } }),
      step: async (state: string, command: number[]) => {
        const header = btoa(String.fromCharCode(...command.map(n => n & 255)));
        const output = await run(header + state);
        return { state: output.stdout, effects: [], fuel: output.usage.wasmOps ?? 0, rest: true };
      },
    });
    if (inspect && swaps.length === history.length && result.forward.exact !== last.digest)
      throw Error('Recorded execution did not reproduce.');
    return {
      ...result,
      head: last.id,
      compared: swaps.length,
      total: history.length,
      counterexample: result.witness.map((command: unknown) => buttons[((command as number[])[0] ?? 0) - 1]).join(' → '),
      labels: [history[swaps.length - 1]?.label, label],
    };
  } finally { view.release(); }
}
