// Media executors and observations for the fixture's call page (call template:
// shared/ui/call-room.mjs over shared/media/call-room.mjs). Each call tab lives
// in its profile's browser context beside the notes tabs but is kept apart from
// them (runtime handle `.call`), so the notes invariants never read it.
//
// What a person sees is what is checked: tiles are identified by the display
// name each participant joins with (`chaos-<profile>`), and a tile's media
// counts only if frames of the stream that tile shows are actually rendered
// (requestVideoFrameCallback on a probe element fed the tile's own MediaStream),
// with the picture's brightness telling a live camera from a disabled one.
import { ACCOUNTS, launchProfile } from './environment.mjs';
import { EXECUTORS, createInvite, gotoLikeAPerson, poll, sample, watchPage, withAdminTab } from './driver.mjs';
import { isOwnerProfile } from './model.mjs';
import { participantName } from './model.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const mediaUrl = (world, slug) => world.golden.media[slug].page_url;
const label = (profileId, tabId) => `${profileId}/${tabId}`;

function handleOf(runtime, profileId) {
  const handle = runtime.profiles.get(profileId);
  if (!handle?.context) throw Error(`Profile ${profileId} is not open`);
  return handle;
}
/** The open call page of a profile, or null. */
/**
 * How a profile's tile is known in every call view: the device key its own tile named when it
 * joined, or `chaos-<profile>` before it ever joined, which no tile shows.
 */
export function participantKey(runtime, profileId, slug) {
  return runtime.callKeys?.get(`${profileId}/${slug}`) ?? participantName(profileId);
}

export function callPage(runtime, profileId) {
  const page = runtime.profiles.get(profileId)?.call;
  return page && !page.isClosed() ? page : null;
}

// A tab that cannot create RTCPeerConnections (a strict NAT/firewall stand-in): Chronolog must fall
// back to the encrypted relay, and the call must say the peer has no video rather than freeze.
const BLOCK_RTC = () => {
  Object.assign(globalThis, { RTCPeerConnection: class { constructor() { throw new Error('CHAOS_RTC_BLOCKED'); } } });
};

async function waitLobby(page, timeoutMs = 90_000) {
  const ready = await poll(async () => (await page.getByRole('button', { name: 'Join call' }).count()) > 0
    || (await page.getByRole('button', { name: 'Leave call' }).count()) > 0, Boolean, { timeoutMs, intervalMs: 500 });
  if (!ready.ok) throw Error(`Call lobby did not render: ${(await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)}`);
}

async function recordCallDevice(runtime, page, profileId, slug) {
  const key = await poll(() => page.evaluate(() => window.tendril?.application?.backend?.identity?.publicKey ?? null),
    value => /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(value ?? ''), { timeoutMs: 20_000 });
  if (key.ok) runtime.callDevices.set(`${profileId}/${slug}`, key.value);
  return key.ok ? key.value : null;
}

async function openCallTab(world, runtime, params, url = runtime.callEntry.get(`${params.profile}/${params.slug}`) ?? mediaUrl(world, params.slug)) {
  const handle = handleOf(runtime, params.profile);
  if (handle.call && !handle.call.isClosed()) await handle.call.close({ runBeforeUnload: false }).catch(() => {});
  const page = await handle.context.newPage();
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

/** Click a call control by its accessible name (a trusted click, as a person's). */
async function click(page, name) {
  const button = page.getByRole('button', { name });
  await button.first().waitFor({ state: 'visible', timeout: 20_000 });
  await button.first().click({ timeout: 20_000 });
}

export const MEDIA_EXECUTORS = {
  async 'media.open'(world, runtime, params) { return openCallTab(world, runtime, params); },

  async 'media.join'(_world, runtime, params) {
    const page = callPage(runtime, params.profile);
    if (!page) throw Error(`No call tab for ${params.profile}`);
    const started = Date.now();
    // No name to type: the call shows the page member's name, and one account's devices share it.
    // Tiles name their device key, so a participant is known by the key its own tile names
    // (participantKey)
    await click(page, 'Join call');
    const joined = await poll(async () => (await page.getByRole('button', { name: 'Leave call' }).count()) > 0, Boolean, { timeoutMs: 30_000, intervalMs: 250 });
    if (!joined.ok) {
      const status = (await page.locator('.tr-lobby').innerText({ timeout: 2_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
      return { joined: false, status, violations: [{ invariant: 'call-join', profile: params.profile, slug: params.slug, detail: status }] };
    }
    sample(runtime, 'media.join', Date.now() - started);
    // The key its own tile names (data-key): how the other call views know this participant
    const own = await poll(() => page.evaluate(() => [...document.querySelectorAll('.tr-grid .tr-tile')]
      .find(tile => /\(You\)/.test(tile.querySelector('.tr-tile-label')?.textContent ?? ''))?.dataset.key ?? null), Boolean, { timeoutMs: 10_000, intervalMs: 250 });
    if (own.ok) runtime.callKeys.set(`${params.profile}/${params.slug}`, own.value);
    // Back in the call: an unfinished departure watch of this participant no longer applies.
    for (const departure of runtime.departures ?? []) if (departure.profile === params.profile && !departure.goneAt) departure.superseded = true;
    return { joined: true, ms: Date.now() - started };
  },

  async 'media.leave'(_world, runtime, params, model) {
    const page = callPage(runtime, params.profile);
    if (!page) throw Error(`No call tab for ${params.profile}`);
    await click(page, 'Leave call');
    await page.getByRole('button', { name: 'Join call' }).waitFor({ state: 'visible', timeout: 20_000 });
    watchDeparture(runtime, model, params, 'leave');
    return {};
  },

  async 'media.camera'(_world, runtime, params) {
    const page = callPage(runtime, params.profile);
    const button = page.getByRole('button', { name: /Turn (off|on) camera/ });
    const before = await button.getAttribute('aria-pressed', { timeout: 10_000 });
    await button.click({ timeout: 10_000 });
    const after = await poll(() => page.getByRole('button', { name: /Turn (off|on) camera/ }).getAttribute('aria-pressed', { timeout: 2_000 }), value => value !== before, { timeoutMs: 10_000 });
    return { camera: after.value === 'true' };
  },

  async 'media.mic'(_world, runtime, params) {
    const page = callPage(runtime, params.profile);
    const button = page.getByRole('button', { name: /(Mute|Unmute) mic/ });
    const before = await button.getAttribute('aria-pressed', { timeout: 10_000 });
    await button.click({ timeout: 10_000 });
    const after = await poll(() => page.getByRole('button', { name: /(Mute|Unmute) mic/ }).getAttribute('aria-pressed', { timeout: 2_000 }), value => value !== before, { timeoutMs: 10_000 });
    return { mic: after.value === 'true' };
  },

  async 'media.screen'(_world, runtime, params) {
    const page = callPage(runtime, params.profile);
    const sharing = (await page.getByRole('button', { name: 'Stop sharing' }).count()) > 0;
    await click(page, sharing ? 'Stop sharing' : 'Share screen');
    const settled = await poll(async () => (await page.getByRole('button', { name: 'Stop sharing' }).count()) > 0, value => value !== sharing, { timeoutMs: 10_000 });
    // Headless capture may be refused; the model follows what the page shows.
    return { screen: settled.ok ? !sharing : sharing, changed: settled.ok };
  },

  async 'media.reload'(_world, runtime, params, model) {
    const page = callPage(runtime, params.profile);
    const wasJoined = (await page.getByRole('button', { name: 'Leave call' }).count()) > 0;
    await page.reload({ timeout: 60_000 });
    await waitLobby(page);
    if (wasJoined) watchDeparture(runtime, model, params, 'reload');
    return { wasJoined };
  },

  async 'media.close'(_world, runtime, params, model) {
    const handle = handleOf(runtime, params.profile);
    await handle.call?.close({ runBeforeUnload: false }).catch(() => {});
    handle.call = null;
    watchDeparture(runtime, model, params, 'close');
    return {};
  },

  // A friend opens the call page through an on-log invite created with the CLI (the call page has no devices view).
  async 'media.invite'(world, runtime, params) {
    const invite = await world.tendril(['page', 'invite', params.slug, '--email', ACCOUNTS.friend.email, '--role', 'writer'], { timeoutMs: 60_000 });
    const context = await launchProfile(world, params.profile, { account: 'friend' });
    runtime.profiles.set(params.profile, { context, tabs: new Map() });
    const opened = await openCallTab(world, runtime, params, invite.link);
    // Later visits enter through the page link the invite opened.
    const entered = new URL(callPage(runtime, params.profile).url()); entered.hash = '';
    runtime.callEntry.set(`${params.profile}/${params.slug}`, entered.href);
    const started = Date.now();
    const member = opened.device ? await poll(() => world.tendril(['page', 'devices', params.slug], { timeoutMs: 30_000 }),
      state => (state?.members ?? []).some(item => item.publicKey === opened.device), { timeoutMs: 90_000, intervalMs: 2_000 }) : { ok: false };
    if (member.ok) sample(runtime, 'media.inviteAdmitted', Date.now() - started);
    return { device: opened.device, admitted: member.ok,
      violations: member.ok ? [] : [{ invariant: 'invite-admits', profile: params.profile, slug: params.slug, device: opened.device, detail: 'The invited call device was not admitted within 90 s' }] };
  },

  async 'media.remove'(world, runtime, params, model) {
    const key = runtime.callDevices.get(`${params.profile}/${params.slug}`);
    if (!key) return { removed: false, reason: 'device key unknown' };
    const started = Date.now();
    await world.tendril(['page', 'remove-device', params.slug, key], { timeoutMs: 60_000 });
    runtime.callRemovals.push({ profile: params.profile, slug: params.slug, device: key, at: Date.now(), step: runtime.step });
    sample(runtime, 'media.remove', Date.now() - started);
    watchDeparture(runtime, model, params, 'removed');
    return { removed: true, device: key };
  },

  // The removed device reopens the page and clicks Join if it is offered.
  async 'media.revokedJoin'(world, runtime, params) {
    const handle = handleOf(runtime, params.profile);
    let page = callPage(runtime, params.profile);
    if (!page) { page = await handle.context.newPage(); watchPage(runtime, page, label(params.profile, params.tab)); handle.call = page; }
    await page.goto(runtime.callEntry.get(`${params.profile}/${params.slug}`) ?? mediaUrl(world, params.slug), { timeout: 60_000 }).catch(() => {});
    const lobby = await poll(async () => (await page.getByRole('button', { name: 'Join call' }).count()) > 0, Boolean, { timeoutMs: 15_000, intervalMs: 500 });
    let joined = false;
    if (lobby.ok) {
      await page.getByRole('button', { name: 'Join call' }).click({ timeout: 5_000 }).catch(() => {});
      joined = (await poll(async () => (await page.getByRole('button', { name: 'Leave call' }).count()) > 0, Boolean, { timeoutMs: 10_000 })).ok;
    }
    const text = (await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
    return { lobby: lobby.ok, joined, text };
  },

  // A friend invited with the read-only role opens a notes page through the invite link.
  async 'viewer.join'(world, runtime, params, model) {
    // Invites are created by an administrator device: an online owner-account tab on that page, else the harness owner profile.
    const admin = (model?.profiles ?? []).filter(profile => isOwnerProfile(profile) && profile.open && profile.online)
      .flatMap(profile => profile.tabs.filter(tab => tab.slug === params.slug).map(tab => ({ profile: profile.id, tab: tab.id })))[0] ?? null;
    const invite = { link: await withAdminTab(world, runtime, admin, params.slug, page => createInvite(page, ACCOUNTS.friend.email, 'reader')) };
    const context = await launchProfile(world, params.profile, { account: 'friend' });
    runtime.profiles.set(params.profile, { context, tabs: new Map() });
    const page = await context.newPage();
    watchPage(runtime, page, label(params.profile, params.tab));
    runtime.profiles.get(params.profile).tabs.set(params.tab, page);
    const id = `${params.profile}/${params.slug}`;
    runtime.entryUrl.set(id, invite.link);
    const started = Date.now();
    await gotoLikeAPerson(runtime, page, invite.link);
    const key = await poll(() => page.locator('#public-key').inputValue({ timeout: 2_000 }), value => /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(value ?? ''), { timeoutMs: 30_000 });
    // Admitted as a reader: in the member list, and the tab renders the page's live snapshot.
    const member = key.ok ? await poll(() => world.tendril(['page', 'devices', params.slug], { timeoutMs: 30_000 }),
      state => (state?.members ?? []).some(item => item.publicKey === key.value), { timeoutMs: 90_000, intervalMs: 2_000 }) : { ok: false };
    const rendered = await poll(() => page.evaluate(() => document.getElementById('count')?.textContent ?? ''), text => /local snapshot [0-9a-f]{12}/.test(text), { timeoutMs: 60_000 });
    if (member.ok) {
      runtime.viewers.add(key.value);
      runtime.admissions.push({ slug: params.slug, recipient: key.value, via: 'viewer-invite', step: runtime.step, ms: Date.now() - started });
      sample(runtime, 'admission.viewerInvite', Date.now() - started);
      const entered = new URL(page.url()); entered.hash = ''; runtime.entryUrl.set(id, entered.href);
    }
    const record = member.ok ? member.value.members.find(item => item.publicKey === key.value) : null;
    const status = await page.evaluate(() => ({ connection: document.getElementById('connection-status')?.textContent ?? null,
      submit: document.getElementById('submit') ? !document.getElementById('submit').disabled : null })).catch(() => null);
    /** @type {{ invariant: string, profile: string, slug: string, device: string | null, [detail: string]: unknown }[]} */
    const violations = member.ok && rendered.ok ? [] : [{ invariant: 'viewer-reads', profile: params.profile, slug: params.slug, device: key.value ?? null, admitted: member.ok, rendered: rendered.ok, status }];
    // The invite's role is what the device got: never writer or administrator.
    if (record && (record.writer || record.administrator)) violations.push({ invariant: 'viewer-never-writes', profile: params.profile, slug: params.slug, device: key.value, detail: 'A read-only invite admitted a writer', member: record });
    return { device: key.value ?? null, admitted: member.ok, member: record, status, violations };
  },
  // Through the page (Save) when it offers it; otherwise straight through the page's application
  // backend, as a modified client would: the reducer must refuse it on every peer.
  async 'viewer.write'(world, runtime, params) {
    const ui = await EXECUTORS['revoked.write'](world, runtime, params);
    if (ui.operationId || !ui.skipped) return { ...ui, via: 'ui' };
    const page = runtime.profiles.get(params.profile)?.tabs.get(params.tab);
    const text = params.text.trim();
    const api = await page.evaluate(async ({ text, noteId }) => {
      const backend = window.tendril?.application?.backend;
      if (!backend) return { error: 'no backend' };
      try {
        const operation = await backend.command('putNote', { noteId, text });
        const facts = await Promise.resolve(operation.inspect?.()).catch(() => null);
        return { operationId: operation.operationId ?? operation.id ?? null, stored: facts?.stored ?? null, outcome: facts?.materialized?.outcome ?? null };
      } catch (error) { return { refused: String(/** @type {NodeJS.ErrnoException} */ (error)?.code ?? /** @type {Error} */ (error)?.message ?? error).slice(0, 200) }; }
    }, { text, noteId: `viewer-${params.token}` }).catch(error => ({ error: String(error?.message ?? error).slice(0, 200) }));
    return { via: 'api', uiSkipped: ui.skipped, ...api, retained: text, saved: Boolean(api.stored), at: Date.now() };
  },
};
Object.assign(EXECUTORS, MEDIA_EXECUTORS);

/**
 * In the background, time how long the departed participant's tile stays in the
 * other joined participants' grids (sample `media.departure.<how>`); the heal
 * check enforces the bound. Departures are kept on runtime.departures.
 */
function watchDeparture(runtime, model, params, how) {
  const name = participantKey(runtime, params.profile, params.slug);
  const observers = (model?.profiles ?? []).filter(profile => profile.id !== params.profile && profile.open && profile.call?.joined)
    .map(profile => ({ id: profile.id, page: callPage(runtime, profile.id) })).filter(item => item.page);
  const departure = { profile: params.profile, slug: params.slug, how, at: Date.now(), step: runtime.step, observers: observers.map(item => item.id) };
  runtime.departures.push(departure);
  if (!observers.length) return;
  departure.watch = (async () => {
    for (const deadline = departure.at + 120_000; Date.now() < deadline;) {
      if (departure.superseded) return;
      const shown = await Promise.all(observers.map(({ page }) => page.isClosed() ? false
        : page.evaluate(name => [...document.querySelectorAll('.tr-grid .tr-tile')].some(tile => tile.dataset.key === name), name).catch(() => false)));
      if (!shown.some(Boolean)) { departure.goneAt = Date.now(); sample(runtime, `media.departure.${how}`, departure.goneAt - departure.at); return; }
      await sleep(250);
    }
    departure.timedOut = true;
  })().catch(error => { departure.watchError = String(error?.message ?? error).slice(0, 200); });
}

/**
 * One observation of a call tab: whether it is joined, its own controls, the relay pill,
 * and every tile with what is being rendered for it over `windowMs`.
 */
export async function readCallView(page, { windowMs = 2_500 } = {}) {
  const read = () => page.evaluate(async () => {
    const state = window.__chaosMedia ??= { probes: new Map() };
    const probeFor = stream => {
      let probe = state.probes.get(stream.id);
      if (probe && probe.stream === stream) return probe;
      probe?.video.remove();
      const video = document.createElement('video');
      video.muted = true; video.playsInline = true; video.autoplay = true;
      video.style.cssText = 'position:fixed;left:0;top:0;width:64px;height:36px;opacity:0;pointer-events:none';
      video.srcObject = stream; document.body.append(video);
      probe = { stream, video, frames: 0 };
      const tick = () => { probe.frames++; if (video.isConnected) video.requestVideoFrameCallback(tick); };
      video.requestVideoFrameCallback(tick);
      void video.play().catch(() => {});
      state.probes.set(stream.id, probe);
      return probe;
    };
    const canvas = state.canvas ??= Object.assign(document.createElement('canvas'), { width: 32, height: 18 });
    const luminance = video => {
      if (video.readyState < 2 || !video.videoWidth) return null;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, 32, 18);
      const { data } = ctx.getImageData(0, 0, 32, 18);
      let sum = 0; for (let i = 0; i < data.length; i += 4) sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      return Math.round(sum / (data.length / 4));
    };
    const receivers = [];
    for (const pc of window.__firstAppRtcPeers ?? []) {
      if (pc.connectionState === 'closed') continue;
      for (const receiver of pc.getReceivers()) if (receiver.track) receivers.push({ pc, receiver });
    }
    const tiles = [];
    for (const tile of document.querySelectorAll('.tr-grid .tr-tile')) {
      const text = tile.querySelector('.tr-tile-label')?.textContent ?? '';
      const stream = /** @type {MediaStream | null} */ (tile.querySelector('video')?.srcObject ?? null);
      const self = /\(You\)/.test(text);
      // A participant is its device key (the label is its member name, shared by an account's devices)
      const item = { label: text, name: tile.dataset.key || text.split(' · ')[0].replace(/ \(You\)$/, ''), self, muted: / · Muted/.test(text), relay: / · Relay \(no video\)/.test(text) };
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
          stats?.forEach(report => {
            if (report.type !== 'inbound-rtp') return;
            if (report.kind === 'video') framesDecoded += report.framesDecoded ?? 0;
            else { audioPackets += report.packetsReceived ?? 0; audioEnergy += report.totalAudioEnergy ?? 0; }
          });
        }
        Object.assign(item, { framesDecoded, audioPackets, audioEnergy });
      }
      tiles.push(item);
    }
    const pressed = name => document.querySelector(`.tr-controls button[aria-pressed]`) && [...document.querySelectorAll('.tr-controls button')].find(button => name.test(button.textContent ?? ''))?.getAttribute('aria-pressed');
    return {
      joined: [...document.querySelectorAll('.tr-controls button')].some(button => button.textContent === 'Leave call'),
      lobby: Boolean(document.querySelector('.tr-lobby')),
      mic: pressed(/mic$/) ?? null, camera: pressed(/camera$/) ?? null,
      sharing: [...document.querySelectorAll('.tr-controls button')].some(button => button.textContent === 'Stop sharing'),
      relayPill: [...document.querySelectorAll('.tr-pill.relay')].map(item => item.textContent).join(' ') || null,
      removed: Boolean(window.tendril?.local?.closed) || /This device was removed/.test(document.body?.innerText?.slice(0, 2000) ?? ''),
      rtcPeers: (window.__firstAppRtcPeers ?? []).filter(pc => pc.connectionState === 'connected').length,
      // Chronolog's own link diagnostics: why a peer is on relay (for example `direct_timeout`).
      links: (() => { try { return (window.tendril?.transport?.status?.()?.connections ?? []).map(item => `${item.peer?.role ?? '?'}${item.peer?.handle ? '@' + item.peer.handle : ''}:${item.via.join('+')}`); } catch { return null; } })(),
      // RTCPeerConnections stuck mid-renegotiation (both sides in have-local-offer is glare that never resolved).
      negotiating: (window.__firstAppRtcPeers ?? []).filter(pc => pc.connectionState === 'connected' && pc.signalingState !== 'stable').map(pc => pc.signalingState),
      tiles,
    };
  });
  const first = await read();
  await sleep(windowMs);
  const second = await read();
  // Deltas over the window, per tile name (a tile re-rendered with a new stream restarts its counters: no delta).
  const before = new Map(first.tiles.map(tile => [tile.name + (tile.self ? '#self' : ''), tile]));
  for (const tile of second.tiles) {
    const earlier = before.get(tile.name + (tile.self ? '#self' : ''));
    tile.framesRendered = earlier && tile.frames !== undefined && earlier.frames !== undefined ? Math.max(0, tile.frames - earlier.frames) : 0;
    tile.decodedDelta = earlier ? Math.max(0, (tile.framesDecoded ?? 0) - (earlier.framesDecoded ?? 0)) : 0;
    tile.audioPacketsDelta = earlier ? Math.max(0, (tile.audioPackets ?? 0) - (earlier.audioPackets ?? 0)) : 0;
    tile.audioEnergyDelta = earlier ? Math.max(0, (tile.audioEnergy ?? 0) - (earlier.audioEnergy ?? 0)) : 0;
  }
  return { ...second, windowMs };
}
