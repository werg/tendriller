import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const compiled = await build({
  entryPoints: [new URL('../src/installation.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Installation', platform: 'browser', write: false,
});
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

interface InstallEnvOptions {
  standalone?: boolean;
  secure?: boolean;
  noMatchMedia?: boolean;
  framed?: boolean;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  appleStandalone?: boolean;
}

interface OfferOptions {
  outcome?: string;
  choice?: Promise<{ outcome: string }>;
  prompt?: () => Promise<unknown>;
}

interface InstallStatus {
  state: string;
  platform: string;
}

function environment(options: InstallEnvOptions = {}) {
  const calls = { prompts: 0, requests: 0, writes: 0 };
  const display = Object.assign(new EventTarget(), { matches: options.standalone ?? false });
  const win = Object.assign(new EventTarget(), {
    isSecureContext: options.secure ?? true,
    matchMedia: options.noMatchMedia ? undefined : () => display,
  });
  Object.assign(win, { self: win, top: options.framed ? {} : win });
  const navigator: Record<string, unknown> = {
    userAgent: options.userAgent ?? 'Mozilla/5.0 (Linux; Android 15)',
    platform: options.platform ?? '', maxTouchPoints: options.maxTouchPoints ?? 0,
    standalone: options.appleStandalone ?? false,
    serviceWorker: { register() { calls.requests++; throw Error('must not register'); } },
  };
  const context: Record<string, unknown> = {
    window: win, navigator, setTimeout,
    fetch() { calls.requests++; throw Error('must not fetch'); },
    localStorage: { setItem() { calls.writes++; throw Error('must not write'); } },
  };
  runInNewContext(compiled.outputFiles[0].text, context);
  const Installation = context.Installation as {
    createInstallation(): { api: { prompt(): Promise<string>; status(): InstallStatus; on(cb: (v: InstallStatus) => void): () => void } };
  };
  const controller = Installation.createInstallation();
  const reports: InstallStatus[] = [];
  controller.api.on(value => reports.push(plain(value)));
  function offer({ outcome = 'accepted', choice, prompt }: OfferOptions = {}) {
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      userChoice: choice ?? Promise.resolve({ outcome }),
      prompt() { calls.prompts++; return prompt ? prompt() : Promise.resolve(); },
    });
    win.dispatchEvent(event);
    return event;
  }
  return {
    ...controller, window: win, navigator, display, reports, calls, offer,
    displayMode(value: boolean) { display.matches = value; display.dispatchEvent(new Event('change')); },
  };
}

test('only an available browser event enables prompting and each event is consumed exactly once', async () => {
  const env = environment();
  assert.equal(await env.api.prompt(), 'unavailable');
  const event = env.offer();
  assert.equal(event.defaultPrevented, true);
  assert.equal(env.api.status().state, 'available');
  const pending = env.api.prompt();
  assert.equal(env.calls.prompts, 1, 'prompt must run synchronously in the user gesture');
  assert.equal(env.api.status().state, 'manual');
  assert.equal(await env.api.prompt(), 'unavailable');
  assert.equal(await pending, 'accepted');
  assert.equal(env.api.status().state, 'manual', 'acceptance does not confirm a completed install');
  assert.equal(env.calls.prompts, 1);
  env.window.dispatchEvent(new Event('appinstalled'));
  assert.equal(env.api.status().state, 'installed');
  assert.deepEqual(env.reports.map(value => value.state), ['available', 'manual', 'installed']);
  assert.equal(env.calls.requests, 0);
});

test('a call outside a user gesture preserves the prompt for the next click', async () => {
  const env = environment();
  env.navigator.userActivation = { isActive: false };
  env.offer();
  assert.equal(await env.api.prompt(), 'unavailable');
  assert.equal(env.api.status().state, 'available');
  assert.equal(env.calls.prompts, 0);

  (env.navigator.userActivation as { isActive: boolean }).isActive = true;
  assert.equal(await env.api.prompt(), 'accepted');
  assert.equal(env.calls.prompts, 1);
});

test('installation through browser UI and standalone display changes suppress promotion', async () => {
  const env = environment(); env.offer();
  env.displayMode(true);
  assert.equal(env.api.status().state, 'installed');
  assert.equal(await env.api.prompt(), 'unavailable');
  env.displayMode(false);
  assert.equal(env.api.status().state, 'manual');
  env.window.dispatchEvent(new Event('appinstalled'));
  const event = env.offer();
  assert.equal(event.defaultPrevented, false);
  assert.equal(env.api.status().state, 'installed');
  assert.equal(env.calls.prompts, 0);
});

test('Apple devices including iPad desktop mode get manual instructions and standalone detection', () => {
  for (const options of [
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)' },
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', platform: 'MacIntel', maxTouchPoints: 5 },
  ]) {
    assert.deepEqual(plain(environment(options).api.status()), { state: 'manual', platform: 'ios' });
    assert.deepEqual(plain(environment({ ...options, appleStandalone: true }).api.status()), { state: 'installed', platform: 'ios' });
  }
  assert.equal(environment({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', platform: 'MacIntel' }).api.status().platform, 'desktop');
  assert.equal(environment({ noMatchMedia: true }).api.status().state, 'manual');
});

test('insecure and embedded pages do not capture browser installation events', async () => {
  for (const options of [{ secure: false }, { framed: true }]) {
    const env = environment(options), event = env.offer();
    assert.equal(env.api.status().state, 'unavailable');
    assert.equal(event.defaultPrevented, false);
    assert.equal(await env.api.prompt(), 'unavailable');
    assert.equal(env.calls.prompts, 0);
  }
});
