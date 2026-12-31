// The Desktop's browser preflight (docs/tutorial/templates/desktop/engine-support.ts): its feature
// probes are valid Wasm, desktop chrome never flashes before the check, Electron 33 / Chromium 130
// gets actionable guidance + compatibility mode when only `exnref` is missing, and fatal missing
// features stay hard-blocked.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  ELECTRON_EXNREF_FLAG,
  ENGINE_FEATURES,
  EXNREF_COMPAT_STORAGE_KEY,
  checkEngine,
  isExnrefOnlyMissing,
  missingFeatures,
  showUnsupported,
  unsupportedText,
  type EngineFeature,
  type EngineGlobals,
} from '../../docs/tutorial/templates/desktop/engine-support.ts';
import { friendlyError, friendlyTerminal } from '../../docs/tutorial/templates/desktop/friendly-failures.ts';
import { fake } from './helpers/fake.ts';

interface FakeNode {
  tag: string;
  id: string;
  type: string;
  textContent: string;
  attrs: Record<string, string>;
  kids: FakeNode[];
  style: Record<string, string>;
  listeners: Record<string, (() => void)[]>;
  parent: FakeNode | null;
  append(...c: unknown[]): void;
  remove(): void;
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, fn: () => void): void;
}

function fakeDocument() {
  const makeNode = (tag = 'div'): FakeNode => {
    const node: FakeNode = {
      tag,
      id: '',
      type: '',
      textContent: '',
      attrs: {},
      kids: [],
      style: {},
      listeners: {},
      parent: null,
      append(...items) {
        for (const item of items) {
          const child = item as FakeNode;
          child.parent = node;
          node.kids.push(child);
        }
      },
      remove() {
        if (!node.parent) return;
        node.parent.kids = node.parent.kids.filter(c => c !== node);
        node.parent = null;
      },
      setAttribute(name, value) { node.attrs[name] = value; },
      addEventListener(type, fn) { (node.listeners[type] ??= []).push(fn); },
    };
    return node;
  };
  const body = makeNode('body');
  const documentElement = { dataset: { engineGate: 'pending' } as Record<string, string> };
  const findById = (root: FakeNode, id: string): FakeNode | null => {
    if (root.id === id) return root;
    for (const child of root.kids) {
      const hit = findById(child, id);
      if (hit) return hit;
    }
    return null;
  };
  const allText = (root: FakeNode): string => [root.textContent, ...root.kids.map(allText)].filter(Boolean).join('\n');
  const doc = {
    documentElement,
    body,
    createElement: makeNode,
    getElementById: (id: string) => findById(body, id),
  };
  return { doc: fake<Document>(doc), body, documentElement, findById: (id: string) => findById(body, id), allText: () => allText(body) };
}

function fakeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    data,
  };
}

test('every feature module is valid Wasm in an engine that has the feature', async () => {
  for (const feature of ENGINE_FEATURES.filter((f): f is EngineFeature & { wasm: Uint8Array<ArrayBuffer> } => Boolean(f.wasm))) {
    await WebAssembly.compile(feature.wasm); // throws with the reason if a module is malformed
    assert.equal(WebAssembly.validate(feature.wasm), true, feature.id);
  }
  assert.deepEqual(missingFeatures(), [], 'Node 24 has everything the Desktop needs');
});

test('a browser that lacks multiple/fatal features stays hard-blocked with no continue button', () => {
  const missing = missingFeatures({ validate: () => { throw new Error('x'); } });
  assert.ok(missing.some(m => m.id === 'exnref'));
  assert.equal(isExnrefOnlyMissing(missing), false);
  const { doc, body, documentElement, findById } = fakeDocument();
  let continued = false;
  const state = checkEngine({
    doc,
    validate: () => { throw new Error('x'); },
    onContinue: () => { continued = true; },
  });
  assert.equal(state.ok, false);
  assert.equal(state.degraded, false);
  assert.equal(state.canContinueWithoutExnref, false);
  assert.equal(documentElement.dataset.engineGate, 'blocked');
  assert.equal(body.kids.length, 1);
  assert.equal(findById('engine-continue-compat'), null, 'fatal missing features must not offer Continue anyway');
  assert.equal(state.continueWithoutExnref(), false);
  assert.equal(continued, false);

  // No WebAssembly at all (Lockdown Mode) and missing HTTPS also stay hard-blocked
  const noWasm = missingFeatures({ globals: fake<EngineGlobals>({ crypto: globalThis.crypto, AbortSignal: globalThis.AbortSignal, Promise: globalThis.Promise }) });
  assert.equal(noWasm[0]?.id, 'webassembly');
  assert.equal(isExnrefOnlyMissing(noWasm), false);
  const noHttps = missingFeatures({ globals: fake<EngineGlobals>({ WebAssembly: globalThis.WebAssembly, AbortSignal: globalThis.AbortSignal, Promise: globalThis.Promise }) });
  assert.deepEqual(noHttps.map(m => m.id), ['secure-context']);
  assert.equal(isExnrefOnlyMissing(noHttps), false);
});

test('exnref-only missing (Electron 33 / Chromium 130) shows Electron V8 flag and graceful compatibility mode', () => {
  const exnrefWasm = ENGINE_FEATURES.find(f => f.id === 'exnref')!.wasm!;
  const validateWithoutExnref = (bytes: Uint8Array<ArrayBuffer>) =>
    bytes === exnrefWasm ? false : WebAssembly.validate(bytes);
  const missing = missingFeatures({ validate: validateWithoutExnref });
  assert.deepEqual(missing.map(m => m.id), ['exnref']);
  assert.equal(isExnrefOnlyMissing(missing), true);

  const text = unsupportedText(missing);
  assert.match(text.lead, /Chrome 137 or later \(or Electron 37\+\)/);
  assert.ok(text.electronHint?.includes(ELECTRON_EXNREF_FLAG));

  const { doc, documentElement, findById, allText } = fakeDocument();
  const storage = fakeStorage();
  const globals = fake<EngineGlobals>({
    WebAssembly: globalThis.WebAssembly,
    crypto: globalThis.crypto,
    AbortSignal: globalThis.AbortSignal,
    Promise: globalThis.Promise,
    sessionStorage: storage,
    location: { search: '' },
  });
  let booted = 0;
  const state = checkEngine({
    doc,
    globals,
    validate: validateWithoutExnref,
    onContinue: () => { booted++; },
  });

  assert.equal(state.ok, false);
  assert.equal(state.degraded, false);
  assert.equal(state.hasExnref, false);
  assert.equal(state.canContinueWithoutExnref, true);
  assert.equal(documentElement.dataset.engineGate, 'blocked');
  assert.ok(allText().includes(ELECTRON_EXNREF_FLAG), 'card must include the Electron V8 flag');
  const continueBtn = findById('engine-continue-compat');
  assert.ok(continueBtn, 'exnref-only missing must offer Continue anyway button');
  assert.match(continueBtn.textContent, /without Python, Lua & less/);
  assert.equal(booted, 0);

  // Clicking Continue switches to compatibility mode, reveals desktop, mounts banner, and boots once
  continueBtn.listeners.click?.[0]?.();
  assert.equal(state.degraded, true);
  assert.equal(documentElement.dataset.engineGate, 'compat');
  assert.equal(findById('engine-unsupported'), null, 'blocking card is removed');
  const banner = findById('engine-compat-banner');
  assert.ok(banner, 'non-intrusive compatibility banner is mounted');
  assert.ok(allText().includes(ELECTRON_EXNREF_FLAG));
  assert.equal(storage.getItem(EXNREF_COMPAT_STORAGE_KEY), '1');
  assert.equal(booted, 1);

  // Subsequent reload with ?compat=no-exnref or retained sessionStorage enters compat mode directly
  const second = fakeDocument();
  const preOpted = checkEngine({
    doc: second.doc,
    globals: fake<EngineGlobals>({
      WebAssembly: globalThis.WebAssembly,
      crypto: globalThis.crypto,
      AbortSignal: globalThis.AbortSignal,
      Promise: globalThis.Promise,
      location: { search: '?compat=no-exnref' },
    }),
    validate: validateWithoutExnref,
  });
  assert.equal(preOpted.degraded, true);
  assert.equal(second.documentElement.dataset.engineGate, 'compat');
  assert.equal(second.findById('engine-unsupported'), null);
  assert.ok(second.findById('engine-compat-banner'));
});

test('desktop chrome stays hidden before engine check passes (zero flash) and exnref errors are friendly', async () => {
  const html = await readFile(new URL('../../docs/tutorial/templates/desktop/index.html', import.meta.url), 'utf8');
  assert.match(html, /<html\b[^>]*data-engine-gate="pending"/, 'index.html must start with data-engine-gate="pending"');
  assert.match(html, /:root\[data-engine-gate="pending"\] #computer-section,\s*:root\[data-engine-gate="blocked"\] #computer-section\s*\{\s*display:\s*none\s*!important;\s*\}/);

  const pageTs = await readFile(new URL('../../docs/tutorial/templates/desktop/page.ts', import.meta.url), 'utf8');
  assert.match(pageTs, /whenEngineReady\(/, 'page.ts must gate desktop chrome mount and boot on whenEngineReady');
  const mountIdx = pageTs.indexOf('mountDesktopShell();');
  const bootCheckIdx = pageTs.indexOf('if (!engineSupport.ok && !engineSupport.degraded) return;');
  assert.ok(bootCheckIdx > 0 && mountIdx > bootCheckIdx, 'mountDesktopShell() must not run before the engineSupport check');

  // Show unsupported directly renders the Electron flag when exnref is missing
  const { doc, allText } = fakeDocument();
  showUnsupported([{ id: 'exnref', name: 'WebAssembly exception handling (exnref)', why: 'Python, Lua, less and other programs use it' }], doc);
  assert.ok(allText().includes(ELECTRON_EXNREF_FLAG));

  // Runtime exnref CompileError produces friendly guidance with Electron flag
  const friendly = friendlyError(new Error('WebAssembly.CompileError: Compiling function #4 failed: invalid opcode 0x1f (try_table)'));
  assert.equal(friendly?.code, 'wasm_exnref_unsupported');
  assert.ok(friendly?.next.includes(ELECTRON_EXNREF_FLAG));

  const printed: { text?: string | null; errorText?: string }[] = [];
  friendlyTerminal(
    { text: '', errorText: 'WebAssembly.CompileError: unknown value type 0x69 (exnref)', error: true },
    block => { printed.push(block); },
  );
  assert.equal(printed.length, 1);
  assert.ok((printed[0]?.errorText ?? '').includes(ELECTRON_EXNREF_FLAG));
});
