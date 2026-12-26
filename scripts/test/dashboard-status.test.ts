import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { DashboardShellOptions } from '../../docs/tutorial/shared/ui/dashboard.ts';
import { fake } from './helpers/fake.ts';

class MockNode {
  tag: string;
  children: MockNode[] = [];
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  className = '';
  textContent = '';
  hidden = false;
  classList = { toggle() { return false; }, add() {} };

  constructor(tag: string) {
    this.tag = tag;
  }

  append(...nodes: MockNode[]): void { this.children.push(...nodes); }
  prepend(...nodes: MockNode[]): void { this.children.unshift(...nodes); }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  addEventListener(): void {}
  remove(): void {}
  querySelector(): null { return null; }
}

/** The smallest DOM the dashboard shell needs; the connection pill is the element under test. */
function installDom(): void {
  globalThis.document = fake<Document>({
    createElement: (tag: string) => new MockNode(tag) as unknown as HTMLElement,
    createElementNS: (_ns: string | null, tag: string) => new MockNode(tag) as unknown as Element,
    getElementById: () => null,
    head: new MockNode('head') as unknown as HTMLHeadElement,
    body: new MockNode('body') as unknown as HTMLElement,
  });
}

// Partial sessions: the shell reads their connection status and subscribes to it, nothing else
const shellOptions = (options: unknown): DashboardShellOptions => options as DashboardShellOptions;
const flatten = (node: MockNode): MockNode[] => [node, ...node.children.flatMap(flatten)];

test('the dashboard connection pill follows the public session count and status stream, with an optional separate participation controller', async (t: TestContext) => {
  installDom();
  t.after(() => { delete (globalThis as { document?: Document }).document; });
  const { mountDashboardShell } = await import('../../docs/tutorial/shared/ui/dashboard.ts');
  const listeners = new Set<(status: Record<string, unknown>) => void>();
  const linkListeners = new Set<(status: Record<string, unknown>) => void>();
  const session = {
    status: { connectedPeers: 0, phase: 'ready' },
    onStatus(fn: (status: Record<string, unknown>) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    // A nested participation object is not part of the public session and must not be read.
    participation: {
      status: { connectedPeers: ['x', 'y'] },
      onStatus() { throw Error('must not subscribe'); },
    },
  };
  const link = {
    status: { phase: 'connecting' },
    onStatus(fn: (status: Record<string, unknown>) => void) {
      linkListeners.add(fn);
      return () => linkListeners.delete(fn);
    },
  };
  const container = new MockNode('main');
  const shell = mountDashboardShell(fake<HTMLElement>(container as unknown as Parameters<typeof fake<HTMLElement>>[0]), shellOptions({ session, participation: link }));
  const pill = () => flatten(shell.element as unknown as MockNode).find(node => node.className === 'td-pill' && node.dataset.tone !== undefined);
  assert.equal(pill()?.dataset.tone, 'warn');
  assert.equal(pill()?.children[1].textContent, 'Reconnecting…');
  for (const fn of linkListeners) fn({ phase: 'failed', error: 'NETWORK_UNAVAILABLE' });
  assert.equal(pill()?.dataset.tone, 'alert');
  assert.equal(pill()?.children[1].textContent, 'Offline (NETWORK_UNAVAILABLE)');
  for (const fn of listeners) fn({ connectedPeers: 1, phase: 'ready', connectionRevision: 2 });
  assert.equal(pill()?.dataset.tone, 'ok');
  assert.equal(pill()?.children[1].textContent, 'Live · direct to 1 device');
  for (const fn of listeners) fn({ connectedPeers: 3, phase: 'ready', connectionRevision: 3 });
  assert.equal(pill()?.children[1].textContent, 'Live · direct to 3 devices');
  shell.close();
  assert.equal(listeners.size, 0);
  assert.equal(linkListeners.size, 0);
});
