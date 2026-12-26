import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tempDir } from './helpers/temp-dir.ts';

interface InferenceGlobals {
  inferenceEvents?: string[];
}

for (const cleanupFailure of [false, true]) {
  test(`inference peer detaches from the agent program${cleanupFailure ? ' even after service cleanup fails' : ''}`, async t => {
    const directory = tempDir(t, 'inference-lifecycle-');
    await mkdir(join(directory, 'media'));
    await copyFile(new URL('../../docs/tutorial/shared/cli-lifetime.ts', import.meta.url), join(directory, 'cli-lifetime.ts'));
    for (const name of ['inference-peer.ts', 'inference-protocol.ts'])
      await copyFile(new URL(`../../docs/tutorial/shared/media/${name}`, import.meta.url), join(directory, 'media', name));
    const events: string[] = [];
    (globalThis as InferenceGlobals).inferenceEvents = events;
    await writeFile(join(directory, 'media/inference-service.ts'), `
export function servePeerInference() {
  return { done: Promise.resolve(), async close() {
    globalThis.inferenceEvents.push('service-closed');
    ${cleanupFailure ? "throw Error('fixture:service-cleanup-failed');" : ''}
  } };
}
`);
    await writeFile(join(directory, 'provider.mjs'), 'export const createInferenceProvider = async () => async () => ({ text: "unused" });\n');
    const { runInference } = await import(pathToFileURL(join(directory, 'media/inference-peer.ts')).href) as {
      runInference: (options: {
        attach: (page: string | undefined, opts: { signal?: AbortSignal }) => Promise<{ session: { identity: { publicKey: string }; close: () => void }; detach: () => Promise<void> }>;
        args: string[];
      }) => Promise<void>;
    };
    const attach = async (page: string | undefined, { signal }: { signal?: AbortSignal }) => {
      assert.equal(page, 'notes'); assert(signal === undefined || signal instanceof AbortSignal);
      return { session: { identity: { publicKey: 'a'.repeat(3904) }, close() { throw Error('must not close the agent-owned session'); } },
        async detach() { events.push('detached'); } };
    };
    const running = runInference({ attach, args: ['--page', 'notes', '--allow-device', 'a'.repeat(3904), '--provider', join(directory, 'provider.mjs')] });
    if (cleanupFailure) await assert.rejects(running, /fixture:service-cleanup-failed/); else await running;
    assert.deepEqual(events, ['service-closed', 'detached']);
  });
}
