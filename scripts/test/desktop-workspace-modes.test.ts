import assert from 'node:assert/strict';
import test from 'node:test';
import { initialDesktopSnapshot } from '../../docs/tutorial/templates/desktop/startup.ts';
import { sessionChipLabel, sessionChipName } from '../../docs/tutorial/templates/desktop/desktop-a11y.ts';
import {
  describeBootFailure,
  formatOpeningStage,
  isPrivateFirstDemoConfig,
  isSharedRoomConfig,
  isTransitoryRoomConfig,
  openingPrefixForConfig,
  resolveWorkspaceMode,
  shouldDeferInitialLaunch,
} from '../../docs/tutorial/shared/helpers/workspace-mode.ts';
import { createBrowserPageForkProvider } from '../../session/browser-forks.ts';
import { receiveForkSeed, type ForkConfiguration, type ForkIdentity } from '../../session/log-forks.ts';
import { createLogIdentity } from '@chronolog/peer-session/log-service';

const testConfig = (overrides: Partial<ForkConfiguration> = {}): ForkConfiguration => ({
  applicationId: 'a'.repeat(64),
  page_url: 'https://child.example/s/secretkey/',
  forkReceiverPresent: true,
  forkHandoff: {
    requestId: 'room-test-12345678',
    sourceOrigin: 'https://parent.example',
    parentLogId: 'b'.repeat(64),
    mode: 'closed',
    label: 'Invite-only test room',
    keepParentWriters: false,
    lifetime: 'ephemeral',
    starter: 'state',
  },
  ...overrides,
});

const testIdentity = (): ForkIdentity => {
  const id = createLogIdentity();
  return {
    publicKeyHex: id.publicKeyHex,
    wrapPublicKey: id.wrapPublicKey,
    wrapSecretKey: id.wrapSecretKey,
  };
};

test('resolveWorkspaceMode distinguishes personal, invite-only shared, and public shared VMs clearly', () => {
  // Landing demo for anonymous visitor stays personal (browser-local)
  const landingDemo = { privateLog: false, params: { demoMode: true } };
  assert.equal(isTransitoryRoomConfig(landingDemo), false);
  assert.equal(isSharedRoomConfig(landingDemo), false);
  assert.equal(isPrivateFirstDemoConfig(landingDemo), true);
  assert.deepEqual(
    (() => {
      const m = resolveWorkspaceMode({ configuration: landingDemo, workspaceReady: true, canWrite: true, administrator: false });
      return { kind: m.kind, vmScope: m.vmScope, dataOsMode: m.dataOsMode, chipLabel: m.chipLabel, readOnlyInShared: m.readOnlyInShared };
    })(),
    { kind: 'personal', vmScope: 'private', dataOsMode: 'private', chipLabel: 'Personal', readOnlyInShared: false },
  );

  // Invite-only transitory Shared VM (closed link) — even while connecting / read-only it must NOT say Personal/Private!
  const closedRoom = { transitoryRoom: true, privateLog: false, params: { transitoryRoom: true, initialScope: 'shared', roomVisibility: 'closed', demoMode: true } };
  assert.equal(openingPrefixForConfig(closedRoom), 'Invite-only Shared VM');
  const closedConnecting = resolveWorkspaceMode({ configuration: closedRoom, workspaceReady: false, canWrite: false });
  assert.equal(closedConnecting.kind, 'shared-link');
  assert.equal(closedConnecting.dataOsMode, 'shared');
  // Nobody knows yet whether this device may write, so nothing says it may not
  assert.equal(closedConnecting.readOnlyInShared, false);
  assert.equal(closedConnecting.chipCue, '');
  assert.equal(closedConnecting.drawerNote, 'Connecting to this invite-only Shared VM…');
  assert.equal(closedConnecting.chipLabel, 'Invite-only VM');
  const closedReader = resolveWorkspaceMode({ configuration: closedRoom, workspaceReady: true, canWrite: false });
  assert.deepEqual([closedReader.kind, closedReader.readOnlyInShared, closedReader.chipCue], ['shared-link', true, 'Read-only']);
  assert.equal(closedConnecting.vmScope, 'private');

  const closedWriter = resolveWorkspaceMode({ configuration: closedRoom, workspaceReady: true, canWrite: true });
  assert.equal(closedWriter.kind, 'shared-link');
  assert.equal(closedWriter.vmScope, 'shared');
  assert.equal(closedWriter.sharedWrite, true);
  assert.equal(closedWriter.chipLabel, 'Invite-only VM');

  // Public transitory Shared VM (open / listed)
  const openRoom = { transitoryRoom: true, privateLog: false, params: { transitoryRoom: true, initialScope: 'shared', roomVisibility: 'open', demoMode: true } };
  assert.equal(openingPrefixForConfig(openRoom), 'Public Shared VM');
  const openWriter = resolveWorkspaceMode({ configuration: openRoom, workspaceReady: true, canWrite: true });
  assert.equal(openWriter.kind, 'shared-open');
  assert.equal(openWriter.vmScope, 'shared');
  assert.equal(openWriter.chipLabel, 'Public Shared VM');

  // Regression: initialScope='shared' without transitoryRoom is a permanent Shared VM, NOT transitory
  const permanentShared = { privateLog: false, params: { initialScope: 'shared', demoMode: true } };
  assert.equal(isTransitoryRoomConfig(permanentShared), false);
  assert.equal(isSharedRoomConfig(permanentShared), true);
  assert.equal(isPrivateFirstDemoConfig(permanentShared), false);
  const permClosed = resolveWorkspaceMode({ configuration: permanentShared, roomMeta: { visibility: 'closed' }, workspaceReady: true, canWrite: true });
  assert.equal(permClosed.kind, 'shared-link');
  assert.equal(permClosed.transitory, false);

  // Read-only anon on a non-shared 'write' page stays personal (matches existing e2e expectation)
  const writePage = { privateLog: false, params: {} };
  const anonWritePage = resolveWorkspaceMode({ configuration: writePage, workspaceReady: true, canWrite: false });
  assert.equal(anonWritePage.kind, 'personal');
  assert.equal(anonWritePage.dataOsMode, 'private');
});

test('sessionChipLabel and sessionChipName keep WCAG Label-in-Name across all three modes', () => {
  for (const kind of ['personal', 'shared-link', 'shared-open'] as const) {
    const label = sessionChipLabel(kind);
    const name = sessionChipName({ shared: kind, online: 2, cap: kind === 'personal' ? null : 10, readOnly: kind === 'shared-link' });
    assert.ok(name.startsWith(label), `expected "${name}" to start with "${label}"`);
  }
  assert.equal(sessionChipLabel('personal'), 'Personal');
  assert.equal(sessionChipLabel('shared-link'), 'Invite-only VM');
  assert.equal(sessionChipLabel('shared-open'), 'Public Shared VM');
});

test('shouldDeferInitialLaunch prevents spawning a local terminal before access resolves on Shared VMs', () => {
  assert.equal(shouldDeferInitialLaunch({ accessSettled: false, sharedConfig: true, privateFirstDemo: false }), true);
  assert.equal(shouldDeferInitialLaunch({ accessSettled: false, sharedConfig: false, privateFirstDemo: false }), true);
  assert.equal(shouldDeferInitialLaunch({ accessSettled: false, sharedConfig: false, privateFirstDemo: true }), false);
  assert.equal(shouldDeferInitialLaunch({ accessSettled: true, sharedConfig: true, privateFirstDemo: false }), false);
});

test('formatOpeningStage and describeBootFailure surface clear stages and actionable errors', () => {
  assert.equal(formatOpeningStage('creating-log', 0, false), 'creating shared workspace log');
  assert.equal(formatOpeningStage('waiting-for-source', 5_200, true), 'waiting for source tab to send workspace (5s)');
  assert.equal(formatOpeningStage('receiving-seed', 1_000, true), 'receiving workspace copy from source tab');
  assert.equal(formatOpeningStage(undefined, 6_000, true), 'preparing shared workspace copy (6s)');
  assert.match(describeBootFailure(Object.assign(Error('no source'), { code: 'PAGE_FORK_SOURCE_REQUIRED' })).title, /starting copy/u);
  assert.match(describeBootFailure(Object.assign(Error('wm missing'), { code: 'WORKSPACE_SNAPSHOT_TIMEOUT' })).next, /wm missing/u);
  assert.match(describeBootFailure(Object.assign(Error('quota'), { code: 'do_daily_quota_exceeded' })).next, /local personal apps/u);
});

test('initialDesktopSnapshot resolves when wm binds after one sync', async () => {
  let readyCalls = 0;
  let syncCalls = 0;
  const snap = await initialDesktopSnapshot(
    {
      async ready() { readyCalls++; throw Error('UNKNOWN_TOPIC:wm'); },
      async refresh() { return { wm: { list: [] } }; },
      subscribe: () => () => {},
    },
    { async sync() { syncCalls++; } },
  );
  assert.deepEqual(snap, { wm: { list: [] } });
  assert.equal(readyCalls, 1);
  assert.equal(syncCalls, 1);
});

test('initialDesktopSnapshot rejects with WORKSPACE_SNAPSHOT_TIMEOUT instead of hanging forever', async () => {
  const statuses: string[] = [];
  await assert.rejects(
    () => initialDesktopSnapshot(
      {
        async ready() { throw Error('UNKNOWN_TOPIC:wm'); },
        async refresh() { throw Error('UNKNOWN_TOPIC:wm'); },
        subscribe: () => () => {},
      },
      { async sync() {} },
      {
        timeoutMs: 80,
        onStatus: m => statuses.push(m),
        lastError: () => 'SESSION_TOPIC_NOT_QUERYABLE:wm',
      },
    ),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'WORKSPACE_SNAPSHOT_TIMEOUT');
      assert.match((err as Error).message, /SESSION_TOPIC_NOT_QUERYABLE:wm/u);
      return true;
    },
  );
  assert.ok(statuses.length >= 1, 'should report waiting status before timing out');
});

test('receiveForkSeed reports progress and fails immediately with source error instead of waiting for timeout', async () => {
  const configuration = testConfig();
  const handoff = configuration.forkHandoff!;
  const channelName = `tendriller/page-fork/v2:${configuration.applicationId}:${handoff.requestId}`;
  const stages: string[] = [];
  const peer = new BroadcastChannel(channelName);
  peer.onmessage = ({ data }) => {
    if (data?.type === 'keys') {
      peer.postMessage({
        protocol: 'tendriller/page-fork/v2',
        type: 'error',
        requestId: handoff.requestId,
        applicationId: configuration.applicationId,
        code: 'PAGE_FORK_TOO_LARGE',
        message: 'This page has too much content to copy.',
      });
    }
  };
  try {
    const started = Date.now();
    await assert.rejects(
      () => receiveForkSeed({
        configuration,
        identity: testIdentity(),
        timeoutMs: 3_000,
        onProgress: stage => stages.push(stage),
      }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, 'PAGE_FORK_TOO_LARGE');
        assert.match((err as Error).message, /too much content/u);
        return true;
      },
    );
    assert.deepEqual(stages, ['waiting-for-source']);
    assert.ok(Date.now() - started < 1_000, 'error should propagate immediately, not wait for timeout');
  } finally {
    peer.close();
  }
});

test('receiveForkSeed rejects immediately when forkReceiverPresent is false', async () => {
  await assert.rejects(
    () => receiveForkSeed({
      configuration: testConfig({ forkReceiverPresent: false }),
      identity: testIdentity(),
      timeoutMs: 3_000,
    }),
    (err: unknown) => (err as { code?: string }).code === 'PAGE_FORK_SOURCE_REQUIRED',
  );
});

test('createBrowserPageForkProvider relays prepare failures to popup and attaches roomUrl', async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const listeners = new Set<(event: MessageEvent) => unknown>();
  const postedToPopup: unknown[] = [];
  const appId = 'c'.repeat(64);
  const requestId = 'room-error-123456';
  const parentLogId = 'd'.repeat(64);
  const popup = {
    closed: false,
    location: { href: 'about:blank' },
    postMessage(msg: unknown) { postedToPopup.push(msg); },
    close() { popup.closed = true; },
  };
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'https://parent.example', pathname: '/' },
    addEventListener: (_type: string, fn: (event: MessageEvent) => unknown) => listeners.add(fn),
    removeEventListener: (_type: string, fn: (event: MessageEvent) => unknown) => listeners.delete(fn),
    open: () => popup,
  };
  try {
    const provider = createBrowserPageForkProvider({
      session: {
        extensions: {
          async call() {
            throw Object.assign(Error('This page has too much content to copy.'), { code: 'PAGE_FORK_TOO_LARGE' });
          },
        } as never,
      },
      configuration: { applicationId: appId, page_url: 'https://parent.example/' },
      openWindow: () => popup as unknown as Window,
      fetch: async () => new Response(JSON.stringify({
        id: 'abcdefghijkl',
        name: 'Secret Room',
        page_url: 'https://child.example/s/secretkey/',
        invite_url: 'https://child.example/s/secretkey/',
        bare_url: 'https://child.example/',
        open_url: 'https://child.example/s/secretkey/',
        visibility: 'closed',
        transitory: true,
        participantCap: 10,
        application: { id: appId },
        lifetime: 'ephemeral',
        expires_at: Date.now() + 86_400_000,
        forkHandoff: {
          requestId,
          sourceOrigin: 'https://parent.example',
          parentLogId,
          mode: 'closed',
          label: 'Secret Room',
          keepParentWriters: false,
          lifetime: 'ephemeral',
          starter: 'state',
        },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } }),
    });
    const run = provider({
      requestId,
      name: 'Secret Room',
      mode: 'closed',
      starter: 'state',
      announce: false,
      keepParentWriters: false,
      lifetime: 'ephemeral',
      transitory: true,
      visibility: 'closed',
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    for (const fn of listeners) {
      await fn({
        source: popup,
        origin: 'https://child.example',
        data: {
          protocol: 'tendriller/page-fork/v2',
          type: 'keys',
          requestId,
          applicationId: appId,
          parentLogId,
          publicKey: 'e'.repeat(64),
          wrapKey: 'f'.repeat(64),
        },
      } as unknown as MessageEvent);
    }
    await assert.rejects(
      () => run,
      (err: unknown) => {
        const failure = err as { code?: string; roomUrl?: string };
        assert.equal(failure.code, 'PAGE_FORK_TOO_LARGE');
        assert.equal(failure.roomUrl, 'https://child.example/s/secretkey/');
        return true;
      },
    );
    assert.deepEqual(postedToPopup, [{
      protocol: 'tendriller/page-fork/v2',
      requestId,
      applicationId: appId,
      type: 'error',
      code: 'PAGE_FORK_TOO_LARGE',
      message: 'This page has too much content to copy.',
    }]);
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('createBrowserPageForkProvider stops waiting when the new page says it could not open the copy', async () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const listeners = new Set<(event: MessageEvent) => unknown>();
  const postedToPopup: unknown[] = [];
  const appId = 'c'.repeat(64);
  const requestId = 'room-error-654321';
  const parentLogId = 'd'.repeat(64);
  const popup = {
    closed: false,
    location: { href: 'about:blank' },
    postMessage(msg: unknown) { postedToPopup.push(msg); },
    close() { popup.closed = true; },
  };
  (globalThis as { window?: unknown }).window = {
    location: { origin: 'https://parent.example', pathname: '/' },
    addEventListener: (_type: string, fn: (event: MessageEvent) => unknown) => listeners.add(fn),
    removeEventListener: (_type: string, fn: (event: MessageEvent) => unknown) => listeners.delete(fn),
    open: () => popup,
  };
  try {
    const provider = createBrowserPageForkProvider({
      session: {
        extensions: {
          async call() { throw Error('Nothing is prepared for a page that failed'); },
        } as never,
      },
      configuration: { applicationId: appId, page_url: 'https://parent.example/' },
      openWindow: () => popup as unknown as Window,
      fetch: async () => new Response(JSON.stringify({
        id: 'abcdefghijkl',
        name: 'Secret Room',
        page_url: 'https://child.example/s/secretkey/',
        invite_url: 'https://child.example/s/secretkey/',
        bare_url: 'https://child.example/',
        open_url: 'https://child.example/s/secretkey/',
        visibility: 'closed',
        transitory: true,
        participantCap: 10,
        application: { id: appId },
        lifetime: 'ephemeral',
        expires_at: Date.now() + 86_400_000,
        forkHandoff: {
          requestId,
          sourceOrigin: 'https://parent.example',
          parentLogId,
          mode: 'closed',
          label: 'Secret Room',
          keepParentWriters: false,
          lifetime: 'ephemeral',
          starter: 'state',
        },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } }),
    });
    const run = provider({
      requestId,
      name: 'Secret Room',
      mode: 'closed',
      starter: 'state',
      announce: false,
      keepParentWriters: false,
      lifetime: 'ephemeral',
      transitory: true,
      visibility: 'closed',
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    for (const fn of listeners) {
      await fn({
        source: popup,
        origin: 'https://child.example',
        data: {
          protocol: 'tendriller/page-fork/v2',
          type: 'error',
          requestId,
          applicationId: appId,
          code: 'PAGE_FORK_IDENTITY_MISMATCH',
          message: 'The copy does not match this page’s request.',
        },
      } as unknown as MessageEvent);
    }
    await assert.rejects(
      () => run,
      (err: unknown) => {
        const failure = err as { code?: string; roomUrl?: string };
        assert.equal(failure.code, 'PAGE_FORK_IDENTITY_MISMATCH');
        assert.equal(failure.roomUrl, 'https://child.example/s/secretkey/');
        return true;
      },
    );
    assert.deepEqual(postedToPopup, [], 'its own error is not sent back to it');
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

