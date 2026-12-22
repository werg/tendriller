import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vfsGuardedApp } from '../../docs/tutorial/templates/desktop/vfs-guarded-app.mjs';
import { fake } from './helpers/fake.mjs';

// An app whose methods read private fields, as Chronolog's LogApplication does (`sync()` reads `#syncing`)
class App {
  #syncing = null;
  #lastOpId = 'op-7';
  submitted = [];
  released = 0;
  async sync() { this.#syncing = Promise.resolve(); await this.#syncing; this.#syncing = null; return 'synced'; }
  get head() { return this.#lastOpId; }
  async readView() {
    const app = this;
    return { topics: ['vfs', 'wm'], topicLastOpId: topic => (topic === 'vfs' ? app.#lastOpId : null), release() { app.released++; } };
  }
  async submit(request) { this.submitted.push(request); return { ok: true }; }
}

/** A write with only what the wrapper reads or passes through. @param {Record<string, unknown>} fields */
const write = fields => /** @type {Parameters<ReturnType<typeof vfsGuardedApp<Parameters<typeof vfsGuardedApp>[0]>>['submit']>[0]} */ (/** @type {unknown} */ (fields));

test('the prewarm app reaches the real app: methods and getters that read private fields work through it', async () => {
  const app = new App();
  const guarded = vfsGuardedApp(app, 'desktop');
  assert.equal(await guarded.sync(), 'synced', 'a method reading a private field throws through the wrapper');
  assert.equal(guarded.head, 'op-7');
  assert.equal(typeof guarded.readView, 'function');
});

test('a Desktop write without assumes assumes vfs as it stands; others pass through unchanged', async () => {
  const app = new App();
  const guarded = vfsGuardedApp(/** @type {typeof fake<Parameters<typeof vfsGuardedApp>[0]>} */ (fake)(app), 'desktop');
  await guarded.submit(write({ domain: 'desktop', op: 'spawn' }));
  assert.deepEqual(app.submitted.at(-1), { domain: 'desktop', op: 'spawn', assumes: [{ topic: 'vfs', lastOpId: 'op-7' }] });
  assert.equal(app.released, 1, 'the view read for the guard is released');
  const own = write({ domain: 'desktop', op: 'spawn', assumes: [{ topic: 'wm', lastOpId: null }] });
  await guarded.submit(own);
  assert.equal(app.submitted.at(-1), own);
  const other = write({ domain: 'chat', op: 'say' });
  await guarded.submit(other);
  assert.equal(app.submitted.at(-1), other);
});
