// Two devices in a call page reach a direct WebRTC link and show each other's video:
// - the call template's page, published from a real agent workspace and claimed by the owner;
// - two browser devices of the owner's account (the second is let in by the first);
// - both join the call: each page's Worker signs the rendezvous over the page log's signals, each
//   tab holds its RTCPeerConnection, and each sees the other's camera, not "Relay (no video)";
// - the page's transport report lists the other device among its direct mesh links;
// - a warm reload links again with every signal frame on the page's open signal socket: no
//   `relaySignalFrame` request from either device (on a Chronolog without the socket relay, the
//   reload links by request).
import { test, expect, type Page } from '@playwright/test';
import { cp } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createAgentWorkspace } from './agent-workspace';
import { claim, OWNER, OWNER_TOKEN, SERVICE, signInFixture } from './local-helpers';

// Whether the pinned Chronolog sends relayed frames over the page's open signal socket (Chronolog
// batch5). Chronolog a20f857a relays every frame by request. Drop this once the pin includes batch5.
const socketRelay = readFileSync(resolve('node_modules/@chronolog/peer-session/types/packages/peer-session/src/log-service.d.ts'), 'utf8')
  .includes('send relayed signal frames over one');

/** The other participant's tile as this page shows it, with what its video element plays. */
const remoteTile = (page: Page) => page.evaluate(() => {
  const tile = [...document.querySelectorAll<HTMLElement>('.tr-grid .tr-tile')]
    .find(item => !/\(You\)/.test(item.querySelector('.tr-tile-label')?.textContent ?? ''));
  if (!tile) return null;
  const video = tile.querySelector('video');
  const stream = video?.srcObject as MediaStream | null;
  return {
    label: tile.querySelector('.tr-tile-label')?.textContent ?? '',
    width: video?.videoWidth ?? 0,
    liveVideo: stream?.getVideoTracks().filter(track => track.readyState === 'live' && !track.muted).length ?? 0,
  };
});

test('two devices in a call connect directly and show each other\'s video, not the relay', async ({ browser }) => {
  test.setTimeout(300_000);
  const ws = await createAgentWorkspace('e2e-call-direct-');
  const pageIds: string[] = [];
  const first = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  const second = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  try {
    await cp(resolve('test/fixtures/templates/call'), join(ws.app, 'templates/call'), { recursive: true });
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', `call-${Date.now().toString(36).slice(-6)}`);
    const created = await ws.tendril('page', 'new', 'standup', '--template', 'call', '--handle', 'call-scribe',
      '--param', 'title=Team Standup', '--no-publish');
    const pageId: string = created.id ?? created.page?.id;
    pageIds.push(pageId);
    const pageUrl = await ws.patchPageUrl(pageId);
    await ws.tendril('page', 'publish', 'standup');
    ws.startAgent();
    await ws.waitFor(e => e.page === pageId && e.canAuthor === true, 'call page can author', 90_000);

    const tabs: Page[] = [];
    for (const context of [first, second]) {
      await signInFixture(context, OWNER_TOKEN);
      await claim(context, { page_url: pageUrl });
      const tab = await context.newPage();
      await tab.goto(pageUrl);
      // The second device waits in the lobby until a member online lets it in (the owner account's devices are let in automatically)
      await expect(tab.getByRole('button', { name: 'Join call' })).toBeVisible({ timeout: 120_000 });
      tabs.push(tab);
    }
    for (const tab of tabs) await tab.getByRole('button', { name: 'Join call' }).click();
    for (const tab of tabs) await expect(tab.getByRole('button', { name: 'Leave call' })).toBeVisible({ timeout: 30_000 });

    // Each sees the other's camera over the direct link: a playing video, and no relay label
    for (const tab of tabs) {
      await expect.poll(() => remoteTile(tab), { timeout: 90_000, intervals: [500] })
        .toMatchObject({ width: expect.any(Number), liveVideo: 1 });
      const tile = await remoteTile(tab);
      expect(tile?.label).not.toContain('Relay (no video)');
      expect(tile?.width).toBeGreaterThan(0);
      await expect(tab.locator('.tr-pill.relay')).toHaveCount(0);
      // The page's transport report lists the other device among its mesh links. Every link is a
      // direct one (there is no relay kind any more). The page's agent is a member too, so it may
      // hold a link of its own.
      const report = await tab.evaluate(() => (window as any).tendril.transport.refresh());
      expect(report).toMatchObject({ protocol: 'tendriller.transport-diagnostics.v2', state: 'available', phase: 'connected' });
      expect(report.authenticatedPeers).toBe(report.connections.length);
      const devices = report.connections.filter((link: { peer: { role: string } }) => link.peer.role === 'own-device');
      expect(devices).toHaveLength(1);
      // The call asked for it, from this side or the other
      expect(devices[0].via.filter((why: string) => why === 'requested' || why === 'accepted')).not.toHaveLength(0);
    }

    // A warm reload of the first device links again by rendezvous over the page log's signals, each
    // frame sent on the page's open signal socket: neither device relays a frame by request
    const relayPosts: string[] = [];
    for (const context of [first, second]) {
      context.on('request', request => { if (/\/_tendril\/log\/relaySignalFrame$/.test(new URL(request.url()).pathname)) relayPosts.push(request.url()); });
    }
    const linkedDevices = (tab: Page) => tab.evaluate(async () => {
      const report = await (window as any).tendril.transport.refresh();
      return report.phase === 'connected' ? report.connections.filter((link: { peer: { role: string } }) => link.peer.role === 'own-device').length : 0;
    }).catch(() => 0);
    await tabs[0].reload();
    await expect.poll(() => linkedDevices(tabs[0]), { timeout: 90_000, intervals: [500] }).toBe(1);
    await expect.poll(() => linkedDevices(tabs[1]), { timeout: 30_000, intervals: [500] }).toBe(1);
    // Without the socket relay (Chronolog a20f857a) the same rendezvous goes by request
    if (socketRelay) expect(relayPosts).toEqual([]);
    else expect(relayPosts.length).toBeGreaterThan(0);
  } finally {
    await first.close().catch(() => {});
    await second.close().catch(() => {});
    await ws.cleanup(pageIds);
  }
});
