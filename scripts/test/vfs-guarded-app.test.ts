import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vfsGuardedApp } from '../../docs/tutorial/templates/desktop/vfs-guarded-app.ts';
import { fake } from './helpers/fake.ts';

// An app whose methods read private fields, as Chronolog's LogApplication does (`sync()` reads `#syncing`)
class App {
  #syncing: Promise<void> | null = null;
  #lastOpId = 'op-7';
  submitted: unknown[] = [];
  released = 0;
  async sync(): Promise<string> { this.#syncing = Promise.resolve(); await this.#syncing; this.#syncing = null; return 'synced'; }
  get head(): string { return this.#lastOpId; }
  async readView() {
    const app = this;
    return { topics: ['vfs', 'wm'], topicLastOpId: (topic: string) => (topic === 'vfs' ? app.#lastOpId : null), release() { app.released++; } };
  }
  async submit(request: unknown) { this.submitted.push(request); return { ok: true }; }
}

type GuardedApp = ReturnType<typeof vfsGuardedApp<Parameters<typeof vfsGuardedApp>[0]>>;
/** A write with only what the wrapper reads or passes through. */
const write = (fields: Record<string, unknown>): Parameters<GuardedApp['submit']>[0] => fields as unknown as Parameters<GuardedApp['submit']>[0];

test('the prewarm app reaches the real app: methods and getters that read private fields work through it', async () => {
  const app = new App();
  const guarded = vfsGuardedApp(app as unknown as Parameters<typeof vfsGuardedApp>[0], 'desktop');
  assert.equal(await (guarded as unknown as App).sync(), 'synced', 'a method reading a private field throws through the wrapper');
  assert.equal((guarded as unknown as App).head, 'op-7');
  assert.equal(typeof guarded.readView, 'function');
});

test('a Desktop write without expects expects vfs as it stands; others pass through unchanged', async () => {
  const app = new App();
  const guarded = vfsGuardedApp(fake<Parameters<typeof vfsGuardedApp>[0]>(app), 'desktop');
  await guarded.submit(write({ domain: 'desktop', op: 'spawn' }));
  assert.deepEqual(app.submitted.at(-1), { domain: 'desktop', op: 'spawn', expects: [{ topic: 'vfs', entry: 'op-7' }] });
  assert.equal(app.released, 1, 'the view read for the guard is released');
  const own = write({ domain: 'desktop', op: 'spawn', expects: [{ topic: 'wm', entry: null }] });
  await guarded.submit(own);
  assert.equal(app.submitted.at(-1), own);
  const other = write({ domain: 'chat', op: 'say' });
  await guarded.submit(other);
  assert.equal(app.submitted.at(-1), other);
});
