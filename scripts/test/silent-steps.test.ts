// A program that computes without end is stepped only so long by itself: after many steps of which
// nothing shows, the device stops and its window asks.
import './helpers/public-sdk.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';
import { processScheduler, processWake } from '../../docs/tutorial/shared/helpers/process-scheduler.ts';
import { silenceNotice } from '../../docs/tutorial/templates/desktop/silent-program.ts';
import { createSilenceWatch, silenceKey, silentWords } from '../../docs/tutorial/shared/helpers/silent-steps.ts';

const base = { pid: 'p', status: 'yielded', incarnation: 1, stdout: '', stderr: '', children: [], inbox: [] };
const record = (own: Record<string, unknown> = {}): ProcRecord => ({ ...base, ...own }) as unknown as ProcRecord;

test('only steps of which nothing shows count, and going on allows as many again', () => {
  const told: [string, boolean][] = [];
  const watch = createSilenceWatch({ limit: 3 });
  watch.onChange((key, paused) => { told.push([key, paused]); });
  const steps = (proc: ProcRecord, max = 10): number => {
    let n = 0;
    while (n < max && watch.mayStep('k', proc)) { watch.stepped('k'); n++; }
    return n;
  };
  assert.equal(steps(record()), 3);
  assert.equal(watch.paused('k'), true);
  watch.goOn('k');
  assert.equal(steps(record()), 3);
  // Whatever shows begins the count again, and ends a pause
  let last = record();
  for (const shows of [
    { stdout: 'x' },
    { stderr: 'x' },
    { stdout: 'end', stdoutBytes: 9_000_000 },
    { lastInput: 'op' },
    { savedStep: 7 },
    { inbox: [{ kind: 'stdin' }] },
    { frame: { count: 1 } },
    { children: ['c'] },
    { tty: { cols: 100, rows: 30 } },
    { incarnation: 2 },
  ]) {
    last = record(shows);
    assert.equal(steps(last), 3, JSON.stringify(shows));
  }
  // So does a wait
  watch.mayStep('k', record({ status: 'waiting' }));
  assert.equal(watch.paused('k'), false);
  assert.equal(steps(last), 3);
  assert.deepEqual(told.slice(0, 3), [['k', true], ['k', false], ['k', true]]);
});

test('a pause says what the program took since anything showed', () => {
  const watch = createSilenceWatch({ limit: 2 });
  const at = (step: number, own: Record<string, unknown> = {}) => record({ lastTimeMs: 1_000 + step * 60_000, fuelUsed: String(step * 1e9), ...own });
  let step = 0;
  const run = () => { while (watch.mayStep('k', at(step))) { watch.stepped('k'); step++; } return watch.cost('k'); };
  assert.deepEqual(run(), { steps: 2, ms: 120_000, instructions: 2e9 });
  watch.goOn('k');
  assert.deepEqual(run(), { steps: 4, ms: 240_000, instructions: 4e9 });
  assert.equal(
    silentWords({ steps: 2000, ms: 34 * 60_000, instructions: 1.9e12 }),
    'This program has been computing for 34 minutes without any output. So far it took 2,000 steps and 1,900 billion instructions; each step is kept.',
  );
  assert.match(silentWords({ steps: 6000, ms: 3 * 3_600_000, instructions: 5e12 }), /for 3 hours/u);
});

test('a pause no window shows is told once', () => {
  const unseen: string[] = [];
  const watch = createSilenceWatch({ limit: 1, unseen: key => { unseen.push(key); } });
  const end = watch.onChange(key => key === 'shown');
  for (const key of ['shown', 'hidden']) {
    for (let i = 0; i < 4; i++) if (watch.mayStep(key, record())) watch.stepped(key);
  }
  assert.deepEqual(unseen, ['hidden']);
  end();
  assert.notEqual(silenceKey({ isLocal: true, procTopic: 't' }, 'p'), silenceKey({ procTopic: 't' }, 'p'));
});

test('the scheduler leaves a silent program where it is, without a timer, and goes on when told', async () => {
  let step = 0;
  const timers: unknown[] = [];
  const proc = () => record({ step, checkpointRoot: `c${step}`, pendingContinuation: { incarnation: 1, checkpointRoot: `c${step}`, stepId: `s${step}` } });
  const watch = createSilenceWatch({ limit: 5 });
  const clock = processScheduler({
    onError: error => { throw error; },
    set: run => timers.push(run),
    clear: () => {},
    dispatch: async () => { step++; watch.stepped('p'); update(); },
  });
  const update = () => clock.update(watch.mayStep('p', proc()) ? { p: proc() } : {});
  watch.onChange(() => queueMicrotask(update));
  const settled = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
  update();
  await settled();
  assert.deepEqual([step, timers.length], [5, 0]);
  assert.ok(processWake(proc(), 0)?.args, 'it is still due: nothing in the log says otherwise');
  watch.goOn('p');
  await settled();
  assert.equal(step, 10);
  clock.close();
});

test('the window of a silent program, or of one it started, asks: keep running or stop', async t => {
  interface MockElement {
    hidden: boolean;
    textContent: string;
    children: MockElement[];
    onclick: () => void;
    setAttribute(): void;
    remove(): void;
    append(...nodes: MockElement[]): void;
  }
  const element = (): MockElement => ({
    hidden: false,
    textContent: '',
    children: [],
    onclick: () => {},
    setAttribute() {},
    remove() {},
    append(...nodes: MockElement[]) { this.children.push(...nodes); },
  });
  const before = globalThis.document;
  globalThis.document = { createElement: element } as unknown as Document;
  t.after(() => { globalThis.document = before; });
  const silence = createSilenceWatch({ limit: 2 });
  const win = { pid: 'shell', procTopic: 'procs' } as Parameters<typeof silenceNotice>[0]['win'];
  const tree: Record<string, ProcRecord> = {
    shell: record({ pid: 'shell', status: 'waiting', children: ['p'] }),
    p: record(),
    other: record({ pid: 'other' }),
  };
  const stopped: string[] = [];
  const shown: boolean[] = [];
  const notice = silenceNotice({
    win,
    silence,
    tree: () => tree,
    stop: async pid => { stopped.push(pid); },
    onChange: () => shown.push(notice.shown),
  });
  const run = (pid: string) => {
    const key = silenceKey(win, pid);
    while (silence.mayStep(key, tree[pid])) silence.stepped(key);
  };
  run('other');
  assert.equal(notice.shown, false, "another window's program");
  run('p');
  assert.equal(notice.shown, true);
  const [text, keep, stop] = (notice.row as unknown as MockElement).children;
  assert.equal(text.textContent, 'This program has been computing for less than a minute without any output. So far it took 2 steps; each step is kept.');
  keep.onclick();
  assert.equal(notice.shown, false);
  run('p');
  stop.onclick();
  assert.deepEqual(stopped, ['p']);
  assert.equal(notice.shown, true, 'until the program has ended');
  silence.mayStep(silenceKey(win, 'p'), record({ status: 'killed' }));
  assert.deepEqual(shown, [true, false, true, false]);
  notice.destroy();
});
