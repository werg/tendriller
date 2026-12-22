import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalLlmServer, llmSummary } from '../../docs/tutorial/shared/helpers/local-llm-server.mjs';

// Exercise the real inline worker with a tiny stand-in for the model download.
function fixture(t, gpu) {
  const calls = [];
  const original = Object.getOwnPropertyDescriptor(navigator, 'gpu');
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: gpu });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.assign(globalThis, { Worker: class {
    /** @type {((event: { data: unknown }) => void) | undefined} */ onmessage;
    constructor(url) {
      this.ready = fetch(url).then(res => res.text()).then(source => {
        const self = { postMessage: data => this.onmessage?.({ data }) };
        const tf = {
          env: {},
          Wllama: class {
            async loadModelFromUrl(url, options) {
              assert.equal(options.n_gpu_layers, 0);
              calls.push([url.split('/').pop(), 'wasm', 'Q4_K_M']);
            }
            async createChatCompletion() {
              return { choices: [{ message: { content: '4' } }] };
            }
          },
          pipeline: async (_, model, options) => {
            calls.push([model, options.device, options.dtype]);
            return async () => [{ generated_text: '4' }];
          },
        };
        Function('self', 'tfMock', source.replaceAll(/import\("[^"]+"\)/gu, 'Promise.resolve(tfMock)'))(self, tf);
        return self;
      });
    }
    postMessage(data) { void this.ready.then(self => self.onmessage({ data })); }
    terminate() {}
  } });
  const server = createLocalLlmServer();
  t.after(() => {
    server.destroy();
    if (original) Object.defineProperty(navigator, 'gpu', original);
    else Reflect.deleteProperty(navigator, 'gpu');
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else delete globalThis.Worker;
  });
  return { server, calls };
}

test('Pi loads q4 on CPU and reuses the loaded model for chat without a GPU', async t => {
  const {server, calls} = fixture(t);
  assert.equal(server.getStatus().mode, 'cpu');
  await server.preload();
  const response = await server.handleVirtualHttpRequest({id:'local', body:{messages:[]}});
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).choices[0].message.content, '4');
  assert.deepEqual(calls, [['LFM3-1.7B-Q4_K_M.gguf', 'wasm', 'Q4_K_M']]);
  assert.match(server.getStatus().detail, /ready on CPU/);
});

test('exposed WebGPU with a refused adapter falls back before downloading weights', async t => {
  const {server, calls} = fixture(t, {requestAdapter: async () => { throw Error('unavailable'); }});
  await server.preload();
  assert.equal(server.getStatus().mode, 'cpu');
  assert.equal(server.getStatus().webgpuSupported, false);
  assert.equal(calls[0][1], 'wasm');
});

test('a usable GPU keeps q4f16 and switching to CPU replaces the worker', async t => {
  const {server, calls} = fixture(t, {requestAdapter: async () => ({features:new Set(['shader-f16'])})});
  await server.preload();
  server.setConfig({mode:'cpu'});
  await server.preload();
  assert.deepEqual(calls.map(c=>c.slice(1)), [['webgpu','q4f16'],['wasm','Q4_K_M']]);
  server.setConfig({mode:'endpoint'});
  await server.preload();
  assert.equal(calls.length, 2);
});

test('a prompt during preload shares the download and a closed server cannot restart it', async t => {
  const {server, calls} = fixture(t);
  const loading = server.preload();
  const chat = server.handleVirtualHttpRequest({id:'overlap', body:{messages:[]}});
  await loading;
  assert.equal((await chat).status, 200);
  assert.equal(calls.length, 1);
  server.destroy();
  await assert.rejects(server.preload(), /closed/);
  assert.equal(calls.length, 1);
});

test('the Pi window status is one line; only a failure or a missing URL needs setup, with a next step', () => {
  const local = { mode: 'cpu', baseUrl: 'http://127.0.0.1:11434/v1', endpointModel: 'qwen2.5-coder:1.5b' };
  const endpoint = { ...local, mode: 'endpoint' };
  // A local model that is not loaded yet still works: it loads on the first prompt
  assert.deepEqual(llmSummary({ mode: 'webgpu', phase: 'idle' }, { ...local, mode: 'webgpu' }),
    { text: 'LFM3-1.7B · WebGPU · loads on first prompt', needsSetup: false, nextStep: '' });
  assert.equal(llmSummary({ mode: 'cpu', phase: 'loading', progress: 42 }, local).text, 'LFM3-1.7B · loading 42%');
  assert.equal(llmSummary({ mode: 'cpu', phase: 'loading', progress: null }, local).text, 'LFM3-1.7B · loading…');
  assert.equal(llmSummary({ mode: 'cpu', phase: 'ready', detail: 'LFM3-1.7B ready on CPU' }, local).text, 'LFM3-1.7B · ready');
  assert.equal(llmSummary({ mode: 'endpoint', phase: 'idle' }, endpoint).text, 'qwen2.5-coder:1.5b · via 127.0.0.1:11434');
  assert.equal(llmSummary({ mode: 'endpoint', phase: 'busy' }, endpoint).text, 'qwen2.5-coder:1.5b · thinking…');
  assert.equal(llmSummary({ mode: 'endpoint', phase: 'ready', detail: 'Endpoint ready (200)' }, endpoint).text, 'qwen2.5-coder:1.5b · ready');
  // Nearest failures: an endpoint without a URL, an unreachable endpoint and a model that did not load
  const noUrl = llmSummary({ mode: 'endpoint', phase: 'idle' }, { ...endpoint, baseUrl: ' ', endpointModel: '' });
  assert.equal(noUrl.text, 'Endpoint · needs setup');
  assert.equal(noUrl.needsSetup, true);
  assert.match(noUrl.nextStep, /Enter the URL of an Ollama or OpenAI-compatible server/);
  const down = llmSummary({ mode: 'endpoint', phase: 'error', detail: 'Endpoint HTTP 404' }, endpoint);
  assert.deepEqual([down.text, down.needsSetup], ['qwen2.5-coder:1.5b · needs setup', true]);
  assert.match(down.nextStep, /^Pi could not use http:\/\/127\.0\.0\.1:11434\/v1 \(Endpoint HTTP 404\)\. Check the URL, model and token/);
  const failed = llmSummary({ mode: 'webgpu', phase: 'error', detail: 'Local model worker crashed' }, { ...local, mode: 'webgpu' });
  assert.deepEqual([failed.text, failed.needsSetup], ['LFM3-1.7B · needs setup', true]);
  assert.match(failed.nextStep, /Try LFM3-1\.7B \(CPU\), or connect an Ollama/);
});
