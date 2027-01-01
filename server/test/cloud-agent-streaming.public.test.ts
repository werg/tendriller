import { describe, expect, it } from 'vitest';
import type { TranscriptContext } from '@earendil-works/pi-ai';
import { createWorkersAiProvider } from '../src/cloud-agents/models';

describe('Cloud Agent Workers AI SSE streaming', () => {
  it('streams SSE text deltas incrementally when Workers AI returns a ReadableStream', async () => {
    const encoder = new TextEncoder();
    let capturedPayload: Record<string, unknown> | null = null;
    const fakeAi = {
      async run(_model: string, payload: Record<string, unknown>) {
        capturedPayload = payload;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"First "}}]}\n\n'));
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"second."},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4}}\n\n'));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
      },
    };

    const provider = createWorkersAiProvider(fakeAi as unknown as Parameters<typeof createWorkersAiProvider>[0]);
    const model = {
      id: '@cf/openai/gpt-oss-120b',
      name: 'GPT-OSS 120B',
      api: 'openai-completions' as const,
      provider: 'workers-ai',
      baseUrl: 'workers-ai://binding',
      input: ['text' as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 128_000,
      maxTokens: 8_192,
    };
    const evStream = provider.streamSimple(model, {
      messages: [{ role: 'user', content: 'Hi', timestamp: Date.now() }],
    } as unknown as TranscriptContext);

    const deltas: string[] = [];
    let finalText = '';
    for await (const ev of evStream) {
      if (ev.type === 'text_delta') deltas.push(ev.delta);
      if (ev.type === 'done') {
        finalText = ev.message.content.filter(b => b.type === 'text').map(b => b.text).join('');
      }
    }

    expect((capturedPayload as { stream?: boolean } | null)?.stream).toBe(true);
    expect(deltas).toEqual(['First ', 'second.']);
    expect(finalText).toBe('First second.');
  });

  it('streams Workers AI SSE tool_calls incrementally even when tools are registered', async () => {
    const encoder = new TextEncoder();
    const seenPayloads: Record<string, unknown>[] = [];
    const fakeAi = {
      async run(_model: string, payload: Record<string, unknown>) {
        seenPayloads.push(payload);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Checking..."}}]}\n\n'));
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n'));
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"/src/app.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
      },
    };

    const provider = createWorkersAiProvider(fakeAi as unknown as Parameters<typeof createWorkersAiProvider>[0]);
    const model = {
      id: '@cf/openai/gpt-oss-120b',
      name: 'GPT-OSS 120B',
      api: 'openai-completions' as const,
      provider: 'workers-ai',
      baseUrl: 'workers-ai://binding',
      input: ['text' as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 128_000,
      maxTokens: 8_192,
    };
    const evStream = provider.streamSimple(model, {
      messages: [{ role: 'user', content: 'Inspect app.ts', timestamp: Date.now() }],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    } as unknown as TranscriptContext);

    const textDeltas: string[] = [];
    let toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
    let stopReason = '';
    for await (const ev of evStream) {
      if (ev.type === 'text_delta') textDeltas.push(ev.delta);
      if (ev.type === 'done') {
        stopReason = ev.reason;
        toolCalls = ev.message.content
          .filter(b => b.type === 'toolCall')
          .map(b => ({ id: b.id, name: b.name, arguments: b.arguments as Record<string, unknown> }));
      }
    }

    expect(seenPayloads[0]?.stream).toBe(true);
    expect(textDeltas).toEqual(['Checking...']);
    expect(stopReason).toBe('toolUse');
    expect(toolCalls).toEqual([{ id: 'call_1', name: 'read_file', arguments: { path: '/src/app.ts' } }]);
  });

  it('retries once without stream:true when a Workers AI model rejects streaming with tools', async () => {
    const seenPayloads: Record<string, unknown>[] = [];
    const fakeAi = {
      async run(_model: string, payload: Record<string, unknown>) {
        seenPayloads.push(payload);
        if (payload.stream === true) throw new Error('streaming unsupported with tools');
        return { choices: [{ message: { content: 'Recovered non-streaming reply' }, finish_reason: 'stop' }] };
      },
    };

    const provider = createWorkersAiProvider(fakeAi as unknown as Parameters<typeof createWorkersAiProvider>[0]);
    const model = {
      id: '@cf/openai/gpt-oss-120b',
      name: 'GPT-OSS 120B',
      api: 'openai-completions' as const,
      provider: 'workers-ai',
      baseUrl: 'workers-ai://binding',
      input: ['text' as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow: 128_000,
      maxTokens: 8_192,
    };
    const evStream = provider.streamSimple(model, {
      messages: [{ role: 'user', content: 'Hi', timestamp: Date.now() }],
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }],
    } as unknown as TranscriptContext);

    let finalText = '';
    for await (const ev of evStream) {
      if (ev.type === 'done') {
        finalText = ev.message.content.filter(b => b.type === 'text').map(b => b.text).join('');
      }
    }

    expect(seenPayloads.length).toBe(2);
    expect(seenPayloads[0]?.stream).toBe(true);
    expect(seenPayloads[1]?.stream).toBeUndefined();
    expect(finalText).toBe('Recovered non-streaming reply');
  });
});
