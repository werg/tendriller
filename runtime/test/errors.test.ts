import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const built = await build({
  entryPoints: [new URL('../src/errors.ts', import.meta.url).pathname],
  bundle: true,
  format: 'iife',
  globalName: 'Errors',
  platform: 'browser',
  write: false,
});

interface ErrorEntry {
  kind: string;
  message: string;
  source?: string;
  line?: number;
  context?: string;
}

interface ErrorTracker {
  api: {
    on(cb: (entry: ErrorEntry) => void): () => void;
    report(err: Error, context?: string): void;
    list(): ErrorEntry[];
    clear(): void;
  };
  dispose(): void;
}

interface ErrorReporter {
  dispose(): void;
}

function createEnv() {
  const storage = new Map<string, string>();
  const window = new EventTarget();
  class FakeErrorEvent extends Event {
    message: string;
    filename: string;
    lineno: number;
    colno: number;
    error: unknown;
    constructor(type: string, init: { message?: string; filename?: string; lineno?: number; colno?: number; error?: unknown } = {}) {
      super(type);
      this.message = init.message ?? '';
      this.filename = init.filename ?? '';
      this.lineno = init.lineno ?? 0;
      this.colno = init.colno ?? 0;
      this.error = init.error ?? null;
    }
  }
  const context: Record<string, unknown> = {
    window,
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, String(v)),
      removeItem: (k: string) => storage.delete(k),
    },
    crypto,
    ErrorEvent: FakeErrorEvent,
  };
  runInNewContext(built.outputFiles[0].text, context);
  const Errors = context.Errors as {
    createErrorTracker(pageId: string, onRecord?: (entry: ErrorEntry) => void): ErrorTracker;
    attachErrorReporter(api: ErrorTracker['api'], signals: unknown, meta: Record<string, unknown>): ErrorReporter;
    PAGE_ERROR_SIGNAL_TOPIC: string;
  };
  return {
    createErrorTracker: Errors.createErrorTracker,
    attachErrorReporter: Errors.attachErrorReporter,
    PAGE_ERROR_SIGNAL_TOPIC: Errors.PAGE_ERROR_SIGNAL_TOPIC,
    window,
    storage,
    ErrorEvent: FakeErrorEvent,
  };
}

test('error tracker captures window errors, unhandled rejections, reports, redacts tokens, and persists across reload', () => {
  const env = createEnv();
  const recorded: ErrorEntry[] = [];
  const tracker = env.createErrorTracker('page-1', entry => recorded.push(entry));
  const received: ErrorEntry[] = [];
  const off = tracker.api.on(entry => received.push(entry));

  env.window.dispatchEvent(new env.ErrorEvent('error', {
    message: 'Request failed with Bearer secret-jwt-token-123',
    filename: 'https://example.test/app.js?token=abc123&ok=1',
    lineno: 42,
    colno: 7,
  }));
  const rej = Object.assign(new Event('unhandledrejection'), { reason: new Error('Boom ?code=xyz999') });
  env.window.dispatchEvent(rej);
  tracker.api.report(new Error('Manual report'), 'dashboard-card');

  const list = tracker.api.list();
  assert.equal(list.length, 3);
  assert.equal(recorded.length, 3);
  assert.equal(received.length, 3);
  assert.equal(list[0].kind, 'error');
  assert.match(list[0].message, /Bearer \[redacted\]/);
  assert.doesNotMatch(list[0].message, /secret-jwt-token-123/);
  assert.match(list[0].source ?? '', /token=\[redacted\]/);
  assert.equal(list[0].line, 42);
  assert.equal(list[1].kind, 'unhandledrejection');
  assert.match(list[1].message, /code=\[redacted\]/);
  assert.equal(list[2].kind, 'report');
  assert.equal(list[2].context, 'dashboard-card');

  off();
  tracker.dispose();

  const reloaded = env.createErrorTracker('page-1');
  assert.equal(reloaded.api.list().length, 3);
  reloaded.api.clear();
  assert.equal(reloaded.api.list().length, 0);
  reloaded.dispose();
});

test('attachErrorReporter buffers pre-ready errors, deduplicates, redacts /s/<key>/, and flushes over tendril/page/error', async () => {
  const env = createEnv();
  const tracker = env.createErrorTracker('page-rep');
  const sent: Array<{ topic: string; payload: { message: string; context: string; version: number } }> = [];
  let ready = false;
  let resolveReady!: (v: unknown) => void;
  const readyPromise = new Promise(resolve => { resolveReady = resolve; });
  const signals = {
    get available() { return ready; },
    ready: () => readyPromise,
    async send(topic: string, payload: { message: string; context: string; version: number }) { sent.push({ topic, payload }); },
  };
  const reporter = env.attachErrorReporter(tracker.api, signals, {
    pageId: 'page-rep',
    version: 3,
    publication: 'pub-3',
    branch: 'main',
  });

  tracker.api.report(new Error('Failed at https://abc.tendriller.site/s/3lezfjuo3urin64ependyzpk6m/app.mjs'), 'tool:copy-editor');
  tracker.api.report(new Error('Failed at https://abc.tendriller.site/s/3lezfjuo3urin64ependyzpk6m/app.mjs'), 'tool:copy-editor');
  assert.equal(sent.length, 0);

  ready = true;
  resolveReady(signals);
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].topic, env.PAGE_ERROR_SIGNAL_TOPIC);
  assert.match(sent[0].payload.message, /\/s\/\[redacted\]\/app\.mjs/);
  assert.doesNotMatch(sent[0].payload.message, /3lezfjuo3urin64ependyzpk6m/);
  assert.equal(sent[0].payload.context, 'tool:copy-editor');
  assert.equal(sent[0].payload.version, 3);

  reporter.dispose();
  tracker.dispose();
});
