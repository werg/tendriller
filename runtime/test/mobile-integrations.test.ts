import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const layoutBundle = await build({
  entryPoints: [new URL('../src/utility-layout.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Layout', platform: 'browser', write: false,
});
const outputBundle = await build({
  entryPoints: [new URL('../src/voice/output.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'VoiceOutput', platform: 'browser', write: false,
});
const shareBundle = await build({
  entryPoints: [new URL('../src/share-target.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'ShareTarget', platform: 'browser', write: false,
});

test('observeVisualViewport publishes and restores viewport and keyboard CSS properties', () => {
  const props = new Map<string, string>();
  const style = {
    getPropertyValue: (name: string) => props.get(name) ?? '',
    getPropertyPriority: () => '',
    setProperty: (name: string, value: string) => { props.set(name, value); },
    removeProperty: (name: string) => { props.delete(name); },
  };
  const vv = Object.assign(new EventTarget(), { height: 800, offsetTop: 0 });
  const ctx: Record<string, unknown> = {
    window: { innerHeight: 800, visualViewport: vv },
    document: { documentElement: { style } },
  };
  runInNewContext(layoutBundle.outputFiles[0].text, ctx);

  const Layout = ctx.Layout as { observeVisualViewport(cb: (m: unknown) => void): () => void };
  const observed: unknown[] = [];
  const dispose = Layout.observeVisualViewport(m => observed.push(m));
  assert.equal(props.get('--tendril-viewport-height'), '800px');
  assert.equal(props.get('--tendril-keyboard-height'), '0px');

  vv.height = 480;
  vv.dispatchEvent(new Event('resize'));
  assert.equal(props.get('--tendril-viewport-height'), '480px');
  assert.equal(props.get('--tendril-keyboard-height'), '320px');
  assert.deepEqual(JSON.parse(JSON.stringify(observed.at(-1))), { viewportHeight: 480, keyboardHeight: 320 });

  dispose();
  assert.equal(props.has('--tendril-viewport-height'), false);
  assert.equal(props.has('--tendril-keyboard-height'), false);
});

test('createSpeechOutput sets Media Session metadata & handlers only while speaking and clears them on stop', async () => {
  const handlers = new Map<string, (() => void) | null>();
  const mediaSession: { metadata: { title?: string } | null; playbackState: string; setActionHandler(action: string, fn: (() => void) | null): void } = {
    metadata: null,
    playbackState: 'none',
    setActionHandler(action, fn) { handlers.set(action, fn); },
  };
  class FakeMediaMetadata { constructor(init: Record<string, unknown>) { Object.assign(this, init); } }
  const utterances: unknown[] = [];
  const speechSynthesis = {
    speaking: false,
    speak(u: unknown) { utterances.push(u); this.speaking = true; },
    cancel() { this.speaking = false; },
  };
  class FakeSpeechSynthesisUtterance { text: string; constructor(text: string) { this.text = text; } }
  const win = Object.assign(new EventTarget(), { speechSynthesis });
  const doc = Object.assign(new EventTarget(), { title: 'My App' });
  const ctx: Record<string, unknown> = {
    window: win, document: doc, navigator: { language: 'en-US', mediaSession },
    MediaMetadata: FakeMediaMetadata, SpeechSynthesisUtterance: FakeSpeechSynthesisUtterance,
    URL, location: new URL('https://app.test/'),
    setTimeout, clearTimeout, Promise, DOMException, AbortController,
  };
  runInNewContext(outputBundle.outputFiles[0].text, ctx);

  let pref = { voice: 'browser', audio: true, language: 'en-US' };
  const prefs = { get: () => pref, update: (patch: Partial<typeof pref>) => { pref = { ...pref, ...patch }; }, on: () => () => {} };
  const events: Array<[string, unknown]> = [];
  const VoiceOutput = ctx.VoiceOutput as {
    createSpeechOutput(base: string, bus: unknown, prefs: unknown, extra: undefined, meta: { title: string; artworkUrl: string }): { speak(text: string): void; dispose(): void };
  };
  const output = VoiceOutput.createSpeechOutput(
    'https://app.test/',
    { on: () => () => {}, emit: (t: string, v: unknown) => events.push([t, v]) },
    prefs,
    undefined,
    { title: 'Kitchen Helper', artworkUrl: 'https://app.test/_tendril/icon.svg' },
  );

  const currentMeta = () => mediaSession.metadata;
  assert.equal(currentMeta(), null);
  assert.equal(mediaSession.playbackState, 'none');

  output.speak('Timer is done.');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(mediaSession.playbackState, 'playing');
  assert.equal(currentMeta()?.title, 'Kitchen Helper');
  assert.equal(typeof handlers.get('pause'), 'function');
  assert.equal(typeof handlers.get('stop'), 'function');

  handlers.get('pause')!();
  assert.equal(mediaSession.playbackState, 'none');
  assert.equal(handlers.get('pause'), null);
  assert.equal(handlers.get('stop'), null);
  output.dispose();
});

test('createShareTarget consumes and deletes staged cache entry and strips _shared from URL', async () => {
  const store = new Map<string, Response>();
  const cache = {
    async match(key: string) { return store.get(key); },
    async delete(key: string) { return store.delete(key); },
  };
  const scope = 'https://app.test/p/';
  const id = '0123456789abcdef';
  const base = `${scope}_tendril/share-inbox/${id}`;
  store.set(`${base}/meta.json`, new Response(JSON.stringify({
    title: 'Article', text: 'Check this out', url: 'https://example.org',
    files: [{ name: 'note.txt', type: 'text/plain', index: 0 }],
    expiresAt: Date.now() + 60_000,
  })));
  store.set(`${base}/file-0`, new Response('hello shared file', { headers: { 'Content-Type': 'text/plain' } }));

  let replacedUrl: string | null = null;
  const ctx: Record<string, unknown> = {
    URL, File, Response, Blob, Promise, queueMicrotask,
    location: new URL(`${scope}?_shared=${id}&view=inbox`),
    history: { state: null, replaceState: (_s: unknown, _t: unknown, u: string) => { replacedUrl = u; } },
    caches: { async open() { return cache; } },
  };
  runInNewContext(shareBundle.outputFiles[0].text, ctx);

  const ShareTarget = ctx.ShareTarget as {
    createShareTarget(scope: string): { consume(): Promise<{ title: string; text: string; url: string; files: File[] } | null> };
  };
  const shareTarget = ShareTarget.createShareTarget(scope);
  const payload = await shareTarget.consume();
  assert.equal(payload?.title, 'Article');
  assert.equal(payload?.text, 'Check this out');
  assert.equal(payload?.url, 'https://example.org');
  assert.equal(payload?.files.length, 1);
  assert.equal(payload?.files[0].name, 'note.txt');
  assert.equal(await payload?.files[0].text(), 'hello shared file');
  assert.equal(replacedUrl, `${scope}?view=inbox`);
  assert.equal(store.size, 0);
  assert.equal(await shareTarget.consume(), null);
});

test('createShareTarget retries an empty inbox and notifies each listener once', async () => {
  const scope = 'https://app.test/p/';
  const id = '0123456789abcdef';
  const loc = new URL(scope);
  let meta: Response | undefined;
  const cache = { async match() { return meta; }, async delete() { meta = undefined; } };
  const ctx: Record<string, unknown> = {
    URL, location: loc, queueMicrotask,
    history: { state: null, replaceState: (_s: unknown, _t: unknown, url: string) => { loc.href = url; } },
    caches: { async open() { return cache; } },
  };
  runInNewContext(shareBundle.outputFiles[0].text, ctx);
  const ShareTarget = ctx.ShareTarget as {
    createShareTarget(scope: string): { consume(): Promise<unknown>; onShare(cb: (p: { text: string }) => void): void };
  };
  const target = ShareTarget.createShareTarget(scope);
  assert.equal(await target.consume(), null);
  loc.searchParams.set('_shared', id);
  assert.equal(await target.consume(), null);
  assert.equal(loc.searchParams.get('_shared'), id);

  meta = new Response(JSON.stringify({ text: 'Ready now' }));
  const seen: Array<[string, string]> = [];
  target.onShare(payload => seen.push(['a', payload.text]));
  target.onShare(payload => seen.push(['b', payload.text]));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [['a', 'Ready now'], ['b', 'Ready now']]);
  assert.equal(loc.search, '');
});
