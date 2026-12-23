import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.mjs';
import { RUNTIME_FEATURES } from '../resources.mjs';
const compiled = await build({ entryPoints: [new URL('../src/voice/resources.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Resources', platform: 'browser', write: false });
const runtime = { identity: { base: '/page/' }, assetUrl: path => `https://fixture.example/runtime/${path}` };
function environment(metadata = structuredClone(RUNTIME_FEATURES), fetcher) {
  const requests = [], timers = new Map(); let serial = 0;
  const context = { URL, DOMException, AbortController, location: { href: 'https://fixture.example/page/' },
    setTimeout(fn, ms) { const id = ++serial; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); },
    fetch: async (url, options) => { requests.push({ url, options }); return fetcher ? fetcher(options) : { ok: true, json: async () => ({ features: metadata }) }; } };
  runInNewContext(compiled.outputFiles[0].text, context);
  return { api: context.Resources, requests, timers };
}
test('metadata cannot substitute executable assets, model bytes, undisclosed sizes or URLs', async () => {
  const changes = [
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
    const metadata = structuredClone(RUNTIME_FEATURES); change(metadata.speech);
    const env = environment(metadata);
    await assert.rejects(env.api.loadSpeechResources(runtime), /verified model/);
    assert.equal(env.requests.length, 1); assert.equal(env.timers.size, 0);
  }
});
