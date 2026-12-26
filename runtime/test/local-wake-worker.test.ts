import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { createHash, webcrypto } from 'node:crypto';
import { build } from '../../scripts/lib/esbuild.ts';

const compiled = await build({ entryPoints: [new URL('../src/voice/worker.ts', import.meta.url).pathname], bundle: true, format: 'iife', platform: 'browser', write: false });
const digest = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

interface WorkerMessage {
  id: number;
  ready?: boolean;
  error?: string;
  matched?: boolean;
  command?: string;
  text?: string;
}

function environment({ scriptHash, modelSize }: { scriptHash?: string; modelSize?: number } = {}) {
  const assets = new Map<string, Uint8Array>([
    ['https://speech.test/engine.js', new TextEncoder().encode('/* verified fixture code */')],
    ['https://speech.test/engine.wasm', new Uint8Array([0, 97, 115, 109])],
    ['https://speech.test/model.bin', new Uint8Array([1, 3, 7, 9])],
  ]);
  const messages: WorkerMessage[] = [];
  const reads: Array<{ url: string; options?: RequestInit }> = [];
  const imports: string[] = [];
  const revoked: string[] = [];
  const freed: number[] = [];
  const loads: Array<{ ptr: number; length: bigint }> = [];
  let text = 'ambient private conversation', serial = 0;
  const engine = {
    HEAPU8: new Uint8Array(2_000_000),
    _malloc(size: number) { const ptr = serial + 128; serial = ptr + size; return ptr; },
    _free(ptr: number) { freed.push(ptr); },
    _cactus_load(ptr: number, length: bigint) { loads.push({ ptr, length }); return 0; },
    ccall() { return 0; },
    UTF8ToString() { return JSON.stringify({ text }); },
  };
  class WorkerURL extends URL {
    static override createObjectURL(blob: Blob) { assert.equal(blob.type, 'text/javascript'); return 'blob:verified-fixture'; }
    static override revokeObjectURL(value: string) { revoked.push(value); }
  }
  const self: {
    location: { href: string };
    postMessage(message: WorkerMessage): void;
    importScripts(url: string): void;
    onmessage?: (event: { data: Record<string, unknown> }) => Promise<void> | void;
  } = {
    location: { href: 'https://speech.test/worker.js' },
    postMessage: message => { messages.push(structuredClone(message)); },
    importScripts(url) { imports.push(url); },
  };
  runInNewContext(compiled.outputFiles[0].text, {
    self, crypto: webcrypto, URL: WorkerURL, Blob, ArrayBuffer, Uint8Array, Float32Array, Set,
    fetch: async (url: string, options?: RequestInit) => {
      reads.push({ url, options });
      const bytes = assets.get(url)!;
      return new Response(new Uint8Array(bytes), { headers: { 'Content-Length': String(bytes.byteLength) } });
    },
    createCactus: async () => engine,
  });
  const config = {
    engine: {
      script: 'https://speech.test/engine.js', script_sha256: scriptHash ?? digest(assets.get('https://speech.test/engine.js')!),
      script_size: assets.get('https://speech.test/engine.js')!.byteLength,
      wasm: 'https://speech.test/engine.wasm', wasm_sha256: digest(assets.get('https://speech.test/engine.wasm')!), wasm_size: 4,
    },
    modelUrl: 'https://speech.test/model.bin', modelSha256: digest(assets.get('https://speech.test/model.bin')!), modelSize: modelSize ?? 4,
  };
  return {
    messages, reads, imports, revoked, freed, loads, engine,
    setText(value: string) { text = value; },
    async init() { await self.onmessage?.({ data: { id: 1, action: 'init', ...config } }); return messages.at(-1)!; },
    async request(data: Record<string, unknown>) { await self.onmessage?.({ data: { id: 2, ...data } }); return messages.at(-1)!; },
  };
}

test('every executable/model asset is verified before code executes, including exact script bytes', async () => {
  const env = environment(); assert.deepEqual(await env.init(), { id: 1, ready: true });
  assert.equal(env.reads.length, 3); assert.deepEqual(env.imports, ['blob:verified-fixture']); assert.deepEqual(env.revoked, env.imports);
  assert.equal(env.loads[0].length, 4n); assert.equal(env.freed.length, 1);
  assert.ok(env.reads.every(read => read.options?.redirect === 'error' && read.options?.credentials === 'same-origin'));
  const tampered = environment({ scriptHash: '0'.repeat(64) }); assert.match((await tampered.init()).error ?? '', /hash mismatch/); assert.deepEqual(tampered.imports, []);
  const oversized = environment({ modelSize: 3 }); assert.match((await oversized.init()).error ?? '', /declared size/); assert.deepEqual(oversized.imports, []);
  const truncated = environment({ modelSize: 5 }); assert.match((await truncated.init()).error ?? '', /size mismatch/); assert.deepEqual(truncated.imports, []);
});

test('ambient transcripts remain inside the worker; only an exact phrase and its command leave', async () => {
  const env = environment(); await env.init();
  const audio = new Float32Array(1600).fill(0.1);
  const ambient = await env.request({ action: 'detect', samples: audio.buffer, phrase: 'Hey Tendril', language: 'en' });
  assert.deepEqual(ambient, { id: 2, matched: false, command: '' }); assert.equal(audio.some(value => value !== 0), false);
  assert.ok(!JSON.stringify(env.messages).includes('ambient private conversation'));
  env.setText('Hey tendrils, open the window.');
  assert.equal((await env.request({ action: 'detect', samples: new Float32Array(1600).buffer, phrase: 'Hey Tendril', language: 'en' })).matched, false);
  env.setText('Hey Tendril, open the window.');
  assert.deepEqual(await env.request({ action: 'detect', samples: new Float32Array(1600).buffer, phrase: 'Hey Tendril', language: 'en' }), { id: 2, matched: true, command: 'open the window.' });
  env.setText('Open the window.');
  assert.deepEqual(await env.request({ action: 'transcribe', samples: new Float32Array(1600).buffer, language: 'en' }), { id: 2, text: 'Open the window.' });
});
