import { rebasePlan } from '@tendriller/kit/helpers/interaction';
import { derivedCommandSource, submitDerivedCommand } from '@tendriller/kit/helpers/derived-command';
import type { LogApplicationSession } from '@chronolog/peer-session';
import type { TopicReader } from '@chronolog/wasm-os/shapes';
import { intervening } from './rebase.ts';
import { resolveDesktopDomain } from './domain-id.ts';
import type { SharedPoint } from './shared-points.ts';
import type { DesktopWindow } from './desktop-store.ts';

/** A step program's display: its frame size and button names. */
export type StepDisplay = { width: number; height: number; buttons: string[]; stateBytes: number };

export function validStep(
  /** the last point, which a step program made */
  previous: { action: { display: StepDisplay } } | null | undefined,
  /** `[button, x, y]` */
  args: unknown,
): boolean {
  if (!Array.isArray(args) || args.length !== 3 || !args.every(Number.isInteger)) return false;
  const [action, x, y] = args;
  if (!previous) return action === 0 && x === 0 && y === 0;
  const { width, height, buttons } = previous.action.display;
  return action === -1 ? x >= 0 && y >= 0 && x < width && y < height :
    action > 0 && action <= buttons.length && x === 0 && y === 0;
}
export const stepValidation = `const validStep=(${validStep.toString()});`;
export const stepSource = derivedCommandSource(`
${stepValidation}
function prepare(tx,ctx){
  const input=tx.payload?.arguments;
  if(tx.payload?.command!=='run' || !input || tx.updates.length!==2 || tx.updateIndex!==0 ||
     tx.updates[1].topic!=='wm' || tx.updates[1].input?.command!=='commitStep')
    return {code:'run:missing_consumer'};
  const w=ctx.topic('wm')?.windows?.[input.id];
  if(!w?.pkg || input.build!==w.build)return {code:'wm:gui_missing'};
  const grant=ctx.config.grants[w.build];
  if(!grant)return {code:'run:not_granted'};
  const previous=w.points.at(-1),args=input.args;
  if(input.base!==(previous?.id??null))return {code:'wm:gui_stale'};
  if(typeof input.client!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.client))return {code:'wm:invalid_client'};
  if(!validStep(previous,args))return {code:'wm:invalid_request'};
  const probe=input.probe;
  const start=probe && w.points.findIndex(p=>p.id===probe.base);
  if(probe!==undefined && (!previous || !probe ||
      typeof probe.digest!=='string' || !/^[0-9a-f]{64}$/.test(probe.digest) ||
      start<0 || start>=w.points.length-1 ||
      w.points.slice(start+1).some((p,i)=>!p.action?.command || p.parent!==w.points[start+i].id ||
        p.execution?.descriptor!==grant.descriptor)))
    return {code:'run:invalid_probe'};
  const display=grant.metadata;
  const size=display.stateBytes+display.width*display.height*4;
  let prior='';
  if(previous){
    if(!previous.execution?.root || previous.execution.descriptor!==grant.descriptor)
      return {code:'run:invalid_predecessor'};
    const file=open(previous.execution.root,{readOnly:true});
    try {prior=file.readBase64(0,size)} finally {file.close()}
  }
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const [a,x,y]=args;
  const header=alphabet[(a&255)>>2]+alphabet[((a&3)<<4)|(x>>4)]+alphabet[((x&15)<<2)|(y>>6)]+alphabet[y&63];
  return {descriptor:grant.descriptor,expectedDigest:probe?.digest,inputs:{stdinBase64:header+prior},size,
    metadata:{id:w.id,build:w.build,base:input.base,client:input.client,args,display,...(probe && {rebasedFrom:probe.base})}};
}
`);

export type StepPoint = SharedPoint & { action: { display: StepDisplay; command?: unknown[] | null } };
/** A window running a step program. */
export type StepWindow = DesktopWindow & { build: string; points: SharedPoint[] };
export type StepSession = LogApplicationSession & {
  readView(): Promise<TopicReader & { release(): unknown }>;
  domains?: unknown;
  extensions: { call(name: string, args: unknown[]): Promise<unknown> };
};
/** A rebased step's claim: the old base and the digest both orders reached. */
export type StepProbe = { base: string; digest: string };
export type StepError = { refusal?: string; message: string };
/** `compute.compare`'s answer: both orders run from `base`. */
export type CompareReport = { exact?: boolean; predicted?: boolean; head?: string; forward: { exact: string }; plan?: unknown };

function commitStep(session: StepSession, win: StepWindow, client: string, args: unknown, probe?: StepProbe) {
  const { id, build } = win;
  const base = win.points.at(-1)?.id ?? null;
  const argsIn = { id, build, client, base, args, ...(probe && { probe }) };
  return submitDerivedCommand(session, {
    domain: resolveDesktopDomain(session),
    operationId: 'step.' + crypto.randomUUID() + '.' + id,
    compute: { topic: 'runs', command: 'run', args: argsIn },
    consume: { topic: 'wm', command: 'commitStep', args: { id } },
  });
}

export async function readStep(session: StepSession, branch: { id: string }, point: { id: string; digest: string }) {
  const view = await session.readView();
  let encoded;
  try {
    encoded = await view.query('wm', { query: 'image', arguments: { id: branch.id, point: point.id } });
  } finally {
    view.release();
  }

  if (typeof encoded !== 'string') throw Error('Checkpoint unavailable.');
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, (c) => c.toString(16).padStart(2, '0')).join('') !== point.digest)
    throw Error('Derived checkpoint digest mismatch.');
  return bytes;
}

export interface SubmitStepOptions {
  allowOrdered?: () => unknown;
  compare?: (input: { id: string; build: string; base: string; args: unknown; predict: boolean }) => Promise<CompareReport>;
  live?: () => unknown;
  profile?: () => Promise<{ profile?: unknown; profileBuild?: string | null } | null | undefined>;
}

// Only a definitive stale refusal permits a new proposal. A lost response
// or second race must not cause another execution.
export async function submitStep(session: StepSession, win: StepWindow, client: string, args: unknown, {
  allowOrdered = () => false,
  compare = input => session.extensions.call('compute.compare', [input]) as Promise<CompareReport>,
  live = () => true,
  profile = async () => null,
}: SubmitStepOptions = {}) {
  const base = win.points.at(-1)?.id;
  try {
    await commitStep(session, win, client, args);
    return null;
  } catch (error) {
    if ((error as StepError).refusal !== 'wm:gui_stale' || !base || !live()) throw error;
  }
  const { id, build } = win;
  if (allowOrdered()) {
    // Use the ordinary signed step. Ordered mode accepts that the order may
    // change the result, so no comparison or extra engine run is required.
    let next: StepWindow | undefined;
    try {
      const view = await session.readView();
      try { next = ((await view.query('wm', { query: 'wm', arguments: {} })) as { windows: Record<string, StepWindow | undefined> }).windows[id]; }
      finally { view.release(); }
    } catch (error) { return { applied: false, unavailable: (error as StepError).message }; }
    const path = next && intervening(next.points, base);
    const descriptor = win.points.at(-1)?.execution?.descriptor;
    if (!live() || !allowOrdered() || !next || !path || !descriptor || next.build !== build ||
        path.some(p => p.execution?.descriptor !== descriptor) ||
        !validStep(next.points.at(-1) as StepPoint | undefined, args)) return { applied: false, unavailable: 'The application or its execution grant changed.' };
    try {
      await commitStep(session, next, client, args);
      return { applied: true, ordered: true, total: path.length };
    } catch (error) {
      if (!(error as StepError).refusal) throw error;
      return { applied: false, unavailable: (error as StepError).refusal };
    }
  }
  // The package's commutation profile decides only what this browser runs
  // next. 'skip' runs the proposal once at the head instead of both orders at
  // every checkpoint. 'review' holds it without running anything. The reducer
  // re-executes the proposal and checks its digest either way.
  let plan: Omit<ReturnType<typeof rebasePlan>, 'reason'> & { reason?: string } = { decision: 'experiment' };
  try {
    const known = await profile();
    const view = await session.readView();
    let next: StepWindow | undefined;
    try { next = ((await view.query('wm', { query: 'wm', arguments: {} })) as { windows: Record<string, StepWindow | undefined> }).windows[id]; }
    finally { view.release(); }
    const path = next?.build === build && intervening(next.points, base);
    if (path && path.every(p => p.action?.command))
      plan = rebasePlan(known?.profile as Parameters<typeof rebasePlan>[0], known?.profileBuild as string, path.map(p => p.action?.command), args);
  } catch { /* Without a plan, compare both orders. */ }
  if (plan.decision === 'review') return { applied: false, review: plan };
  let report: CompareReport;
  try { report = await compare({ id, build, base, args, predict: plan.decision === 'skip' }); }
  catch (error) { return { applied: false, unavailable: (error as StepError).message }; }
  if (report.predicted) report.plan = plan;
  if (!report.exact || !live()) return { ...report, applied: false };
  const next = { ...win, points: [{ id: report.head }] } as StepWindow; // only the head's id is read
  try {
    await commitStep(session, next, client, args, { base, digest: report.forward.exact });
  } catch (error) {
    if (!(error as StepError).refusal) throw error;
    return { ...report, applied: false, unavailable: (error as StepError).refusal };
  }
  return { ...report, applied: true };
}
