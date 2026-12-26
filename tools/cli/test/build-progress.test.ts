// A build or publication times out on silence, not on duration (tools/cli/lib/progress.ts): a
// builder that keeps reporting progress past the 300 s limit finishes, one that goes silent fails.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createInvocationWatchdog, limitBySilence, progressPrinter, reportProgress, type WatchdogError } from '../lib/progress.ts';

const SILENCE_MS = 300_000;
const CAP_MS = 3_600_000;

interface BuildResult {
  built: boolean;
  modules: number;
}

interface BuildOutcome {
  value?: BuildResult;
  error?: WatchdogError;
}

interface PrintedEvent {
  progress: { elapsedS: number; modules: number; step: string };
}

/** A fake builder: done after `durationMs`, reporting a loaded module every `beatMs` (never, if null). */
function fakeBuilder({ durationMs, beatMs }: { durationMs: number; beatMs: number | null }): Promise<BuildResult> {
  return new Promise((resolve) => {
    let modules = 0;
    const beat = beatMs === null ? null : setInterval(() => reportProgress({ step: 'build:collect', modules: ++modules }), beatMs);
    setTimeout(() => {
      if (beat !== null) clearInterval(beat);
      resolve({ built: true, modules });
    }, durationMs);
  });
}

/** Run `builder` under the CLI's build limits; mock time advances a second at a time. */
async function underBuildLimits(t: TestContext, builder: Promise<BuildResult>, { advanceMs }: { advanceMs: number }) {
  const expired: Error[] = [];
  const printed: PrintedEvent[] = [];
  const lifetime = new AbortController();
  const stop = limitBySilence({
    silenceMs: SILENCE_MS,
    capMs: CAP_MS,
    onExpire: (error: Error) => { expired.push(error); lifetime.abort(error); },
    onEvent: progressPrinter((text: string) => printed.push(JSON.parse(text) as PrintedEvent), { now: () => Date.now() }),
  });
  let outcome: BuildOutcome | null = null;
  const aborted = new Promise<BuildOutcome>((resolve) =>
    lifetime.signal.addEventListener('abort', () => resolve({ error: lifetime.signal.reason as BuildOutcome['error'] }), { once: true }),
  );
  const run = Promise.race<BuildOutcome>([builder.then((value) => ({ value })), aborted]).then((result) => { outcome = result; });
  for (let at = 0; at < advanceMs && outcome === null; at += 1_000) {
    t.mock.timers.tick(1_000);
    await Promise.resolve();
    await Promise.resolve();
  }
  await run;
  stop();
  return { outcome: outcome!, expired, printed };
}

test('a builder that keeps reporting progress for 400 s finishes under a 300 s silence limit, and shows its progress', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { outcome, expired, printed } = await underBuildLimits(t, fakeBuilder({ durationMs: 400_000, beatMs: 2_000 }), { advanceMs: 500_000 });
  assert.deepEqual(expired, [], 'never timed out');
  assert.equal(outcome.value?.built, true);
  assert.equal(printed.length, 40, 'reports every 2 s print one line every 10 s');
  assert.deepEqual(Object.keys(printed.at(-1)!.progress).sort(), ['elapsedS', 'modules', 'step']);
  assert.ok(printed.at(-1)!.progress.elapsedS >= 380);
});

test('a silent builder times out after the silence limit, not at the end of the build', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const started = Date.now();
  const { outcome, expired } = await underBuildLimits(t, fakeBuilder({ durationMs: 400_000, beatMs: null }), { advanceMs: 500_000 });
  assert.equal(expired.length, 1);
  assert.equal(outcome.error?.code, 'invocation_timeout');
  assert.equal(outcome.error?.reason, 'silence');
  assert.equal(Date.now() - started, SILENCE_MS);
  assert.match(outcome.error!.message, /no progress for 300 s/u);
});

test('a builder that reports progress forever still stops at the overall cap', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const started = Date.now();
  const { outcome } = await underBuildLimits(t, fakeBuilder({ durationMs: 2 * CAP_MS, beatMs: 30_000 }), { advanceMs: CAP_MS + 60_000 });
  assert.equal(outcome.error?.reason, 'cap');
  assert.equal(Date.now() - started, CAP_MS);
});

test('outside builds the limit is a plain duration: progress does not extend it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expired: (string | undefined)[] = [];
  const watchdog = createInvocationWatchdog({ silenceMs: 30_000, onExpire: (error: WatchdogError) => expired.push(error.reason) });
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(10_000);
    watchdog.beat();
  }
  assert.deepEqual(expired, ['cap']);
  watchdog.stop();
});
