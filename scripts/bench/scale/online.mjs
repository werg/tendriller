#!/usr/bin/env node
// Many simultaneous online participants on one page (scripts/bench/README.md, "Scale harness").
// A ladder of online counts; at each rung the page has N participants online at once, mixing real
// Chromium pages (one browser, one context each: `--browsers`) and Node peers (scale/peer.mjs role
// `member`: a real ApplicationSession with the admission controller and participation, direct P2P
// through the agent program's own WebRTC stack with `--rtc native`, else host relay). Every Node
// member is a new owner-account device: it enrolls and an online member admits it (host-attested
// auto-admission; every online member is an administrator and may race to admit it).
//
// Per rung: admission time of each arriving device (with k already online) and how many admission
// ops its arrival produced (duplicates from racing admins); idle host traffic; single-write
// propagation to every participant (p50/p95/max); a burst (all write at once) until every participant
// holds every write; a mass reconnect (every WebSocket dropped by the front Worker) followed by a
// write; peer links per participant; host requests per route and per minute; per-peer CPU and memory.
//
//   node scripts/bench/scale/online.mjs --dir DIR --root BUILD [--online 10,25,50] [--browsers 4] [--rtc native|relay]
//     [--writes 5] [--port 8834] [--front-port 8835] [--out FILE]
import { fork } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { cpus, freemem, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import { createLocalDispatcher } from '../../first-app-fixture.mjs';
import { hostLog as createHostLog } from '../host.mjs';
import { launchBrowser, newProfile } from '../browser.mjs';
import { aggregateRoutes, summarize } from '../stats.mjs';
import { openScaleWorld } from './world.mjs';
import { parseCounts } from './plan.mjs';

const { values } = parseArgs({ options: {
  dir: { type: 'string' }, root: { type: 'string' }, out: { type: 'string' }, online: { type: 'string', default: '10,25,50' },
  browsers: { type: 'string', default: '4' }, rtc: { type: 'string', default: 'native' }, writes: { type: 'string', default: '5' },
  port: { type: 'string', default: '8834' }, 'front-port': { type: 'string', default: '8835' }, 'join-batch': { type: 'string', default: '5' },
  'watch-timeout': { type: 'string', default: '120000' }, settle: { type: 'string', default: '20000' },
} });
if (!values.dir) throw Error('--dir DIR is required');
const directory = resolve(values.dir), root = resolve(values.root ?? join(import.meta.dirname, '../../..'));
const port = Number(values.port), frontPort = Number(values['front-port']), ladder = parseCounts(values.online);
const maxBrowsers = Number(values.browsers), writes = Number(values.writes), watchTimeout = Number(values['watch-timeout']);
const outPath = resolve(values.out ?? join(directory, `online-${Date.now()}.json`));
const log = message => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
const sleep = ms => new Promise(done => setTimeout(done, ms));
setGlobalDispatcher(createLocalDispatcher());
await mkdir(directory, { recursive: true });

const peers = [];
function startPeer({ role, label, world, extra = {} }) {
  const child = fork(join(import.meta.dirname, 'peer.mjs'), [], {
    execArgv: ['--import', world.preload, '--max-old-space-size=1024'],
    env: { ...process.env, SCALE_PEER_CONFIG: JSON.stringify({ app: world.app, pageUrl: world.page.page_url, port, applicationId: world.page.applicationId,
      cookie: world.cookie, storeDir: join(directory, 'peers', label), role, label, slug: world.page.slug, rtc: values.rtc, checkpointDefaults: { minOps: 1e12 }, ...extra }) },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const pending = new Map(); let next = 0, readyResolve;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; child.once('exit', code => reject(Error(`${label} exited ${code}`))); });
  ready.catch(() => {});
  const peer = { role, label, child, ready, kind: 'node',
    call(cmd, args, timeoutMs = 600_000) {
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Error(`${label} ${cmd} timed out`)); }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try { child.send({ id, cmd, args }); } catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    } };
  child.on('message', message => {
    if (message.event) { if (message.event === 'ready') readyResolve(message.keys); return; }
    const item = pending.get(message.id); if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    message.ok ? item.resolve(message.value) : item.reject(Error(`${label}: ${message.error}`));
  });
  child.on('exit', code => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error(`${label} exited (${code})`)); } pending.clear(); });
  peers.push(peer);
  return peer;
}

/** A browser participant: one context of the shared Chromium, signed in as the owner, page open and authoring. */
async function startBrowserParticipant(browser, world, label) {
  const profile = await newProfile(browser, { label, expected: 0 });
  const page = await profile.context.newPage();
  const t0 = Date.now();
  await page.goto(world.page.page_url);
  await page.waitForFunction(() => window.__bench?.marks.canAuthor !== undefined, null, { timeout: 300_000, polling: 100 });
  return { kind: 'browser', label, profile, page, admittedMs: Date.now() - t0,
    put: text => page.evaluate(async text => { const t0 = Date.now(); const backend = window.tendril.application.backend;
      const op = await backend.submit({ operationId: crypto.randomUUID(), updates: [{ topic: 'notes', input: { command: 'putNote', arguments: { noteId: crypto.randomUUID(), text  } } }] });
      await op.materialized(); return { t0 }; }, text),
    watch: (texts, timeoutMs) => page.evaluate(({ texts, timeoutMs }) => new Promise(resolve => {
      const done = () => { const have = new Set([...document.querySelectorAll('#notes a, #notes li')].map(node => node.textContent)); return texts.every(text => [...have].some(value => value.includes(text))); };
      if (done()) { resolve({ at: Date.now() }); return; }
      const observer = new MutationObserver(() => { if (done()) { observer.disconnect(); clearTimeout(timer); resolve({ at: Date.now() }); } });
      observer.observe(document, { subtree: true, childList: true, characterData: true });
      const timer = setTimeout(() => { observer.disconnect(); resolve({ at: null }); }, timeoutMs);
    }), { texts, timeoutMs }),
    usage: () => page.evaluate(async () => ({ jsHeap: performance.memory?.usedJSHeapSize ?? null,
      storage: (await navigator.storage?.estimate?.())?.usage ?? null })).catch(() => null) };
}

const result = { format: 'tendriller-scale-online-v1', startedAt: new Date().toISOString(), options: { ladder, maxBrowsers, rtc: values.rtc, writes },
  environment: { cpus: cpus().length, loadAverageAtStart: loadavg(), freeMemAtStart: freemem() }, rungs: [], failures: [] };
const save = async () => { await mkdir(resolve(outPath, '..'), { recursive: true }); await writeFile(outPath, JSON.stringify(result, null, 2) + '\n'); };
const ms = list => summarize(list.filter(Number.isFinite));

let world, browser, admin;
const participants = [];
try {
  // `frames`: the front Worker tracks every WebSocket (mass reconnect) and logs host-to-client frames (discovery pushes).
  world = await openScaleWorld({ root, directory, port, frontPort, log, frames: true });
  const hostLog = createHostLog(world.service);
  admin = startPeer({ role: 'admin', label: 'admin', world });
  await admin.ready; await admin.call('open'); await admin.call('waitAdmitted', { admin: true, timeoutMs: 180_000 });
  if (world.browser) { await world.browser.close(); world.browser = null; }
  participants.push({ kind: 'node', label: 'admin', peer: admin, put: text => admin.call('put', { text }), watch: (texts, timeoutMs) => admin.call('watch', { texts, timeoutMs }) });
  if (maxBrowsers > 0) browser = await launchBrowser({ certificatePin: world.front.certificatePin, port, frontPort: world.front.port });
  // Seed a little history so a page is not empty.
  for (let i = 0; i < 20; i++) await admin.call('put', { text: `seed ${i}` });
  let nodeCount = 0, browserCount = 0;

  for (const [rungIndex, target] of ladder.entries()) {
    const row = { online: target, joins: [], idle: null, propagation: [], burst: null, reconnect: null, links: null, usage: null };
    result.rungs.push(row);
    log(`online: rung ${rungIndex}: grow to ${target} online participants`);
    // Join: browsers first up to --browsers, then Node members, in small concurrent batches.
    while (participants.length < target) {
      const batch = Math.min(Number(values['join-batch']), target - participants.length);
      const joining = [];
      for (let i = 0; i < batch; i++) {
        const onlineBefore = participants.length + joining.length;
        if (browser && browserCount < maxBrowsers) {
          const label = `browser${browserCount++}`;
          joining.push(startBrowserParticipant(browser, world, label).then(item => ({ ...item, onlineBefore })));
        } else {
          const label = `member${nodeCount++}`;
          const peer = startPeer({ role: 'member', label, world });
          joining.push((async () => {
            const keys = await peer.ready; const t0 = Date.now();
            await peer.call('open'); await peer.call('waitAdmitted', { timeoutMs: 300_000 });
            return { kind: 'node', label, peer, keys, onlineBefore, admittedMs: Date.now() - t0,
              put: text => peer.call('put', { text }), watch: (texts, timeoutMs) => peer.call('watch', { texts, timeoutMs }) };
          })());
        }
      }
      for (const outcome of await Promise.allSettled(joining)) {
        if (outcome.status === 'rejected') { result.failures.push({ rung: rungIndex, kind: 'join', error: String(outcome.reason?.message ?? outcome.reason).slice(0, 400) }); continue; }
        const item = outcome.value; participants.push(item);
        const duplicates = item.keys ? await admin.call('admissionsFor', { publicKey: item.keys.publicKey }).catch(() => null) : null;
        row.joins.push({ label: item.label, kind: item.kind, onlineBefore: item.onlineBefore, admittedMs: item.admittedMs, admissionOps: duplicates?.n ?? null, admittedBy: duplicates?.authors ?? null });
      }
      log(`online: ${participants.length} online (last join ${JSON.stringify(row.joins.at(-1))})`);
      if (result.failures.filter(f => f.kind === 'join').length > 5) throw Error('more than five joins failed');
    }
    await sleep(Number(values.settle));

    // Idle traffic: 30 s with nobody writing.
    let seq = await hostLog.seq();
    await sleep(30_000);
    const idleItems = await hostLog.since(seq);
    row.idle = { requests: idleItems.length, perMinute: Math.round(idleItems.length * 2), routes: aggregateRoutes(idleItems).slice(0, 12).map(route => ({ endpoint: route.endpoint, count: route.count })) };
    log(`online: idle host requests ${row.idle.perMinute}/min`);

    // Single writes from different participants; time until every participant shows each.
    seq = await hostLog.seq();
    for (let w = 0; w < writes; w++) {
      const author = participants[(w * 7 + rungIndex) % participants.length];
      const text = `write ${rungIndex}-${w} ${Math.random().toString(36).slice(2)}`;
      const watches = participants.filter(p => p !== author).map(p => p.watch([text], watchTimeout).then(seen => ({ label: p.label, kind: p.kind, at: seen?.at ?? null })).catch(() => ({ label: p.label, at: null })));
      await sleep(200);
      const { t0 } = await author.put(text);
      const seen = await Promise.all(watches);
      const latencies = seen.map(item => item.at === null ? null : item.at - t0);
      row.propagation.push({ author: author.label, missed: latencies.filter(v => v === null).length, ...ms(latencies),
        p95: (() => { const sorted = latencies.filter(Number.isFinite).sort((a, b) => a - b); return sorted[Math.floor(sorted.length * 0.95)] ?? null; })(),
        node: ms(seen.filter(item => item.kind === 'node').map(item => item.at === null ? null : item.at - t0)),
        browser: ms(seen.filter(item => item.kind === 'browser').map(item => item.at === null ? null : item.at - t0)) });
      log(`online: write ${w} from ${author.label}: ${JSON.stringify(row.propagation.at(-1)).slice(0, 300)}`);
    }
    const writeItems = await hostLog.since(seq);
    row.framesDuringWrites = await hostLog.socketFrames(Date.now() - 60_000).then(frames => frames.length).catch(() => null);
    row.writeHost = { requests: writeItems.length, perWrite: Math.round(writeItems.length / writes), routes: aggregateRoutes(writeItems).slice(0, 12).map(route => ({ endpoint: route.endpoint, count: route.count, median: route.ms?.median })) };

    // Burst: every participant writes once at the same moment.
    seq = await hostLog.seq();
    const texts = participants.map((p, i) => `burst ${rungIndex}-${i} ${Math.random().toString(36).slice(2)}`);
    const watches = participants.map(p => p.watch(texts, watchTimeout * 2).then(seen => ({ label: p.label, kind: p.kind, at: seen?.at ?? null })).catch(() => ({ label: p.label, at: null })));
    await sleep(300);
    const burstT0 = Date.now();
    await Promise.all(participants.map((p, i) => p.put(texts[i]).catch(error => ({ error: String(error) }))));
    const burstSeen = await Promise.all(watches);
    const burstLat = burstSeen.map(item => item.at === null ? null : item.at - burstT0);
    const burstItems = await hostLog.since(seq);
    row.burst = { writers: participants.length, missed: burstLat.filter(v => v === null).length, ...ms(burstLat), host: { requests: burstItems.length, routes: aggregateRoutes(burstItems).slice(0, 10).map(route => ({ endpoint: route.endpoint, count: route.count, statuses: route.statuses, median: route.ms?.median })) } };
    log(`online: burst ${JSON.stringify({ ...row.burst, host: row.burst.host.requests }).slice(0, 300)}`);

    // Links and per-participant usage.
    const usage = await Promise.all(participants.filter(p => p.kind === 'node').map(p => p.peer.call('usage', {}, 30_000).catch(() => null)));
    row.links = ms(usage.filter(Boolean).map(u => u.connectedPeers));
    row.usage = { rssMiB: ms(usage.filter(Boolean).map(u => Math.round(u.rss / 1048576))), cpuMs: ms(usage.filter(Boolean).map(u => u.cpuMs)),
      browsers: await Promise.all(participants.filter(p => p.kind === 'browser').map(p => p.usage())) };
    log(`online: links per node participant ${JSON.stringify(row.links)}, rss ${JSON.stringify(row.usage.rssMiB)}`);

    // Mass reconnect: the front Worker drops every WebSocket; then one write must still reach everyone.
    seq = await hostLog.seq();
    const dropped = await hostLog.dropSockets().catch(error => ({ error: String(error) }));
    const reconnectText = `after reconnect ${rungIndex} ${Math.random().toString(36).slice(2)}`;
    const author = participants[participants.length - 1];
    const reconnectWatches = participants.filter(p => p !== author).map(p => p.watch([reconnectText], watchTimeout).then(seen => seen?.at ?? null).catch(() => null));
    await sleep(500);
    const { t0 } = await author.put(reconnectText);
    const reconnectLat = (await Promise.all(reconnectWatches)).map(at => at === null ? null : at - t0);
    await sleep(15_000);
    const reconnectItems = await hostLog.since(seq);
    row.reconnect = { dropped, missed: reconnectLat.filter(v => v === null).length, ...ms(reconnectLat),
      host: { requests: reconnectItems.length, routes: aggregateRoutes(reconnectItems).slice(0, 12).map(route => ({ endpoint: route.endpoint, count: route.count, statuses: route.statuses })) } };
    log(`online: reconnect ${JSON.stringify({ ...row.reconnect, host: row.reconnect.host.requests }).slice(0, 400)}`);

    // A newly arriving device with N online: admitted by whom, how often, how fast.
    const probe = startPeer({ role: 'member', label: `probe${rungIndex}`, world });
    const probeKeys = await probe.ready; const p0 = Date.now();
    try {
      await probe.call('open'); await probe.call('waitAdmitted', { timeoutMs: 300_000 });
      await sleep(5_000);
      row.probe = { admittedMs: Date.now() - p0 - 5_000, ...(await admin.call('admissionsFor', { publicKey: probeKeys.publicKey })) };
    } catch (error) { row.probe = { error: String(error.message).slice(0, 300) }; }
    await probe.call('close', {}, 20_000).catch(() => {});
    log(`online: probe ${JSON.stringify(row.probe)}`);
    row.loadAverage = loadavg(); row.freeMem = freemem();
    await save();
  }
  log(`online: done; ${outPath}`);
} catch (error) {
  result.failures.push({ kind: 'fatal', error: String(error?.stack ?? error).slice(0, 2000) });
  log(`online: FAILED ${String(error?.stack ?? error).slice(0, 1200)}`);
  process.exitCode = 1;
} finally {
  result.finishedAt = new Date().toISOString();
  await save().catch(() => {});
  await Promise.all(peers.map(peer => peer.call('close', {}, 20_000).catch(() => {})));
  for (const peer of peers) try { if (peer.child.exitCode === null) peer.child.kill(); } catch {}
  await browser?.close().catch(() => {});
  await world?.browser?.close().catch(() => {});
  await world?.host.dispose().catch(() => {});
  await world?.front?.close().catch(() => {});
  setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
}
