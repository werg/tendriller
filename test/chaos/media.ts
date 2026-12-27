// Media executors and observations for the fixture's call page (call template:
// shared/ui/call-room.ts over shared/media/call-room.ts). Each call tab lives
// in its profile's browser context beside the notes tabs but is kept apart from
// them (runtime handle `.call`), so the notes invariants never read it.
import type { Page } from '@playwright/test';
import { ACCOUNTS, launchProfile } from './environment.ts';
import { EXECUTORS, createInvite, gotoLikeAPerson, poll, sample, watchPage, withAdminTab } from './driver.ts';
import type { CallTabView, Violation } from './invariants.ts';
import { isOwnerProfile, participantName, type Model } from './model.ts';
import type { ChaosDeparture, ChaosExecutor, ChaosRuntime, ChaosWorld } from './types.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const mediaUrl = (world: ChaosWorld, slug: string): string => world.golden.media![slug].page_url;
const label = (profileId: string, tabId: string): string => `${profileId}/${tabId}`;

function handleOf(runtime: ChaosRuntime, profileId: string) {
  const handle = runtime.profiles.get(profileId);
  if (!handle?.context) throw Error(`Profile ${profileId} is not open`);
  return handle;
}

/**
 * How a profile's tile is known in every call view: the device key its own tile named when it
 * joined, or `chaos-<profile>` before it ever joined, which no tile shows.
 */
export function participantKey(runtime: ChaosRuntime, profileId: string, slug: string): string {
  return runtime.callKeys?.get(`${profileId}/${slug}`) ?? participantName(profileId);
}

export function callPage(runtime: ChaosRuntime, profileId: string): Page | null {
  const page = runtime.profiles.get(profileId)?.call;
  return page && !page.isClosed() ? page : null;
}

const BLOCK_RTC = (): void => {
  Object.assign(globalThis, { RTCPeerConnection: class { constructor() { throw new Error('CHAOS_RTC_BLOCKED'); } } });
};

async function waitLobby(page: Page, timeoutMs = 90_000): Promise<void> {
  const ready = await poll(async () => (await page.getByRole('button', { name: 'Join call' }).count()) > 0
    || (await page.getByRole('button', { name: 'Leave call' }).count()) > 0, Boolean, { timeoutMs, intervalMs: 500 });
  if (!ready.ok) throw Error(`Call lobby did not render: ${(await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)}`);
}

async function recordCallDevice(runtime: ChaosRuntime, page: Page, profileId: string, slug: string): Promise<string | null> {
  const key = await poll(() => page.evaluate(() => (window.tendril?.application?.backend as { identity?: { publicKey?: string } } | undefined)?.identity?.publicKey ?? null),
    value => typeof value === 'string' && /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(value), { timeoutMs: 20_000 });
  if (key.ok && typeof key.value === 'string') runtime.callDevices!.set(`${profileId}/${slug}`, key.value);
  return key.ok && typeof key.value === 'string' ? key.value : null;
}

async function openCallTab(
  world: ChaosWorld,
  runtime: ChaosRuntime,
  params: { profile: string; slug: string; tab: string; rtc?: string },
  url = runtime.callEntry!.get(`${params.profile}/${params.slug}`) ?? mediaUrl(world, params.slug),
) {
  const handle = handleOf(runtime, params.profile);
  if (handle.call && !handle.call.isClosed()) await handle.call.close({ runBeforeUnload: false }).catch(() => {});
  const page = await handle.context!.newPage();
  watchPage(runtime, page, label(params.profile, params.tab));
  if (params.rtc === 'blocked') await page.addInitScript(BLOCK_RTC);
  handle.call = page; handle.callTab = params.tab;
  const started = Date.now();
  await gotoLikeAPerson(runtime, page, url);
  await waitLobby(page);
  sample(runtime, 'media.lobby', Date.now() - started);
  const device = await recordCallDevice(runtime, page, params.profile, params.slug);
  return { device, ms: Date.now() - started };
}

async function click(page: Page, name: string): Promise<void> {
  const button = page.getByRole('button', { name });
  await button.first().waitFor({ state: 'visible', timeout: 20_000 });
  await button.first().click({ timeout: 20_000 });
}

export const MEDIA_EXECUTORS: Record<string, ChaosExecutor> = {
  async 'media.open'(world, runtime, params) {
    return openCallTab(world, runtime, {
      profile: String(params.profile),
      slug: String(params.slug),
      tab: String(params.tab),
      ...(typeof params.rtc === 'string' ? { rtc: params.rtc } : {}),
    });
  },

  async 'media.join'(_world, runtime, params) {
    const page = callPage(runtime, params.profile);
    if (!page) throw Error(`No call tab for ${params.profile}`);
    const started = Date.now();
    await click(page, 'Join call');
    const joined = await poll(async () => (await page.getByRole('button', { name: 'Leave call' }).count()) > 0, Boolean, { timeoutMs: 30_000, intervalMs: 250 });
    if (!joined.ok) {
      const status = (await page.locator('.tr-lobby').innerText({ timeout: 2_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
      return { joined: false, status, violations: [{ invariant: 'call-join', profile: params.profile, slug: params.slug, detail: status }] };
    }
    sample(runtime, 'media.join', Date.now() - started);
    const own = await poll(() => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.tr-grid .tr-tile')]
      .find(tile => /\(You\)/.test(tile.querySelector('.tr-tile-label')?.textContent ?? ''))?.dataset.key ?? null), value => typeof value === 'string' && value.length > 0, { timeoutMs: 10_000, intervalMs: 250 });
    if (own.ok && typeof own.value === 'string') runtime.callKeys!.set(`${params.profile}/${params.slug}`, own.value);
    for (const departure of runtime.departures ?? []) if (departure.profile === params.profile && !departure.goneAt) departure.superseded = true;
    return { joined: true, ms: Date.now() - started };
  },

  async 'media.leave'(_world, runtime, params, model) {
    const page = callPage(runtime, params.profile);
    if (!page) throw Error(`No call tab for ${params.profile}`);
    await click(page, 'Leave call');
    await page.getByRole('button', { name: 'Join call' }).waitFor({ state: 'visible', timeout: 20_000 });
    watchDeparture(runtime, model, { profile: String(params.profile), slug: String(params.slug) }, 'leave');
    return {};
  },

  async 'media.camera'(_world, runtime, params) {
    const page = callPage(runtime, params.profile)!;
    const button = page.getByRole('button', { name: /Turn (off|on) camera/ });
    const before = await button.getAttribute('aria-pressed', { timeout: 10_000 });
    await button.click({ timeout: 10_000 });
    const after = await poll(() => page.getByRole('button', { name: /Turn (off|on) camera/ }).getAttribute('aria-pressed', { timeout: 2_000 }), value => !(value && typeof value === 'object' && 'error' in value) && value !== before, { timeoutMs: 10_000 });
    return { camera: after.value === 'true' };
  },

  async 'media.mic'(_world, runtime, params) {
    const page = callPage(runtime, params.profile)!;
    const button = page.getByRole('button', { name: /(Mute|Unmute) mic/ });
    const before = await button.getAttribute('aria-pressed', { timeout: 10_000 });
    await button.click({ timeout: 10_000 });
    const after = await poll(() => page.getByRole('button', { name: /(Mute|Unmute) mic/ }).getAttribute('aria-pressed', { timeout: 2_000 }), value => !(value && typeof value === 'object' && 'error' in value) && value !== before, { timeoutMs: 10_000 });
    return { mic: after.value === 'true' };
  },

  async 'media.screen'(_world, runtime, params) {
    const page = callPage(runtime, params.profile)!;
    const sharing = (await page.getByRole('button', { name: 'Stop sharing' }).count()) > 0;
    await click(page, sharing ? 'Stop sharing' : 'Share screen');
    const settled = await poll(async () => (await page.getByRole('button', { name: 'Stop sharing' }).count()) > 0, value => typeof value === 'boolean' && value !== sharing, { timeoutMs: 10_000 });
    return { screen: settled.ok ? !sharing : sharing, changed: settled.ok };
  },

  async 'media.reload'(_world, runtime, params, model) {
    const page = callPage(runtime, params.profile)!;
    const wasJoined = (await page.getByRole('button', { name: 'Leave call' }).count()) > 0;
    await page.reload({ timeout: 60_000 });
    await waitLobby(page);
    if (wasJoined) watchDeparture(runtime, model, { profile: String(params.profile), slug: String(params.slug) }, 'reload');
    return { wasJoined };
  },

  async 'media.close'(_world, runtime, params, model) {
    const handle = handleOf(runtime, params.profile);
    await handle.call?.close({ runBeforeUnload: false }).catch(() => {});
    handle.call = null;
    watchDeparture(runtime, model, { profile: String(params.profile), slug: String(params.slug) }, 'close');
    return {};
  },

  async 'media.invite'(world, runtime, params) {
    const invite = await world.tendril<{ link?: string }>(['page', 'invite', params.slug, '--email', ACCOUNTS.friend.email, '--role', 'writer'], { timeoutMs: 60_000 });
    const context = await launchProfile(world, params.profile, { account: 'friend' });
    runtime.profiles.set(params.profile, { context, tabs: new Map() });
    const opened = await openCallTab(world, runtime, {
      profile: String(params.profile),
      slug: String(params.slug),
      tab: String(params.tab),
      ...(typeof params.rtc === 'string' ? { rtc: params.rtc } : {}),
    }, invite.link);
    const entered = new URL(callPage(runtime, params.profile)!.url()); entered.hash = '';
    runtime.callEntry!.set(`${params.profile}/${params.slug}`, entered.href);
    const started = Date.now();
    const member = opened.device ? await poll(() => world.tendril<{ members?: Array<{ publicKey?: string }> }>(['page', 'devices', params.slug], { timeoutMs: 30_000 }),
      state => state !== null && !('error' in state) && (state.members ?? []).some(item => item.publicKey === opened.device), { timeoutMs: 90_000, intervalMs: 2_000 }) : { ok: false };
    if (member.ok) sample(runtime, 'media.inviteAdmitted', Date.now() - started);
    return {
      device: opened.device,
      admitted: member.ok,
      violations: member.ok ? [] : [{ invariant: 'invite-admits', profile: params.profile, slug: params.slug, device: opened.device, detail: 'The invited call device was not admitted within 90 s' }],
    };
  },

  async 'media.remove'(world, runtime, params, model) {
    const key = runtime.callDevices!.get(`${params.profile}/${params.slug}`);
    if (!key) return { removed: false, reason: 'device key unknown' };
    const started = Date.now();
    await world.tendril(['page', 'remove-device', params.slug, key], { timeoutMs: 60_000 });
    runtime.callRemovals!.push({ profile: params.profile, slug: params.slug, device: key, at: Date.now(), step: runtime.step });
    sample(runtime, 'media.remove', Date.now() - started);
    watchDeparture(runtime, model, { profile: String(params.profile), slug: String(params.slug) }, 'removed');
    return { removed: true, device: key };
  },

  async 'media.revokedJoin'(world, runtime, params) {
    const handle = handleOf(runtime, params.profile);
    let page = callPage(runtime, params.profile);
    if (!page) { page = await handle.context!.newPage(); watchPage(runtime, page, label(params.profile, params.tab)); handle.call = page; }
    await page.goto(runtime.callEntry!.get(`${params.profile}/${params.slug}`) ?? mediaUrl(world, params.slug), { timeout: 60_000 }).catch(() => {});
    const lobby = await poll(async () => (await page!.getByRole('button', { name: 'Join call' }).count()) > 0, Boolean, { timeoutMs: 15_000, intervalMs: 500 });
    let joined = false;
    if (lobby.ok) {
      await page.getByRole('button', { name: 'Join call' }).click({ timeout: 5_000 }).catch(() => {});
      joined = (await poll(async () => (await page!.getByRole('button', { name: 'Leave call' }).count()) > 0, Boolean, { timeoutMs: 10_000 })).ok;
    }
    const text = (await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
    return { lobby: lobby.ok, joined, text };
  },

  async 'viewer.join'(world, runtime, params, model) {
    const admin = (model?.profiles ?? []).filter(profile => isOwnerProfile(profile) && profile.open && profile.online)
      .flatMap(profile => profile.tabs.filter(tab => tab.slug === params.slug).map(tab => ({ profile: profile.id, tab: tab.id })))[0] ?? null;
    const invite = { link: await withAdminTab(world, runtime, admin, params.slug, page => createInvite(page, ACCOUNTS.friend.email, 'reader')) };
    const context = await launchProfile(world, params.profile, { account: 'friend' });
    runtime.profiles.set(params.profile, { context, tabs: new Map() });
    const page = await context.newPage();
    watchPage(runtime, page, label(params.profile, params.tab));
    runtime.profiles.get(params.profile)!.tabs.set(params.tab, page);
    const id = `${params.profile}/${params.slug}`;
    runtime.entryUrl.set(id, invite.link);
    const started = Date.now();
    await gotoLikeAPerson(runtime, page, invite.link);
    const key = await poll(() => page.locator('#public-key').inputValue({ timeout: 2_000 }), value => typeof value === 'string' && /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(value), { timeoutMs: 30_000 });
    const deviceKey = key.ok && typeof key.value === 'string' ? key.value : null;
    // Admitted as a reader: in the member list, and the tab renders the page's live snapshot.
    const member = deviceKey ? await poll(() => world.tendril<{ members?: Array<{ publicKey?: string; writer?: boolean; administrator?: boolean }> }>(['page', 'devices', params.slug], { timeoutMs: 30_000 }),
      state => state !== null && !('error' in state) && (state.members ?? []).some(item => item.publicKey === deviceKey), { timeoutMs: 90_000, intervalMs: 2_000 }) : { ok: false, value: null };
    const rendered = await poll(() => page.evaluate(() => document.getElementById('count')?.textContent ?? ''), text => typeof text === 'string' && /local snapshot [0-9a-f]{12}/.test(text), { timeoutMs: 60_000 });
    if (member.ok && deviceKey) {
      runtime.viewers!.add(deviceKey);
      runtime.admissions.push({ slug: params.slug, recipient: deviceKey, via: 'viewer-invite', step: runtime.step, ms: Date.now() - started });
      sample(runtime, 'admission.viewerInvite', Date.now() - started);
      const entered = new URL(page.url()); entered.hash = ''; runtime.entryUrl.set(id, entered.href);
    }
    const memberValue = member.ok && member.value && !('error' in member.value) ? member.value : null;
    const record = memberValue && deviceKey ? (memberValue.members ?? []).find(item => item.publicKey === deviceKey) ?? null : null;
    const status = await page.evaluate(() => {
      const submit = document.getElementById('submit') as HTMLButtonElement | null;
      return { connection: document.getElementById('connection-status')?.textContent ?? null, submit: submit ? !submit.disabled : null };
    }).catch(() => null);
    const violations: Violation[] = member.ok && rendered.ok ? [] : [{ invariant: 'viewer-reads', profile: params.profile, slug: params.slug, device: deviceKey, admitted: member.ok, rendered: rendered.ok, status }];
    if (record && (record.writer || record.administrator)) violations.push({ invariant: 'viewer-never-writes', profile: params.profile, slug: params.slug, device: deviceKey, detail: 'A read-only invite admitted a writer', member: record });
    return { device: deviceKey, admitted: member.ok, member: record, status, violations };
  },

  async 'viewer.write'(world, runtime, params) {
    const ui = await EXECUTORS['revoked.write'](world, runtime, params);
    if (ui.operationId || !ui.skipped) return { ...ui, via: 'ui' };
    const page = runtime.profiles.get(params.profile)?.tabs.get(params.tab) as Page;
    const text = params.text.trim();
    const api = await page.evaluate(async ({ text, noteId }) => {
      const backend = window.tendril?.application?.backend as { command?: (name: string, input: unknown) => Promise<{ operationId?: string; id?: string; inspect?: () => Promise<{ stored?: boolean; materialized?: { outcome?: string } }> }> } | undefined;
      if (!backend?.command) return { error: 'no backend' };
      try {
        const operation = await backend.command('putNote', { noteId, text });
        const facts = await Promise.resolve(operation.inspect?.()).catch(() => null);
        return { operationId: operation.operationId ?? operation.id ?? null, stored: facts?.stored ?? null, outcome: facts?.materialized?.outcome ?? null };
      } catch (error) { return { refused: String((error as NodeJS.ErrnoException)?.code ?? (error as Error)?.message ?? error).slice(0, 200) }; }
    }, { text, noteId: `viewer-${params.token}` }).catch((error: Error) => ({ error: String(error?.message ?? error).slice(0, 200) }));
    return { via: 'api', uiSkipped: ui.skipped, ...api, retained: text, saved: Boolean((api as { stored?: unknown }).stored), at: Date.now() };
  },
};
Object.assign(EXECUTORS, MEDIA_EXECUTORS);

function watchDeparture(runtime: ChaosRuntime, model: Model | undefined, params: { profile: string; slug: string }, how: string): void {
  const name = participantKey(runtime, params.profile, params.slug);
  const observers = (model?.profiles ?? []).filter(profile => profile.id !== params.profile && profile.open && profile.call?.joined)
    .map(profile => ({ id: profile.id, page: callPage(runtime, profile.id) })).filter((item): item is { id: string; page: Page } => Boolean(item.page));
  const departure: ChaosDeparture = { profile: params.profile, slug: params.slug, how, at: Date.now(), step: runtime.step, observers: observers.map(item => item.id) };
  runtime.departures!.push(departure);
  if (!observers.length) return;
  departure.watch = (async () => {
    for (const deadline = departure.at + 120_000; Date.now() < deadline;) {
      if (departure.superseded) return;
      const shown = await Promise.all(observers.map(({ page }) => page.isClosed() ? false
        : page.evaluate(targetKey => [...document.querySelectorAll<HTMLElement>('.tr-grid .tr-tile')].some(tile => tile.dataset.key === targetKey), name).catch(() => false)));
      if (!shown.some(Boolean)) { departure.goneAt = Date.now(); sample(runtime, `media.departure.${how}`, departure.goneAt - departure.at); return; }
      await sleep(250);
    }
    departure.timedOut = true;
  })().catch((error: Error) => { departure.watchError = String(error?.message ?? error).slice(0, 200); });
}

interface RawMediaTile {
  label: string;
  name: string;
  self: boolean;
  muted: boolean;
  relay: boolean;
  frames?: number;
  width?: number;
  luminance?: number | null;
  liveVideo?: number;
  liveAudio?: number;
  framesDecoded?: number;
  audioPackets?: number;
  audioEnergy?: number;
  framesRendered: number;
  decodedDelta: number;
  audioPacketsDelta: number;
  audioEnergyDelta: number;
}

export async function readCallView(page: Page, { windowMs = 2_500 } = {}): Promise<CallTabView & Record<string, unknown>> {
  const read = () => page.evaluate(async () => {
    const win = window as unknown as {
      __chaosMedia?: { probes: Map<string, { stream: MediaStream; video: HTMLVideoElement; frames: number }>; canvas?: HTMLCanvasElement };
      __firstAppRtcPeers?: RTCPeerConnection[];
    };
    const state: { probes: Map<string, { stream: MediaStream; video: HTMLVideoElement; frames: number }>; canvas?: HTMLCanvasElement } = (win.__chaosMedia ??= { probes: new Map() });
    const probeFor = (stream: MediaStream) => {
      let probe = state.probes.get(stream.id);
      if (probe && probe.stream === stream) return probe;
      probe?.video.remove();
      const video = document.createElement('video');
      video.muted = true; video.playsInline = true; video.autoplay = true;
      video.style.cssText = 'position:fixed;left:0;top:0;width:64px;height:36px;opacity:0;pointer-events:none';
      video.srcObject = stream; document.body.append(video);
      probe = { stream, video, frames: 0 };
      const tick = () => { probe!.frames++; if (video.isConnected) video.requestVideoFrameCallback(tick); };
      video.requestVideoFrameCallback(tick);
      void video.play().catch(() => {});
      state.probes.set(stream.id, probe);
      return probe;
    };
    const canvas = state.canvas ??= Object.assign(document.createElement('canvas'), { width: 32, height: 18 });
    const luminance = (video: HTMLVideoElement): number | null => {
      if (video.readyState < 2 || !video.videoWidth) return null;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(video, 0, 0, 32, 18);
      const { data } = ctx.getImageData(0, 0, 32, 18);
      let sum = 0; for (let i = 0; i < data.length; i += 4) sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      return Math.round(sum / (data.length / 4));
    };
    const receivers: Array<{ pc: RTCPeerConnection; receiver: RTCRtpReceiver }> = [];
    for (const pc of win.__firstAppRtcPeers ?? []) {
      if (pc.connectionState === 'closed') continue;
      for (const receiver of pc.getReceivers()) if (receiver.track) receivers.push({ pc, receiver });
    }
    const tiles: RawMediaTile[] = [];
    for (const tile of document.querySelectorAll<HTMLElement>('.tr-grid .tr-tile')) {
      const text = tile.querySelector('.tr-tile-label')?.textContent ?? '';
      const stream = (tile.querySelector('video')?.srcObject ?? null) as MediaStream | null;
      const self = /\(You\)/.test(text);
      const item: RawMediaTile = {
        label: text,
        name: tile.dataset.key || text.split(' · ')[0].replace(/ \(You\)$/, ''),
        self,
        muted: / · Muted/.test(text),
        relay: / · Relay \(no video\)/.test(text),
        framesRendered: 0,
        decodedDelta: 0,
        audioPacketsDelta: 0,
        audioEnergyDelta: 0,
      };
      if (stream) {
        const probe = probeFor(stream);
        const ids = new Set(stream.getTracks().map(track => track.id));
        item.frames = probe.frames; item.width = probe.video.videoWidth; item.luminance = luminance(probe.video);
        item.liveVideo = stream.getVideoTracks().filter(track => track.readyState === 'live' && !track.muted).length;
        item.liveAudio = stream.getAudioTracks().filter(track => track.readyState === 'live' && !track.muted).length;
        let framesDecoded = 0, audioPackets = 0, audioEnergy = 0;
        if (!self) for (const { pc, receiver } of receivers) {
          if (!ids.has(receiver.track.id)) continue;
          const stats = await pc.getStats(receiver.track).catch(() => null);
          stats?.forEach((report: { type?: string; kind?: string; framesDecoded?: number; packetsReceived?: number; totalAudioEnergy?: number }) => {
            if (report.type !== 'inbound-rtp') return;
            if (report.kind === 'video') framesDecoded += report.framesDecoded ?? 0;
            else { audioPackets += report.packetsReceived ?? 0; audioEnergy += report.totalAudioEnergy ?? 0; }
          });
        }
        Object.assign(item, { framesDecoded, audioPackets, audioEnergy });
      }
      tiles.push(item);
    }
    const pressed = (name: RegExp) => document.querySelector(`.tr-controls button[aria-pressed]`) && [...document.querySelectorAll('.tr-controls button')].find(button => name.test(button.textContent ?? ''))?.getAttribute('aria-pressed');
    return {
      joined: [...document.querySelectorAll('.tr-controls button')].some(button => button.textContent === 'Leave call'),
      lobby: Boolean(document.querySelector('.tr-lobby')),
      mic: pressed(/mic$/) ?? null, camera: pressed(/camera$/) ?? null,
      sharing: [...document.querySelectorAll('.tr-controls button')].some(button => button.textContent === 'Stop sharing'),
      relayPill: [...document.querySelectorAll('.tr-pill.relay')].map(item => item.textContent).join(' ') || null,
      removed: Boolean(window.tendril?.local?.closed) || /This device was removed/.test(document.body?.innerText?.slice(0, 2000) ?? ''),
      rtcPeers: (win.__firstAppRtcPeers ?? []).filter(pc => pc.connectionState === 'connected').length,
      links: (() => {
        try {
          const status = window.tendril?.transport?.status();
          return (status?.connections ?? []).map(item => `${item.peer?.role ?? '?'}${item.peer?.handle ? '@' + item.peer.handle : ''}:${item.via.join('+')}`);
        } catch { return null; }
      })(),
      negotiating: (win.__firstAppRtcPeers ?? []).filter(pc => pc.connectionState === 'connected' && pc.signalingState !== 'stable').map(pc => pc.signalingState),
      tiles,
    };
  });
  const first = await read();
  await sleep(windowMs);
  const second = await read();
  const before = new Map(first.tiles.map(tile => [tile.name + (tile.self ? '#self' : ''), tile]));
  for (const tile of second.tiles) {
    const earlier = before.get(tile.name + (tile.self ? '#self' : ''));
    tile.framesRendered = earlier && tile.frames !== undefined && earlier.frames !== undefined ? Math.max(0, tile.frames - earlier.frames) : 0;
    tile.decodedDelta = earlier ? Math.max(0, (tile.framesDecoded ?? 0) - (earlier.framesDecoded ?? 0)) : 0;
    tile.audioPacketsDelta = earlier ? Math.max(0, (tile.audioPackets ?? 0) - (earlier.audioPackets ?? 0)) : 0;
    tile.audioEnergyDelta = earlier ? Math.max(0, (tile.audioEnergy ?? 0) - (earlier.audioEnergy ?? 0)) : 0;
  }
  return { ...second, windowMs } as CallTabView & Record<string, unknown>;
}
