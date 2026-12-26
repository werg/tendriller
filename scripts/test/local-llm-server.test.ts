import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalLlmServer } from '../../docs/tutorial/shared/helpers/local-llm-server.ts';

type CallRecord = [string | undefined, string, string];

interface WorkerSelf {
  postMessage: (data: unknown) => void;
  onmessage?: (event: { data: unknown }) => void;
}

// Exercise the real inline worker with a tiny stand-in for the model download.
function fixture(t: TestContext, gpu?: { requestAdapter: () => Promise<unknown> }) {
  const calls: CallRecord[] = [];
  const original = Object.getOwnPropertyDescriptor(navigator, 'gpu');
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: gpu });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  class MockWorker {
    onmessage?: (event: { data: unknown }) => void;
    ready: Promise<WorkerSelf>;
    constructor(url: string) {
      this.ready = fetch(url).then(res => res.text()).then(source => {
        const self: WorkerSelf = { postMessage: (data: unknown) => this.onmessage?.({ data }) };
        const tf = {
          env: {},
          Wllama: class {
            async loadModelFromUrl(modelUrl: string, options: { n_gpu_layers: number }) {
              assert.equal(options.n_gpu_layers, 0);
              calls.push([modelUrl.split('/').pop(), 'wasm', 'Q4_K_M']);
            }
            async createChatCompletion() {
              return { choices: [{ message: { content: '4' } }] };
            }
          },
          pipeline: async (_task: unknown, model: string, options: { device: string; dtype: string }) => {
            calls.push([model, options.device, options.dtype]);
            return async () => [{ generated_text: '4' }];
          },
        };
        Function('self', 'tfMock', source.replaceAll(/import\("[^"]+"\)/gu, 'Promise.resolve(tfMock)'))(self, tf);
        return self;
      });
    }
    postMessage(data: unknown): void {
      void this.ready.then(self => self.onmessage?.({ data }));
    }
    terminate(): void {}
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: MockWorker });
  const server = createLocalLlmServer();
  t.after(() => {
    server.destroy();
    if (original) Object.defineProperty(navigator, 'gpu', original);
    else Reflect.deleteProperty(navigator, 'gpu');
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  return { server, calls };
}

test('exposed WebGPU with a refused adapter falls back before downloading weights', async t => {
  const { server, calls } = fixture(t, { requestAdapter: async () => { throw Error('unavailable'); } });
  await server.preload();
  assert.equal(server.getStatus().mode, 'cpu');
  assert.equal(server.getStatus().webgpuSupported, false);
  assert.equal(calls[0][1], 'wasm');
});

test('a prompt during preload shares the download and a closed server cannot restart it', async t => {
  const { server, calls } = fixture(t);
  const loading = server.preload();
  const chat = server.handleVirtualHttpRequest({ id: 'overlap', body: { messages: [] } });
  await loading;
  assert.equal((await chat).status, 200);
  assert.equal(calls.length, 1);
  server.destroy();
  await assert.rejects(server.preload(), /closed/);
  assert.equal(calls.length, 1);
});
