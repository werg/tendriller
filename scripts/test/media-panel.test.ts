import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { mountReviewedMedia } from '../../docs/tutorial/shared/media/panel.ts';
import { fake } from './helpers/fake.ts';

type MountOptions = Parameters<typeof mountReviewedMedia>[0];
type PrepareValue = Parameters<NonNullable<MountOptions['prepareCommit']>>[0];
type CommitValue = Parameters<NonNullable<MountOptions['commit']>>[0];
type Capabilities = (filter?: readonly string[]) => Promise<{ capabilities: Record<string, { available: boolean; permission: 'granted' | 'prompt' | 'denied' | 'unknown' }> }>;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert(Date.now() < deadline, 'The media panel did not reach the expected state.');
    await setImmediate();
  }
}

function panel(
  t: TestContext,
  {
    prepareCommit,
    commit,
    capabilities = async () => ({
      capabilities: {
        camera: { available: true, permission: 'prompt' as const },
        microphone: { available: true, permission: 'prompt' as const },
      },
    }),
  }: {
    prepareCommit: NonNullable<MountOptions['prepareCommit']>;
    commit: NonNullable<MountOptions['commit']>;
    capabilities?: Capabilities;
  },
) {
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const window = new EventTarget();
  const previousGlobals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({ document, window })) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    previousGlobals.set(name, descriptor);
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  class Element extends EventTarget {
    value = ''; textContent = ''; checked = false; hidden = true; disabled = false; readOnly = false;
    files: Blob[] = []; srcObject: unknown = null;
    play() { return Promise.resolve(); }
    pause() {}
    removeAttribute(name: string) { delete (this as Record<string, unknown>)[name]; }
  }
  const elements = new Map<string, Element>();
  const $ = (selector: string): Element => {
    let el = elements.get(selector);
    if (!el) { el = new Element(); elements.set(selector, el); }
    return el;
  };
  const callbacks = new Map<string, () => void>();
  const runtime = { capabilities, on(name: string, callback: () => void) { callbacks.set(name, callback); return () => { callbacks.delete(name); }; }, sensors: {
    status: () => ({ active: [], pending: [] }), on: () => () => {}, stopAll: () => 0,
  } };
  const container = Object.assign(new Element(), { querySelector: $, dataset: {} });
  const controls = mountReviewedMedia(fake<MountOptions>({ container, runtime, session: { identity: { publicKey: 'a'.repeat(3902) + '01' } },
    inferenceParticipantKey: 'a'.repeat(3902) + '02', getContext: () => ({ revision: { sequence: 1 } }),
    prepareCommit, commit, onVoiceDraft() {},
  }));
  t.after(() => {
    try { controls.close(); }
    finally {
      for (const [name, descriptor] of previousGlobals)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (globalThis as Record<string, unknown>)[name];
    }
  });
  const click = (id: string) => $(id).dispatchEvent(new Event('click'));
  const edit = (text: string) => { $('#media-review').value = text; $('#media-review').dispatchEvent(new Event('input')); };
  return { $, container, controls, click, edit, emit: (name: string) => callbacks.get(name)?.(),
    async choose() {
      $('#media-file').files = [new Blob(['photo'], { type: 'image/png' })];
      $('#media-file').dispatchEvent(new Event('change'));
      await until(() => !$('#media-preview').hidden);
    },
  };
}

test('a failed preparation leaves reviewed input editable; a later preparation freezes the exact command input', async t => {
  const prepared: PrepareValue[] = [], submitted: CommitValue[] = [], second = deferred();
  const ui = panel(t, {
    async prepareCommit(value) {
      prepared.push(value);
      if (prepared.length === 1) throw Error('Content staging failed before command dispatch.');
      await second.promise;
    },
    async commit(value) {
      submitted.push(value);
      return { stored: true, materialized: { outcome: 'accepted' }, operationId: value.operationId };
    },
  });
  await ui.choose(); ui.edit('First human review'); ui.click('#media-commit');
  await until(() => ui.$('#media-result').textContent.includes('Content staging failed'));
  assert.equal(submitted.length, 0);
  assert.equal(ui.$('#media-review').readOnly, false);
  assert.equal(ui.$('#media-commit').disabled, false);

  ui.edit('Revised human review'); ui.click('#media-commit');
  await until(() => prepared.length === 2);
  assert.equal(ui.$('#media-review').readOnly, true);
  assert.equal(ui.$('#media-commit').disabled, true);
  // Synthetic input bypasses the browser's readOnly behavior. The handler must
  // still preserve the reviewed values already sent to preparation.
  ui.edit('Late synthetic edit');
  second.resolve();
  await until(() => ui.$('#media-result').textContent.includes('Saved. It’s on this device and reaches everyone else as they sync.'));
  assert.equal(submitted.length, 1);
  assert.equal((submitted[0].reviewed as { text?: string }).text, 'Revised human review');
  assert.equal(submitted[0].candidate.id, prepared[1].candidate.id);
  assert.equal(submitted[0].operationId, prepared[1].operationId);
  assert.equal(ui.$('#media-review').readOnly, true);
  assert.equal(ui.$('#media-new').disabled, false);
});

test('discarding while content preparation is pending prevents a late command', async t => {
  const preparation = deferred(), prepared: PrepareValue[] = [], submitted: CommitValue[] = [];
  const ui = panel(t, {
    async prepareCommit(value) { prepared.push(value); await preparation.promise; },
    async commit(value) { submitted.push(value); return {}; },
  });
  await ui.choose(); ui.edit('Cancelled observation'); ui.click('#media-commit');
  await until(() => prepared.length === 1);
  ui.click('#media-cancel');
  assert.equal(prepared[0].signal.aborted, true);
  assert.equal(ui.$('#media-preview').hidden, true);
  preparation.resolve(); await setImmediate(); await setImmediate();
  assert.equal(submitted.length, 0);
  assert.equal(ui.$('#media-result').textContent, '');
  await ui.choose();
  assert.equal(ui.$('#media-review').readOnly, false);
  assert.equal(ui.$('#media-commit').disabled, false);
});

test('an uncertain review accepts only its original durable acknowledgment, not unrelated work', async t => {
  const submitted: CommitValue[] = [], ui = panel(t, { prepareCommit: async () => {}, commit: async value => { submitted.push(value); throw Error('uncertain reply'); } });
  await ui.choose(); ui.edit('reviewed'); ui.click('#media-commit'); await until(() => submitted.length === 1);
  assert.equal(ui.$('#media-new').disabled, true);
  ui.controls.resolved({ stored: true, operationId: 'unrelated' }); assert.equal(ui.$('#media-new').disabled, true);
  ui.controls.resolved({ stored: true, operationId: submitted[0].operationId, materialized: null }); assert.equal(ui.$('#media-new').disabled, false, 'Local durability permits another review without waiting for peers or materialization');
});

test('capability gating inspects only camera and microphone and preserves file and typed fallbacks', async t => {
  const ui = panel(t, {
    prepareCommit: async () => {},
    commit: async () => ({}),
    capabilities: async () => ({
      capabilities: {
        camera: { available: false, permission: 'unknown' as const },
        microphone: { available: true, permission: 'denied' as const },
      },
    }),
  });
  await until(() => ui.$('#media-camera').hidden);
  assert.equal(ui.$('#media-file').disabled, false);
  assert.equal(ui.$('#voice-start').disabled, true);
  assert.match(ui.$('#voice-status').textContent, /type your note instead/);
  await ui.choose(); ui.edit('Manual review without sensors');
  assert.equal(ui.$('#media-review').readOnly, false);
  assert.equal(ui.$('#media-commit').disabled, false);
});


test('permission refresh updates task-relevant routes and late capability responses cannot reopen closed controls', async t => {
  const late = deferred<Awaited<ReturnType<Capabilities>>>(); let call = 0;
  const ui = panel(t, { prepareCommit: async () => {}, commit: async () => ({}), capabilities: async () => {
    if (++call === 1) return { capabilities: { camera: { available: true, permission: 'denied' as const }, microphone: { available: false, permission: 'unknown' as const } } };
    return late.promise;
  } });
  await until(() => ui.$('#voice-start').hidden);
  assert.equal(ui.$('#media-camera').disabled, true);
  ui.emit('capabilities'); ui.controls.close();
  late.resolve({ capabilities: { camera: { available: true, permission: 'granted' as const }, microphone: { available: true, permission: 'granted' as const } } });
  await setImmediate();
  assert.equal(ui.$('#media-camera').disabled, true);
  assert.equal(ui.$('#voice-start').hidden, true);
});
