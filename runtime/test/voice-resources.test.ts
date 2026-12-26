import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';
import { RUNTIME_FEATURES } from '../resources.ts';

const compiled = await build({
  entryPoints: [new URL('../src/voice/resources.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Resources', platform: 'browser', write: false,
});
const runtime = { identity: { base: '/page/' }, assetUrl: (path: string) => `https://fixture.example/runtime/${path}` };

function environment(metadata = structuredClone(RUNTIME_FEATURES), fetcher?: (options?: RequestInit) => Promise<unknown>) {
  const requests: Array<{ url: unknown; options?: RequestInit }> = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let serial = 0;
  const context: Record<string, unknown> = {
    URL, DOMException, AbortController, location: { href: 'https://fixture.example/page/' },
    setTimeout(fn: () => void, ms: number) { const id = ++serial; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id: number) { timers.delete(id); },
    fetch: async (url: unknown, options?: RequestInit) => {
      requests.push({ url, options });
      return fetcher ? fetcher(options) : { ok: true, json: async () => ({ features: metadata }) };
    },
  };
  runInNewContext(compiled.outputFiles[0].text, context);
  return { api: (context as typeof context & { Resources: typeof import('../src/voice/resources.ts') }).Resources, requests, timers };
}

test('metadata cannot substitute executable assets, model bytes, undisclosed sizes or URLs', async () => {
  type MutableSpeech = {
    engine: { script_sha256?: string; wasm_sha256: string; script: string; script_size: number; wasm_size: number };
    sha256: string; url: string; size: number; total_size: number;
  };
  const changes: Array<(speech: MutableSpeech) => void> = [
    speech => { speech.engine.script_sha256 = 'a'.repeat(64); },
    speech => { delete speech.engine.script_sha256; },
    speech => { speech.sha256 = 'a'.repeat(64); },
    speech => { speech.engine.wasm_sha256 = 'a'.repeat(64); },
    speech => { speech.engine.script = 'https://other.example/engine.js'; },
    speech => { speech.url = 'https://other.example/model'; },
    speech => { speech.size++; },
    speech => { speech.total_size++; },
    speech => { speech.engine.script_size++; },
    speech => { speech.engine.wasm_size++; },
  ];
  for (const change of changes) {
    const metadata = structuredClone(RUNTIME_FEATURES);
    change(metadata.speech as MutableSpeech);
    const env = environment(metadata);
    await assert.rejects(env.api.loadSpeechResources(runtime as unknown as Parameters<typeof env.api.loadSpeechResources>[0]), /verified model/);
    assert.equal(env.requests.length, 1); assert.equal(env.timers.size, 0);
  }
});
